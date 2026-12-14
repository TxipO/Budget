import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { NOT_MANUAL, hasIntermediaryKeyword } from '@/lib/transferDetect';
import { roundMoney } from '@/lib/validate';
import { formatMoney } from '@/lib/currencies';
import { notifyHousehold } from '@/lib/telegramBot';
import { plural } from '@/lib/utils';
import { bestOutSubset, dayOf, dayToIso, findExchangeMatches, offsetAmount, splitShares, EXCHANGE_TOLERANCE, type ExRow } from '@/lib/exchangeMatch';

// "Обмін": NOK leaves SpareBank (own savings account / an intermediary) and UAH comes back on Monobank as many
// P2P credits. Those credits are ALSO a user's normal real income, so nothing here is decided silently: the
// matcher (exchangeMatch.ts) proposes, a person answers (app card or Telegram button), or announces it ahead
// of time with «Чекаю переказ» (an 'expecting' record the cron fills as the credits arrive).
//
// Storage: one AppSetting JSON row per record, key `exchange:<householdId>:<id>`, no schema change. Every state
// change is a compare-and-swap on the row's value (commit), so two people pressing Yes at once, or the cron
// racing the webhook, can never apply a record twice.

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
}

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 14;
const GRACE_DAYS = 4; // OUT rows book later than the credits; an expectation keeps looking this long past `until`
const CLOSE_RATIO = 0.88;
const TRANSFER_CATEGORY = { name: 'Перекази', type: 'transfer' } as const; // same row monoIngest files transfers under
const OFFSET_DETAILS = 'Обмін: гроші повернулись на Monobank';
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
  const open = records.filter(s => s.rec.status === 'proposed');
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
    let records = await loadRecords(hid);
    for (const s of records.filter(s => s.rec.status === 'expecting')) await processExpectation(hid, ccy, s, records);
    records = await loadRecords(hid);
    for (const s of records.filter(s => s.rec.status === 'proposed')) {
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
    select: { id: true, date: true, amount: true, monoMerchant: true, monoAmountOriginal: true, monoCurrency: true },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
  }) : [];
  return {
    proposals: proposed.map(s => ({
      id: s.id, inTotal: s.rec.inTotal, outTotal: s.rec.outTotal, origTotal: s.rec.origTotal, origCcy: s.rec.origCcy, day: s.rec.day,
      ins: rows.filter(r => s.rec.inIds.includes(r.id)).map(r => ({
        id: r.id, date: r.date.toISOString().slice(0, 10), sender: (r.monoMerchant ?? '').replace(/^Від:\s*/, ''),
        amount: r.amount, original: r.monoAmountOriginal, currency: r.monoCurrency,
      })),
    })),
    expectations: records.filter(s => s.rec.status === 'expecting').map(s => ({ id: s.id, amount: s.rec.amount!, from: s.rec.from!, until: s.rec.until!, received: s.rec.inTotal })),
  };
}

// Telegram button press. null = not ours / not allowed (ignored); otherwise the line to show as the outcome.
export async function answerFromTelegram(telegramId: number, data: string): Promise<string | null> {
  const m = /^ex:([yn]):(\d{1,10}):([a-z0-9]{1,12})$/.exec(data);
  if (!m) return null;
  const user = await prisma.user.findUnique({ where: { telegramId: String(telegramId) }, select: { householdId: true } });
  if (!user?.householdId || user.householdId !== Number(m[2])) return null;
  const hid = user.householdId, yes = m[1] === 'y';
  const r = await answerProposal(hid, m[3], yes);
  if (r.ok) return yes ? 'Записано як переказ. Скасувати можна в застосунку.' : 'Записано як дохід.';
  if (r.reason === 'answered' && r.rec) return r.rec.status === 'rejected' ? 'Вже записано як дохід.' : r.rec.status === 'confirmed' ? 'Вже записано як переказ.' : 'Це вже скасовано.';
  return 'Це вже неактуально: рядки змінились.';
}
