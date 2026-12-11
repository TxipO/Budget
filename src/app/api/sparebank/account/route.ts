import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { badRequest, isPositiveInt, parseAmount } from '@/lib/validate';
import { requireHouseholdId } from '@/lib/household';

// Renames an account's display label, toggles whether ITS OWN transactions
// get pulled into the household budget, and/or maps it onto a tracked
// savings category (Ф2 — see SparebankAccount.categoryId's own schema
// comment for why this replaced four separate guesses in
// sparebankIngest.ts) — all household-member-facing controls over
// SparebankAccount, separate from the whole-consent User.sbAutoSync
// (schedule) toggle. Turning syncEnabled off does not touch any transaction
// already recorded — only future syncs stop reaching this specific account.
export async function POST(req: NextRequest) {
  try {
    const householdId = await requireHouseholdId(req);
    if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await req.json();
    const { accountId, label, syncEnabled, categoryId } = body;
    if (!isPositiveInt(Number(accountId))) return badRequest('Невалідний рахунок');
    if (label !== undefined && (typeof label !== 'string' || !label.trim())) return badRequest('Невалідна назва');
    if (syncEnabled !== undefined && typeof syncEnabled !== 'boolean') return badRequest('Невалідне значення');
    // null clears the mapping (this account isn't a tracked pool); anything
    // else must be a real, positive category id.
    if (categoryId !== undefined && categoryId !== null && !isPositiveInt(Number(categoryId))) return badRequest('Невалідна категорія');

    const account = await prisma.sparebankAccount.findUnique({
      where: { id: Number(accountId) },
      select: { userId: true, accountUid: true, user: { select: { householdId: true } } },
    });
    if (!account || account.user.householdId !== householdId) return badRequest('Рахунок не знайдено');
    if (syncEnabled === true && account.accountUid.startsWith('manual:')) return badRequest('Цей рахунок банк не надає — синхронізація неможлива');

    const data: { label?: string; syncEnabled?: boolean; lastSyncedAt?: Date; categoryId?: number | null } = {};
    if (label !== undefined) data.label = label.trim();
    if (syncEnabled !== undefined) {
      data.syncEnabled = syncEnabled;
      // Turning sync ON for an account that's never been synced starts its
      // watermark at "now" — same "forward only, no automatic historical
      // backfill" default every other connect path in this app already uses.
      if (syncEnabled) {
        const current = await prisma.sparebankAccount.findUnique({ where: { id: Number(accountId) }, select: { lastSyncedAt: true } });
        if (!current?.lastSyncedAt) data.lastSyncedAt = new Date();
      }
    }
    if (categoryId !== undefined) {
      if (categoryId === null) {
        data.categoryId = null;
      } else {
        // Must be this household's own, active, type "savings" category —
        // the whole point of this field is "this account IS a tracked
        // savings pool", so anything else would silently break the
        // withdrawal-sign logic that reads it.
        const cat = await prisma.category.findUnique({ where: { id: Number(categoryId) }, select: { householdId: true, isActive: true, type: true } });
        if (!cat || cat.householdId !== householdId || !cat.isActive || cat.type !== 'savings') return badRequest('Категорія має бути активною категорією типу "Збереження"');
        data.categoryId = Number(categoryId);
      }
    }

    const updated = await prisma.sparebankAccount.update({ where: { id: Number(accountId) }, data, select: { id: true, label: true, syncEnabled: true, categoryId: true } });
    return NextResponse.json({ ok: true, account: updated });
  } catch (e) {
    console.error('[sparebank/account POST]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Adds an account the bank does not expose through Enable Banking (e.g. a BSU
// savings account) by hand, so transfers TO it are recognised as deposits into
// its savings pool. The row is never synced (accountUid starts with 'manual:',
// which every Enable Banking call site skips); sparebankIngest matches the
// transfer's counterparty by `identification` (BBAN, 11 digits, no separators).
export async function PUT(req: NextRequest) {
  try {
    const householdId = await requireHouseholdId(req);
    if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const { userId, accountNumber, label, categoryId, openingBalance } = await req.json();
    if (!isPositiveInt(Number(userId))) return badRequest('Невалідний користувач');
    const digits = typeof accountNumber === 'string' ? accountNumber.replace(/[\s.]/g, '') : '';
    if (!/^\d{11}$/.test(digits)) return badRequest('Номер рахунку має містити 11 цифр');
    if (typeof label !== 'string' || !label.trim()) return badRequest('Невалідна назва');
    if (!isPositiveInt(Number(categoryId))) return badRequest('Невалідна категорія');
    // Spaces (incl.   thousands separators) are stripped before parsing.
    const openingRaw = typeof openingBalance === 'string' ? openingBalance.replace(/[\s ]/g, '') : openingBalance;
    const opening = openingRaw === undefined || openingRaw === null || openingRaw === '' ? 0 : parseAmount(openingRaw, true);
    if (opening === null) return badRequest('Невалідний залишок');

    const user = await prisma.user.findUnique({ where: { id: Number(userId) }, select: { householdId: true } });
    if (!user || user.householdId !== householdId) return badRequest('Користувача не знайдено');
    const cat = await prisma.category.findUnique({ where: { id: Number(categoryId) }, select: { householdId: true, isActive: true, type: true } });
    if (!cat || cat.householdId !== householdId || !cat.isActive || cat.type !== 'savings') return badRequest('Категорія має бути активною категорією типу "Збереження"');
    const dup = await prisma.sparebankAccount.findFirst({ where: { userId: Number(userId), identification: digits }, select: { id: true } });
    if (dup) return badRequest('Такий рахунок уже додано');

    const account = await prisma.$transaction(async tx => {
      const created = await tx.sparebankAccount.create({
        data: { userId: Number(userId), accountUid: `manual:${Number(userId)}:${digits}`, identification: digits, label: label.trim(), syncEnabled: false, categoryId: Number(categoryId) },
        select: { id: true, label: true, syncEnabled: true, categoryId: true },
      });
      // poolCorrection: counts toward the pot only, never toward budget totals.
      if (opening > 0) {
        const now = new Date();
        await tx.transaction.create({
          data: { amount: opening, date: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), categoryId: Number(categoryId), userId: Number(userId), householdId, source: 'manual', details: 'Стартовий залишок', poolCorrection: true, savingsWithdrawal: false },
        });
      }
      return created;
    });
    return NextResponse.json({ ok: true, account });
  } catch (e) {
    console.error('[sparebank/account PUT]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
