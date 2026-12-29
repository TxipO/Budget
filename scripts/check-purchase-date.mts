// Pure-logic check for lib/purchaseDate.ts. Run: npx tsx scripts/check-purchase-date.mts
import assert from 'node:assert';
import { stampDate, mergeSeen, findSeen, parseSeen, type SeenReservation } from '../src/lib/purchaseDate';

const day = (s: string) => new Date(`${s}T00:00:00Z`);
const iso = (d: Date | null) => d && d.toISOString().slice(0, 10);
const stamp = (raw: string, booked: string) => iso(stampDate(raw, day(booked)));

// both envelope forms
assert.strictEqual(stamp('24.12 KIWI 582 TORGGA TORGGATA 1 OSLO', '2026-12-28'), '2026-12-24');
assert.strictEqual(stamp('*0506 26.12 NOK 49.50 NORSK REISELIVSMUSEUM Kurs: 1.0000', '2026-12-28'), '2026-12-26');
assert.strictEqual(stamp('28.12 KIWI', '2026-12-28'), '2026-12-28', 'booked the same day');
assert.strictEqual(stamp('30.12 KIWI', '2027-01-02'), '2026-12-30', 'New Year rollover');
assert.strictEqual(stamp('31.02 KIWI', '2027-03-03'), null, 'no such date');
assert.strictEqual(stamp('21.12 KIWI', '2026-12-28'), '2026-12-21', 'exactly 7 days');
assert.strictEqual(stamp('20.12 KIWI', '2026-12-28'), null, 'too old');
assert.strictEqual(stamp('29.12 KIWI', '2026-12-28'), null, 'after booking = a year ago');
assert.strictEqual(stamp('NORSK REISELIVSMUSEUM', '2026-12-28'), null);
assert.strictEqual(stamp('24.12.2026 KIWI', '2026-12-28'), null);

const r = (text: string, nok: number, date: string): SeenReservation => ({ text, nok, time: day(date).getTime() / 1000 });
const now = day('2026-12-28').getTime();
const a = r('KIWI', 50, '2026-12-24'), b = r('JOKER', 815.08, '2026-12-23');

// multiset union + pruning
assert.deepStrictEqual(mergeSeen([a], [a], now), [a], 're-fetch adds nothing');
assert.deepStrictEqual(mergeSeen([a], [a, a, b], now), [a, a, b], 'second identical purchase is kept');
assert.deepStrictEqual(mergeSeen([a, a], [a], now), [a, a], 'gone from the fresh list stays');
assert.deepStrictEqual(mergeSeen([r('OLD', 1, '2026-12-13'), r('EDGE', 1, '2026-12-14')], [], now), [r('EDGE', 1, '2026-12-14')]);

const find = (seen: SeenReservation[], text: string, nok: number, booked: string) => findSeen(seen, { text, nok, bookingDate: day(booked) });
assert.strictEqual(find([a, b], 'JOKER', 815.08, '2026-12-28'), 1);
assert.strictEqual(find([b], 'JOKER', 815.09, '2026-12-28'), -1, 'one øre off');
assert.strictEqual(find([r('NORLED AS', 90, '2026-12-24')], 'NORLED', 90, '2026-12-28'), 0);
assert.strictEqual(find([r('Narvesen 545 Gardermoe', 90, '2026-12-24')], 'NARVESEN 545 GARDERMOEN A', 90, '2026-12-28'), 0);
assert.strictEqual(find([r('REM', 90, '2026-12-24')], 'REMA 1000', 90, '2026-12-28'), -1, 'prefix shorter than 4');
assert.strictEqual(find([r('KIWI', 90, '2026-12-24')], 'JOKER', 90, '2026-12-28'), -1);
assert.strictEqual(find([r('12345678', 90, '2026-12-24')], '87654321', 90, '2026-12-28'), -1, 'empty keys compare as text');
assert.strictEqual(find([a, r('KIWI', 50, '2026-12-22')], 'KIWI', 50, '2026-12-28'), 1, 'oldest wins');
assert.strictEqual(find([a], 'KIWI', 50, '2026-12-23'), -1, 'booked before the reservation');
assert.strictEqual(find([a], 'KIWI', 50, '2026-12-31'), 0, '7 days');
assert.strictEqual(find([a], 'KIWI', 50, '2027-01-01'), -1, 'more than 7 days');

for (const bad of [undefined, '', '{', 'null', '{"items":1}', '{"items":[null,{"text":1}]}']) assert.deepStrictEqual(parseSeen(bad).items, [], `malformed: ${bad}`);
console.log('check-purchase-date: ok');
