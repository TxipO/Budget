import { prisma } from '@/lib/prisma';

const BASE = 'https://api.monobank.ua';

// The webhook URL we hand to Monobank must NOT be built from req.nextUrl.origin
// (or any Host/X-Forwarded-Host-derived value) — those reflect whatever the
// caller's HTTP client sent and aren't guaranteed to match the real deployment
// domain. An authenticated session tricked into calling /api/monobank/connect
// with a spoofed Host header could register the webhook against an
// attacker-controlled domain, leaking every future transaction (merchant,
// amount, category) to it indefinitely. Vercel's own system env vars are
// injected at the platform level, not derived from any request, so they
// can't be spoofed the same way.
export function getAppOrigin(): string {
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return 'http://localhost:3000'; // local dev only — Monobank can't reach this regardless
}

export class MonobankError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

async function call(path: string, token: string, init?: RequestInit) {
  const unreachable = () => new MonobankError('Monobank не відповідає — спробуйте пізніше', 504);
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'X-Token': token, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => { throw unreachable(); });
  // Monobank answers errors with {"errorDescription": "..."} — keep it (short,
  // one line, token scrubbed) instead of a bare status, and log it with the
  // account id masked.
  let desc = '';
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let raw = text;
    try { raw = JSON.parse(text)?.errorDescription ?? text; } catch { /* not JSON */ }
    desc = String(raw).split(token).join('***').replace(/\s+/g, ' ').trim().slice(0, 150);
    console.error('[monobank]', init?.method ?? 'GET', path.replace(/(\/statement\/)([^/]+)/, (_, p, id) => `${p}…${id.slice(-4)}`), res.status, desc);
  }
  if (res.status === 429) {
    throw new MonobankError('Забагато запитів до Monobank — спробуйте за хвилину', 429);
  }
  if (res.status === 403) {
    throw new MonobankError('Невалідний токен Monobank', 403);
  }
  if (!res.ok) {
    throw new MonobankError(`Monobank API помилка: ${res.status}${desc ? ` — ${desc}` : ''}`, res.status);
  }
  // The same timeout also covers a body that stalls after the headers.
  return res.json().catch(e => { throw e?.name === 'TimeoutError' ? unreachable() : e; });
}

// Never throws; null clears. Surfaced in /api/monobank/status and the dashboard
// badge — before this a failing statement fetch was swallowed by fallbacks.
export async function recordMonoSyncError(userId: number, error: string | null) {
  try {
    if (error === null) await prisma.user.updateMany({ where: { id: userId, monoLastSyncError: { not: null } }, data: { monoLastSyncError: null } });
    else await prisma.user.update({ where: { id: userId }, data: { monoLastSyncError: error } });
  } catch (e) {
    console.error('[monobank] recordMonoSyncError failed for user', userId, e);
  }
}

export interface MonoAccount {
  id: string;
  currencyCode: number; // ISO 4217 numeric, 980 = UAH
  type: string;         // 'black' | 'white' | 'platinum' | 'iron' | 'fop' | ...
  balance: number;      // kopecks
  maskedPan?: string[]; // e.g. "537541******1234"
}

export interface MonoClientInfo {
  clientId: string;
  name: string;
  accounts: MonoAccount[];
}

// One physical Monobank client must never be bound to two users: statement
// ids are global, so the second user's ingest would file the first person's
// transactions under the wrong owner (the repeated wrong-user attribution,
// 2026-10). Returns the user id already holding this clientId, or null.
// Users connected before the column existed have monoClientId null and are
// simply not checked (no backfill — it would need a live API call per user).
export async function findMonoClientConflict(clientId: string, userId: number): Promise<number | null> {
  const other = await prisma.user.findFirst({ where: { monoClientId: clientId, id: { not: userId } }, select: { id: true } });
  return other?.id ?? null;
}

export function getClientInfo(token: string): Promise<MonoClientInfo> {
  return call('/personal/client-info', token);
}

// client-info is limited to ~1 request/60s per token, and the settings picker
// needs it twice in a row (list, then save + balance refresh). Cached briefly
// in AppSetting with only the fields needed (first masked PAN, never the token).
const CLIENT_INFO_CACHE_MS = 3 * 60 * 1000;
export async function getClientInfoCached(userId: number, token: string): Promise<MonoClientInfo> {
  const key = `monoClientInfo:${userId}`;
  const row = await prisma.appSetting.findUnique({ where: { key } });
  if (row) {
    const c = JSON.parse(row.value) as { at: number; info: MonoClientInfo };
    if (Date.now() - c.at < CLIENT_INFO_CACHE_MS) return c.info;
  }
  return cacheClientInfo(userId, await getClientInfo(token));
}

// Also written on every balance refresh: balanceDrift reads the token's currency accounts from it.
export async function cacheClientInfo(userId: number, raw: MonoClientInfo): Promise<MonoClientInfo> {
  const key = `monoClientInfo:${userId}`;
  const info: MonoClientInfo = {
    clientId: raw.clientId, name: raw.name,
    accounts: (raw.accounts ?? []).map(a => ({ id: a.id, currencyCode: a.currencyCode, type: a.type, balance: a.balance, maskedPan: a.maskedPan?.slice(0, 1) })),
  };
  const value = JSON.stringify({ at: Date.now(), info });
  await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
  return info;
}

// Which of a token's accounts this app tracks by default: the UAH "black" card
// is the primary one; falls back to any UAH card, any black, then the first
// (FOP/business tokens use other types). UAH goes first because a reissued
// card made a EUR "black" account win over the main UAH card (2026-11-11).
// Only a default for connect — the settings picker lets the user choose explicitly.
export function pickMonoAccount(accounts: MonoAccount[]): MonoAccount | undefined {
  return accounts.find(a => a.type === 'black' && a.currencyCode === ISO_4217.UAH)
    ?? accounts.find(a => a.currencyCode === ISO_4217.UAH)
    ?? accounts.find(a => a.type === 'black')
    ?? accounts[0];
}

// Registers (or replaces) the webhook URL Monobank pushes new-transaction
// events to. Calling this again with a new URL overwrites the previous one —
// there's no separate "unregister"; disconnect.ts points it at a dead value.
export function setWebhook(token: string, webHookUrl: string): Promise<{ status: string }> {
  return call('/personal/webhook', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ webHookUrl }),
  });
}

// Monobank caps a single statement request to a 31-day span and rate-limits
// this endpoint to roughly 1 request per 60 seconds per token — fine for a
// manually-triggered reconciliation, not something to call on a timer.
export function getStatement(token: string, accountId: string, fromUnixSec: number, toUnixSec: number) {
  return call(`/personal/statement/${accountId}/${fromUnixSec}/${toUnixSec}`, token);
}

export const ISO_4217 = { UAH: 980, NOK: 578, USD: 840 };

// Public endpoint, no token needed. Used to convert a card purchase's own
// currency to the app's currency (kr / NOK) at import time.
export async function getExchangeRate(fromCcy: number, toCcy: number): Promise<number | null> {
  // A timeout or network failure is "no rate" too, so getCachedExchangeRate's stale fallback applies.
  let rates: { currencyCodeA: number; currencyCodeB: number; rateCross?: number; rateBuy?: number; rateSell?: number }[];
  try {
    const res = await fetch(`${BASE}/bank/currency`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    rates = await res.json();
  } catch {
    return null;
  }

  // A 0 / NaN / negative rate is "missing", not a rate (it booked amounts as 0.00).
  const firstRate = (r?: { rateCross?: number; rateBuy?: number; rateSell?: number }) =>
    [r?.rateCross, r?.rateBuy, r?.rateSell].find((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0) ?? null;

  function directOrInverse(a: number, b: number): number | null {
    const direct = firstRate(rates.find(r => r.currencyCodeA === a && r.currencyCodeB === b));
    if (direct !== null) return direct;
    const inverseRate = firstRate(rates.find(r => r.currencyCodeA === b && r.currencyCodeB === a));
    return inverseRate !== null ? 1 / inverseRate : null;
  }

  const direct = directOrInverse(fromCcy, toCcy);
  if (direct !== null) return direct;

  // Monobank's feed is UAH-centric — every currency pairs against UAH, but
  // two foreign currencies rarely pair with each other directly. Confirmed
  // live 2026-07-23: no USD<->NOK pair exists at all, despite both having
  // their own UAH pair (USD/UAH rateBuy/rateSell, NOK/UAH rateCross) — a real
  // foreign-currency card purchase (a USD-billed subscription) threw "No
  // exchange rate available" and 500'd the whole sync, silently never
  // recording that transaction via either the webhook or the sync safety
  // net. Triangulate through UAH whenever neither side already is UAH.
  if (fromCcy !== ISO_4217.UAH && toCcy !== ISO_4217.UAH) {
    const fromToUah = directOrInverse(fromCcy, ISO_4217.UAH);
    const toToUah = directOrInverse(toCcy, ISO_4217.UAH);
    if (fromToUah !== null && toToUah !== null && toToUah !== 0) return fromToUah / toToUah;
  }

  return null;
}
const FX_CACHE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
// A stale rate only cushions a short Monobank outage. Past this it is a plausible
// WRONG number (an 18-day-old USD rate was being served, 2026-11-11) — null
// instead, which every caller already treats as skip/throw and surfaces.
const FX_STALE_MAX_MS = 7 * 24 * 3600 * 1000;

// Monobank's currency endpoint has no auth but is still a live network call
// on every webhook delivery if uncached — cache in AppSetting (already used
// for the PIN hash and auth lockout) keyed by currency pair, refreshed at
// most once an hour. A stale-by-an-hour FX rate is an acceptable trade for
// not hitting an external API on every single imported transaction.
export async function getCachedExchangeRate(fromCcy: number, toCcy: number): Promise<number | null> {
  const key = `fxRate:${fromCcy}:${toCcy}`;
  const row = await prisma.appSetting.findUnique({ where: { key } });
  const parsed = row ? (JSON.parse(row.value) as { rate: number; fetchedAt: number }) : null;
  const cached = parsed && parsed.rate > 0 ? parsed : null; // a 0 cached by the old code is not a rate
  if (cached && Date.now() - cached.fetchedAt < FX_CACHE_MAX_AGE_MS) return cached.rate;
  const rate = await getExchangeRate(fromCcy, toCcy);
  if (rate === null) return cached && Date.now() - cached.fetchedAt < FX_STALE_MAX_MS ? cached.rate : null;
  await prisma.appSetting.upsert({
    where: { key },
    update: { value: JSON.stringify({ rate, fetchedAt: Date.now() }) },
    create: { key, value: JSON.stringify({ rate, fetchedAt: Date.now() }) },
  });
  return rate;
}

// First-pass category guess from the merchant category code Monobank already
// sends in the webhook payload — free, no network call, no external API.
// Standard ISO 18245 MCC codes mapped to whatever this app's own category
// names happen to be; only codes with an unambiguous, confident match to an
// existing category are included — an uncertain guess is worse than none
// (it falls through to keyword matching, then the safe fallback instead).
const MCC_CATEGORY: Record<number, string> = {
  // Їжа — grocery/food stores only (buying ingredients to cook at home)
  5411: 'Їжа', 5412: 'Їжа', 5422: 'Їжа', 5441: 'Їжа', 5451: 'Їжа',
  5462: 'Їжа', 5499: 'Їжа',
  // Балування — eating out (restaurants, bars, fast food, caterers), not
  // groceries. Was lumped into Їжа; moved out on request since "went to a
  // restaurant" and "bought groceries" are different budget categories.
  5811: 'Балування', 5812: 'Балування', 5813: 'Балування', 5814: 'Балування',
  // Медицина
  5912: 'Медицина', 8011: 'Медицина', 8021: 'Медицина', 8031: 'Медицина',
  8042: 'Медицина', 8049: 'Медицина', 8062: 'Медицина', 8071: 'Медицина', 8099: 'Медицина',
  // Комунальні
  4900: 'Комунальні', 4814: 'Комунальні',
  // Домашній хлам/одяг/etc
  5200: 'Домашній хлам/одяг/etc', 5211: 'Домашній хлам/одяг/etc', 5251: 'Домашній хлам/одяг/etc',
  5399: 'Домашній хлам/одяг/etc', 5651: 'Домашній хлам/одяг/etc', 5661: 'Домашній хлам/одяг/etc',
  5697: 'Домашній хлам/одяг/etc', 5732: 'Домашній хлам/одяг/etc',
  // Підписки
  5815: 'Підписки', 5968: 'Підписки', 4899: 'Підписки',
  // Навчання
  8211: 'Навчання', 8220: 'Навчання', 8241: 'Навчання', 8244: 'Навчання',
  8249: 'Навчання', 8299: 'Навчання',
  // Кредит
  6012: 'Кредит', 6051: 'Кредит',
  // Залежності (алкоголь/тютюн/азартні ігри)
  5921: 'Залежності', 5993: 'Залежності', 7995: 'Залежності',
  // Подарунки
  5947: 'Подарунки', 5992: 'Подарунки',
};

export function guessCategoryByMcc(mcc: number | undefined): string | null {
  return mcc ? MCC_CATEGORY[mcc] ?? null : null;
}

// Second-pass free guess: substring match against the merchant description
// Monobank sends. Deliberately conservative — only patterns that map
// confidently onto an EXISTING category name, grounded in common Ukrainian
// merchant naming (grocery chains, pharmacy chains, well-known subscription
// services). An unmatched merchant falls through to the safe fallback
// rather than getting a low-confidence guess.
// Monobank rows: merchant/store names only, real generic category words
// ("продукти", "їжа") essentially never appear in a bank statement
// description. Voice-logged rows: the sender may say the category out loud
// instead of (or as well as) a merchant name — the generic-word additions
// below (укр/рос/eng) exist for that caller and are safe for Monobank too,
// since they're not realistic merchant-name substrings.
const KEYWORD_CATEGORY: [RegExp, string][] = [
  // apotek/legekontor/tannlege added 2026-07-22 — real Norwegian merchant
  // names from SpareBank 1's first sync (BALESTRAND LEGEKONTOR, SUNNFJORD
  // APOTE..., TANNLEGANE CLEM...), the Enable Banking integration's own
  // equivalent of the аптек/pharmacy tier below.
  // apotek?/tannleg (not "apotek"/"tannlege") deliberately loose — real
  // Norwegian card statements truncate to "APOTE" and inflect to
  // "TANNLEGANE" (definite plural), neither of which contains the
  // dictionary-form word as a literal substring. Confirmed against real
  // SpareBank 1 data (SUNNFJORD APOTE..., TANNLEGANE CLEM...).
  [/аптек|pharmacy|фармаці|ліки|лекарств|medicine|apotek?|legekontor|tannleg/i, 'Медицина'],
  // "їжа"/"еда" are Ukrainian/Russian nouns with grammatical case endings
  // (їжа/їжу/їжі/їжею, еда/еды/еде/едой) — a bare "їжа" substring match
  // missed "Потратив 200 крон на їжу" entirely, since "їжу" (accusative)
  // doesn't contain "їжа" as a substring. Same bug class as the earlier
  // exact-verb-form fix in voiceParse.ts, just in the category keywords.
  // joker/coop/kiwi added 2026-07-22 — the three grocery chains that
  // covered the bulk (>60 of 170) of SpareBank 1's first sync landing in
  // "Незрозуміло": Norwegian grocery brands, no overlap with the Ukrainian
  // chains above. Word-bounded since "coop"/"kiwi" are short common words.
  [/сільпо|silpo|атб|фора|ашан|novus|варус|ваш ?формат|вест ?лайн|кошик|продукт|їж(а|і|у|ею)|ед(а|ы|е|у|ой)|food|groceries|grocery|\bjoker\b|\bcoop\b|\bkiwi\b/i, 'Їжа'],
  // Eating out, not groceries — restaurants/cafes/bars/fast food.
  [/ресторан|restaurant|кафе|cafe|café|бар\b|bar\b|паб|pub\b|суші|sushi|піцер|pizza|kebab|кебаб|grill|гриль|бургер|burger|кав'?ярн|coffee ?shop|кофейн/i, 'Балування'],
  [/netflix|spotify|youtube ?premium|apple\.com\/bill|google ?(play|one)|playstation|xbox|patreon|подпис|підписк/i, 'Підписки'],
  [/coursera|udemy|prometheus|школа|курси|university|college|навчанн|учеба|education|study/i, 'Навчання'],
  // "bet" is anchored: unanchored it hit betaling/abetong/alphabet. JS \b is
  // ASCII-only, so lookarounds on \p{L} (u flag); digits allowed after (bet365).
  [/vape|вейп|сигарет|tobacco|casino|казино|(?<!\p{L})bet(?!\p{L})|parimatch|букмекер/iu, 'Залежності'],
  [/квіти|flowers|подарун|подарок|gift/i, 'Подарунки'],
  [/zara|h&m|lc waikiki|epicentr|епіцентр|leroy merlin|ikea|одяг|взуття|одежда|clothes|clothing/i, 'Домашній хлам/одяг/etc'],
];

export function guessCategoryByKeyword(description: string): string | null {
  const text = description.toLowerCase();
  for (const [pattern, category] of KEYWORD_CATEGORY) {
    if (pattern.test(text)) return category;
  }
  return null;
}
