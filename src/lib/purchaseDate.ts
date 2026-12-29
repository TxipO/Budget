import { merchantKey } from './merchantKey';

// SpareBank sends only the booking date of a card purchase. The purchase date survives in a "DD.MM" stamp
// some remittance texts carry, or in the card reservation seen before booking. No prisma import: see the check script.

export interface SeenReservation { text: string; nok: number; time: number } // time = unix seconds, UTC midnight

export const MAX_LAG_DAYS = 7; // seen up to 4 around weekends/holidays; Easter is longer
const KEEP_DAYS = 14;
const DAY_MS = 86_400_000;
// "DD.MM <merchant>" or "*<card> DD.MM <CCY> <amount> ..." — see stripCardAuthEnvelope.
const STAMP = /^(?:\*\d+\s+)?(\d{2})\.(\d{2})\s/;

export function stampDate(rawRemittance: string, bookingDate: Date): Date | null {
  const m = rawRemittance.match(STAMP);
  if (!m) return null;
  const day = Number(m[1]), month = Number(m[2]) - 1;
  const at = (year: number) => new Date(Date.UTC(year, month, day));
  let date = at(bookingDate.getUTCFullYear());
  if (date > bookingDate) date = at(bookingDate.getUTCFullYear() - 1);
  if (date.getUTCDate() !== day || date.getUTCMonth() !== month) return null; // Date.UTC rolls 31.02 over
  return bookingDate.getTime() - date.getTime() <= MAX_LAG_DAYS * DAY_MS ? date : null;
}

// Multiset union: two identical reservations in one fetch are two purchases; the same one re-fetched is not.
export function mergeSeen(old: SeenReservation[], fresh: SeenReservation[], now: number): SeenReservation[] {
  const id = (r: SeenReservation) => `${r.time}|${r.nok}|${r.text}`;
  const unmatched = new Map<string, number>();
  for (const r of old) unmatched.set(id(r), (unmatched.get(id(r)) ?? 0) + 1);
  const added = fresh.filter(r => {
    const n = unmatched.get(id(r)) ?? 0;
    unmatched.set(id(r), n - 1);
    return n <= 0;
  });
  return [...old, ...added].filter(r => r.time * 1000 >= now - KEEP_DAYS * DAY_MS);
}

// The bank cuts and suffixes merchant names differently between reservation and booking ("NORLED AS" / "NORLED").
function sameMerchant(a: string, b: string): boolean {
  const ka = merchantKey(a), kb = merchantKey(b);
  if (!ka || !kb) return a.trim().toLowerCase() === b.trim().toLowerCase();
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  return short === long || (short.length >= 4 && long.startsWith(short));
}

// Index of the oldest reservation this booking can be, or -1. Exact amount: a wrong date is worse than none.
export function findSeen(seen: SeenReservation[], q: { text: string; nok: number; bookingDate: Date }): number {
  let best = -1;
  seen.forEach((r, i) => {
    const lag = q.bookingDate.getTime() - r.time * 1000;
    if (Math.round(r.nok * 100) !== Math.round(q.nok * 100) || lag < 0 || lag > MAX_LAG_DAYS * DAY_MS || !sameMerchant(r.text, q.text)) return;
    if (best < 0 || r.time < seen[best].time) best = i;
  });
  return best;
}

// AppSetting row shared by the reservation fetch (writes) and the booking ingest (consumes).
export const sbSeenKey = (userId: number) => `sbSeen:${userId}`;

export function parseSeen(value: string | undefined): { items: SeenReservation[]; fetchedAt: number } {
  try {
    const v = JSON.parse(value ?? '');
    const items = Array.isArray(v?.items)
      ? (v.items as SeenReservation[]).filter(r => typeof r?.text === 'string' && Number.isFinite(r.nok) && Number.isFinite(r.time))
      : [];
    return { items, fetchedAt: Number(v?.fetchedAt) || 0 };
  } catch {
    return { items: [], fetchedAt: 0 };
  }
}
