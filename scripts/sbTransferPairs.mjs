// Pairing logic of verify-data-integrity.mjs step 4e, kept DB-free so check-sb-transfer-pairs.mts can import it.
// sbTransactionId looks like "sb<accountId>|<date>|<CRDT|DBIT>|<amount>[#...]".
const WINDOW_MS = 3 * 24 * 3600 * 1000;
const dir = t => t.sbTransactionId?.split('|')[2];
const acct = t => t.sbTransactionId?.split('|')[0];

// counted: SpareBank rows with isTransfer=false; flagged: SpareBank rows with isTransfer=true.
// A counted row whose real mirror leg is already a flagged transfer (other account) is not a suspect;
// each flagged row serves at most one counted row.
export function findSuspectPairs(counted, flagged) {
  const claimed = new Set();
  const isMirror = (t, f) => f.userId === t.userId && f.amount === t.amount && dir(f) && dir(t) && dir(f) !== dir(t)
    && acct(f) && acct(f) !== acct(t) && Math.abs(f.date.getTime() - t.date.getTime()) <= WINDOW_MS;
  const open = [...counted].sort((a, b) => a.id - b.id).filter(t => {
    const m = flagged.filter(f => !claimed.has(f.id) && isMirror(t, f))
      .sort((x, y) => Math.abs(x.date - t.date) - Math.abs(y.date - t.date) || x.id - y.id)[0];
    if (m) claimed.add(m.id);
    return !m;
  });
  const pairs = [];
  for (let i = 0; i < open.length; i++) {
    for (let j = i + 1; j < open.length; j++) {
      const a = open[i], b = open[j];
      if (a.userId !== b.userId || a.amount !== b.amount) continue;
      if (Math.abs(a.date.getTime() - b.date.getTime()) > WINDOW_MS) continue;
      if (dir(a) && dir(b) && dir(a) !== dir(b)) pairs.push([a, b]);
    }
  }
  return pairs;
}
