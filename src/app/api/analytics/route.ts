import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireHouseholdId } from '@/lib/household';
import { savingsAmount, isBudgetRelevant, isCurrentMonth, comparableCutoffDay } from '@/lib/budgetRules';
import { computeSavingsByCategory } from '@/lib/savingsBreakdown';
import { formatMoney } from '@/lib/currencies';

const MONTHS_UA = ['Січень','Лютий','Березень','Квітень','Травень','Червень','Липень','Серпень','Вересень','Жовтень','Листопад','Грудень'];
const MONTHS_UA_LOC = ['січні','лютому','березні','квітні','травні','червні','липні','серпні','вересні','жовтні','листопаді','грудні'];
const MONTHS_UA_GEN = ['січня','лютого','березня','квітня','травня','червня','липня','серпня','вересня','жовтня','листопада','грудня'];

interface Insight { text: string; tone: 'good' | 'warn' | 'info' }

export async function GET(req: NextRequest) {
  try {
    const householdId = await requireHouseholdId(req);
    if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    // UTC getters — the in-progress checks below (isCurrentMonth, inProgressIdx) are UTC too.
    const nowYear = new Date().getUTCFullYear();
    const yearParam = parseInt(req.nextUrl.searchParams.get('year') || String(nowYear));
    const year = Number.isFinite(yearParam) ? yearParam : nowYear;

    const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
    const txs = await prisma.transaction.findMany({
      where: {
        householdId,
        date: { gte: new Date(Date.UTC(year, 0, 1)), lt: yearEnd },
      },
      select: { date: true, amount: true, details: true, savingsWithdrawal: true, isTransfer: true, poolCorrection: true, category: { select: { name: true, type: true } } },
    });

    // Per-pool running balance as of the end of the selected year — a small
    // footnote next to "Всього збереження" (that stat is a within-year FLOW;
    // this is each pool's actual standing balance, see
    // computeSavingsByCategory's own comment). Deliberately a SEPARATE
    // all-time query, not derived from `txs` above, since `txs` is scoped to
    // just this one year and a pool's balance is a running total from the
    // start of the household's history.
    const savingsTxs = await prisma.transaction.findMany({
      where: { householdId, date: { lt: yearEnd }, category: { type: 'savings' } },
      select: { categoryId: true, amount: true, savingsWithdrawal: true, isTransfer: true, category: { select: { name: true, color: true, icon: true, type: true } } },
    });
    const savingsByCategory = computeSavingsByCategory(savingsTxs);

    // The bank's own last-fetched balance of every SpareBank account mapped to
    // one of these pools — shown under the chip as a cross-check against the
    // app's tracked balance (a drift like the 2026-10 vanished 1 200 kr
    // withdrawal is then visible at a glance). Stored values only, no bank
    // call. Summed per pool; the oldest fetch time is reported (honest about
    // staleness); a pool whose accounts report mixed currencies is skipped.
    const sbAccounts = await prisma.sparebankAccount.findMany({
      where: { categoryId: { in: savingsByCategory.map(s => s.categoryId) }, user: { householdId }, balanceAmount: { not: null }, balanceFetchedAt: { not: null } },
      select: { categoryId: true, balanceAmount: true, balanceCurrency: true, balanceFetchedAt: true },
    });
    const bankByCategory = new Map<number, { amount: number; currency: string; fetchedAt: Date } | null>();
    for (const a of sbAccounts) {
      const prev = bankByCategory.get(a.categoryId!);
      const currency = a.balanceCurrency ?? 'NOK';
      if (prev === null || (prev && prev.currency !== currency)) { bankByCategory.set(a.categoryId!, null); continue; }
      bankByCategory.set(a.categoryId!, {
        amount: (prev?.amount ?? 0) + a.balanceAmount!,
        currency,
        fetchedAt: prev && prev.fetchedAt < a.balanceFetchedAt! ? prev.fetchedAt : a.balanceFetchedAt!,
      });
    }
    const savingsWithBank = savingsByCategory.map(s => ({ ...s, bank: year >= nowYear ? bankByCategory.get(s.categoryId) ?? null : null })); // today's bank balance vs a past year's end would show a bogus diff

    const months = Array.from({ length: 12 }, () => ({
      income: 0, external: 0, expenses: 0, savings: 0, balance: 0,
    }));

    // per-month per-category expense sums for MoM insight
    const catByMonth: Record<number, Record<string, number>> = {};

    let biggestExpense: { amount: number; details: string; name: string; date: Date } | null = null;

    for (const tx of txs) {
      if (!isBudgetRelevant(tx)) continue;
      const m = tx.date.getUTCMonth();
      const { type, name } = tx.category;
      if (type === 'income')  { months[m].income   += tx.amount; }
      if (type === 'expense') {
        months[m].expenses += tx.amount;
        catByMonth[m] = catByMonth[m] || {};
        catByMonth[m][name] = (catByMonth[m][name] || 0) + tx.amount;
        // '[імпорт]' rows are aggregated monthly sums, not single expenses
        if (tx.details !== '[імпорт]' && (!biggestExpense || tx.amount > biggestExpense.amount)) {
          biggestExpense = { amount: tx.amount, details: tx.details, name, date: tx.date };
        }
      }
      if (type === 'savings') { months[m].savings  += savingsAmount(tx); }
      if (type === 'external') { months[m].external += tx.amount; }
    }

    for (const m of months) {
      m.balance = m.income + m.external - m.expenses - m.savings;
    }

    // --- Insights ---
    const insights: Insight[] = [];
    const now = new Date();
    const inProgressIdx = year === now.getUTCFullYear() ? now.getUTCMonth() : -1;
    const ccy = (await prisma.household.findUnique({ where: { id: householdId }, select: { currency: true } }))?.currency;
    // formatMoney drops the sign, so a negative (e.g. a refund-heavy top category) keeps its minus here.
    const fmt = (n: number) => (Math.round(n) < 0 ? '-' : '') + formatMoney(n, ccy ?? undefined);
    const active = months.map((m, i) => ({ ...m, i })).filter(m => m.income > 0 || m.external > 0 || m.expenses > 0 || m.savings > 0);

    if (active.length > 0) {
      // Most expensive month
      const maxExp = active.reduce((a, b) => (b.expenses > a.expenses ? b : a));
      if (maxExp.expenses > 0) {
        insights.push({ text: `Найдорожчий місяць — ${MONTHS_UA[maxExp.i]}: ${fmt(maxExp.expenses)} витрат`, tone: 'info' });
      }

      // Top category of latest month WITH expenses + MoM change
      const expActive = active.filter(m => m.expenses > 0);
      const last = expActive[expActive.length - 1];
      const lastCats = last ? catByMonth[last.i] || {} : {};
      const top = Object.entries(lastCats).sort((a, b) => b[1] - a[1])[0];
      if (top) {
        const [topName, topSum] = top;
        let momText = '';
        let tone: Insight['tone'] = 'info';
        const prev = expActive.length > 1 ? expActive[expActive.length - 2] : null;
        // The in-progress month is compared against the same day-of-month of
        // the earlier one, not its full total (see comparableCutoffDay).
        let prevSum = prev ? (catByMonth[prev.i] || {})[topName] || 0 : 0;
        if (prev && isCurrentMonth(year, last.i + 1, now)) {
          const cutoff = comparableCutoffDay(year, prev.i + 1, now);
          prevSum = txs
            .filter(t => isBudgetRelevant(t) && t.category.type === 'expense' && t.category.name === topName
              && t.date.getUTCMonth() === prev.i && t.date.getUTCDate() <= cutoff)
            .reduce((s, t) => s + t.amount, 0);
        }
        if (prev && prevSum > 0) {
          const pct = Math.round(((topSum - prevSum) / prevSum) * 100);
          if (Math.abs(pct) >= 1) {
            momText = ` (${pct > 0 ? '+' : ''}${pct}% до ${MONTHS_UA_GEN[prev.i]})`;
            tone = pct > 0 ? 'warn' : 'good';
          }
        }
        insights.push({ text: `Топ-категорія у ${MONTHS_UA_LOC[last.i]} — ${topName}: ${fmt(topSum)}${momText}`, tone });
      }

      // Biggest single expense
      if (biggestExpense) {
        const d = biggestExpense.date;
        const dateStr = `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const label = biggestExpense.details ? `${biggestExpense.details} (${biggestExpense.name})` : biggestExpense.name;
        insights.push({ text: `Найбільша разова витрата — ${label}: ${fmt(biggestExpense.amount)}, ${dateStr}`, tone: 'info' });
      }

      // Average monthly expenses
      // Excludes the in-progress month — a few days of spending would drag the average down.
      const expMonths = active.filter(m => m.expenses > 0 && m.i !== inProgressIdx);
      if (expMonths.length > 1) {
        const avg = expMonths.reduce((s, m) => s + m.expenses, 0) / expMonths.length;
        insights.push({ text: `Середні витрати: ${fmt(avg)} на місяць`, tone: 'info' });
      }

      // What actually sits in savings now (sum of the pots' balances at the year's end)
      const totalSaved = savingsByCategory.reduce((s, c) => s + c.balance, 0);
      // ...and that as a share of a year's household income. The running year is not a year yet: in January
      // the pots of all time would be set against a few days of income, so it uses the last 12 months instead.
      const running = year === nowYear;
      const yearIncome = running
        ? (await prisma.transaction.findMany({
            where: { householdId, date: { gte: new Date(Date.UTC(nowYear, now.getUTCMonth() - 11, 1)), lt: yearEnd }, category: { type: 'income' } },
            select: { amount: true, isTransfer: true, poolCorrection: true, category: { select: { type: true } } },
          })).filter(isBudgetRelevant).reduce((s, t) => s + t.amount, 0)
        : months.reduce((s, m) => s + m.income, 0);
      const pct = yearIncome > 0 ? ` (${Math.round((totalSaved / yearIncome) * 100)}% ${running ? 'доходу за останні 12 місяців' : 'річного доходу'})` : '';
      if (totalSaved > 0) insights.push({ text: `${year >= nowYear ? 'Зараз у заощадженнях' : `У заощадженнях на кінець ${year}`}: ${fmt(totalSaved)}${pct}`, tone: 'good' });
    }

    return NextResponse.json({ months, insights, savingsByCategory: savingsWithBank });
  } catch (e) {
    console.error('[analytics GET]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
