import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { NOT_MANUAL, feeCategoryId, hasIntermediaryKeyword, memberBankNames, topUpOwner } from '@/lib/transferDetect';
import { roundMoney } from '@/lib/validate';
import { formatMoney } from '@/lib/currencies';
import { notifyHousehold } from '@/lib/telegramBot';
import { plural } from '@/lib/utils';
import { bestOutSubset, dayOf, dayToIso, findExchangeMatches, findTopUpMatches, offsetAmount, splitShares, EXCHANGE_TOLERANCE, type ExRow } from '@/lib/exchangeMatch';

// "Обмін": NOK leaves SpareBank (own savings account / an intermediary) and UAH comes back on Monobank as many
// P2P credits. Those credits are ALSO a user's normal real income, so nothing here is decided silently: the
// matcher (exchangeMatch.ts) proposes, a person answers (app card or Telegram button), or announces it ahead
// of time with «Чекаю переказ» (an 'expecting' record the cron fills as the credits arrive).
//
// Storage: one AppSetting JSON row per record, key `exchange:<householdId>:<id>`, no schema change. Every state
// change is a compare-and-swap on the row's value (commit), so two people pressing Yes at once, or the cron
// racing the webhook, can never apply a record twice.
//
// kind 'topup' is the reverse direction: one own card debit on Monobank, the money arrives on SpareBank as
// "MONO*<own name>". inIds = those credits (already transfers: the bank names the member), outIds = the Monobank
// row, offsetIds = the fee row. A clear match is applied at once, an unclear or partial one is asked.

export type ExStatus = 'proposed' | 'expecting' | 'confirmed' | 'rejected' | 'undone';
export interface ExPrev { id: number; categoryId: number; categorySource: string | null; isTransfer: boolean }
export interface ExRecord {
  status: ExStatus;
  inIds: number[]; outIds: number[]; offsetIds: number[];
  prev: ExPrev[]; // only rows whose state we changed; undo puts these back
  inTotal: number; outTotal: number; // household currency
  origTotal: number | null; origCcy: string | null; // what the credits were in (null: mixed currencies)
  day: string; // first IN day, YYYY-MM-DD
  createdAt: string;
  amount?: number; from?: string; until?: string; // 'expecting' only
  kind?: 'topup'; // absent: an exchange
  partial?: boolean; // topup: clearly less arrived than left
}

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 14;
const GRACE_DAYS = 4; // OUT rows book later than the credits; an expectation keeps looking this long past `until`
const CLOSE_RATIO = 0.88;
const TRANSFER_CATEGORY = { name: 'Перекази', type: 'transfer' } as const; // same row monoIngest files transfers under
const OFFSET_DETAILS = 'Обмін: гроші повернулись на Monobank';
const TOPUP_LOOKBACK_DAYS = 35;
const TOPUP_ATTACH_DAYS = 30; // a later part of the same top-up
const TOPUP_ATTACH_RATIO = 1.02;
const TOPUP_FEE_MIN_RATIO = 0.88; // in/out; below it the gap is too big to be a fee
// shortcut: a partial top-up books the gap as a fee only from 95%, the rest may still sit in the foreign-currency
// account; read that account's statement if the remainder ever has to be tracked exactly.
const TOPUP_FEE_MIN_RATIO_PARTIAL = 0.95;
const TOPUP_FEE_DETAILS = 'Комісія переказу з Monobank';
const CARD_TRANSFER_TEXT = /переказ на картку/i;
export const EX_ID_RE = /^[a-z0-9]{1,12}$/;

const keyOf = (hid: number, id: string) => `exchange:${hid}:${id}`;
const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
const dateOf = (day: number) => new Date(day * DAY_MS);
const r2 = roundMoney;

// ---- rows ----

const rowSelect = {
  id: true, date: true, amount: true, userId: true, categoryId: true, categorySource: true, isTransfer: true,
  details: true, merchantText: true, sbCounterparty: true, monoMerchant: true, monoAmountOriginal: true, monoCurrency: true,
  category: { select: { type: true } },
} satisfies Prisma.TransactionSelect;
type Row = Prisma.TransactionGetPayload<{ select: typeof rowSelect }>;

const inWhere = (hid: number, ccy: string): Prisma.TransactionWhereInput => ({
  householdId: hid, source: 'mono', isTransfer: false, AND: [NOT_MANUAL],
  monoMcc: { in: [4829, 6012] }, monoMerchant: { startsWith: 'Від: ' }, monoCurrency: { not: ccy }, category: { type: 'income' },
});
// A savings deposit (incl. '~pair' companion rows; the pool's own withdrawal leg is savingsWithdrawal=true and is
// not counted) or an expense that looks like an intermediary. `anyState` for rows we already flipped ourselves.
const outWhere = (hid: number, anyState = false): Prisma.TransactionWhereInput => ({
  householdId: hid, source: 'sparebank', ...(anyState ? {} : { isTransfer: false }), poolCorrection: false,
  OR: [{ category: { type: 'savings' }, savingsWithdrawal: false }, { category: { type: 'expense' } }],
});
const keepOut = (r: Row) => r.category.type === 'savings' || hasIntermediaryKeyword(`${r.details} ${r.sbCounterparty ?? ''} ${r.merchantText ?? ''}`);
const toEx = (r: Row): ExRow => ({ id: r.id, day: dayOf(r.date), amount: r.amount });
const sum = (rows: { amount: number }[]) => r2(rows.reduce((t, r) => t + r.amount, 0));
const byDate = (a: Row, b: Row) => a.date.getTime() - b.date.getTime() || a.id - b.id;

async function currencyOf(hid: number): Promise<string> {
  return (await prisma.household.findUnique({ where: { id: hid }, select: { currency: true } }))?.currency ?? 'NOK';
}

// ---- records ----

type Stored = { id: string; raw: string; rec: ExRecord };

async function loadRecords(hid: number): Promise<Stored[]> {
  const prefix = `exchange:${hid}:`;
  const rows = await prisma.appSetting.findMany({ where: { key: { startsWith: prefix } } });
  return rows.flatMap(r => { try { return [{ id: r.key.slice(prefix.length), raw: r.value, rec: JSON.parse(r.value) as ExRecord }]; } catch { return []; } });
}

async function loadRecord(hid: number, id: string): Promise<Stored | null> {
  if (!EX_ID_RE.test(id)) return null;
  const r = await prisma.appSetting.findUnique({ where: { key: keyOf(hid, id) } });
  try { return r ? { id, raw: r.value, rec: JSON.parse(r.value) as ExRecord } : null; } catch { return null; }
}

const usedIds = (records: Stored[], except?: string) => new Set(records.filter(s => s.id !== except).flatMap(s => [...s.rec.inIds, ...s.rec.outIds]));

// Compare-and-swap on the record's JSON: only the caller that still sees `cur.raw` wins. `work` runs in the same
// transaction and may adjust `next` (offset ids); it is written once more at the end.
async function commit(hid: number, cur: Stored, next: ExRecord, work?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<boolean> {
  const key = keyOf(hid, cur.id);
  return prisma.$transaction(async tx => {
    const { count } = await tx.appSetting.updateMany({ where: { key, value: cur.raw }, data: { value: JSON.stringify(next) } });
    if (!count) return false;
    if (work) { await work(tx); await tx.appSetting.update({ where: { key }, data: { value: JSON.stringify(next) } }); }
    return true;
  });
}

async function transferCategoryId(hid: number): Promise<number> {
  return (await prisma.category.upsert({
    where: { householdId_name_type: { householdId: hid, name: TRANSFER_CATEGORY.name, type: TRANSFER_CATEGORY.type } },
    update: {},
    create: { householdId: hid, name: TRANSFER_CATEGORY.name, type: TRANSFER_CATEGORY.type, color: '#64748B', icon: 'wallet' },
    select: { id: true },
  })).id;
}

// ---- effects (confirm, expectation runs, undo) ----

// Brings the database in line with the rows `rec` should cover. Idempotent: rows already in rec.prev are not touched
// again, rows that left the OUT set are given back, offset rows are only rewritten when they would differ.
async function syncEffects(tx: Prisma.TransactionClient, hid: number, rec: ExRecord, ins: Row[], outs: Row[], transferCatId: number) {
  const done = new Set(rec.prev.map(p => p.id));
  const flipIn = ins.filter(r => !done.has(r.id) && !r.isTransfer);
  const flipOut = outs.filter(r => r.category.type === 'expense' && !done.has(r.id) && !r.isTransfer);
  for (const r of [...flipIn, ...flipOut]) rec.prev.push({ id: r.id, categoryId: r.categoryId, categorySource: r.categorySource, isTransfer: r.isTransfer });
  if (flipIn.length) await tx.transaction.updateMany({ where: { id: { in: flipIn.map(r => r.id) } }, data: { categoryId: transferCatId, categorySource: 'manual', isTransfer: true } });
  if (flipOut.length) await tx.transaction.updateMany({ where: { id: { in: flipOut.map(r => r.id) } }, data: { isTransfer: true } });

  const keep = new Set(outs.map(r => r.id));
  for (const id of rec.outIds.filter(i => !keep.has(i))) {
    const p = rec.prev.find(x => x.id === id);
    if (p) await tx.transaction.updateMany({ where: { id, isTransfer: true }, data: { isTransfer: p.isTransfer } });
    rec.prev = rec.prev.filter(x => x.id !== id);
  }

  rec.inIds = ins.map(r => r.id); rec.outIds = outs.map(r => r.id);
  rec.inTotal = sum(ins); rec.outTotal = sum(outs);
  const ccys = new Set(ins.map(r => r.monoCurrency));
  rec.origCcy = ccys.size === 1 ? [...ccys][0] : null;
  rec.origTotal = rec.origCcy && ins.every(r => r.monoAmountOriginal != null) ? sum(ins.map(r => ({ amount: r.monoAmountOriginal! }))) : null;
  if (ins.length) rec.day = dayToIso(Math.min(...ins.map(r => dayOf(r.date))));

  // The deposit that left the free balance is real, the incoming money is too, and the credits no longer count as
  // income: put the difference back with a pool-neutral pair in the same savings category (a correction deposit
  // plus a counted withdrawal), so the pot is unchanged and the free balance matches the real money.
  const savings = outs.filter(r => r.category.type === 'savings').sort((a, b) => b.amount - a.amount);
  const y = savings.length ? offsetAmount(rec.inTotal, sum(outs.filter(r => r.category.type === 'expense'))) : 0;
  const weights = new Map<number, number>();
  for (const r of ins) if (r.userId != null) weights.set(r.userId, (weights.get(r.userId) ?? 0) + r.amount);
  const depositUser = savings[0]?.userId ?? null;
  const date = ins.length ? new Date(Math.min(...ins.map(r => r.date.getTime()))) : new Date();
  const base = { householdId: hid, date, categoryId: savings[0]?.categoryId ?? 0, details: OFFSET_DETAILS, source: 'exchange', isTransfer: false };
  const want = y > 0 ? [
    { ...base, userId: depositUser, amount: y, savingsWithdrawal: false, poolCorrection: true },
    ...[...splitShares(y, weights)].map(([userId, amount]) => ({ ...base, userId, amount, savingsWithdrawal: true, poolCorrection: false })),
  ] : [];
  const sig = (r: { userId: number | null; amount: number; savingsWithdrawal: boolean; poolCorrection: boolean; categoryId: number; date: Date }) =>
    `${r.savingsWithdrawal}:${r.poolCorrection}:${r.userId}:${r.amount}:${r.categoryId}:${r.date.toISOString()}`;
  const have = rec.offsetIds.length ? await tx.transaction.findMany({ where: { id: { in: rec.offsetIds }, source: 'exchange' } }) : [];
  if (have.map(sig).sort().join('|') === want.map(sig).sort().join('|')) return;
  if (have.length) await tx.transaction.deleteMany({ where: { id: { in: have.map(r => r.id) }, source: 'exchange' } });
  rec.offsetIds = [];
  for (const data of want) rec.offsetIds.push((await tx.transaction.create({ data, select: { id: true } })).id);
}

export type ExResult = { ok: true; rec: ExRecord } | { ok: false; reason: 'gone' | 'answered' | 'stale'; rec?: ExRecord };

// Yes / No on an open proposal (app card or Telegram). Only rows still eligible are converted.
export async function answerProposal(hid: number, id: string, yes: boolean): Promise<ExResult> {
  const cur = await loadRecord(hid, id);
  if (!cur) return { ok: false, reason: 'gone' };
  if (cur.rec.status !== 'proposed') return { ok: false, reason: 'answered', rec: cur.rec };
  if (!yes) {
    const next: ExRecord = { ...cur.rec, status: 'rejected' };
    return (await commit(hid, cur, next)) ? { ok: true, rec: next } : { ok: false, reason: 'answered' };
  }
  if (cur.rec.kind === 'topup') return confirmTopUp(hid, cur);
  const ccy = await currencyOf(hid);
  const [ins, outs] = await Promise.all([
    prisma.transaction.findMany({ where: { ...inWhere(hid, ccy), id: { in: cur.rec.inIds } }, select: rowSelect }),
    prisma.transaction.findMany({ where: { ...outWhere(hid), id: { in: cur.rec.outIds } }, select: rowSelect }),
  ]);
  if (!ins.length) return { ok: false, reason: 'stale' };
  const next: ExRecord = { ...cur.rec, status: 'confirmed', offsetIds: [], prev: [] };
  const catId = await transferCategoryId(hid);
  const won = await commit(hid, cur, next, tx => syncEffects(tx, hid, next, ins.sort(byDate), outs.filter(keepOut).sort(byDate), catId));
  return won ? { ok: true, rec: next } : { ok: false, reason: 'answered' };
}

// Restores what confirm/expectation changed, but only on rows still in the state we left them in.
export async function undoExchange(hid: number, id: string): Promise<ExResult> {
  const cur = await loadRecord(hid, id);
  if (!cur) return { ok: false, reason: 'gone' };
  if (cur.rec.status !== 'confirmed') return { ok: false, reason: 'answered', rec: cur.rec };
  const next: ExRecord = { ...cur.rec, status: 'undone', offsetIds: [] };
  const won = await commit(hid, cur, next, async tx => {
    if (cur.rec.kind === 'topup') return revertTopUp(tx, cur.rec);
    for (const p of cur.rec.prev) {
      const isIn = cur.rec.inIds.includes(p.id);
      await tx.transaction.updateMany({
        where: { id: p.id, isTransfer: true, ...(isIn ? { categorySource: 'manual', category: { type: 'transfer' } } : {}) },
        data: isIn ? { categoryId: p.categoryId, categorySource: p.categorySource, isTransfer: p.isTransfer } : { isTransfer: p.isTransfer },
      });
    }
    await tx.transaction.deleteMany({ where: { id: { in: cur.rec.offsetIds }, source: 'exchange' } });
  });
  return won ? { ok: true, rec: next } : { ok: false, reason: 'answered' };
}

// ---- own top-ups (kind 'topup') ----

const topUpInWhere = (hid: number): Prisma.TransactionWhereInput => ({
  householdId: hid, source: 'sparebank', merchantText: { startsWith: 'MONO*', mode: 'insensitive' },
});
// An expense from the Monobank card that may in truth be the own money leaving for SpareBank.
const topUpOutWhere = (hid: number): Prisma.TransactionWhereInput => ({
  householdId: hid, source: 'mono', monoMcc: { in: [4829, 6012] }, isTransfer: false, AND: [NOT_MANUAL], category: { type: 'expense' },
});
const isLive = (s: Stored) => s.rec.status === 'proposed' || s.rec.status === 'confirmed';
const inDayOf = (rows: Row[], fallback: string) => rows.length ? dayToIso(Math.min(...rows.map(r => dayOf(r.date)))) : fallback;

async function flipOut(tx: Prisma.TransactionClient, rec: ExRecord, out: Row, transferCatId: number) {
  rec.prev = [{ id: out.id, categoryId: out.categoryId, categorySource: out.categorySource, isTransfer: out.isTransfer }];
  await tx.transaction.updateMany({ where: { id: out.id, isTransfer: false, AND: [NOT_MANUAL] }, data: { categoryId: transferCatId, categorySource: null, isTransfer: true } });
}

// Keeps the one fee row (left minus arrived) in step with the record. Once the person deleted or edited it, it is
// theirs: its id stays in offsetIds and nothing is written again.
async function syncFee(tx: Prisma.TransactionClient, hid: number, rec: ExRecord, out: Row, feeCatId: number | null) {
  const fee = r2(out.amount - rec.inTotal);
  const min = rec.partial ? TOPUP_FEE_MIN_RATIO_PARTIAL : TOPUP_FEE_MIN_RATIO;
  const want = rec.status === 'confirmed' && fee > 0 && rec.inTotal / out.amount >= min ? fee : 0;
  const [id] = rec.offsetIds;
  if (id !== undefined) {
    const where = { id, source: 'fee', categorySource: 'fee' };
    if (want) await tx.transaction.updateMany({ where, data: { amount: want } });
    else if ((await tx.transaction.deleteMany({ where })).count) rec.offsetIds = [];
  } else if (want && feeCatId !== null) {
    rec.offsetIds = [(await tx.transaction.create({
      data: { householdId: hid, userId: out.userId, date: out.date, amount: want, categoryId: feeCatId, categorySource: 'fee', source: 'fee', details: TOPUP_FEE_DETAILS },
      select: { id: true },
    })).id];
  }
}

// Gives the Monobank row back and drops the fee, each only while still as we left it. The credits stay transfers.
async function revertTopUp(tx: Prisma.TransactionClient, rec: ExRecord) {
  for (const p of rec.prev) {
    await tx.transaction.updateMany({ where: { id: p.id, isTransfer: true, AND: [NOT_MANUAL] }, data: { categoryId: p.categoryId, categorySource: p.categorySource, isTransfer: p.isTransfer } });
  }
  await tx.transaction.deleteMany({ where: { id: { in: rec.offsetIds }, source: 'fee', categorySource: 'fee' } });
}

// Not a person's «no», so the record goes altogether and the pair can be found again (e.g. the credit was removed
// by a sync undo and arrives once more with the next sync).
async function dropTopUp(hid: number, s: Stored) {
  await prisma.$transaction(async tx => {
    const { count } = await tx.appSetting.deleteMany({ where: { key: keyOf(hid, s.id), value: s.raw } });
    if (count) await revertTopUp(tx, s.rec);
  });
}

async function saveCredits(hid: number, s: Stored, ins: Row[], out: Row) {
  const next: ExRecord = { ...s.rec, inIds: ins.map(r => r.id), inTotal: sum(ins), day: inDayOf(ins, s.rec.day), offsetIds: [...s.rec.offsetIds] };
  const feeCatId = await feeCategoryId(hid);
  await commit(hid, s, next, tx => syncFee(tx, hid, next, out, feeCatId));
}

const topUpText = (rec: ExRecord, ccy: string) => `${formatMoney(rec.outTotal, ccy)} з Monobank → ${formatMoney(rec.inTotal, ccy)} на SpareBank`;

async function detectTopUps(hid: number, ccy: string) {
  const names = await memberBankNames(hid);
  const since = dateOf(dayOf(new Date()) - TOPUP_LOOKBACK_DAYS);

  // The bank names a household member as the sender, so these are transfers without asking anyone.
  const credits = (await prisma.transaction.findMany({ where: { ...topUpInWhere(hid), date: { gte: since } }, select: rowSelect, orderBy: [{ date: 'asc' }, { id: 'asc' }] }))
    .flatMap(r => { const owner = topUpOwner(r.merchantText, names); return owner === null ? [] : [{ ...r, owner }]; });
  const flip = credits.filter(r => r.category.type === 'income' && !r.isTransfer && r.categorySource !== 'manual');
  if (flip.length) {
    await prisma.transaction.updateMany({ where: { id: { in: flip.map(r => r.id) }, isTransfer: false, AND: [NOT_MANUAL] }, data: { categoryId: await transferCategoryId(hid), categorySource: null, isTransfer: true } });
    for (const r of flip) r.isTransfer = true;
  }

  const topUps = async () => (await loadRecords(hid)).filter(s => s.rec.kind === 'topup');
  const outRow = (id: number) => prisma.transaction.findFirst({ where: { id, householdId: hid }, select: rowSelect });
  const inRows = (ids: number[]) => prisma.transaction.findMany({ where: { id: { in: ids }, householdId: hid, isTransfer: true }, select: rowSelect });

  // Open records against what the rows look like now.
  for (const s of (await topUps()).filter(isLive)) {
    const out = await outRow(s.rec.outIds[0]);
    const ins = await inRows(s.rec.inIds);
    const confirmed = s.rec.status === 'confirmed';
    // An edited comment also marks the row 'manual': a confirmed debit is lost only once it is no transfer any more.
    const outLost = !out || (confirmed ? !out.isTransfer : out.categorySource === 'manual' || out.isTransfer || out.category.type !== 'expense');
    if (!confirmed && (outLost || !ins.length)) await dropTopUp(hid, s);
    else if (outLost) await commit(hid, s, { ...s.rec, status: 'undone', offsetIds: [] }, tx => revertTopUp(tx, s.rec));
    else if (!ins.length && !s.rec.partial) await dropTopUp(hid, s);
    else if (ins.length !== s.rec.inIds.length) await saveCredits(hid, s, ins, out!);
  }

  // New Monobank debits. A debit that ever had a record (any status) is not looked at again.
  let records = await topUps();
  const asked = new Set(records.flatMap(s => s.rec.outIds));
  const used = new Set(records.filter(isLive).flatMap(s => s.rec.inIds));
  const outs = (await prisma.transaction.findMany({ where: { ...topUpOutWhere(hid), date: { gte: since } }, select: rowSelect }))
    .filter(r => r.userId != null && !asked.has(r.id));
  const matches = findTopUpMatches(
    outs.map(r => ({ ...toEx(r), owner: r.userId!, cardText: CARD_TRANSFER_TEXT.test(r.monoMerchant ?? '') })),
    credits.filter(r => r.isTransfer && !used.has(r.id)).map(r => ({ ...toEx(r), owner: r.owner })),
  );
  for (const m of matches) {
    const id = 't' + m.outId.toString(36);
    const out = outs.find(r => r.id === m.outId)!;
    const rec: ExRecord = {
      kind: 'topup', status: m.sure ? 'confirmed' : 'proposed', partial: m.partial, inIds: m.inIds, outIds: [m.outId], offsetIds: [], prev: [],
      inTotal: m.inTotal, outTotal: m.outTotal, origTotal: null, origCcy: null, day: dayToIso(m.day), createdAt: new Date().toISOString(),
    };
    const transferCatId = await transferCategoryId(hid), feeCatId = await feeCategoryId(hid); // before the transaction, as above
    try {
      // The record and its effects together; the unique key makes a concurrent run lose here.
      await prisma.$transaction(async tx => {
        const key = keyOf(hid, id);
        await tx.appSetting.create({ data: { key, value: JSON.stringify(rec) } });
        if (!m.sure) return;
        await flipOut(tx, rec, out, transferCatId);
        await syncFee(tx, hid, rec, out, feeCatId);
        await tx.appSetting.update({ where: { key }, data: { value: JSON.stringify(rec) } });
      });
    } catch (e: any) {
      if (e?.code === 'P2002') continue;
      throw e;
    }
    if (m.sure) {
      await notifyHousehold(hid, `Записано як переказ собі: ${topUpText(rec, ccy)}.`, [[{ text: 'Це не переказ', callback_data: `ex:u:${hid}:${id}` }]]);
    } else {
      const n = rec.inIds.length;
      await notifyHousehold(hid, `Схоже на переказ собі: ${topUpText(rec, ccy)} (${n} ${plural(n, 'надходження', 'надходження', 'надходжень')}, ${dm(rec.day)}). Це переказ, а не витрата?`, [[
        { text: 'Так', callback_data: `ex:y:${hid}:${id}` },
        { text: 'Ні', callback_data: `ex:n:${hid}:${id}` },
      ]]);
    }
  }

  // Later parts join an open record, after new matches so that an exact new pair wins.
  records = await topUps();
  const taken = new Set(records.filter(isLive).flatMap(s => s.rec.inIds));
  for (const s of records.filter(isLive).sort((a, b) => a.rec.day.localeCompare(b.rec.day) || a.id.localeCompare(b.id))) {
    const out = await outRow(s.rec.outIds[0]);
    if (!out) continue;
    const day = dayOf(out.date);
    let total = s.rec.inTotal;
    const extra = credits.filter(r => {
      if (!r.isTransfer || taken.has(r.id) || r.owner !== out.userId || dayOf(r.date) < day - 1 || dayOf(r.date) > day + TOPUP_ATTACH_DAYS) return false;
      if (total + r.amount > out.amount * TOPUP_ATTACH_RATIO) return false;
      total = r2(total + r.amount);
      return true;
    });
    if (!extra.length) continue;
    for (const r of extra) taken.add(r.id);
    await saveCredits(hid, s, [...await inRows(s.rec.inIds), ...extra], out);
  }
}

// Is more of a confirmed top-up of this member still expected on SpareBank? The Monobank debit is already a
// transfer then, so a pending credit for it must not be counted on top.
export async function hasOpenTopUp(hid: number, ownerUserId: number): Promise<boolean> {
  const oldest = dayToIso(dayOf(new Date()) - TOPUP_ATTACH_DAYS);
  const open = (await loadRecords(hid)).filter(s => s.rec.kind === 'topup' && s.rec.status === 'confirmed' && s.rec.partial
    && s.rec.day >= oldest && s.rec.inTotal < s.rec.outTotal * TOPUP_FEE_MIN_RATIO_PARTIAL);
  return open.length > 0 && (await prisma.transaction.count({ where: { id: { in: open.flatMap(s => s.rec.outIds) }, userId: ownerUserId } })) > 0;
}

// Yes on an open top-up question: the same rows must still be eligible.
async function confirmTopUp(hid: number, cur: Stored): Promise<ExResult> {
  const out = await prisma.transaction.findFirst({ where: { ...topUpOutWhere(hid), id: cur.rec.outIds[0] }, select: rowSelect });
  const ins = await prisma.transaction.findMany({ where: { ...topUpInWhere(hid), id: { in: cur.rec.inIds }, isTransfer: true }, select: rowSelect });
  if (!out || !ins.length) return { ok: false, reason: 'stale' };
  const next: ExRecord = { ...cur.rec, status: 'confirmed', offsetIds: [], prev: [], inIds: ins.map(r => r.id), inTotal: sum(ins) };
  const transferCatId = await transferCategoryId(hid), feeCatId = await feeCategoryId(hid);
  const won = await commit(hid, cur, next, async tx => {
    await flipOut(tx, next, out, transferCatId);
    await syncFee(tx, hid, next, out, feeCatId);
  });
  return won ? { ok: true, rec: next } : { ok: false, reason: 'answered' };
}

// ---- «Чекаю переказ» ----

export async function createExpectation(hid: number, amount: number, untilIso: string): Promise<string> {
  const id = 'e' + Math.random().toString(36).slice(2, 8);
  const today = dayToIso(dayOf(new Date()));
  const rec: ExRecord = { status: 'expecting', inIds: [], outIds: [], offsetIds: [], prev: [], inTotal: 0, outTotal: 0, origTotal: null, origCcy: null, day: today, createdAt: new Date().toISOString(), amount, from: today, until: untilIso };
  await prisma.appSetting.create({ data: { key: keyOf(hid, id), value: JSON.stringify(rec) } });
  return id;
}

// Stops an expectation; rows it already converted stay converted (and stay undoable).
export async function cancelExpectation(hid: number, id: string): Promise<boolean> {
  const cur = await loadRecord(hid, id);
  if (!cur || cur.rec.status !== 'expecting') return false;
  return commit(hid, cur, { ...cur.rec, status: cur.rec.inIds.length ? 'confirmed' : 'rejected' });
}

async function processExpectation(hid: number, ccy: string, cur: Stored, records: Stored[]) {
  const rec = cur.rec, amount = rec.amount!;
  const today = dayOf(new Date()), fromDay = dayOf(new Date(rec.from!)), untilDay = dayOf(new Date(rec.until!));
  const others = usedIds(records, cur.id);
  const own = rec.inIds.length ? await prisma.transaction.findMany({ where: { id: { in: rec.inIds } }, select: rowSelect }) : [];
  let acc = sum(own);
  const fresh = (await prisma.transaction.findMany({
    where: { ...inWhere(hid, ccy), date: { gte: dateOf(fromDay), lte: dateOf(untilDay) } }, select: rowSelect,
  })).filter(r => !others.has(r.id)).sort(byDate);
  const ins = [...own];
  for (const r of fresh) if (acc + r.amount <= amount * (1 + EXCHANGE_TOLERANCE)) { ins.push(r); acc = r2(acc + r.amount); }

  // OUT rows may book later than the credits: re-pick every run from fresh rows plus the ones already linked.
  let outs: Row[] = [];
  if (ins.length) {
    const pool = new Map<number, Row>();
    const rows = await prisma.transaction.findMany({
      where: { OR: [
        { ...outWhere(hid), date: { gte: dateOf(fromDay - 3), lte: dateOf(untilDay + GRACE_DAYS) } },
        ...(rec.outIds.length ? [{ ...outWhere(hid, true), id: { in: rec.outIds } }] : []),
      ] },
      select: rowSelect,
    });
    for (const r of rows.filter(keepOut)) if (!others.has(r.id)) pool.set(r.id, r);
    const pick = bestOutSubset([...pool.values()].map(toEx), amount);
    outs = pick ? pick.rows.map(p => pool.get(p.id)!).sort(byDate) : [];
  }

  const closed = (acc >= amount * CLOSE_RATIO && outs.length > 0) || today > untilDay + GRACE_DAYS;
  const same = (a: number[], b: number[]) => a.length === b.length && a.every(x => b.includes(x));
  if (!closed && same(ins.map(r => r.id), rec.inIds) && same(outs.map(r => r.id), rec.outIds)) return;
  const next: ExRecord = { ...rec, status: closed ? 'confirmed' : 'expecting', prev: [...rec.prev], offsetIds: [...rec.offsetIds] };
  const catId = await transferCategoryId(hid); // before the transaction: it must not wait on a second connection inside it
  await commit(hid, cur, next, tx => syncEffects(tx, hid, next, ins, outs, catId));
}

// ---- proposals ----

const origText = (rec: ExRecord, ccy: string) =>
  rec.origCcy && rec.origTotal != null
    ? `${Math.round(rec.origTotal).toLocaleString('uk-UA')} ${rec.origCcy === 'UAH' ? 'грн' : rec.origCcy}`
    : formatMoney(rec.inTotal, ccy);

const questionText = (rec: ExRecord, ccy: string) =>
  `Схоже на обмін: ${formatMoney(rec.outTotal, ccy)} → ${origText(rec, ccy)} (${rec.inIds.length} ${plural(rec.inIds.length, 'надходження', 'надходження', 'надходжень')}, ${dm(rec.day)}). Це переказ, а не дохід?`;

// A proposal made from the first credits of a transfer is re-matched while it is still open (the rest arrives
// later): the matcher also sees an open proposal's own rows, and a match that shares an IN row with it replaces its
// rows in place (same id, no second question). Nothing matching any more: the proposal stays as it is.
async function proposeNew(hid: number, ccy: string, records: Stored[]) {
  const open = records.filter(s => s.rec.status === 'proposed' && s.rec.kind !== 'topup');
  const used = usedIds(records.filter(s => s.rec.status !== 'proposed'));
  const handled = new Set<string>();
  const since = dateOf(dayOf(new Date()) - LOOKBACK_DAYS);
  const [ins, outs] = await Promise.all([
    prisma.transaction.findMany({ where: { ...inWhere(hid, ccy), date: { gte: since } }, select: rowSelect }),
    prisma.transaction.findMany({ where: { ...outWhere(hid), date: { gte: dateOf(dayOf(since) - 1) } }, select: rowSelect }),
  ]);
  const freeIns = ins.filter(r => !used.has(r.id)), freeOuts = outs.filter(r => !used.has(r.id) && keepOut(r));
  for (const m of findExchangeMatches(freeIns.map(toEx), freeOuts.map(toEx))) {
    const mi = freeIns.filter(r => m.inIds.includes(r.id));
    const ccys = new Set(mi.map(r => r.monoCurrency));
    const hit = open.find(s => !handled.has(s.id) && s.rec.inIds.some(i => m.inIds.includes(i)));
    if (!hit && open.some(s => s.rec.inIds.some(i => m.inIds.includes(i)) || s.rec.outIds.some(o => m.outIds.includes(o)))) continue; // overlaps an open question
    const rec: ExRecord = {
      status: 'proposed', inIds: m.inIds, outIds: m.outIds, offsetIds: [], prev: [],
      inTotal: m.inTotal, outTotal: m.outTotal,
      origCcy: ccys.size === 1 ? [...ccys][0] : null,
      origTotal: ccys.size === 1 && mi.every(r => r.monoAmountOriginal != null) ? sum(mi.map(r => ({ amount: r.monoAmountOriginal! }))) : null,
      day: dayToIso(m.day), createdAt: new Date().toISOString(),
    };
    if (hit) {
      handled.add(hit.id);
      const same = (a: number[], b: number[]) => a.length === b.length && a.every(x => b.includes(x));
      if (!same(hit.rec.inIds, rec.inIds) || !same(hit.rec.outIds, rec.outIds)) await commit(hid, hit, { ...hit.rec, ...rec, createdAt: hit.rec.createdAt });
      continue;
    }
    // The id comes from the lowest IN row, so two concurrent runs find the same key and only one create wins:
    // the question is asked exactly once.
    const id = 'p' + Math.min(...m.inIds).toString(36);
    try {
      await prisma.appSetting.create({ data: { key: keyOf(hid, id), value: JSON.stringify(rec) } });
    } catch (e: any) {
      if (e?.code === 'P2002') continue;
      throw e;
    }
    await notifyHousehold(hid, questionText(rec, ccy), [[
      { text: 'Так', callback_data: `ex:y:${hid}:${id}` },
      { text: 'Ні', callback_data: `ex:n:${hid}:${id}` },
    ]]);
  }
}

// Never throws (every caller is a sync path that must not fail because of this). Expectations first (they claim
// rows), then open proposals are re-checked, then new ones are looked for.
export async function runExchangeDetection(hid: number): Promise<void> {
  try {
    const ccy = await currencyOf(hid);
    await detectTopUps(hid, ccy).catch(e => console.error('[exchange] top-up detection failed for household', hid, e));
    let records = await loadRecords(hid);
    for (const s of records.filter(s => s.rec.status === 'expecting')) await processExpectation(hid, ccy, s, records);
    records = await loadRecords(hid);
    for (const s of records.filter(s => s.rec.status === 'proposed' && s.rec.kind !== 'topup')) {
      const [ins, outs] = await Promise.all([
        prisma.transaction.count({ where: { ...inWhere(hid, ccy), id: { in: s.rec.inIds } } }),
        prisma.transaction.findMany({ where: { ...outWhere(hid), id: { in: s.rec.outIds } }, select: rowSelect }),
      ]);
      if (ins !== s.rec.inIds.length || outs.filter(keepOut).length !== s.rec.outIds.length) {
        await prisma.appSetting.deleteMany({ where: { key: keyOf(hid, s.id), value: s.raw } }); // rows changed meanwhile: drop quietly
        records = records.filter(x => x.id !== s.id);
      }
    }
    await proposeNew(hid, ccy, records);
  } catch (e) {
    console.error('[exchange] detection failed for household', hid, e);
  }
}

// ---- reading, for the API and Telegram ----

export async function listExchanges(hid: number) {
  const records = (await loadRecords(hid)).sort((a, b) => b.rec.createdAt.localeCompare(a.rec.createdAt));
  const proposed = records.filter(s => s.rec.status === 'proposed');
  const rows = proposed.length ? await prisma.transaction.findMany({
    where: { householdId: hid, id: { in: proposed.flatMap(s => s.rec.inIds) } },
    select: { id: true, date: true, amount: true, merchantText: true, monoMerchant: true, monoAmountOriginal: true, monoCurrency: true },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
  }) : [];
  return {
    proposals: proposed.map(s => ({
      id: s.id, kind: s.rec.kind, partial: s.rec.partial, inTotal: s.rec.inTotal, outTotal: s.rec.outTotal, origTotal: s.rec.origTotal, origCcy: s.rec.origCcy, day: s.rec.day,
      ins: rows.filter(r => s.rec.inIds.includes(r.id)).map(r => ({
        id: r.id, date: r.date.toISOString().slice(0, 10),
        sender: s.rec.kind === 'topup' ? (r.merchantText ?? '').replace(/^MONO\*\s*/i, '') : (r.monoMerchant ?? '').replace(/^Від:\s*/, ''),
        amount: r.amount, original: r.monoAmountOriginal, currency: r.monoCurrency,
      })),
    })),
    expectations: records.filter(s => s.rec.status === 'expecting').map(s => ({ id: s.id, amount: s.rec.amount!, from: s.rec.from!, until: s.rec.until!, received: s.rec.inTotal })),
  };
}

// Telegram button press. null = not ours / not allowed (ignored); otherwise the line to show as the outcome.
export async function answerFromTelegram(telegramId: number, data: string): Promise<string | null> {
  const m = /^ex:([ynu]):(\d{1,10}):([a-z0-9]{1,12})$/.exec(data);
  if (!m) return null;
  const user = await prisma.user.findUnique({ where: { telegramId: String(telegramId) }, select: { householdId: true } });
  if (!user?.householdId || user.householdId !== Number(m[2])) return null;
  const hid = user.householdId, yes = m[1] === 'y';
  // 'u' = «Це не переказ» on a top-up that was recorded without asking.
  const r = m[1] === 'u' ? await undoExchange(hid, m[3]) : await answerProposal(hid, m[3], yes);
  const not = r.rec?.kind === 'topup' ? 'витрату' : 'дохід';
  if (r.ok) return yes ? 'Записано як переказ. Скасувати можна в застосунку.' : `Записано як ${not}.`;
  if (r.reason === 'answered' && r.rec) return r.rec.status === 'rejected' ? `Вже записано як ${not}.` : r.rec.status === 'confirmed' ? 'Вже записано як переказ.' : 'Це вже скасовано.';
  return 'Це вже неактуально: рядки змінились.';
}
