// Ingest writes are all-or-nothing: a failed partner leg / fee / companion insert leaves no main row behind.
// Also: transfers between the household's SpareBank accounts, own Monobank top-ups (lib/exchange.ts kind 'topup')
// and the currency accounts in the balance check.
// Needs a throwaway LOCAL DB with the schema pushed (prisma db push). Run: npx tsx scripts/check-ingest-atomic.mts
// Failures are injected with a Postgres trigger; the household it creates is removed at the end.
import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { prisma } from '../src/lib/prisma';
import { ingestStatementItem } from '../src/lib/monoIngest';
import { ingestTransaction } from '../src/lib/sparebankIngest';
import { answerFromTelegram, answerProposal, hasOpenTopUp, listExchanges, runExchangeDetection, undoExchange, type ExRecord } from '../src/lib/exchange';
import { refreshMonoBalance } from '../src/lib/monoBalance';
import { runBalanceDriftIfDue } from '../src/lib/balanceDrift';
import type { SbTransaction } from '../src/lib/enableBanking';

// Refuse to touch a non-local DB (.env points at production). A shell DATABASE_URL wins, as with Prisma;
// otherwise every file Prisma reads (prisma/.env, .env) must be local. Imports above only build the client, no query.
const envFileUrl = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').match(/^\s*DATABASE_URL\s*=\s*["']?([^"'\r\n]+)/m)?.[1] : undefined;
const dbUrls = process.env.DATABASE_URL ? [process.env.DATABASE_URL] : ['prisma/.env', '.env'].map(envFileUrl).filter((u): u is string => !!u);
const isLocal = (u: string) => { try { return ['localhost', '127.0.0.1'].includes(new URL(u).hostname); } catch { return false; } };
if (dbUrls.length === 0 || !dbUrls.every(isLocal)) throw new Error('check-ingest-atomic must run against a local DB (DATABASE_URL host localhost/127.0.0.1); refusing to run');

// No external calls: Prisma may have loaded real keys from .env.
delete process.env.GROQ_API_KEY;
// Telegram sends are captured, never made.
process.env.TELEGRAM_BOT_TOKEN = 'test';
const sent: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith('https://api.telegram.org/')) throw new Error('no network in this check');
  sent.push(JSON.parse(String(init?.body)));
  return new Response('{}');
};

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
  ["member's ordinary hand-added account: a plain transfer", async () => {
    const to = `${run}-m3`;
    const b = await newUser();
    await manualPool(b, to);
    const a = await sender(to);
    await a.send();
    const [row] = await rows(a.userId);
    assert.deepStrictEqual([row.categoryId, row.isTransfer], [await transferCat(), true]);
  }],
  ["member's ordinary synced accounts: both legs are transfers, either order", async () => {
    for (const first of [0, 1]) {
      const p = await memberPair(`m7-${first}`, 900);
      await p.legs[first]();
      await p.legs[1 - first]();
      for (const userId of [p.from, p.to]) assert.deepStrictEqual((await rows(userId)).map(t => [t.categoryId, t.isTransfer]), [[await transferCat(), true]]);
    }
  }],
  ["member's synced pool: counted once, either order", async () => {
    for (const first of [0, 1]) {
      const pot = await newCategory(`Pot 8-${first}`, 'savings');
      const p = await memberPair(`m8-${first}`, 500, pot);
      await p.legs[first]();
      await p.legs[1 - first]();
      const legs = [...await rows(p.from), ...await rows(p.to)];
      assert.deepStrictEqual(legs.map(t => [t.categoryId, t.savingsWithdrawal]), [[pot, false], [pot, false]]);
      assert.deepStrictEqual(legs.map(t => t.isTransfer), first === 0 ? [false, true] : [true, false]);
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

// ---- own Monobank top-ups ----
// Dates are relative to today: detection only looks back a few weeks.
const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const transferCat = async () => (await prisma.category.upsert({ where: { householdId_name_type: { householdId, name: 'Перекази', type: 'transfer' } }, update: {}, create: { householdId, name: 'Перекази', type: 'transfer' } })).id;

// Two members with synced accounts that know each other's number; legs[0] is the sender's DBIT, legs[1] the CRDT.
async function memberPair(tag: string, amount: number, pot?: number) {
  const from = await newUser(), to = await newUser();
  const a = await newAccount(from, { accountUid: `${run}-${tag}-a`, identification: `${run}-${tag}-a`, syncEnabled: true });
  const b = await newAccount(to, { accountUid: `${run}-${tag}-b`, identification: `${run}-${tag}-b`, syncEnabled: true, categoryId: pot });
  const item = (indicator: 'DBIT' | 'CRDT', other: string): SbTransaction => ({ transaction_amount: { amount: amount.toFixed(2), currency: 'NOK' }, credit_debit_indicator: indicator, booking_date: DATE, status: 'BOOK', [indicator === 'DBIT' ? 'creditor_account' : 'debtor_account']: { other: { identification: other } } });
  return { from, to, legs: [
    () => ingestTransaction(from, householdId, item('DBIT', `${run}-${tag}-b`), a, new Map()),
    () => ingestTransaction(to, householdId, item('CRDT', `${run}-${tag}-a`), b, new Map()),
  ] };
}

// A member with an expense category, a SpareBank account and one earlier transfer that names its owner.
let accountNo = 10_000_000_000;
async function owner(name: string) {
  const userId = await newUser(), other = await newUser();
  const number = String(++accountNo);
  const accountId = await newAccount(userId, { accountUid: `${run}-own-${number}`, identification: number, syncEnabled: true });
  await prisma.transaction.create({ data: { householdId, userId: other, date: day(ago(60)), amount: 1, details: 'Overføring', source: 'sparebank', sbCounterparty: name, sbCounterpartyAccount: number, categoryId: await transferCat(), isTransfer: true } });
  const spend = await newCategory(`Spend ${number}`, 'expense');
  const debit = (amount: number, daysAgo: number, extra: object = {}) => prisma.transaction.create({ data: {
    householdId, userId, date: day(ago(daysAgo)), amount, details: 'Переказ на картку', source: 'mono', monoMerchant: 'Переказ на картку', monoMcc: 4829, monoCurrency: 'EUR', categoryId: spend, categorySource: 'mcc', ...extra,
  } });
  // Through the real ingest; `on` = whose account receives it (a member may top up another member's).
  const credit = async (amount: number, daysAgo: number, sender = name, on = { userId, accountId }) => {
    const item: SbTransaction = { transaction_amount: { amount: amount.toFixed(2), currency: 'NOK' }, credit_debit_indicator: 'CRDT', booking_date: ago(daysAgo), status: 'BOOK', remittance_information: [`MONO*${sender.toUpperCase()}`] };
    const r = await ingestTransaction(on.userId, householdId, item, on.accountId, new Map());
    assert.strictEqual(r.status, 'created');
    return r.id!;
  };
  return { userId, other, accountId, spend, debit, credit };
}
const detect = () => runExchangeDetection(householdId);
const tx = (id: number) => prisma.transaction.findUniqueOrThrow({ where: { id } });
const state = async (id: number) => { const t = await tx(id); return [t.categoryId, t.isTransfer, t.categorySource]; };
const recordOf = async (outId: number) => {
  const r = await prisma.appSetting.findUnique({ where: { key: `exchange:${householdId}:t${outId.toString(36)}` } });
  return r ? JSON.parse(r.value) as ExRecord : null;
};
const feesOf = async (userId: number) => (await fees()).filter(f => f.userId === userId).map(f => f.amount);

scenarios.push(
  ['top-up: a clear match is recorded with its fee, out first or credit first, once', async () => {
    for (const [name, outFirst, amount] of [['Ivan Shevchenko', true, 320], ['Olha Bondar', false, 640]] as const) {
      const o = await owner(name);
      await prisma.user.update({ where: { id: o.userId }, data: { telegramId: String(o.userId) } });
      const before = sent.length;
      let outId: number, inId: number;
      if (outFirst) { outId = (await o.debit(amount, 2)).id; await detect(); inId = await o.credit(amount - 20, 1); }
      else { inId = await o.credit(amount - 20, 1); await detect(); assert.deepStrictEqual(await state(inId), [await transferCat(), true, null], 'a transfer even without a debit'); outId = (await o.debit(amount, 2)).id; }
      await detect();
      await detect();
      assert.deepStrictEqual(await state(outId), [await transferCat(), true, null]);
      assert.deepStrictEqual(await state(inId), [await transferCat(), true, null]);
      assert.deepStrictEqual(await feesOf(o.userId), [20]);
      assert.deepStrictEqual([(await recordOf(outId))?.status, sent.length - before], ['confirmed', 1]);
      assert.strictEqual(sent.at(-1)!.reply_markup!.inline_keyboard[0][0].callback_data, `ex:u:${householdId}:t${outId.toString(36)}`);
      await prisma.user.update({ where: { id: o.userId }, data: { telegramId: null } });
    }
  }],
  ['top-up: «Це не переказ» restores the debit and drops the fee, credits stay transfers', async () => {
    const o = await owner('Petro Koval');
    await prisma.user.update({ where: { id: o.userId }, data: { telegramId: String(o.userId) } });
    const out = await o.debit(330, 2), inId = await o.credit(310, 1);
    await detect();
    assert.strictEqual(await answerFromTelegram(o.userId, sent.at(-1)!.reply_markup!.inline_keyboard[0][0].callback_data), 'Записано як витрату.');
    await detect();
    assert.deepStrictEqual(await state(out.id), [o.spend, false, 'mcc']);
    assert.deepStrictEqual(await state(inId), [await transferCat(), true, null]);
    assert.deepStrictEqual([await feesOf(o.userId), (await recordOf(out.id))?.status], [[], 'undone']);
    await prisma.user.update({ where: { id: o.userId }, data: { telegramId: null } });
  }],
  ['top-up: partial is asked, yes, later parts join, the fee only from 95%', async () => {
    const o = await owner('Maria Tkachenko');
    const otherAccount = await newAccount(o.other, { accountUid: `${run}-partial-other`, syncEnabled: true });
    const out = await o.debit(20000, 6);
    await o.credit(3800, 5);
    await o.credit(3800, 5, 'Maria Tkachenko', { userId: o.other, accountId: otherAccount });
    await detect();
    let rec = (await recordOf(out.id))!;
    assert.deepStrictEqual([rec.status, rec.partial, rec.inTotal, (await tx(out.id)).isTransfer], ['proposed', true, 7600, false]);
    const proposal = (await listExchanges(householdId)).proposals.find(p => p.id === 't' + out.id.toString(36))!;
    assert.deepStrictEqual([proposal.kind, proposal.partial, proposal.ins.map(i => i.sender)], ['topup', true, ['MARIA TKACHENKO', 'MARIA TKACHENKO']]);
    assert.strictEqual(await hasOpenTopUp(householdId, o.userId), false, 'nothing is confirmed yet');

    assert.strictEqual((await answerProposal(householdId, 't' + out.id.toString(36), true)).ok, true);
    assert.deepStrictEqual(await state(out.id), [await transferCat(), true, null]);
    assert.deepStrictEqual([await feesOf(o.userId), await hasOpenTopUp(householdId, o.userId), await hasOpenTopUp(householdId, o.other)], [[], true, false]);

    await o.credit(10700, 3);
    await detect();
    rec = (await recordOf(out.id))!;
    assert.deepStrictEqual([rec.inTotal, await feesOf(o.userId)], [18300, []], '91%: the rest may still come');
    await o.credit(900, 2);
    await detect();
    await detect();
    rec = (await recordOf(out.id))!;
    assert.deepStrictEqual([rec.inIds.length, rec.inTotal, await feesOf(o.userId), await hasOpenTopUp(householdId, o.userId)], [4, 19200, [800], false]);
    await o.credit(400, 1); // the same fee row follows
    await detect();
    assert.deepStrictEqual(await feesOf(o.userId), [400]);
    assert.strictEqual((await undoExchange(householdId, 't' + out.id.toString(36))).ok, true);
    assert.deepStrictEqual([await state(out.id), await feesOf(o.userId)], [[o.spend, false, 'mcc'], []]);
  }],
  ['top-up: «Ні» leaves an expense and is not asked again', async () => {
    const o = await owner('Andrii Melnyk');
    const out = await o.debit(450, 2, { monoMerchant: 'Payment', details: 'Payment' }); // no card text: asked
    await o.credit(430, 1);
    await detect();
    assert.strictEqual((await recordOf(out.id))?.status, 'proposed');
    await prisma.user.update({ where: { id: o.userId }, data: { telegramId: String(o.userId) } });
    assert.strictEqual(await answerFromTelegram(o.userId, `ex:n:${householdId}:t${out.id.toString(36)}`), 'Записано як витрату.');
    await detect();
    assert.deepStrictEqual([await state(out.id), (await recordOf(out.id))?.status, await feesOf(o.userId)], [[o.spend, false, 'mcc'], 'rejected', []]);
    await prisma.user.update({ where: { id: o.userId }, data: { telegramId: null } });
  }],
  ['top-up: hand-edited rows are never changed', async () => {
    const o = await owner('Iryna Kravets');
    const manualOut = await o.debit(520, 2, { categorySource: 'manual' });
    const inId = await o.credit(500, 1);
    await prisma.transaction.update({ where: { id: inId }, data: { categorySource: 'manual' } });
    const stored = await tx(inId);
    await detect();
    assert.deepStrictEqual([await tx(inId), await recordOf(manualOut.id), (await tx(manualOut.id)).isTransfer], [stored, null, false]);

    // edited after the fact: the fee the person touched or removed stays as they left it
    const p = await owner('Nina Hrytsenko');
    const out = await p.debit(730, 2);
    await p.credit(700, 1);
    await detect();
    const [fee] = (await fees()).filter(f => f.userId === p.userId);
    await prisma.transaction.delete({ where: { id: fee.id } });
    await p.credit(10, 1);
    await detect();
    assert.deepStrictEqual([await feesOf(p.userId), (await recordOf(out.id))?.inTotal], [[], 710], 'a deleted fee is not re-created');

    const q = await owner('Oleh Marchenko');
    const out2 = await q.debit(840, 2);
    await q.credit(800, 1);
    await detect();
    await prisma.transaction.update({ where: { id: out2.id }, data: { categoryId: q.spend, categorySource: 'manual', isTransfer: false } });
    const edited = await tx(out2.id);
    await detect();
    assert.deepStrictEqual([await tx(out2.id), await feesOf(q.userId), (await recordOf(out2.id))?.status], [edited, [], 'undone']);
  }],
  ["top-up: a stranger's MONO* credit stays income", async () => {
    const o = await owner('Taras Boiko');
    const out = await o.debit(960, 2);
    const inId = await o.credit(930, 1, 'Someone Else');
    await detect();
    assert.deepStrictEqual([(await tx(inId)).isTransfer, (await tx(out.id)).isTransfer, await recordOf(out.id)], [false, false, null]);
  }],
  ['top-up: a credit removed by a sync undo gives the debit back, and a re-sync pairs it again', async () => {
    const o = await owner('Sofia Lysenko');
    const out = await o.debit(1070, 2), inId = await o.credit(1040, 1);
    await detect();
    await prisma.transaction.delete({ where: { id: inId } });
    await detect();
    assert.deepStrictEqual([await state(out.id), await recordOf(out.id), await feesOf(o.userId)], [[o.spend, false, 'mcc'], null, []]);
    await o.credit(1040, 1);
    await detect();
    assert.deepStrictEqual([(await tx(out.id)).isTransfer, (await recordOf(out.id))?.status, await feesOf(o.userId)], [true, 'confirmed', [30]]);
  }],
  ['balance check counts the currency accounts of a connected card', async () => {
    const hid = (await prisma.household.create({ data: { name: `${run}-drift`, currency: 'NOK' } })).id;
    const fx = ['fxRate:978:578', 'fxRate:980:578'];
    const uid = (await prisma.user.create({ data: { householdId: hid, name: 'Drift', monoTokenEnc: 'unused', monoAccountId: 'card', monoClientId: run } })).id;
    const drift = async () => {
      await prisma.appSetting.deleteMany({ where: { key: `balanceDrift:${hid}` } });
      await runBalanceDriftIfDue(hid);
      const r = await prisma.appSetting.findUnique({ where: { key: `balanceDrift:${hid}` } });
      return r ? JSON.parse(r.value).state.baseline as number : null;
    };
    try {
      for (const [key, rate] of [[fx[0], 11.5], [fx[1], 0.25]] as const) {
        const value = JSON.stringify({ rate, fetchedAt: Date.now() });
        await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
      }
      const account = (id: string, currencyCode: number, balance: number, type = 'black') => ({ id, currencyCode, balance, type });
      await refreshMonoBalance(uid, { clientId: run, name: 'Drift', accounts: [account('card', 980, 40000), account('eur', 978, 10000), account('uah2', 980, 99900), account('fop', 978, 99900, 'fop')] });
      assert.strictEqual(await drift(), 400 * 0.25 + 100 * 11.5);
      await prisma.appSetting.deleteMany({ where: { key: `monoClientInfo:${uid}` } });
      assert.strictEqual(await drift(), null, 'no cache, no check');
    } finally {
      await prisma.appSetting.deleteMany({ where: { key: { in: [...fx, `monoClientInfo:${uid}`, `balanceDrift:${hid}`] } } });
      await prisma.user.deleteMany({ where: { householdId: hid } });
      await prisma.household.delete({ where: { id: hid } });
    }
  }],
);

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
  await prisma.appSetting.deleteMany({ where: { key: { startsWith: `exchange:${householdId}:` } } });
  await prisma.notificationLog.deleteMany({ where: { householdId } });
  await prisma.user.deleteMany({ where: { householdId } });
  await prisma.category.deleteMany({ where: { householdId } });
  await prisma.household.delete({ where: { id: householdId } });
  await prisma.$disconnect();
}
if (failed) process.exit(1);
console.log('ingest: all scenarios passed');
