import { prisma } from '@/lib/prisma';
import { notifyHousehold } from '@/lib/telegramBot';
import { getCachedExchangeRate, ISO_4217, type MonoClientInfo } from '@/lib/monobank';
import { formatMoney, getCurrencyInfo } from '@/lib/currencies';
import { isBudgetRelevant, freeBalanceDelta } from '@/lib/budgetRules';

// Catches what no single matcher can: money that really sits on the accounts versus what the app thinks is free
// (missed or double-counted rows, a transfer booked as income — the 2026-12-11 exchange was found by hand).
// drift = real - booked is only meaningful as a CHANGE, so a baseline is kept; a change counts only after it
// persisted over three daily checks, which is what filters ordinary bank settlement lag.
const DRIFT_THRESHOLD = 1000; // household currency
const DRIFT_CHECKS = 3;
const GATE_MS = 20 * 3600 * 1000; // at most about one check a day (the cron fires several times)
const STALE_MS = 36 * 3600 * 1000; // a balance older than this is not "real" any more: skip the check
const PENDING_MAX_MS = 24 * 3600 * 1000; // same cut-off the pending lists use for a stale cache

export interface DriftState { baseline: number; since: string; streak: number }

// Pure decision. First call only seeds the baseline. After DRIFT_CHECKS consecutive checks further than the
// threshold from it, alert once and re-baseline on the current drift.
export function driftStep(state: DriftState | null, drift: number, today: string): { state: DriftState; alert: { change: number; since: string } | null } {
  if (!state) return { state: { baseline: drift, since: today, streak: 0 }, alert: null };
  const streak = Math.abs(drift - state.baseline) > DRIFT_THRESHOLD ? state.streak + 1 : 0;
  if (streak < DRIFT_CHECKS) return { state: { ...state, streak }, alert: null };
  return { state: { baseline: drift, since: today, streak: 0 }, alert: { change: Math.round((drift - state.baseline) * 100) / 100, since: state.since } };
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const dm = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;

// What the accounts hold in the household currency, or null when any balance is missing/stale/unconvertible.
async function realBalance(hid: number, ccy: string): Promise<number | null> {
  const users = await prisma.user.findMany({
    where: { householdId: hid },
    select: {
      id: true, monoTokenEnc: true, monoAccountId: true, monoBalanceAmount: true, monoBalanceCurrency: true, monoBalanceFetchedAt: true,
      // savings pools are not free money (cumBalance subtracts them), so only accounts without a pool category
      sparebankAccounts: { where: { syncEnabled: true, categoryId: null }, select: { balanceAmount: true, balanceCurrency: true, balanceFetchedAt: true } },
    },
  });
  const items: { amount: number | null; numeric: number; at: Date | null }[] = []; // numeric ISO 4217
  for (const u of users) {
    if (u.monoTokenEnc && u.monoAccountId) {
      items.push({ amount: u.monoBalanceAmount, numeric: getCurrencyInfo(u.monoBalanceCurrency ?? 'UAH').numeric, at: u.monoBalanceFetchedAt });
      // Currency accounts are own money too (a top-up leaves them); the cache is what client-info last listed.
      const row = await prisma.appSetting.findUnique({ where: { key: `monoClientInfo:${u.id}` } });
      const cache = row ? JSON.parse(row.value) as { at: number; info: MonoClientInfo } : null;
      if (!cache || Date.now() - cache.at > STALE_MS) return null;
      for (const a of cache.info.accounts) {
        if (a.id !== u.monoAccountId && a.currencyCode !== ISO_4217.UAH && a.type !== 'fop') items.push({ amount: a.balance / 100, numeric: a.currencyCode, at: new Date(cache.at) });
      }
    }
    for (const a of u.sparebankAccounts) items.push({ amount: a.balanceAmount, numeric: getCurrencyInfo(a.balanceCurrency ?? 'NOK').numeric, at: a.balanceFetchedAt });
  }
  if (items.length === 0) return null;
  let total = 0;
  for (const i of items) {
    if (i.amount == null || !i.at || Date.now() - i.at.getTime() > STALE_MS) return null;
    const target = getCurrencyInfo(ccy).numeric;
    const rate = i.numeric === target ? 1 : await getCachedExchangeRate(i.numeric, target);
    if (rate === null) return null;
    total += i.amount * rate;
  }
  return r2(total);
}

// All-time free balance exactly as api/stats computes cumBalance, plus the cached pending operations with the same
// sign rules as the dashboard's pendingNet (a debit lowers it; an incoming SpareBank one raises it, a Monobank one never).
async function bookedBalance(hid: number): Promise<number> {
  const txs = await prisma.transaction.findMany({
    where: { householdId: hid },
    select: { amount: true, isTransfer: true, poolCorrection: true, savingsWithdrawal: true, category: { select: { type: true } } },
  });
  let booked = txs.filter(isBudgetRelevant).reduce((s, t) => s + freeBalanceDelta(t), 0);
  const users = await prisma.user.findMany({ where: { householdId: hid }, select: { id: true } });
  for (const bank of ['mono', 'sb'] as const) {
    const rows = await prisma.appSetting.findMany({ where: { key: { in: users.map(u => `${bank}Pending:${u.id}`) } } });
    for (const r of rows) {
      const c = JSON.parse(r.value) as { items?: { amount: number; credit?: true }[]; fetchedAt: number; error?: boolean };
      if (c.error || Date.now() - c.fetchedAt > PENDING_MAX_MS) continue;
      for (const p of c.items ?? []) booked += p.credit ? (bank === 'mono' ? 0 : p.amount) : -p.amount;
    }
  }
  return r2(booked);
}

// Never throws. Called at the end of the cron, per household.
export async function runBalanceDriftIfDue(hid: number): Promise<void> {
  try {
    const key = `balanceDrift:${hid}`;
    const row = await prisma.appSetting.findUnique({ where: { key } });
    const saved = row ? JSON.parse(row.value) as { state: DriftState; lastRunAt: string } : null;
    if (saved && Date.now() - new Date(saved.lastRunAt).getTime() < GATE_MS) return;

    const ccy = (await prisma.household.findUnique({ where: { id: hid }, select: { currency: true } }))?.currency ?? 'NOK';
    const real = await realBalance(hid, ccy);
    if (real === null) return; // not counted as a check: retried on the next fire
    const booked = await bookedBalance(hid);
    const step = driftStep(saved?.state ?? null, r2(real - booked), new Date().toISOString().slice(0, 10));
    const value = JSON.stringify({ state: step.state, lastRunAt: new Date().toISOString() });
    await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } }); // before the alert: it goes out once
    if (step.alert) {
      const { change, since } = step.alert;
      await notifyHousehold(hid, `Баланс на рахунках: ${formatMoney(real, ccy)}, а застосунок вважає вільними ${booked < 0 ? '−' : ''}${formatMoney(booked, ccy)}. З ${dm(since)} розбіжність змінилась на ${formatMoney(change, ccy)}: ${change > 0 ? 'на рахунках стало більше, ніж в обліку' : 'в обліку стало більше, ніж на рахунках'}. Можливо, операцію пропущено або пораховано двічі, або переказ записано як дохід.`);
    }
  } catch (e) {
    console.error('[balanceDrift] check failed for household', hid, e);
  }
}
