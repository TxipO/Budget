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

// The OUT set that best explains `target`: all of them, one day's worth, or a single row; closest ratio wins
// (ties keep the earlier, broader option). null when nothing is within tolerance or the total is too small.
export function bestOutSubset(outs: ExRow[], target: number): { rows: ExRow[]; total: number; diff: number } | null {
  const byDay = new Map<number, ExRow[]>();
  for (const o of outs) byDay.set(o.day, [...(byDay.get(o.day) ?? []), o]);
  let best: { rows: ExRow[]; total: number; diff: number } | null = null;
  for (const rows of [outs, ...byDay.values(), ...outs.map(o => [o])]) {
    const total = sum(rows);
    const diff = Math.abs(total / target - 1);
    if (rows.length === 0 || total < EXCHANGE_MIN_TOTAL || diff > EXCHANGE_TOLERANCE + 1e-9) continue;
    if (!best || diff < best.diff) best = { rows, total, diff };
  }
  return best;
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
