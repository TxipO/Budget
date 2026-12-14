// Pure-logic check for lib/exchangeMatch.ts and the drift decision in lib/balanceDrift.ts (no DB).
// Run: npx tsx scripts/check-exchange-match.mts
import assert from 'node:assert';
import { findExchangeMatches, splitShares, offsetAmount, bestOutSubset, type ExRow } from '../src/lib/exchangeMatch';
import { driftStep, type DriftState } from '../src/lib/balanceDrift';

let nextId = 1;
const row = (day: number, amount: number): ExRow => ({ id: nextId++, day, amount });
const D = 20_800; // an arbitrary UTC day number

// 2026-12-11: 14 P2P credits (29 936 kr) after 22 500 + 5 000 left SpareBank
const case1211 = [36.5, 10.74, 1210.54, 1219.25, 2177.23, 2115.18, 1052.69, 2390.59, 720.66, 435.45, 1959.5, 12606.14, 783.8, 3217.94];
{
  const ins = case1211.map(a => row(D, a));
  const outs = [row(D - 1, 22500), row(D, 5000)];
  const m = findExchangeMatches(ins, outs);
  assert.strictEqual(m.length, 1);
  assert.deepStrictEqual(m[0].inIds, ins.map(r => r.id));
  assert.deepStrictEqual(m[0].outIds.sort(), outs.map(r => r.id).sort());
  assert.strictEqual(m[0].inTotal, 29936.21);
  assert.strictEqual(m[0].outTotal, 27500);
}

// ordinary P2P income next to unrelated deposits: out/in is 1.70, no proposal
assert.deepStrictEqual(findExchangeMatches([row(D, 4818.73)], [row(D, 8200)]), []);
// below the minimum total, even with a perfect ratio
assert.deepStrictEqual(findExchangeMatches([row(D, 600)], [row(D, 600)]), []);
// inside the band on both edges (0.12 exactly counts), outside just beyond
assert.strictEqual(findExchangeMatches([row(D, 1000)], [row(D, 1120)]).length, 1, '+12%');
assert.strictEqual(findExchangeMatches([row(D, 2000)], [row(D, 1760)]).length, 1, '-12%');
assert.strictEqual(findExchangeMatches([row(D, 1000)], [row(D, 1130)]).length, 0, '+13%');
// outs more than a day away from the credits do not count
assert.strictEqual(findExchangeMatches([row(D, 5000)], [row(D - 2, 5000)]).length, 0);
assert.strictEqual(findExchangeMatches([row(D, 5000)], [row(D + 1, 5000)]).length, 1);

// credits split over midnight: neither day alone fits, together they do
{
  const a = [row(D, 9000), row(D, 6000)], b = [row(D + 1, 10000), row(D + 1, 4936.21)];
  const out = row(D + 1, 27500);
  const m = findExchangeMatches([...a, ...b], [out]);
  assert.strictEqual(m.length, 1);
  assert.strictEqual(m[0].inIds.length, 4);
  assert.strictEqual(m[0].day, D);
}

// shortcut: genuine income on the same day beyond the band hides the match
assert.strictEqual(findExchangeMatches([...case1211.map(a => row(D, a)), row(D, 8000)], [row(D, 27500)]).length, 0);

// closest ratio wins when several OUT options fit; each row is used once
{
  const o1 = row(D, 10000), o2 = row(D, 10500);
  assert.deepStrictEqual(bestOutSubset([o1, o2], 10500)?.rows.map(r => r.id), [o2.id], 'single closest beats the sum of both');
  const i1 = row(D, 10000), i2 = row(D + 5, 10000), o = row(D + 3, 10000);
  const m = findExchangeMatches([i1, i2], [o]);
  assert.strictEqual(m.length, 0, 'out is 3 days from D and 2 from D+5: neither is within a day');
  const o3 = row(D, 10000), i3 = row(D, 10000), i4 = row(D + 1, 10000);
  assert.strictEqual(findExchangeMatches([i3, i4], [o3]).length, 1, 'one OUT feeds one proposal only');
}

// offset: shares add up to the total exactly, never negative
{
  const total = offsetAmount(29936.21, 0);
  assert.strictEqual(total, 29936.21);
  assert.strictEqual(offsetAmount(1000, 1500), 0, 'floor at zero');
  assert.strictEqual(offsetAmount(29936.21, 500), 29436.21, 'expense cut is not recovered');
  const cents = (m: Map<number, number>) => [...m.values()].reduce((t, v) => t + Math.round(v * 100), 0);
  for (const [y, w] of [[29936.21, [[1, 12606.14], [2, 17330.07]]], [100, [[1, 1], [2, 1], [3, 1]]], [0.05, [[1, 3], [2, 2]]], [2436.21, [[7, 0.01], [3, 9999.99]]]] as const) {
    const s = splitShares(y, new Map(w as unknown as [number, number][]));
    assert.strictEqual(cents(s), Math.round(y * 100), `shares of ${y} add up`);
  }
  assert.strictEqual(splitShares(0, new Map([[1, 5]])).size, 0);
  assert.deepStrictEqual([...splitShares(100, new Map([[1, 1], [2, 1], [3, 1]]))], [[1, 33.34], [2, 33.33], [3, 33.33]]);
}

// drift: first run seeds, an alert needs three consecutive checks beyond 1000, then re-baselines
{
  let st: DriftState | null = null;
  const run = (drift: number, day: string) => { const r = driftStep(st, drift, day); st = r.state; return r.alert; };
  assert.strictEqual(run(500, '2026-12-01'), null, 'seed only');
  assert.strictEqual(run(2000, '2026-12-02'), null, '1st off');
  assert.strictEqual(run(2100, '2026-12-03'), null, '2nd off');
  assert.deepStrictEqual(run(2050, '2026-12-04'), { change: 1550, since: '2026-12-01' }, '3rd off: alert');
  assert.deepStrictEqual(st, { baseline: 2050, since: '2026-12-04', streak: 0 }, 're-baselined');
  assert.strictEqual(run(2060, '2026-12-05'), null, 'quiet after the alert');
  // settlement lag: off for two checks, then back inside the band: streak resets
  assert.strictEqual(run(3500, '2026-12-06'), null);
  assert.strictEqual(run(3500, '2026-12-07'), null);
  assert.strictEqual(run(2100, '2026-12-08'), null);
  assert.strictEqual(st!.streak, 0);
  assert.strictEqual(run(3500, '2026-12-09'), null, 'streak restarted from zero');
  // exactly 1000 away is not "more than 1000"
  assert.strictEqual(driftStep({ baseline: 0, since: 'x', streak: 2 }, 1000, 'y').alert, null);
  assert.deepStrictEqual(driftStep({ baseline: 0, since: 'x', streak: 2 }, -1000.01, 'y').alert, { change: -1000.01, since: 'x' });
}

console.log('check-exchange-match: ok');
