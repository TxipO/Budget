import { prisma } from '@/lib/prisma';
import { decrypt } from '@/lib/crypto';
import { getClientInfo, cacheClientInfo, pickMonoAccount, findMonoClientConflict, recordMonoSyncError, MonobankError, type MonoClientInfo } from '@/lib/monobank';
import { notifyHousehold } from '@/lib/telegramBot';
import { MONO_CCY_NAMES } from '@/lib/monoIngest';

// Reads the tracked card's balance from Monobank's client-info and stores it on
// the User row (monoBalance*). One call, ~1/60s per token at Monobank's end.
// NEVER throws — same contract as lib/sparebankBalances.ts: a balance is a
// nice-to-have riding on a sync/cron, never a reason to fail it. The amount is
// in the ACCOUNT's own currency (UAH for a normal card), not the household's.
export interface MonoBalanceResult {
  ok: boolean;
  amount: number | null;
  currency: string | null;
  status?: number; // Monobank HTTP status of a failed call (429 = rate-limited)
  error?: string;
}

// `prefetched`: a client-info the caller just fetched (saves a call into Monobank's 1/60s limit).
export async function refreshMonoBalance(userId: number, prefetched?: MonoClientInfo): Promise<MonoBalanceResult> {
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { monoTokenEnc: true, monoAccountId: true, monoClientId: true, householdId: true, name: true } });
    if (!user?.monoTokenEnc) return { ok: false, amount: null, currency: null, error: 'not connected' };
    const info = prefetched ?? await getClientInfo(decrypt(user.monoTokenEnc));
    await cacheClientInfo(userId, info).catch(e => console.error('[monoBalance] client-info cache failed for user', userId, e));
    // Backfill/guard for users connected before monoClientId existed (both rows
    // were null, so connect's conflict check could never fire). Fail-open: a
    // clash only alerts (once per user+clientId), it never blocks the sync.
    if (!user.monoClientId && info.clientId) {
      try {
        const other = await findMonoClientConflict(info.clientId, userId);
        if (other === null) {
          await prisma.user.update({ where: { id: userId }, data: { monoClientId: info.clientId } });
        } else {
          console.error('[monoBalance] same Monobank clientId bound to users', userId, 'and', other);
          const key = `monoClientConflict:${userId}`;
          const seen = await prisma.appSetting.findUnique({ where: { key } });
          if (user.householdId && seen?.value !== info.clientId) {
            await notifyHousehold(user.householdId, `⚠️ Один і той самий акаунт Monobank підключено двом користувачам (${user.name} і користувач #${other}) — транзакції можуть потрапляти не тому власнику. Перепідключіть Monobank лише в одного.`);
            await prisma.appSetting.upsert({ where: { key }, create: { key, value: info.clientId }, update: { value: info.clientId } });
          }
        }
      } catch (e) {
        console.error('[monoBalance] clientId guard failed for user', userId, e);
      }
    }
    const accounts = info.accounts ?? [];
    // A stored card id that client-info no longer lists (reissued/closed card) must
    // NOT silently fall back to another account — that masked a dead statement id
    // for 8 days (2026-11-11). pickMonoAccount only for users with no stored id.
    const account = user.monoAccountId ? accounts.find(a => a.id === user.monoAccountId) : pickMonoAccount(accounts);
    if (user.monoAccountId && !account) {
      const msg = 'картку/рахунок Monobank не знайдено — перепідключіть Monobank у Налаштуваннях';
      console.error('[monoBalance] stored account …' + user.monoAccountId.slice(-4), 'not in client-info for user', userId);
      await recordMonoSyncError(userId, msg);
      const key = `monoAccountMissing:${userId}`;
      const seen = await prisma.appSetting.findUnique({ where: { key } });
      if (user.householdId && seen?.value !== user.monoAccountId) {
        await notifyHousehold(user.householdId, `⚠️ Monobank (${user.name}): ${msg}.`);
        await prisma.appSetting.upsert({ where: { key }, create: { key, value: user.monoAccountId }, update: { value: user.monoAccountId } });
      }
      return { ok: false, amount: null, currency: null, error: msg };
    }
    if (!account || !Number.isFinite(account.balance)) return { ok: false, amount: null, currency: null, error: 'no account' };
    const amount = Math.round(account.balance) / 100; // kopecks -> UAH, exactly 2 decimals
    const currency = MONO_CCY_NAMES[account.currencyCode] ?? String(account.currencyCode);
    await prisma.user.update({
      where: { id: userId },
      data: { monoBalanceAmount: amount, monoBalanceCurrency: currency, monoBalanceFetchedAt: new Date() },
    });
    return { ok: true, amount, currency };
  } catch (e) {
    console.error('[monoBalance] failed for user', userId, e instanceof MonobankError ? `${e.status} ${e.message}` : e);
    if (e instanceof MonobankError) return { ok: false, amount: null, currency: null, status: e.status, error: e.message };
    return { ok: false, amount: null, currency: null };
  }
}

// Cron entry: every connected user whose stored balance is older than maxAgeMs
// (or never fetched), sequentially, each isolated. Independent of SpareBank
// settings — a Monobank-only user has no row in the SpareBank cron query.
// userIds narrows the scan (tests; the cron passes nothing = everyone).
// Summary rows carry no amounts (the cron response lands in Actions logs).
export const MONO_BALANCE_MAX_AGE_MS = 5 * 3600 * 1000;

export async function refreshStaleMonoBalances(opts?: { maxAgeMs?: number; userIds?: number[] }) {
  const cutoff = new Date(Date.now() - (opts?.maxAgeMs ?? MONO_BALANCE_MAX_AGE_MS));
  const users = await prisma.user.findMany({
    where: {
      monoTokenEnc: { not: null },
      ...(opts?.userIds ? { id: { in: opts.userIds } } : {}),
      OR: [{ monoBalanceFetchedAt: null }, { monoBalanceFetchedAt: { lt: cutoff } }],
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  const out: Array<{ userId: number; ok: boolean; status?: number }> = [];
  for (const u of users) {
    const r = await refreshMonoBalance(u.id);
    out.push({ userId: u.id, ok: r.ok, ...(r.status ? { status: r.status } : {}) });
  }
  return out;
}
