// Ingest writes are all-or-nothing: a failed partner leg / fee / companion insert leaves no main row behind.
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

const scenarios: [string, () => Promise<void>][] = [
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
console.log('ingest atomicity: all scenarios passed');
