// Pure-logic check for scripts/sbTransferPairs.mjs (verify-data-integrity step 4e); no DB.
// Run: npx tsx scripts/check-sb-transfer-pairs.mts
import assert from 'node:assert';
import { findSuspectPairs } from './sbTransferPairs.mjs';

const tx = (id: number, acct: number, dir: 'CRDT' | 'DBIT', day: string, amount = 950, userId = 1) =>
  ({ id, userId, amount, date: new Date(`${day}T00:00:00Z`), sbTransactionId: `sb${acct}|${day}|${dir}|${amount.toFixed(2)}` });

// 2026-12 real case: #2860 CRDT on sb1 already has its mirror #2861 (sb2, flagged); #2856 is an unrelated 950 card payment.
assert.deepStrictEqual(findSuspectPairs(
  [tx(2856, 1, 'DBIT', '2026-12-05'), tx(2860, 1, 'CRDT', '2026-12-06')],
  [tx(2861, 2, 'DBIT', '2026-12-06')],
), []);

// a genuine undetected pair (opposite directions, different accounts, both counted) is still reported
const a = tx(10, 1, 'CRDT', '2026-12-06'), b = tx(11, 2, 'DBIT', '2026-12-07');
assert.deepStrictEqual(findSuspectPairs([a, b], []), [[a, b]]);

// one flagged mirror serves one counted row only: the second counted CRDT of the same amount stays a suspect with the DBIT
const c1 = tx(20, 1, 'CRDT', '2026-12-06'), c2 = tx(21, 1, 'CRDT', '2026-12-06'), d = tx(22, 2, 'DBIT', '2026-12-06');
assert.deepStrictEqual(findSuspectPairs([c1, c2, d], [tx(23, 2, 'DBIT', '2026-12-06')]), [[c2, d]]);

// a flagged row on the SAME account, of another user, another amount or beyond 3 days is not a mirror
for (const f of [tx(30, 1, 'DBIT', '2026-12-06'), tx(30, 2, 'DBIT', '2026-12-06', 950, 2), tx(30, 2, 'DBIT', '2026-12-06', 951), tx(30, 2, 'DBIT', '2026-12-11')]) {
  assert.strictEqual(findSuspectPairs([a, b], [f]).length, 1, JSON.stringify(f));
}

console.log('check-sb-transfer-pairs: ok');
