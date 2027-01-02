import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireHouseholdId } from '@/lib/household';
import { savingsAmount, isBudgetRelevant, comparableCutoffDay, freeBalanceDelta } from '@/lib/budgetRules';
import { computeSavingsByCategory } from '@/lib/savingsBreakdown';

const MONTHS_SHORT = ['Січ','Лют','Бер','Кві','Тра','Чер','Лип','Сер','Вер','Жов','Лис','Гру'];

// Exclusive end of the previous window, clipped to match how far `now` is into
// the current one.
function comparablePrevEnd(prevStart: Date, rangeStart: Date, now: Date): Date {
  const k = (now.getUTCFullYear() - rangeStart.getUTCFullYear()) * 12 + now.getUTCMonth() - rangeStart.getUTCMonth();
  const anchor = new Date(Date.UTC(prevStart.getUTCFullYear(), prevStart.getUTCMonth() + k, 1));
  return new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(),
    comparableCutoffDay(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, now) + 1));
}

async function sumByType(householdId: number, start: Date, end: Date) {
  const txs = await prisma.transaction.findMany({
    where: { householdId, date: { gte: start, lt: end } },
    include: { category: true, user: { select: { id: true, name: true } } },
  });
  // Every downstream consumer of the returned `txs` (expense-by-category,
  // per-user breakdown) only ever needs budget-relevant rows — an internal
  // transfer between two of the same person's own accounts (see
  // isBudgetRelevant's own comment) has no business in any of them, so it's
  // filtered out once here rather than at every call site.
  const budgetTxs = txs.filter(isBudgetRelevant);
  const income   = budgetTxs.filter(t => t.category.type === 'income')  .reduce((s, t) => s + t.amount, 0);
  const expenses = budgetTxs.filter(t => t.category.type === 'expense') .reduce((s, t) => s + t.amount, 0);
  const savings  = budgetTxs.filter(t => t.category.type === 'savings') .reduce((s, t) => s + savingsAmount(t), 0);
  const external = budgetTxs.filter(t => t.category.type === 'external').reduce((s, t) => s + t.amount, 0);
  // Deliberately from the FULL `txs`, not `budgetTxs` — isBudgetRelevant
  // excludes every 'transfer'-type row by design (see its own comment), so
  // this is the one sum that has to read type 'transfer' rows directly.
  // Transfers land in pairs (one outgoing leg, one incoming), so summing
  // both would double the real moved amount — only the outgoing
  // (savingsWithdrawal: false) leg of each pair is counted, same
  // "count each real movement once" reasoning as savingsAmount().
  const transfers = txs.filter(t => t.category.type === 'transfer' && !t.savingsWithdrawal).reduce((s, t) => s + t.amount, 0);
  const balance = budgetTxs.reduce((s, t) => s + freeBalanceDelta(t), 0);
  return { income, external, expenses, savings, transfers, balance, txs: budgetTxs };
}

export async function GET(req: NextRequest) {
  try {
  const householdId = await requireHouseholdId(req);
  if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { searchParams } = req.nextUrl;
  const now    = new Date();
  const period = searchParams.get('period') || 'month';
  // UTC getters, same as isCurrentMonth / the range boundaries below.
  const yearP  = parseInt(searchParams.get('year')  || String(now.getUTCFullYear()));
  const monthP = parseInt(searchParams.get('month') || String(now.getUTCMonth() + 1));
  const year   = Number.isFinite(yearP) ? yearP : now.getUTCFullYear();
  const month  = Number.isFinite(monthP) && monthP >= 1 && monthP <= 12 ? monthP : now.getUTCMonth() + 1;

  let rangeStart: Date;
  let rangeEnd: Date;
  let prevStart: Date;
  let prevEnd: Date;
  let trendMonths: number;

  // All range boundaries use Date.UTC so month buckets are identical no
  // matter what timezone the Node process itself is running in (local dev
  // vs Vercel's UTC) — otherwise the same transaction can land in a
  // different month depending on where the server happens to run.
  if (period === 'month') {
    rangeStart = new Date(Date.UTC(year, month - 1, 1));
    rangeEnd   = new Date(Date.UTC(year, month, 1));
    prevStart  = new Date(Date.UTC(year, month - 2, 1));
    prevEnd    = new Date(Date.UTC(year, month - 1, 1));
    trendMonths = 6;

  } else if (period === 'quarter') {
    rangeEnd   = new Date(Date.UTC(year, month, 1));
    rangeStart = new Date(Date.UTC(year, month - 3, 1));
    prevEnd    = rangeStart;
    prevStart  = new Date(Date.UTC(year, month - 6, 1));
    trendMonths = 3;
  } else if (period === '6m') {
    rangeEnd   = new Date(Date.UTC(year, month, 1));
    rangeStart = new Date(Date.UTC(year, month - 6, 1));
    prevEnd    = rangeStart;
    prevStart  = new Date(Date.UTC(year, month - 12, 1));
    trendMonths = 6;
  } else if (period === 'year') {
    rangeStart = new Date(Date.UTC(year, 0, 1));
    rangeEnd   = new Date(Date.UTC(year + 1, 0, 1));
    prevStart  = new Date(Date.UTC(year - 1, 0, 1));
    prevEnd    = new Date(Date.UTC(year, 0, 1));
    trendMonths = 12;
  } else { // all
    const first = await prisma.transaction.findFirst({ where: { householdId }, orderBy: { date: 'asc' } });
    rangeStart  = first ? new Date(Date.UTC(first.date.getUTCFullYear(), first.date.getUTCMonth(), 1)) : new Date(Date.UTC(year, 0, 1));
    rangeEnd    = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    prevStart   = rangeStart;
    prevEnd     = rangeStart;
    const diffMonths = (rangeEnd.getUTCFullYear() - rangeStart.getUTCFullYear()) * 12
                     + rangeEnd.getUTCMonth() - rangeStart.getUTCMonth();
    trendMonths = Math.max(diffMonths, 1);
  }

  // An in-progress window vs a FULL previous one reads as a huge swing and is
  // exactly the wrong kind of alarming on a reassuring dashboard: clip the
  // previous window to the same elapsed length — same number of whole months
  // in, then the same day-of-month (see comparableCutoffDay). Completed and
  // future windows are left alone.
  if (period !== 'all' && now >= rangeStart && now < rangeEnd) {
    prevEnd = comparablePrevEnd(prevStart, rangeStart, now);
  }

  // Current & previous period
  const current = await sumByType(householdId, rangeStart, rangeEnd);
  const prev    = period !== 'all' ? await sumByType(householdId, prevStart, prevEnd) : null;

  const { income, external, expenses, savings, transfers, balance, txs } = current;

  // Cumulative balance
  const allTxs = await prisma.transaction.findMany({
    where: { householdId, date: { lt: rangeEnd } },
    include: { category: true },
  });
  const cumBalance = allTxs.filter(isBudgetRelevant).reduce((s, t) => s + freeBalanceDelta(t), 0);

  // Not-earned money by category, shown next to the free balance it is part of.
  const externalAgg: Record<number, { name: string; amount: number }> = {};
  for (const t of txs.filter(t => t.category.type === 'external')) {
    (externalAgg[t.categoryId] ??= { name: t.category.name, amount: 0 }).amount += t.amount;
  }
  const externalByCategory = Object.values(externalAgg).sort((a, b) => b.amount - a.amount);

  // Category breakdown (expenses) + plan
  const expenseByCategory: Record<number, { categoryId: number; name: string; amount: number; color: string; icon: string; planned: number }> = {};
  txs.filter(t => t.category.type === 'expense').forEach(t => {
    if (!expenseByCategory[t.categoryId]) {
      expenseByCategory[t.categoryId] = { categoryId: t.categoryId, name: t.category.name, amount: 0, color: t.category.color, icon: t.category.icon, planned: 0 };
    }
    expenseByCategory[t.categoryId].amount += t.amount;
  });

  // Per-user breakdown for the period (хто скільки)
  const userAgg = new Map<string, { name: string; income: number; external: number; expenses: number; savings: number }>();
  for (const t of txs) {
    const key = t.user?.name ?? '__shared__';
    const label = t.user?.name ?? 'Спільні';
    if (!userAgg.has(key)) userAgg.set(key, { name: label, income: 0, external: 0, expenses: 0, savings: 0 });
    const bucket = userAgg.get(key)!;
    if (t.category.type === 'income')  bucket.income   += t.amount;
    if (t.category.type === 'expense') bucket.expenses += t.amount;
    if (t.category.type === 'savings') bucket.savings  += savingsAmount(t);
    if (t.category.type === 'external') bucket.external += t.amount;
  }
  const byUser = [...userAgg.values()]
    .map(u => ({ ...u, net: u.income + u.external - u.expenses - u.savings }))
    .sort((a, b) => b.income + b.expenses - (a.income + a.expenses));

  // Attach monthly plans for the period
  if (period === 'month') {
    const plans = await prisma.monthlyPlan.findMany({
      where: { year, month, householdId, categoryId: { in: Object.keys(expenseByCategory).map(Number) } },
    });
    for (const p of plans) {
      if (expenseByCategory[p.categoryId]) {
        expenseByCategory[p.categoryId].planned = p.plannedAmount;
      }
    }
  }

  const byCategory = Object.values(expenseByCategory).sort((a, b) => b.amount - a.amount);

  // Trend — single query, then bucket by month in memory
  const trendStart = new Date(Date.UTC(rangeEnd.getUTCFullYear(), rangeEnd.getUTCMonth() - trendMonths, 1));
  const trendTxs = await prisma.transaction.findMany({
    where: { householdId, date: { gte: trendStart, lt: rangeEnd } },
    include: { category: true },
  });
  const trend = [];
  for (let i = trendMonths - 1; i >= 0; i--) {
    const d   = new Date(Date.UTC(rangeEnd.getUTCFullYear(), rangeEnd.getUTCMonth() - 1 - i, 1));
    const ym  = d.getUTCFullYear() * 100 + d.getUTCMonth();
    const mTxs = trendTxs.filter(t => {
      const td = new Date(t.date);
      return td.getUTCFullYear() * 100 + td.getUTCMonth() === ym;
    }).filter(isBudgetRelevant);
    const inc = mTxs.filter(t => t.category.type === 'income') .reduce((s, t) => s + t.amount, 0);
    const exp = mTxs.filter(t => t.category.type === 'expense').reduce((s, t) => s + t.amount, 0);
    const sav = mTxs.filter(t => t.category.type === 'savings').reduce((s, t) => s + savingsAmount(t), 0);
    trend.push({
      month: MONTHS_SHORT[d.getUTCMonth()] + (period === 'year' || period === 'all' ? ` '${String(d.getUTCFullYear()).slice(2)}` : ''),
      income: inc, expenses: exp, savings: sav, balance: mTxs.reduce((s, t) => s + freeBalanceDelta(t), 0),
    });
  }

  // Recent (last 20, the dashboard shows 3 and expands in place) — date alone ties for every transaction on the same
  // calendar day (it's truncated to UTC midnight/noon, see monoIngest.ts),
  // so without a tiebreaker Postgres returns same-date rows in whatever
  // order it happens to find them, not the order they were actually added.
  // createdAt breaks the tie with the real insertion order.
  const recent = await prisma.transaction.findMany({
    // isTransfer excluded — a redundant transfer-mirror leg (see
    // Transaction.isTransfer's schema comment) isn't budget activity, and
    // showing it here reads as an unexplained duplicate of its counted
    // counterpart. Filtered at the query itself, not just hidden in the UI,
    // so it can't also silently push a real transaction out of the list.
    // category.type 'transfer' excluded too, independent of isTransfer — see
    // isBudgetRelevant's own comment on why both checks matter.
    where: { householdId, date: { gte: rangeStart, lt: rangeEnd }, isTransfer: false, poolCorrection: false, category: { type: { not: 'transfer' } } },
    include: { category: true, user: { select: { id: true, name: true } } },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    take: 20,
  });

  // Per-user last-transaction date — deliberately ALL-TIME, not scoped to
  // rangeStart/rangeEnd like everything else above. `recent` can't answer
  // this: it's both period-filtered and capped at 8 total (not per-user), so
  // a less-active person's genuinely most recent entry can silently fall
  // outside the window or get pushed out of the top-8 by the other person's
  // activity. "When did each person last log anything" is an absolute fact,
  // not relative to whatever period the dashboard happens to be showing.
  const householdUsers = await prisma.user.findMany({ where: { householdId }, select: { id: true, name: true } });
  const lastDatesByUser = await prisma.transaction.groupBy({
    by: ['userId'],
    where: { householdId, userId: { not: null } },
    _max: { date: true },
  });
  const lastByUser = householdUsers.map(u => ({
    userId: u.id,
    name: u.name,
    date: lastDatesByUser.find(d => d.userId === u.id)?._max.date ?? null,
  }));

  // Standing balance of every savings pot as of the period end (dashboard "Подушка" card).
  // allTxs is already loaded for cumBalance, so this costs no extra query.
  const pools = computeSavingsByCategory(allTxs).map(({ categoryId, name, balance }) => ({ categoryId, name, balance }));

  return NextResponse.json({
    income, external, externalByCategory, expenses, savings, transfers, balance, cumBalance, pools,
    byCategory, byUser, trend, recent, lastByUser,
    prev: prev ? { income: prev.income, external: prev.external, expenses: prev.expenses, savings: prev.savings, transfers: prev.transfers, balance: prev.balance } : null,
  });
  } catch (e) {
    console.error('[stats GET]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
