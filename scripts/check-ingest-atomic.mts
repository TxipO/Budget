// Ingest writes are all-or-nothing: a failed partner leg / fee / companion insert leaves no main row behind.
// Also: which other-member accounts a SpareBank transfer is filed straight into a savings pool for.
// Needs a throwaway LOCAL DB with the schema pushed (prisma db push). Run: npx tsx scripts/check-ingest-atomic.mts
// Failures are injected with a Postgres trigger; the household it creates is removed at the end.
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { prisma } from '../src/lib/prisma';
import { ingestStatementItem } from '../src/lib/monoIngest';
import { ingestTransaction } from '../src/lib/sparebankIngest';
import type { SbTransaction } from '../src/lib/enableBanking';

// Refuse to touch a non-local DB (.env points at production). A shell DATABASE_URL wins, as with Prisma;
// otherwise every file Prisma reads (prisma/.env, .env) must be local. Imports above only build the client, no query.
const envFileUrl = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').match(/^\s*DATABASE_URL\s*=\s*["']?([^"'\r\n]+)/m)?.[1] : undefined;
const dbUrls = process.env.DATABASE_URL ? [process.env.DATABASE_URL] : ['prisma/.env', '.env'].map(envFileUrl).filter((u): u is string => !!u);
const isLocal = (u: string) => { try { return ['localhost', '127.0.0.1'].includes(new URL(u).hostname); } catch { return false; } };
if (dbUrls.length === 0 || !dbUrls.every(isLocal)) throw new Error('check-ingest-atomic must run against a local DB (DATABASE_URL host localhost/127.0.0.1); refusing to run');

// No external calls: Prisma may have loaded real keys from .env.
delete process.env.GROQ_API_KEY;
globalThis.fetch = async () => { throw new Error('no network in this check'); };

const run = `atomic-${Date.now()}`;
const { id: householdId } = await prisma.household.create({ data: { name: run, currency: 'NOK' } });
const userIds: number[] = [];
const newUser = async () => { const { id } = await prisma.user.create({ data: { householdId, name: `Test ${userIds.length}` } }); userIds.push(id); return id; };
const newCategory = async (name: string, type: string) => (await prisma.category.create({ data: { householdId, name, type } })).id;

await newCategory('Комісії', 'expense'); // where the cross-bank fee is booked

const DATE = '2026-03-10';
const date = new Date(`${DATE}T00:00:00Z`);
const rows = (userId: number) => prisma.transaction.findMany({ where: { userId }, orderBy: { id: 'asc' } });
const fees = () => prisma.transaction.findMany({ where: { householdId, source: 'fee' } });

const dropTrigger = () => prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS check_ingest_atomic ON "Transaction"');
async function failInsertsWhen(condition: string) {
  await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION check_ingest_atomic_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$ LANGUAGE plpgsql`);
  await dropTrigger();
  await prisma.$executeRawUnsafe(`CREATE TRIGGER check_ingest_atomic BEFORE INSERT ON "Transaction" FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION check_ingest_atomic_fail()`);
}

// A cross-bank pair: `partner` is already stored, `ingest` brings the other leg and owes a 64.44 fee.
async function crossBank(userId: number, partnerId: number, ingest: () => Promise<string>) {
  await failInsertsWhen(`NEW.source = 'fee'`);
  await assert.rejects(ingest(), /injected failure/);
  assert.strictEqual((await rows(userId)).length, 1, 'main row rolled back');
  assert.strictEqual((await prisma.transaction.findUniqueOrThrow({ where: { id: partnerId } })).isTransfer, false, 'partner flip rolled back');
  await dropTrigger();

  const feesBefore = (await fees()).length;
  assert.strictEqual(await ingest(), 'created');
  const all = await rows(userId);
  assert.strictEqual(all.length, 3);
  assert.deepStrictEqual(all.filter(t => t.source !== 'fee').map(t => t.isTransfer), [true, true]);
  const added = (await fees()).filter(f => f.userId === userId);
  assert.strictEqual((await fees()).length, feesBefore + 1);
  assert.deepStrictEqual(added.map(f => f.amount), [64.44]);
  assert.strictEqual(await ingest(), 'skipped_duplicate');
  assert.strictEqual((await rows(userId)).length, 3, 'a repeat adds nothing');
}

// A booked SpareBank transfer to account number `to`, and the accounts around it.
const transferTo = (to: string): SbTransaction => ({ transaction_amount: { amount: '500.00', currency: 'NOK' }, credit_debit_indicator: 'DBIT', booking_date: DATE, status: 'BOOK', creditor_account: { other: { identification: to } } });
const newAccount = async (userId: number, data: { accountUid: string; identification?: string; syncEnabled?: boolean; categoryId?: number }) =>
  (await prisma.sparebankAccount.create({ data: { userId, label: data.accountUid, ...data } })).id;
const manualPool = (userId: number, number: string, categoryId?: number) => newAccount(userId, { accountUid: `manual:${userId}:${number}`, identification: number, categoryId });
// Sender A with an ordinary synced account; `send` ingests A's transfer to `to`.
async function sender(to: string) {
  const userId = await newUser();
  const accountId = await newAccount(userId, { accountUid: `${run}-${to}-from`, syncEnabled: true });
  return { userId, send: () => ingestTransaction(userId, householdId, transferTo(to), accountId, new Map()) };
}
// What guessCategoryId does with a nameless transfer, i.e. "not recognised as a transfer to an own account".
async function assertGuessed(userId: number, potId: number) {
  const [row, ...more] = await rows(userId);
  assert.strictEqual(more.length, 0);
  assert.deepStrictEqual([row.categorySource, row.isTransfer, row.categoryId === potId], ['fallback', false, false]);
}

const scenarios: [string, () => Promise<void>][] = [
  ["transfer -> member's hand-added pool", async () => {
    const to = `${run}-m1`;
    const a = await sender(to), b = await newUser();
    const pot = await newCategory('Pot 1', 'savings');
    await manualPool(b, to, pot);
    assert.strictEqual((await a.send()).status, 'created');
    const [row] = await rows(a.userId);
    assert.deepStrictEqual([row.categoryId, row.isTransfer, row.savingsWithdrawal, row.categorySource], [pot, false, false, null]);
    assert.strictEqual((await a.send()).status, 'skipped_duplicate');
    assert.strictEqual((await rows(a.userId)).length, 1, 'a repeat adds nothing');
    assert.strictEqual((await rows(b)).length, 0);
  }],
  ["own account wins over a member's pool with the same number", async () => {
    const to = `${run}-m2`;
    const b = await newUser();
    await manualPool(b, to, await newCategory('Pot 2b', 'savings')); // older row: a lowest-id pick would take it
    const a = await sender(to);
    const own = await newCategory('Pot 2a', 'savings');
    await manualPool(a.userId, to, own);
    await a.send();
    assert.strictEqual((await rows(a.userId))[0].categoryId, own);
  }],
  ["member's synced pool or ordinary hand-added account: unchanged", async () => {
    const pot = await newCategory('Pot 3', 'savings');
    const b = await newUser();
    await newAccount(b, { accountUid: `${run}-synced`, identification: `${run}-m3`, syncEnabled: true, categoryId: pot });
    await manualPool(b, `${run}-m3b`);
    for (const to of [`${run}-m3`, `${run}-m3b`]) {
      const a = await sender(to);
      await a.send();
      await assertGuessed(a.userId, pot);
    }
  }],
  ["another household's hand-added pool does not match", async () => {
    const to = `${run}-m4`;
    const other = (await prisma.household.create({ data: { name: `${run}-other`, currency: 'NOK' } })).id;
    try {
      const stranger = (await prisma.user.create({ data: { householdId: other, name: 'Stranger' } })).id;
      const pot = (await prisma.category.create({ data: { householdId: other, name: 'Pot 4', type: 'savings' } })).id;
      await manualPool(stranger, to, pot);
      const a = await sender(to);
      await a.send();
      await assertGuessed(a.userId, pot);
    } finally {
      await prisma.sparebankAccount.deleteMany({ where: { user: { householdId: other } } });
      await prisma.user.deleteMany({ where: { householdId: other } });
      await prisma.category.deleteMany({ where: { householdId: other } });
      await prisma.household.delete({ where: { id: other } });
    }
  }],
  ['a hand-edited row is left alone, a guessed one is re-filed', async () => {
    const to = `${run}-m5`;
    const a = await sender(to), b = await newUser();
    await a.send(); // stored before the pot existed
    const [{ id }] = await rows(a.userId);
    const stored = await prisma.transaction.update({ where: { id }, data: { categorySource: 'manual' } });
    const pot = await newCategory('Pot 5', 'savings');
    await manualPool(b, to, pot);
    assert.strictEqual((await a.send()).status, 'skipped_duplicate');
    assert.deepStrictEqual(await rows(a.userId), [stored]);
    // the same row without the hand edit, re-fetched inside the sync's overlap window
    await prisma.transaction.update({ where: { id }, data: { categorySource: 'fallback' } });
    assert.strictEqual((await a.send()).status, 'reconciled');
    assert.deepStrictEqual((await rows(a.userId)).map(t => [t.categoryId, t.categorySource]), [[pot, null]]);
  }],
  ["pool -> member's hand-added pool companion leg", async () => {
    const to = `${run}-m6`;
    const a = await newUser(), b = await newUser();
    const from = await newCategory('Pot 6a', 'savings'), into = await newCategory('Pot 6b', 'savings');
    const accountId = await newAccount(a, { accountUid: `${run}-m6-from`, syncEnabled: true, categoryId: from });
    await manualPool(b, to, into);
    const send = () => ingestTransaction(a, householdId, transferTo(to), accountId, new Map());
    assert.strictEqual((await send()).extraIds?.length, 1);
    assert.deepStrictEqual(await send(), { status: 'skipped_duplicate', extraIds: [] });
    const all = await rows(a);
    assert.deepStrictEqual(all.map(t => [t.categoryId, t.savingsWithdrawal, t.isTransfer]), [[from, true, false], [into, false, false]]);
    assert.strictEqual(all[1].sbTransactionId, `${all[0].sbTransactionId}~pair`);
  }],
  ['mono ingest + SpareBank partner + fee', async () => {
    const userId = await newUser();
    const partner = await prisma.transaction.create({ data: { householdId, userId, date, amount: 1650, details: 'PAYSEND', source: 'sparebank', sbTransactionId: `sb0|${DATE}|DBIT|1650.00#1`, categoryId: await newCategory('Враховано деінде', 'expense') } });
    const item = { id: `${run}-mono`, time: date.getTime() / 1000 + 3600, description: 'Paysend', mcc: 6012, currencyCode: 578, amount: 158556, operationAmount: 158556 };
    await crossBank(userId, partner.id, () => ingestStatementItem(userId, householdId, item));
  }],
  ['SpareBank ingest + mono partner + fee', async () => {
    const userId = await newUser();
    const account = await prisma.sparebankAccount.create({ data: { userId, accountUid: `${run}-b`, label: 'main', syncEnabled: true } });
    const partner = await prisma.transaction.create({ data: { householdId, userId, date, amount: 1585.56, details: 'Paysend', source: 'mono', monoMerchant: 'Paysend', monoMcc: 6012, categoryId: await newCategory('Дохід', 'income') } });
    const item: SbTransaction = { transaction_amount: { amount: '1650.00', currency: 'NOK' }, credit_debit_indicator: 'DBIT', booking_date: DATE, status: 'BOOK', remittance_information: ['PAYSEND'] };
    await crossBank(userId, partner.id, async () => (await ingestTransaction(userId, householdId, item, account.id, new Map())).status);
  }],
  ['pool -> hand-added pool companion leg', async () => {
    const userId = await newUser();
    const pool = await prisma.sparebankAccount.create({ data: { userId, accountUid: `${run}-pool`, label: 'pool', syncEnabled: true, categoryId: await newCategory('Подушка', 'savings') } });
    await prisma.sparebankAccount.create({ data: { userId, accountUid: `manual:${run}`, identification: run, label: 'manual pool', categoryId: await newCategory('BSU', 'savings') } });
    const item: SbTransaction = { transaction_amount: { amount: '500.00', currency: 'NOK' }, credit_debit_indicator: 'DBIT', booking_date: DATE, status: 'BOOK', creditor_account: { other: { identification: run } } };
    const ingest = () => ingestTransaction(userId, householdId, item, pool.id, new Map());

    await failInsertsWhen(`NEW."sbTransactionId" LIKE '%~pair'`);
    await assert.rejects(ingest(), /injected failure/);
    assert.strictEqual((await rows(userId)).length, 0, 'main row rolled back');
    await dropTrigger();

    const first = await ingest();
    assert.strictEqual(first.status, 'created');
    assert.strictEqual(first.extraIds?.length, 1);
    const keys = (await rows(userId)).map(t => t.sbTransactionId!);
    assert.deepStrictEqual(keys, [keys[0], `${keys[0]}~pair`]);
    assert.deepStrictEqual(await ingest(), { status: 'skipped_duplicate', extraIds: [] });
    assert.strictEqual((await rows(userId)).length, 2, 'a repeat adds nothing');
  }],
];

let failed = 0;
try {
  for (const [name, scenario] of scenarios) {
    try {
      await scenario();
      console.log('ok  ', name);
    } catch (e) {
      failed++;
      console.error('FAIL', name, '-', e instanceof Error ? e.message : e);
    } finally {
      await dropTrigger();
    }
  }
} finally {
  await dropTrigger();
  await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS check_ingest_atomic_fail()');
  await prisma.transaction.deleteMany({ where: { householdId } });
  await prisma.sparebankAccount.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.appSetting.deleteMany({ where: { key: { in: userIds.map(id => `monoPending:${id}`) } } });
  await prisma.user.deleteMany({ where: { householdId } });
  await prisma.category.deleteMany({ where: { householdId } });
  await prisma.household.delete({ where: { id: householdId } });
  await prisma.$disconnect();
}
if (failed) process.exit(1);
console.log('ingest: all scenarios passed');
