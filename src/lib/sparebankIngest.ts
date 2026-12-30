import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { roundMoney } from '@/lib/validate';
import { guessCategoryId } from '@/lib/categoryGuess';
import { SbTransaction, SbAccountId } from '@/lib/enableBanking';
import { normalizeAccount, pickBillHistoryCategory, betaltDate, placeholderRefresh } from '@/lib/billHistory';
import { getCachedExchangeRate, ISO_4217 } from '@/lib/monobank';
import { merchantKey as toMerchantKey } from '@/lib/merchantKey';
import { numericForCurrency } from '@/lib/currencies';
import { travelOverride } from '@/lib/travelMode';
import { stampDate, findSeen, parseSeen, sbSeenKey, type SeenReservation } from '@/lib/purchaseDate';
import { matchIntent, SB_TOLERANCE } from '@/lib/holdMatch';
import { looksLikeTransferIntermediary, findCrossBankTransferMatch, ensureCrossBankFee, looksLikeUnresolvedInternalTransfer, findUnresolvedInternalTransferMatch, poolCategoryIdOf, NOT_MANUAL } from '@/lib/transferDetect';

// See monoIngest.ts's own comment on the 2026-08-24 rename/retype from
// 'Переказ між рахунками' (type 'savings') to a dedicated 'transfer' type.
const TRANSFER_CATEGORY_NAME = 'Перекази';
const TRANSFER_CATEGORY_TYPE = 'transfer';
const TX_OPTIONS = { timeout: 15000, maxWait: 10000 };

// SpareBank 1's own remittance_information format for (some) card
// transactions embeds transaction-specific data directly in the text:
// "*<card-last-4> <DD.MM> <CCY> <amount> <merchant name> Kurs: <rate>".
// Confirmed live 2026-08-14/15 with "NORSK REISELIVSMUSEUM": the SAME real
// merchant sends a plain short description ("NORSK REISELIVSMUSEUM") for
// some transactions and this card-authorization envelope for others — and
// since the envelope embeds THIS purchase's own amount+date, every card
// purchase at that merchant produces a UNIQUE string. Left un-stripped,
// that string becomes both `details` (noisy) and `merchantKey` (broken) —
// a merchantKey that's different every time can never match a previously
// learned MonoCategoryRule, so the user had to re-teach the identical
// correction twice in two days before this was caught. Stripped down to
// just the merchant name (the same stable text the SAME merchant sends in
// its other, non-card-format remittance style) before it becomes either.
const CARD_AUTH_ENVELOPE = /^\*\d+\s+\d{2}\.\d{2}\s+[A-Z]{3}\s+[\d.,]+\s+(.+?)\s+Kurs:\s*[\d.,]+$/i;

// A second, simpler card-auth envelope confirmed live 2026-09-15: plain
// domestic-NOK purchases (no foreign currency, so no CCY/amount/Kurs) carry
// just a leading "DD.MM " authorization-date stamp before the merchant name
// — "13.09 96682762Stbar M DALSBERGSTIE STRØMMEN", "12.09 KIWI 582 TORGGA
// TORGGATA 1 OSLO". Same root cause as CARD_AUTH_ENVELOPE above (a bank
// envelope embedding THIS purchase's own date makes every visit to the same
// merchant produce a unique string) — found because a household member
// manually corrected one "Stbar" bar-tab line to "Залежності", which taught
// a MonoCategoryRule keyed on "13.09 96682762stbar...", and the other 15
// lines from the SAME night (same merchant, same real bar tab split across
// many card authorizations) never matched it — the date in the key made it
// unique to that one row. Confirmed systemic, not Stbar-specific: 32 of the
// 53 most recent SpareBank rows carried this exact prefix shape.
const DATE_STAMP_ENVELOPE = /^\d{2}\.\d{2}\s+(.+)$/;

function stripCardAuthEnvelope(text: string): string {
  const cardAuthMatch = text.match(CARD_AUTH_ENVELOPE);
  if (cardAuthMatch) return cardAuthMatch[1].trim();
  const dateStampMatch = text.match(DATE_STAMP_ENVELOPE);
  return dateStampMatch ? dateStampMatch[1].trim() : text;
}

// Other household members' hand-added pots. Never synced, so the sender's row is the only one there will be;
// a member's SYNCED account delivers its own leg, and matching it too would count the money twice.
export function memberManualPools(userId: number, householdId: number): Prisma.SparebankAccountWhereInput {
  return { userId: { not: userId }, user: { householdId }, accountUid: { startsWith: 'manual:' }, category: { isActive: true, type: 'savings' } };
}

// True ONLY when the counterparty account is ALSO syncEnabled — i.e. this
// transfer will independently produce its OWN row on the other side too, so
// excluding both from every total prevents a genuine double count. When the
// counterpart is a known-but-not-synced account (e.g. a "pillow" savings
// account that only ever has ITS transactions pulled here, on the checking
// side), there is exactly ONE row for this real-world movement, not a pair —
// that row must stay a normal savingsWithdrawal-signed transaction under
// whatever category it represents (e.g. "Фінансова подушка"), the same way
// it worked before this account-matching existed, or the category's own
// tracked total silently stops decreasing when money actually leaves it.
// Found live 2026-08-02: the two real "подушка -> основний" transfers
// (only "Основний" ever synced) got wrongly excluded entirely by this
// function initially matching on account id alone, breaking exactly the
// withdrawal-tracking behavior the user asked for at the start of this
// whole feature.
//
// Matching by account number, not by counterparty NAME, is still deliberate
// — a name-based rule (what an earlier version of this feature effectively
// did via the learned-category-rule mechanism) is exactly the kind of
// merchant/person-specific hardcoding this project's own convention warns
// against; an account number is a real, structural fact that works for any
// user without hardcoding anything about who they are. Confirmed live
// 2026-08-01: SpareBank 1 populates account_id.other.identification, a
// BBAN-style local number, more reliably than iban on these fields.
async function findTransferCounterpartAccountId(userId: number, householdId: number, counterpart: SbAccountId | null | undefined): Promise<number | null> {
  if (!counterpart) return null;
  const identification = counterpart.other?.identification;
  const iban = counterpart.iban;
  if (!identification && !iban) return null;
  const sameNumber = [
    ...(identification ? [{ identification }] : []),
    ...(iban ? [{ iban }] : []),
  ];
  const own = await prisma.sparebankAccount.findFirst({
    where: {
      userId,
      AND: [
        // A hand-added account (Settings, "manual:" uid) is never synced but is a valid transfer target.
        // A pool-mapped account stays a target even when sync was switched off or its uid rotated on reconnect.
        { OR: [{ syncEnabled: true }, { accountUid: { startsWith: 'manual:' } }, { categoryId: { not: null } }] },
        { OR: sameNumber },
      ],
    },
    select: { id: true },
  });
  const match = own ?? await prisma.sparebankAccount.findFirst({
    where: { ...memberManualPools(userId, householdId), OR: sameNumber },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  return match?.id ?? null;
}

// entry_reference ("<date>-<sequence-within-day>") is NOT used for dedup at
// all anymore. FIXED 2026-08-14, superseding the 2026-08-13 "recover as a
// new row on reference collision" patch — that patch made things WORSE, not
// better. It assumed the bank only shifts the TAIL of a day's numbering when
// a late item settles. Confirmed live 2026-08-14 that's wrong: SpareBank
// 1/Enable Banking reshuffles the ENTIRE day's ordering on every re-fetch,
// with no stable relationship between an old reference and a new one. Under
// the 2026-08-13 patch, every item in a reshuffled day looked like "a
// reference collision with different content" — so every single sync
// recreated every transaction from that day under a fresh distinguishing
// key. One 22:51 sync produced 4 new duplicate rows this way.
//
// The set of real transactions for a given (account, day) IS stable across
// re-fetches even though their reported order isn't — so the key is built
// from content instead: account + date + direction + amount. Deliberately
// EXCLUDES remittance_information/creditor name, despite that being the
// obvious extra disambiguating signal — confirmed live 2026-08-14 that text
// isn't stable either. The exact same real "NORSK REISELIVSMUSEUM" purchase
// carried a long card-authorization description
// ("*0506 12.08 NOK 49.50 NORSK REISELIVSMUSEUM Kurs: 1.0000") at ingest
// time and a short, simplified one ("NORSK REISELIVSMUSEUM") on a later
// re-fetch — the bank enriches/cleans up the text after settlement. Putting
// that in the key would have reproduced the exact same multiplying-dedup
// bug this fix exists to kill, just on a slower fuse. amount+date+direction
// is the only combination confirmed stable across every re-fetch observed
// so far.
//
// Two genuinely distinct transactions that happen to share that exact
// signature (e.g. two identical same-day purchases) get an ordinal suffix,
// assigned by counting how many times the signature has already been seen
// EARLIER IN THIS SAME FETCH (occurrenceCounts, a fresh Map per
// syncSparebankAccount call). The Nth occurrence of a signature within one
// fetch always claims storage slot #N — whether this is the first sync to
// ever see it (slot doesn't exist yet, create) or the tenth reconciliation
// re-fetch of the same already-stored transaction (slot already exists,
// skip). Correctness doesn't depend on which physical item maps to which
// slot when two share a signature — they're indistinguishable by amount/
// date/direction anyway, so at worst a same-amount-same-day pair could swap
// which row holds which merchant text after a reshuffle, a harmless
// cosmetic edge case next to the alternative (ongoing duplication). This
// only works because ingestTransaction is always called sequentially within
// one sync (see sparebankSync.ts's plain for-of loop, never Promise.all) —
// two same-signature items in one fetch claim consecutive slots without
// racing each other.
//
// Exported so the one-off backfill script that re-keyed the 24 pre-existing
// rows to this scheme could reuse the exact same formula instead of
// duplicating it and risking drift between the two.
export function buildSbContentKeyBase(accountId: number, dateStr: string, direction: string, amount: number): string {
  return `sb${accountId}|${dateStr}|${direction}|${amount.toFixed(2)}`;
}

// Once BOTH accounts of a same-person transfer are syncEnabled, EACH side's
// own sync independently resolves the SAME real movement to the SAME
// savings category (via SparebankAccount.categoryId, see its own comment)
// — so without this check,
// a single real 3464 kr checking->pillow transfer would tally as 3464+3464
// in "Фінансова подушка". Only the SECOND leg to actually get recorded
// should end up excluded; the first stands as the real entry.
//
// REWRITTEN 2026-10 to be deterministic. The old version matched ANY
// sparebank row with the same category/amount/sign within +-3 days, never
// checking it came from the counterpart ACCOUNT nor that it was still
// unpaired. Real damage: two 200 kr Подушка->Основний transfers on 22.09 and
// 23.09 — each 23.09 leg "found" the 22.09 row as its mirror, so both 23.09
// legs got excluded. Now the mirror is looked up by KEY, not by search: the
// counterpart leg of a real transfer is the row
//   sb<counterpartAccountId>|<same booking date>|<opposite CRDT/DBIT>|<same amount>#<same occurrence>
// (buildSbContentKeyBase + the sync-scoped occurrence counter), so repeated
// same-amount transfers pair 1:1 by occurrence index, from the right
// account, on the right day, in either ingest order. It must also still be
// unpaired (isTransfer:false — an already-excluded leg is somebody's
// partner already) and not hand-edited ('manual').
//
// No +-day fallback, deliberately: all 14 real pairs in the data are
// same-booking-date on both accounts, and any date tolerance is exactly what
// let a 22.09 row masquerade as the 23.09 mirror. The cost of a (not yet
// seen) next-day-booked pair is a visible double count in the pool, fixable
// by hand — the cost of the loose window was a silently vanished withdrawal.
//
// The key carries the ORIGINAL NOK amount, so the match is also immune to the
// household-currency conversion drifting between two syncs (the old
// stored-amount equality was not). Cannot match the row itself: its key has
// its OWN account prefix, so the old excludeId workaround (FOUND LIVE
// 2026-08-30: a reconciliation re-run matched the row against itself and
// both legs ended up excluded) is structurally unnecessary now.
async function findSavingsTransferMirror(userId: number, categoryId: number, isWithdrawal: boolean, mirrorKey: string): Promise<number | null> {
  const match = await prisma.transaction.findFirst({
    where: {
      userId,
      source: 'sparebank',
      sbTransactionId: mirrorKey,
      categoryId,
      isTransfer: false,
      savingsWithdrawal: isWithdrawal,
      AND: [NOT_MANUAL],
    },
    select: { id: true },
  });
  return match?.id ?? null;
}

// A same-bank transfer whose account numbers never resolve (placeholder text
// "Overførsel mellom egne konti...") between the pool account and another of
// the user's own accounts. FOUND LIVE 2026-10-10/11: three Подушка->Основний
// transfers (500, 500, 200) went through guessCategoryId — the LLM filed the
// pool legs under "Враховано деінде" (isTransfer) and the Основний legs
// became income "Женя" (isTransfer) — so BOTH legs were excluded and the pool
// never went down by 1200; reconcile skipped them because they were already
// isTransfer. The syncing account is always known, so no guessing is needed:
//  - self is a pool account -> this row IS the counted pool leg (DBIT =
//    withdrawal, CRDT = deposit) and the same-day opposite leg on the user's
//    other own account is its excluded mirror;
//  - self is NOT a pool and the pool leg is already stored and counted -> this
//    row is the excluded mirror, filed in the same pool category with the
//    same savingsWithdrawal (the #1146/#1153 convention).
// The mirror is found by KEY (account + date + opposite direction + amount +
// occurrence index), exactly like findSavingsTransferMirror, so several equal
// amounts on one day pair 1:1 in either ingest order. Returns null when no pool
// is involved — the caller then keeps the old guess + sibling-match behaviour.
interface UnresolvedPoolLeg { categoryId: number; savingsWithdrawal: boolean; isTransfer: boolean; mirrorId: number | null }

async function resolveUnresolvedPoolLeg(userId: number, selfAccountId: number, indicator: string, dateStr: string, amountOriginal: number, occurrence: number): Promise<UnresolvedPoolLeg | null> {
  const accts = await prisma.sparebankAccount.findMany({
    where: { userId },
    select: { id: true, categoryId: true, category: { select: { isActive: true, type: true } } },
  });
  const poolOf = (a: (typeof accts)[number]) => (a.categoryId && a.category?.isActive && a.category.type === 'savings' ? a.categoryId : null);
  const self = accts.find(a => a.id === selfAccountId);
  const selfPool = self ? poolOf(self) : null;
  const opposite = indicator === 'CRDT' ? 'DBIT' : 'CRDT';
  // Self pool -> its mirror lives on a NON-pool account; self non-pool -> the
  // counted leg lives on a pool account. (Two pools: not modeled, see the
  // resolved path's own note.)
  const others = accts.filter(a => a.id !== selfAccountId && (selfPool !== null ? poolOf(a) === null : poolOf(a) !== null));
  const keys = others.map(a => `${buildSbContentKeyBase(a.id, dateStr, opposite, amountOriginal)}#${occurrence}`);
  if (selfPool !== null) {
    const mirror = keys.length ? await prisma.transaction.findFirst({
      where: { userId, source: 'sparebank', sbTransactionId: { in: keys }, AND: [NOT_MANUAL] },
      select: { id: true },
    }) : null;
    return { categoryId: selfPool, savingsWithdrawal: indicator === 'DBIT', isTransfer: false, mirrorId: mirror?.id ?? null };
  }
  if (keys.length === 0) return null;
  const poolLeg = await prisma.transaction.findFirst({
    where: { userId, source: 'sparebank', sbTransactionId: { in: keys }, isTransfer: false, categoryId: { in: others.map(poolOf).filter((c): c is number => c !== null) } },
    select: { categoryId: true, savingsWithdrawal: true },
  });
  return poolLeg ? { categoryId: poolLeg.categoryId, savingsWithdrawal: poolLeg.savingsWithdrawal, isTransfer: true, mirrorId: null } : null;
}

// Files the stored mirror leg into the pool category as the excluded half.
// Idempotent (no write when already so) and never touches a hand-edited row.
async function mirrorPoolSibling(id: number, categoryId: number, savingsWithdrawal: boolean, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.transaction.updateMany({
    where: { id, AND: [NOT_MANUAL], OR: [{ categoryId: { not: categoryId } }, { isTransfer: false }, { savingsWithdrawal: !savingsWithdrawal }] },
    data: { categoryId, categorySource: null, savingsWithdrawal, isTransfer: true },
  });
}

// The only way a partner leg is ever flipped to isTransfer. The matchers
// already exclude 'manual' rows; the guard here also covers a row edited by
// hand in the instant between the match and this write.
async function flipPartner(id: number, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.transaction.updateMany({ where: { id, AND: [NOT_MANUAL] }, data: { isTransfer: true } });
}

// A placeholder transfer that the bank later RE-BOOKS under a new date and its
// real text (weekend-dated ones always; weekday ones only with a proof, below). FOUND LIVE 2026-10-13: three Подушка->Основний
// transfers made over the weekend (500, 500, 200) arrived Sat 10-10 / Sun 10-11
// as "Overførsel mellom egne konti i Mobilbank, forfall i dag"; on Monday 10-12
// the bank re-delivered the SAME movements as booked items with
// booking_date 10-12 and the account holder's own legal name. The content key
// holds the date, and the text is deliberately not in it (see
// buildSbContentKeyBase), so nothing matched and every one became a NEW row —
// 1 200 counted twice in the pool. The 5 kr pair of 2026-09-05 -> 09-07 was the
// same event, unnoticed because it was too small to move the pool.
//
// Narrow on purpose — an equal amount a day or two later is usually a REAL
// second transfer (22.09 and 23.09, 200 kr each, must stay two rows). A stored
// row is claimed only when ALL hold: same user, same SparebankAccount, same
// direction, same original amount (all four read from its key); it is a
// non-manual row still carrying the bank's placeholder text; it is dated on a
// Saturday or Sunday, OR (FOUND LIVE 2026-11-10: Monday placeholder #2569 and
// its booked copy #2571 "Nettgiro til: ... Betalt: 09.11.26" both counted, pool
// 250 kr under the bank) the incoming text's own "Betalt: dd.mm.yy" equals the
// placeholder's date — weekday placeholders WITHOUT that proof stay put, since
// equal-amount weekday transfers on consecutive days are genuinely separate
// (#2552 05.11 vs #2557/#2558 'Betalt: 06.11.26'); the incoming booking date is 1-3 days AFTER it
// (re-booking only moves forward; 3 covers Sat -> Tuesday over a Monday
// holiday); the incoming text is resolved (a Monday placeholder is a genuinely
// new transfer); and the bank is not still delivering that placeholder under
// its own key in this very fetch (occurrenceCounts). Pairing is 1:1 without any
// extra state: a claimed row is re-keyed and gets the resolved text, so it
// stops being a placeholder and the next incoming item takes the next one —
// nearest date first, lowest id on ties. Three equal amounts stay three rows.
//
// Known ceilings: a Friday/holiday-dated placeholder is not covered (the
// verify-data-integrity probable-duplicate check still flags it); and if the
// bank ever delivered the placeholder AND its booked copy in the same fetch,
// the placeholder item arriving after the claim would create a row again —
// same count as before this guard, never worse.
const REBOOK_MAX_DAYS = 3;
const DAY_MS = 24 * 3600 * 1000;

async function findRebookedPlaceholder(userId: number, selfAccountId: number, indicator: string, amountOriginal: number, date: Date, incomingText: string, occurrenceCounts: Map<string, number>) {
  const paidOn = betaltDate(incomingText);
  const candidates = await prisma.transaction.findMany({
    where: {
      userId,
      source: 'sparebank',
      AND: [NOT_MANUAL],
      sbTransactionId: { startsWith: `sb${selfAccountId}|`, contains: `|${indicator}|${amountOriginal.toFixed(2)}#` },
      date: { gte: new Date(date.getTime() - REBOOK_MAX_DAYS * DAY_MS), lt: date },
    },
    select: { id: true, date: true, sbTransactionId: true, isTransfer: true, categoryId: true, savingsWithdrawal: true, categorySource: true, details: true, merchantText: true },
    orderBy: [{ date: 'desc' }, { id: 'asc' }],
  });
  return candidates.find(c => {
    const dow = c.date.getUTCDay();
    if (dow !== 0 && dow !== 6 && paidOn !== c.date.toISOString().slice(0, 10)) return false;
    if (!looksLikeUnresolvedInternalTransfer(c.merchantText ?? c.details)) return false;
    const m = c.sbTransactionId?.match(/^(.*)#(\d+)$/);
    return !m || (occurrenceCounts.get(m[1]) ?? 0) < Number(m[2]);
  }) ?? null;
}

// History tier for nameless bill payments — decision logic in lib/billHistory.ts.
// One date-bounded query, household-scoped; 'manual' rows are valid evidence.
async function guessFromBillHistory(householdId: number, txType: 'expense' | 'income', counterparty: string, merchantText: string, account: string | null, amount: number, now: Date, excludeId?: number) {
  if (counterparty.trim() || !merchantText.trim()) return null;
  const rows = await prisma.transaction.findMany({
    where: {
      householdId, merchantText, isTransfer: false, id: { not: excludeId ?? -1 },
      date: { gte: new Date(now.getTime() - 365 * DAY_MS), lte: now },
      category: { isActive: true, type: txType, name: { not: 'Незрозуміло' } },
      // Not fallback, not 'travel': a trip move is a mode's guess, not how the household filed the bill.
      AND: [{ OR: [{ categorySource: null }, { categorySource: { notIn: ['fallback', 'travel'] } }] }],
    },
    select: { categoryId: true, amount: true, date: true, sbCounterpartyAccount: true },
  });
  return pickBillHistoryCategory({ counterparty, merchantText, account, amount, now, priors: rows.map(r => ({ categoryId: r.categoryId, amount: r.amount, date: r.date, account: r.sbCounterpartyAccount })) });
}

// The human description of one bank item. Shared by ingest and the display-only
// reservation list (sparebankPending.ts) so both show the same text.
export function sbDescription(item: SbTransaction, txType: 'expense' | 'income'): { counterparty: string; details: string } {
  // The counterparty is whoever's on the OTHER side of the money: the
  // creditor received an expense, the debtor sent an income.
  const counterparty = (txType === 'expense' ? item.creditor?.name : item.debtor?.name) ?? '';
  const remittance = stripCardAuthEnvelope((item.remittance_information ?? []).join(' ').trim());
  // remittance_information is usually the useful human text ("Kiwi 123
  // Bergen") when creditor/debtor.name is empty (direct debits, standing
  // orders). But for KID/OCR-referenced bill payments it can be nothing but
  // a bare account/reference number ("2824300100055") while the real payee
  // name only lives in counterparty — confirmed live 2026-08-13 (a Sygnir AS
  // electricity bill recorded its account number as the description and
  // fell through category-guessing to "Незрозуміло"). A pure digit/
  // punctuation string is never a description, so counterparty wins then.
  const remittanceIsReference = remittance !== '' && !/[a-z]/i.test(remittance);
  return { counterparty, details: (remittanceIsReference ? '' : remittance) || counterparty || remittance || '' };
}

type RowText = { details: string; merchantText: string | null };

// Text-only upgrade of stored placeholder rows (see placeholderRefresh); never category, amount,
// date or flags, so 'manual' rows qualify too. Needs the WHOLE fetch: items sharing a signature
// can swap order between fetches, so only a signature seen exactly once pairs safely with slot #1.
export async function refreshPlaceholderTexts(
  userId: number,
  accountId: number,
  items: SbTransaction[],
  opts: { dryRun?: boolean; onChange?: (id: number, before: RowText, after: { details: string; merchantText?: string }) => void } = {},
): Promise<number[]> {
  const bySlot = new Map<string, SbTransaction | null>(); // null = signature seen more than once
  for (const item of items) {
    if (item.status && item.status !== 'BOOK') continue;
    const rawAmount = Number(item.transaction_amount?.amount);
    const dateStr = item.booking_date || item.value_date || item.transaction_date;
    if (!Number.isFinite(rawAmount) || !dateStr) continue;
    const slot = `${buildSbContentKeyBase(accountId, dateStr, item.credit_debit_indicator, roundMoney(Math.abs(rawAmount)))}#1`;
    bySlot.set(slot, bySlot.has(slot) ? null : item);
  }
  const rows = await prisma.transaction.findMany({
    where: { userId, source: 'sparebank', sbTransactionId: { in: [...bySlot.keys()] } },
    select: { id: true, sbTransactionId: true, details: true, merchantText: true },
    orderBy: { id: 'asc' },
  });
  const updated: number[] = [];
  for (const row of rows) {
    const item = bySlot.get(row.sbTransactionId!);
    if (!item) continue;
    const txType = item.credit_debit_indicator === 'CRDT' ? 'income' : 'expense';
    const { counterparty, details } = sbDescription(item, txType);
    const text = looksLikeUnresolvedInternalTransfer(details) ? null : placeholderRefresh(row.details, row.merchantText, details);
    if (!text) continue;
    opts.onChange?.(row.id, row, text);
    if (!opts.dryRun) {
      const account = normalizeAccount(txType === 'expense' ? item.creditor_account : item.debtor_account);
      // Matching on the old text keeps a hand edit made since the read.
      const { count } = await prisma.transaction.updateMany({
        where: { id: row.id, details: row.details, merchantText: row.merchantText },
        data: { ...text, ...(counterparty ? { sbCounterparty: counterparty } : {}), ...(account ? { sbCounterpartyAccount: account } : {}) },
      });
      if (count !== 1) continue;
    }
    updated.push(row.id);
  }
  return updated;
}

export type IngestResult ='created' | 'reconciled' | 'skipped_pending' | 'skipped_duplicate' | 'skipped_malformed';
// extraIds: rows created besides `id` (the pool companion leg) so the sync's undo can delete them too.
export interface IngestOutcome { status: IngestResult; id?: number; extraIds?: number[] }

// Other pot's leg for a pool -> hand-added pool transfer (the manual account never syncs, so its leg never arrives).
// Keyed `<main key>~pair` (unique per user) so it is idempotent; a tombstone (the person deleted it) is respected.
async function ensureCompanionLeg(userId: number, householdId: number, storageKey: string, leg: { date: Date; categoryId: number; amount: number; details: string; savingsWithdrawal: boolean }, db: Prisma.TransactionClient = prisma): Promise<number[]> {
  const pairKey = `${storageKey}~pair`;
  const [present, deleted] = await Promise.all([
    db.transaction.findFirst({
      where: { userId, sbTransactionId: pairKey }, // no keyless companions exist in prod (checked 2026-12-11)
      select: { id: true },
    }),
    db.deletedBankTransaction.findUnique({ where: { userId_source_bankKey: { userId, source: 'sparebank', bankKey: pairKey } }, select: { id: true } }),
  ]);
  if (present || deleted) return [];
  // skipDuplicates, not catch-P2002: a unique violation would abort the caller's whole Postgres transaction.
  // It also covers an overlapping sync that created it first.
  const rows = await db.transaction.createManyAndReturn({
    data: [{ householdId, ...leg, categorySource: null, userId, source: 'sparebank', sbTransactionId: pairKey, isTransfer: false }],
    skipDuplicates: true,
    select: { id: true },
  });
  return rows.map(r => r.id);
}

// Single source of truth for turning one Enable Banking transaction into a
// Transaction row — same role as lib/monoIngest.ts's ingestStatementItem,
// called only from the pull-based sync route (no push/webhook path for this
// integration; see api/sparebank/sync's own comment on why pull-only). The
// created row's id is returned so the sync route can offer a "Скасувати"
// undo — sync commits immediately (unlike the single-transaction delete's
// delay-then-write pattern), so undoing it needs a real reversal call
// naming exactly the rows this specific sync created.
//
// occurrenceCounts is a Map the caller creates fresh once per
// syncSparebankAccount call (see that function) and threads through every
// item in that sync — see buildSbContentKeyBase's own comment for why a
// shared, sync-scoped counter is what makes the ordinal-suffix dedup
// correct instead of just plausible.
export async function ingestTransaction(userId: number, householdId: number, item: SbTransaction, selfAccountId: number, occurrenceCounts: Map<string, number>): Promise<IngestOutcome> {

  // Same "provisional vs final" rule as Monobank's hold check (deep-review
  // category 9) — a booking that hasn't cleared can still be reversed or
  // change identifier once it settles. getTransactions() already requests
  // transaction_status=BOOK from the API, but that's the ASPSP's choice to
  // honor; this is the actual guarantee.
  if (item.status && item.status !== 'BOOK') return { status: 'skipped_pending' };

  const rawAmount = Number(item.transaction_amount?.amount);
  if (!Number.isFinite(rawAmount)) return { status: 'skipped_malformed' };
  const txType: 'expense' | 'income' = item.credit_debit_indicator === 'CRDT' ? 'income' : 'expense';
  const amountOriginal = roundMoney(Math.abs(rawAmount));

  // SpareBank 1's own account currency is always NOK — but the HOUSEHOLD's
  // chosen display currency (lib/currencies.ts) might not be. Reuses
  // Monobank's public-feed exchange-rate lookup (no dependency on the
  // household even having Monobank connected — it's just a public rate
  // source, same UAH-triangulation logic already proven for Monobank).
  const household = await prisma.household.findUnique({ where: { id: householdId }, select: { currency: true } });
  const targetCcy = numericForCurrency(household?.currency ?? 'NOK');
  let amount = amountOriginal;
  if (targetCcy !== ISO_4217.NOK) {
    const rate = await getCachedExchangeRate(ISO_4217.NOK, targetCcy);
    if (rate === null) throw new Error(`No exchange rate available for currency NOK -> ${targetCcy}`);
    amount = roundMoney(amountOriginal * rate);
  }

  const { counterparty, details } = sbDescription(item, txType);
  // merchantText = the text rule keys derive from. Equal to details at ingest,
  // but stored separately so a later edit of the user's comment (details)
  // can't change the key — see Transaction.merchantText.
  const merchantText = details;
  const merchantKey = toMerchantKey(merchantText);

  const dateStr = item.booking_date || item.value_date || item.transaction_date;
  if (!dateStr) return { status: 'skipped_malformed' };
  const date = new Date(`${dateStr}T00:00:00Z`);
  if (isNaN(date.getTime())) return { status: 'skipped_malformed' };

  const keyBase = buildSbContentKeyBase(selfAccountId, dateStr, item.credit_debit_indicator, amountOriginal);
  const occurrence = (occurrenceCounts.get(keyBase) ?? 0) + 1;
  occurrenceCounts.set(keyBase, occurrence);
  const storageKey = `${keyBase}#${occurrence}`;

  // Purely a DISPLAY signal (see the transactions-list sign/color logic that
  // reads it) — whether money is flowing INTO this account (CRDT, shown "+")
  // or OUT of it (DBIT, shown "-"). Computed before the transfer branch below
  // since findSavingsTransferMirror needs to know which direction to look
  // for the opposite leg. isTransfer (not this) is what actually excludes a
  // row from budget math.
  //
  // Correct ONLY from the perspective of a non-pool account: CRDT arriving
  // at checking (sourced from the pool) IS a withdrawal. But when the
  // account CURRENTLY being synced is itself the pool (e.g. syncing
  // "Подушка"'s own feed), the exact same formula is backwards — CRDT
  // arriving AT the pool is a DEPOSIT, not a withdrawal. Flipped below,
  // once we know whether this row is even landing in a savings-mapped
  // transfer category, for the account that isn't the reference side.
  let savingsWithdrawal = txType === 'income';

  // Is the OTHER side of this transaction one of this same user's own known
  // accounts (or a household member's hand-added pot)? DBIT's counterparty
  // is who received it (creditor_account); CRDT's is who sent it
  // (debtor_account) — the account being synced is never its own
  // counterparty, so no need to exclude it explicitly.
  // Computed BEFORE the dedup check below (moved there deliberately — see
  // its own comment on why a self-transfer's account numbers can arrive
  // only on a LATER re-fetch of the same already-stored transaction).
  const counterpartAccount = txType === 'expense' ? item.creditor_account : item.debtor_account;
  const transferAccountId = await findTransferCounterpartAccountId(userId, householdId, counterpartAccount);
  const counterpartyAccount = normalizeAccount(counterpartAccount);

  let existing = await prisma.transaction.findFirst({
    where: { userId, sbTransactionId: storageKey },
    select: { id: true, isTransfer: true, categoryId: true, savingsWithdrawal: true, categorySource: true, details: true, merchantText: true },
  });
  // Deleted by the person earlier — see DeletedBankTransaction. The occurrence
  // counter was already bumped above, so later same-signature items keep their
  // slots. Checked before the rebooked-placeholder logic so a deleted row's
  // key is never re-claimed by (or re-created from) a re-delivery.
  if (!existing) {
    const deleted = await prisma.deletedBankTransaction.findUnique({
      where: { userId_source_bankKey: { userId, source: 'sparebank', bankKey: storageKey } },
      select: { id: true },
    });
    if (deleted) return { status: 'skipped_duplicate' };
  }
  // Date-shifted re-delivery of a weekend placeholder (see
  // findRebookedPlaceholder). The claimed row is re-keyed to this item's key —
  // so every later re-fetch of it is an ordinary duplicate hit — and takes the
  // bank's text. Its DATE follows the booking date only inside the same month:
  // the row then matches the statement and its own key, but a re-booking never
  // moves a transfer across a month boundary the person already budgeted in.
  // Category/transfer flags are left to the ordinary reconcile logic below, so
  // both legs of a pool pair keep exactly the counted/excluded split they had.
  let rebooked = false;
  if (!existing && !looksLikeUnresolvedInternalTransfer(details)) {
    const placeholder = await findRebookedPlaceholder(userId, selfAccountId, item.credit_debit_indicator, amountOriginal, date, merchantText, occurrenceCounts);
    if (placeholder) {
      const sameMonth = placeholder.date.getUTCFullYear() === date.getUTCFullYear() && placeholder.date.getUTCMonth() === date.getUTCMonth();
      // details is also the person's editable comment: refreshed only while it
      // still equals the bank text it was filed with (null merchantText = a
      // pre-merchantText row, never hand-edited under the sync's own rules).
      const detailsUntouched = placeholder.merchantText === null || placeholder.details === placeholder.merchantText;
      try {
        // One transaction: a main row re-keyed without its `~pair` leg would never be fixed by a later sync.
        const count = await prisma.$transaction(async tx => {
          const { count } = await tx.transaction.updateMany({
            where: { id: placeholder.id, sbTransactionId: placeholder.sbTransactionId, AND: [NOT_MANUAL] },
            data: { sbTransactionId: storageKey, ...(sameMonth ? { date } : {}), sbCounterparty: counterparty || null, ...(counterpartyAccount ? { sbCounterpartyAccount: counterpartyAccount } : {}), merchantText, ...(detailsUntouched ? { details } : {}) },
          });
          // The companion leg (if any) follows its main row's key.
          if (count === 1 && placeholder.sbTransactionId) await tx.transaction.updateMany({ where: { userId, sbTransactionId: `${placeholder.sbTransactionId}~pair` }, data: { sbTransactionId: `${storageKey}~pair` } });
          return count;
        }, TX_OPTIONS);
        if (count === 1) {
          rebooked = true;
          existing = { ...placeholder, details: detailsUntouched ? details : placeholder.details, merchantText };
        }
      } catch (e: any) {
        // Lost a race with an overlapping sync that stored this key first.
        if (e?.code === 'P2002') return { status: 'skipped_duplicate' };
        throw e;
      }
    }
  }
  // Reconciliation, not just a duplicate skip. FOUND LIVE 2026-08-28: a
  // same-person Основний<->Подушка transfer's FIRST sync recorded
  // creditor_account/debtor_account both empty — SpareBank 1 hadn't
  // resolved the counterparty account yet, only a generic placeholder
  // description ("Overførsel mellom egne konti i Mobilbank, forfall i
  // dag", same enrichment-arrives-later shape as stripCardAuthEnvelope's
  // own precedent). transferAccountId came back null, isTransfer stayed
  // false, and the row landed as an ordinary expense/income pair instead
  // of a detected transfer. RECONCILIATION_OVERLAP_DAYS exists exactly to
  // re-fetch this window and catch data that settles/enriches late — but
  // the OLD dedup check exited on `existing` before any of that logic ever
  // ran, so the later-arriving account numbers had nowhere to land; the
  // pair just stayed silently mis-detected forever.
  //
  // Only reconsider when there's actually something new to act on (still
  // not a transfer, AND the account now resolves) — every other duplicate
  // hit (the overwhelming majority of re-fetches) still exits immediately
  // below, without re-running guessCategoryId (which can reach an LLM
  // tier) for rows that already have a perfectly good, unrelated category.
  //
  // The account-number path above isn't the only way this can newly have
  // something to act on: `looksLikeUnresolvedInternalTransfer` below covers
  // the case where the account number NEVER resolves at all (confirmed
  // live: still null 10+ days later, transferAccountId's OWN
  // re-fetch window long since closed) — a stored row with that placeholder
  // text and still isTransfer:false deserves the same re-check chance,
  // bounded the exact same way (only re-fetched while still within the
  // sync's own overlap window).
  //
  // A hand-edited row ('manual', set by the PUT route on ANY manual change —
  // category, transfer flag, direction or text) is never reconsidered: this
  // path rewrites category/isTransfer/direction/details, i.e. exactly what a
  // person may have just fixed, and it re-fires on every sync inside the
  // overlap window. Treated as a plain duplicate.
  //
  // 2026-10: a placeholder row whose pool leg is now decidable (see
  // resolveUnresolvedPoolLeg) is reconsidered EVEN when it is already
  // isTransfer — the live bug left both legs excluded, which the check above
  // would never revisit. Safe against the "re-processed and corrupted" class:
  // that branch never reaches guessCategoryId/LLM, and the 'changed' check
  // below still turns an unchanged result into a plain duplicate.
  const unresolvedPoolLeg = transferAccountId === null && looksLikeUnresolvedInternalTransfer(details)
    ? await resolveUnresolvedPoolLeg(userId, selfAccountId, item.credit_debit_indicator, dateStr, amountOriginal, occurrence)
    : null;
  const needsReconciliation = existing !== null && existing.categorySource !== 'manual' &&
    (unresolvedPoolLeg !== null || (!existing.isTransfer && (transferAccountId !== null || looksLikeUnresolvedInternalTransfer(details))));
  if (existing && !needsReconciliation) return rebooked ? { status: 'reconciled', id: existing.id } : { status: 'skipped_duplicate' };

  // A category the person picked for this purchase while it was still a card reservation
  // (PendingCategoryIntent, bank 'sparebank'): looked up only for a brand-new expense row,
  // BEFORE guessing so no LLM tier runs for it. Same shape as monoIngest; the match is
  // merchantText (= the reservation's sbDescription) + amount ±3% + date window, see holdMatch.
  const intent = !existing && txType === 'expense'
    ? matchIntent(await prisma.pendingCategoryIntent.findMany({ where: { userId, householdId, bank: 'sparebank' } }),
        { id: storageKey, description: merchantText, amount, time: date }, SB_TOLERANCE)
    : null;
  const intentCat = intent ? await prisma.category.findFirst({
    where: { id: intent.categoryId, householdId, isActive: true, type: { in: ['expense', 'savings'] } },
    select: { id: true },
  }) : null;

  let isTransfer: boolean;
  let categoryId: number;
  let categorySource: string | null = null; // only the no-transfer-match branch below actually runs guessCategoryId
  let guessed = false; // set only by the guessCategoryId branch: the only one travel mode may override
  let companionCategoryId: number | null = null; // see the pool -> manual pool note in the transfer branch

  if (transferAccountId !== null) {
    // Known movement between this user's own accounts. Ф2 (2026-08-29): ask
    // the two real SparebankAccount rows directly whether either of them IS
    // a tracked savings pool (SparebankAccount.categoryId, set once by the
    // user in Settings) — an explicit fact, not a guess. Replaces the old
    // MonoCategoryRule text-match ("does a learned rule for this
    // counterparty's name point at a savings category?") and the ordinal
    // id-comparison hack for which side is the pool — see
    // SparebankAccount.categoryId's own schema comment for the whole
    // history of what this used to get wrong.
    const [selfAcct, counterpartAcct] = await Promise.all([
      prisma.sparebankAccount.findUnique({ where: { id: selfAccountId }, select: { categoryId: true, category: { select: { isActive: true, type: true } } } }),
      prisma.sparebankAccount.findUnique({ where: { id: transferAccountId }, select: { accountUid: true, categoryId: true, category: { select: { isActive: true, type: true } } } }),
    ]);
    const selfIsPool = !!(selfAcct?.categoryId && selfAcct.category?.isActive && selfAcct.category.type === 'savings');
    const counterpartIsPool = !!(counterpartAcct?.categoryId && counterpartAcct.category?.isActive && counterpartAcct.category.type === 'savings');
    // Both sides mapped to a pool is a genuinely odd setup (not the normal
    // checking<->pillow shape) — prefer this account's own mapping rather
    // than silently pick one; not worth modeling further until it's a real
    // household's actual setup.
    const poolCategoryId = selfIsPool ? selfAcct!.categoryId! : counterpartIsPool ? counterpartAcct!.categoryId! : null;
    // Pool -> hand-added pool (e.g. Подушка -> BSU): the manual account is never synced, so its leg never arrives.
    if (selfIsPool && counterpartIsPool && counterpartAcct!.accountUid.startsWith('manual:')) companionCategoryId = counterpartAcct!.categoryId!;

    if (poolCategoryId !== null) {
      if (selfIsPool) savingsWithdrawal = !savingsWithdrawal;
      const oppositeIndicator = item.credit_debit_indicator === 'CRDT' ? 'DBIT' : 'CRDT';
      const mirrorKey = `${buildSbContentKeyBase(transferAccountId, dateStr, oppositeIndicator, amountOriginal)}#${occurrence}`;
      const mirrorId = await findSavingsTransferMirror(userId, poolCategoryId, savingsWithdrawal, mirrorKey);
      categoryId = poolCategoryId;
      // Only the SECOND leg to actually sync gets excluded — see
      // findSavingsTransferMirror's own comment on why blindly excluding
      // BOTH sides would drop a real deposit/withdrawal from the total.
      isTransfer = mirrorId !== null;
    } else {
      // Neither account is mapped to a tracked pool — still a same-person
      // account movement, but we don't know which pool (if any) it should
      // reduce/increase, so file it separately rather than guessing. Map
      // one of the two accounts to a savings category in Settings to fix
      // this for good, instead of a per-transaction correction.
      isTransfer = true;
      categoryId = (await prisma.category.upsert({
        where: { householdId_name_type: { householdId, name: TRANSFER_CATEGORY_NAME, type: TRANSFER_CATEGORY_TYPE } },
        update: {},
        create: { householdId, name: TRANSFER_CATEGORY_NAME, type: TRANSFER_CATEGORY_TYPE, color: '#64748B', icon: 'wallet' },
        select: { id: true },
      })).id;
    }
  } else if (unresolvedPoolLeg) {
    // Pool placeholder transfer — decided structurally, never guessed.
    categoryId = unresolvedPoolLeg.categoryId;
    isTransfer = unresolvedPoolLeg.isTransfer;
    savingsWithdrawal = unresolvedPoolLeg.savingsWithdrawal;
  } else if (intent && intentCat) {
    // Transfer detection above wins; otherwise: 'all' also taught the merchant rule ('rule'),
    // 'one' is a human one-off ('manual') that no matcher/sweep may override.
    categoryId = intentCat.id;
    categorySource = intent.scope === 'all' ? 'rule' : 'manual';
    isTransfer = false;
  } else {
    // A learned rule can resolve to a 'transfer'-type category — then the row
    // must be excluded from totals too (guessCategoryId's own isTransfer).
    ({ categoryId, source: categorySource, isTransfer } = await guessCategoryId(householdId, userId, txType, merchantKey, undefined,
      () => guessFromBillHistory(householdId, txType, counterparty, merchantText, counterpartyAccount, amount, date, existing?.id)));
    guessed = true;
  }

  // Cross-bank same-person transfer (e.g. a Paysend top-up landing on the
  // household's own Monobank account) — see transferDetect.ts's own
  // comment. Only attempted when this isn't already a known SpareBank-
  // internal movement (transferAccountId above), and deliberately doesn't
  // touch categoryId: this row keeps whatever the user taught it (e.g.
  // "Враховано деінде").
  let crossBankMatchId: number | null = null;
  if (!isTransfer && looksLikeTransferIntermediary(merchantKey)) {
    crossBankMatchId = await findCrossBankTransferMatch(userId, 'sparebank', txType, amount, date);
    if (crossBankMatchId) {
      // The outgoing leg on a POOL account is the real pool withdrawal: it
      // stays counted in the pool category and the incoming Monobank leg is the
      // excluded one (settleCrossBankPartner does the same from the Mono side).
      // Ordinary account -> both legs excluded, as before.
      const poolCategoryId = txType === 'expense' ? await poolCategoryIdOf(selfAccountId) : null;
      if (poolCategoryId !== null) {
        categoryId = poolCategoryId;
        categorySource = null;
        savingsWithdrawal = true;
      } else {
        isTransfer = true;
      }
    }
  }

  // Same-bank internal transfer whose account numbers never arrived at all
  // — see transferDetect.ts's own comment on findUnresolvedInternalTransferMatch
  // for the real incident and why this is safe to act on from the
  // placeholder text alone. excludeId matters here specifically on the
  // reconcile path: `existing` already sits in the DB with this exact
  // amount/date/text, so without excluding it, a stuck row with no real
  // sibling yet would "match" itself.
  // The sibling is NEVER flipped when it is the counted savings-pool leg (and
  // this row isn't flipped when IT is) — see findUnresolvedInternalTransferMatch.
  let unresolvedInternalMatchId: number | null = null;
  if (!unresolvedPoolLeg && !isTransfer && looksLikeUnresolvedInternalTransfer(details)) {
    const m = await findUnresolvedInternalTransferMatch(userId, amount, date, categoryId, selfAccountId, item.credit_debit_indicator, existing?.id);
    if (m) {
      if (m.flipSelf) isTransfer = true;
      if (m.flipSibling) unresolvedInternalMatchId = m.siblingId;
    }
  }

  // `date` is only when the bank booked it; a new card purchase is stored on the day it was made
  // (lib/purchaseDate). Keys, intents, transfer matching and companion legs stay on the booking date.
  let purchaseDate: Date | null = null;
  let reservation: SeenReservation | null = null;
  if (!existing && txType === 'expense' && !isTransfer && transferAccountId === null && !unresolvedPoolLeg) {
    // Looked up even when stamped: a leftover reservation would later date another purchase.
    const seen = parseSeen((await prisma.appSetting.findUnique({ where: { key: sbSeenKey(userId) } }))?.value).items;
    reservation = seen[findSeen(seen, { text: merchantText, nok: amountOriginal, bookingDate: date })] ?? null;
    purchaseDate = stampDate((item.remittance_information ?? []).join(' ').trim(), date)
      ?? (reservation ? new Date(reservation.time * 1000) : null);
  }
  const storedDate = purchaseDate ?? date;

  // Travel mode — new rows only (a reconcile must never re-file a stored row), and
  // after every transfer check above so a transfer is never a trip purchase.
  let trip: Awaited<ReturnType<typeof travelOverride>> = null;
  if (guessed && !existing && !isTransfer && txType === 'expense' && categorySource) {
    trip = await travelOverride({ householdId, account: `sb:${selfAccountId}`, bookedOnly: !purchaseDate, date: storedDate, key: merchantKey, guess: { categoryId, source: categorySource }, counterpartyAccount });
    if (trip) { categoryId = trip.categoryId; categorySource = 'travel'; }
  }

  if (existing) {
    // Reconciling an already-stored row (see the `needsReconciliation`
    // comment above). Only actually write when the freshly computed result
    // DIFFERS from what's stored — this row will keep re-entering this
    // branch on every future sync (transferAccountId resolves every time
    // once the accounts are known; that's not something that stops being
    // true), so treating every re-entry as a real change is what let a
    // correctly-resolved row get re-processed and corrupted the next day
    // (see findSavingsTransferMirror's own comment on the exact incident).
    // A no-op recompute now behaves exactly like an ordinary duplicate hit.
    return prisma.$transaction(async (tx): Promise<IngestOutcome> => {
      if (unresolvedPoolLeg?.mirrorId) await mirrorPoolSibling(unresolvedPoolLeg.mirrorId, categoryId, savingsWithdrawal, tx);
      // Before the no-change return: a placeholder that only now resolves to the hand-added pot still owes its deposit leg.
      const extraIds = companionCategoryId !== null
        ? await ensureCompanionLeg(userId, householdId, storageKey, { date, categoryId: companionCategoryId, amount, details, savingsWithdrawal: !savingsWithdrawal }, tx)
        : [];
      const changed = existing.categoryId !== categoryId || existing.isTransfer !== isTransfer || existing.savingsWithdrawal !== savingsWithdrawal;
      if (!changed) return rebooked ? { status: 'reconciled', id: existing.id, extraIds } : { status: 'skipped_duplicate', extraIds };
      await tx.transaction.update({
        where: { id: existing.id },
        data: {
          categoryId, categorySource, isTransfer, savingsWithdrawal, sbCounterparty: counterparty || null,
          ...(counterpartyAccount ? { sbCounterpartyAccount: counterpartyAccount } : {}),
          // merchantText is always refreshed. details is also the user's editable
          // comment, so the bank's text replaces it only while it still equals
          // the previous merchantText (never edited) — otherwise a sync would
          // clobber the user's comment.
          merchantText,
          ...(existing.merchantText !== null && existing.details === existing.merchantText ? { details } : {}),
        },
      });
      if (crossBankMatchId) {
        await flipPartner(crossBankMatchId, tx);
        await ensureCrossBankFee(existing.id, crossBankMatchId, tx);
      }
      if (unresolvedInternalMatchId) {
        await flipPartner(unresolvedInternalMatchId, tx);
      }
      return { status: 'reconciled', id: existing.id, extraIds };
    }, TX_OPTIONS);
  }

  // Same double-count guard as Ф5 (Monobank) — a sparebank transaction
  // landing in a category+month that already has an Excel-imported row is a
  // real signal two independent writers might be recording the same event.
  const monthStart = new Date(Date.UTC(storedDate.getUTCFullYear(), storedDate.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(storedDate.getUTCFullYear(), storedDate.getUTCMonth() + 1, 1));
  const possibleDup = await prisma.transaction.findFirst({
    where: {
      householdId,
      categoryId,
      date: { gte: monthStart, lt: monthEnd },
      details: '[імпорт]',
    },
  });

  // All-or-nothing: a throw rolls the main row back too, so the item is skipped (sync not marked complete) and the next
  // sync retries all of it, instead of finding a stored main row with a partner leg or fee missing.
  try {
    return await prisma.$transaction(async (tx): Promise<IngestOutcome> => {
      const created = await tx.transaction.create({
        data: {
          householdId,
          date: storedDate,
          categoryId,
          categorySource,
          ...(trip ? { tripId: trip.tripId, tripPrevCategoryId: trip.prevCategoryId, tripPrevCategorySource: trip.prevSource } : {}),
          amount,
          details,
          merchantText,
          userId,
          source: 'sparebank',
          possibleDuplicateOf: possibleDup?.id ?? null,
          sbTransactionId: storageKey,
          sbCounterparty: counterparty || null,
          sbCounterpartyAccount: counterpartyAccount,
          savingsWithdrawal,
          isTransfer,
        },
        select: { id: true },
      });

      const extraIds = companionCategoryId !== null
        ? await ensureCompanionLeg(userId, householdId, storageKey, { date, categoryId: companionCategoryId, amount, details, savingsWithdrawal: !savingsWithdrawal }, tx)
        : [];

      // Consumed only when its category was usable (a rejected one expires instead of being lost).
      if (intent && intentCat) await tx.pendingCategoryIntent.deleteMany({ where: { id: intent.id } });

      // One reservation dates one purchase. Re-read here: the fetch may have rewritten the list meanwhile.
      if (reservation) {
        const key = sbSeenKey(userId);
        const current = parseSeen((await tx.appSetting.findUnique({ where: { key } }))?.value);
        const i = current.items.findIndex(r => r.time === reservation.time && r.nok === reservation.nok && r.text === reservation.text);
        if (i >= 0) {
          current.items.splice(i, 1);
          await tx.appSetting.update({ where: { key }, data: { value: JSON.stringify(current) } });
        }
      }

      // Cross-bank match: only flip isTransfer on the other leg (Monobank side),
      // never its category — see transferDetect.ts's own comment on why.
      if (crossBankMatchId) {
        await flipPartner(crossBankMatchId, tx);
        await ensureCrossBankFee(created.id, crossBankMatchId, tx);
      }
      // Same-bank unresolved-account match — same "only flip isTransfer, never
      // touch categoryId" rule, for the same reason: the sibling already
      // resolved to whatever it resolved to, and this fix's whole job is to
      // stop excluding it from being a transfer, not to relitigate its category.
      if (unresolvedInternalMatchId) {
        await flipPartner(unresolvedInternalMatchId, tx);
      }
      // Pool placeholder transfer created AFTER its mirror leg was already stored.
      if (unresolvedPoolLeg?.mirrorId) await mirrorPoolSibling(unresolvedPoolLeg.mirrorId, categoryId, savingsWithdrawal, tx);

      return { status: 'created', id: created.id, extraIds };
    }, TX_OPTIONS);
  } catch (e: any) {
    // Same race as monoIngest — two overlapping syncs can both pass the
    // findUnique check before either commits; the loser hits P2002, which is
    // a benign "someone else already recorded this" outcome, not an error.
    if (e?.code === 'P2002') return { status: 'skipped_duplicate' };
    throw e;
  }
}
