// Pure matching for an "exchange": the household sends NOK out of SpareBank (to its own savings
// account or an intermediary) and the UAH comes back on Monobank in many P2P pieces from strangers.
// No prisma here; lib/exchange.ts feeds it rows and applies what it finds. The matcher only PROPOSES:
// the same P2P credits are also genuine income, so a person always answers.

export const EXCHANGE_TOLERANCE = 0.12; // same band as transferDetect's cross-bank match: an FX spread plus fees
export const EXCHANGE_MIN_TOTAL = 1000; // in the household currency; below this a coincidence is too likely

// day = UTC day number (dayOf), so "±1 day" is plain arithmetic
export interface ExRow { id: number; day: number; amount: number }
export interface ExMatch { inIds: number[]; outIds: number[]; inTotal: number; outTotal: number; day: number; diff: number }

const DAY_MS = 86_400_000;
export const dayOf = (d: Date) => Math.floor(d.getTime() / DAY_MS);
export const dayToIso = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const r2 = (n: number) => Math.round(n * 100) / 100;
const sum = (rows: { amount: number }[]) => r2(rows.reduce((t, r) => t + r.amount, 0));

type Subset = { rows: ExRow[]; total: number; diff: number };

// Every tried set (all rows, one day's worth, a single row) within tolerance of `target`.
function fittingSubsets(outs: ExRow[], target: number, minTotal: number): Subset[] {
  const byDay = new Map<number, ExRow[]>();
  for (const o of outs) byDay.set(o.day, [...(byDay.get(o.day) ?? []), o]);
  return [outs, ...byDay.values(), ...outs.map(o => [o])].flatMap(rows => {
    const total = sum(rows);
    const diff = Math.abs(total / target - 1);
    return rows.length === 0 || total < minTotal || diff > EXCHANGE_TOLERANCE + 1e-9 ? [] : [{ rows, total, diff }];
  });
}

// The OUT set that best explains `target`; closest ratio wins (ties keep the earlier, broader option).
// null when nothing is within tolerance or the total is too small.
export function bestOutSubset(outs: ExRow[], target: number, minTotal = EXCHANGE_MIN_TOTAL): Subset | null {
  return fittingSubsets(outs, target, minTotal).reduce<Subset | null>((best, s) => (!best || s.diff < best.diff ? s : best), null);
}

// shortcut: only whole-day (or day + next day) IN totals are tried, never subsets of them, so genuine
// income landing the same day beyond the 12% band hides the match; upgrade to a subset search if that
// is ever reported (it needs a human-confirmed UI, the sums multiply).
export function findExchangeMatches(ins: ExRow[], outs: ExRow[]): ExMatch[] {
  const cands: ExMatch[] = [];
  for (const d of [...new Set(ins.map(i => i.day))]) {
    for (const end of [d, d + 1]) {
      const group = ins.filter(i => i.day >= d && i.day <= end);
      if (end > d && !group.some(i => i.day === end)) continue; // identical to the one-day group
      const inTotal = sum(group);
      const pick = inTotal >= EXCHANGE_MIN_TOTAL ? bestOutSubset(outs.filter(o => o.day >= d - 1 && o.day <= end + 1), inTotal) : null;
      if (pick) cands.push({ inIds: group.map(i => i.id), outIds: pick.rows.map(o => o.id), inTotal, outTotal: pick.total, day: d, diff: pick.diff });
    }
  }
  // closest ratio first, then the bigger IN group, then the earlier day; every row is used at most once
  cands.sort((a, b) => a.diff - b.diff || b.inIds.length - a.inIds.length || a.day - b.day);
  const usedIn = new Set<number>(), usedOut = new Set<number>(), out: ExMatch[] = [];
  for (const c of cands) {
    if (c.inIds.some(i => usedIn.has(i)) || c.outIds.some(i => usedOut.has(i))) continue;
    c.inIds.forEach(i => usedIn.add(i));
    c.outIds.forEach(i => usedOut.add(i));
    out.push(c);
  }
  return out;
}

// ---- own Monobank top-ups: one card debit on Monobank, the money arrives on SpareBank as "MONO*<own name>" ----

export interface TopUpRow extends ExRow { owner: number } // the household member whose money it is
export interface TopUpOut extends TopUpRow { cardText: boolean } // the bank text says "transfer to a card"
export interface TopUpMatch { outId: number; inIds: number[]; inTotal: number; outTotal: number; sure: boolean; partial: boolean; day: number }

const TOPUP_DAYS_BEFORE = 1, TOPUP_DAYS_AFTER = 5;

// `sure` matches need no question. `partial`: clearly less arrived than left, the rest may still be on the way.
export function findTopUpMatches(outs: TopUpOut[], credits: TopUpRow[]): TopUpMatch[] {
  const near = (o: TopUpOut) => credits.filter(c => c.owner === o.owner && c.day >= o.day - TOPUP_DAYS_BEFORE && c.day <= o.day + TOPUP_DAYS_AFTER);
  const explanations = new Map(outs.map(o => [o.id, fittingSubsets(near(o), o.amount, 0)]));
  const used = new Set<number>(), done = new Set<number>(), matches: TopUpMatch[] = [];
  const order = [...outs].sort((a, b) => a.day - b.day || a.id - b.id);
  const add = (o: TopUpOut, rows: ExRow[], sure: boolean, partial: boolean) => {
    done.add(o.id);
    rows.forEach(r => used.add(r.id));
    matches.push({ outId: o.id, inIds: rows.map(r => r.id), inTotal: sum(rows), outTotal: o.amount, sure, partial, day: Math.min(...rows.map(r => r.day)) });
  };
  for (;;) {
    let pick: { o: TopUpOut; fit: Subset } | null = null;
    for (const o of order) {
      if (done.has(o.id)) continue;
      const fit = bestOutSubset(near(o).filter(c => !used.has(c.id)), o.amount, 0);
      if (fit && (!pick || fit.diff < pick.fit.diff)) pick = { o, fit };
    }
    if (!pick) break;
    const { o, fit } = pick;
    const ids = new Set(fit.rows.map(r => r.id));
    const shares = (s: Subset) => s.rows.some(r => ids.has(r.id));
    const contested = outs.some(x => x.id !== o.id && explanations.get(x.id)!.some(shares));
    const twin = explanations.get(o.id)!.some(s => s.diff <= fit.diff + 1e-9 && (s.rows.length !== ids.size || !s.rows.every(r => ids.has(r.id))));
    add(o, fit.rows, o.cardText && !contested && !twin, false);
  }
  for (const o of order) {
    if (done.has(o.id) || !o.cardText) continue;
    const left = near(o).filter(c => !used.has(c.id));
    const total = sum(left);
    if (total >= EXCHANGE_MIN_TOTAL && total < o.amount * (1 - EXCHANGE_TOLERANCE)) add(o, left, false, true);
  }
  return matches;
}

// Splits `total` between users in proportion to `weights`, in whole cents: the parts always add up to
// `total` exactly (largest remainder; ties go to the lower user id).
export function splitShares(total: number, weights: Map<number, number>): Map<number, number> {
  const cents = Math.round(total * 100);
  const w = [...weights].filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]);
  const W = w.reduce((t, [, v]) => t + v, 0);
  if (W === 0 || cents <= 0) return new Map();
  const parts = w.map(([id, v]) => ({ id, c: Math.floor(cents * v / W), rem: (cents * v / W) % 1 }));
  let left = cents - parts.reduce((t, p) => t + p.c, 0);
  for (const p of [...parts].sort((a, b) => b.rem - a.rem || a.id - b.id)) { if (left-- > 0) p.c++; }
  return new Map(parts.filter(p => p.c > 0).map(p => [p.id, p.c / 100]));
}

// What the free balance has to get back: the incoming money, less the part of the outgoing money that was
// an expense (an intermediary's cut is not recoverable). Never negative.
export const offsetAmount = (inTotal: number, expenseOutTotal: number) => Math.max(0, r2(inTotal - expenseOutTotal));
