import { NextRequest, NextResponse } from 'next/server';
import { badRequest, parseAmount, parseDate } from '@/lib/validate';
import { requireHouseholdId } from '@/lib/household';
import { EX_ID_RE, answerProposal, cancelExpectation, createExpectation, listExchanges, runExchangeDetection, undoExchange } from '@/lib/exchange';

const MAX_UNTIL_DAYS = 30;

// Open exchange questions (proposals) and active «Чекаю переказ» expectations of the session's household.
export async function GET(req: NextRequest) {
  try {
    const householdId = await requireHouseholdId(req);
    if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    return NextResponse.json(await listExchanges(householdId));
  } catch (e) {
    console.error('[exchange GET]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// {action:'confirm'|'reject'|'undo'|'cancel', id} or {action:'expect', amount, until:'YYYY-MM-DD'}. The id is only ever
// looked up under the session's own household prefix, so a foreign id simply is not found.
export async function POST(req: NextRequest) {
  try {
    const householdId = await requireHouseholdId(req);
    if (!householdId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await req.json();

    if (body.action === 'expect') {
      const amount = parseAmount(body.amount);
      const until = parseDate(body.until);
      if (amount === null) return badRequest('Невалідна сума');
      const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
      if (!until || typeof body.until !== 'string' || body.until.length !== 10 || until.getTime() < today || until.getTime() > today + MAX_UNTIL_DAYS * 86_400_000) {
        return badRequest(`Дата «до» має бути від сьогодні до ${MAX_UNTIL_DAYS} днів уперед`);
      }
      const id = await createExpectation(householdId, amount, body.until);
      await runExchangeDetection(householdId); // credits that already arrived are picked up at once
      return NextResponse.json({ ok: true, id });
    }

    const id = typeof body.id === 'string' ? body.id : '';
    if (!EX_ID_RE.test(id)) return badRequest('Невалідний запит');
    if (body.action === 'cancel') {
      return (await cancelExpectation(householdId, id)) ? NextResponse.json({ ok: true }) : NextResponse.json({ error: 'Вже не активне' }, { status: 409 });
    }
    if (body.action !== 'confirm' && body.action !== 'reject' && body.action !== 'undo') return badRequest('Невідома дія');
    const r = body.action === 'undo' ? await undoExchange(householdId, id) : await answerProposal(householdId, id, body.action === 'confirm');
    if (!r.ok) {
      const error = r.reason === 'answered' ? 'Вже оброблено' : r.reason === 'stale' ? 'Рядки змінились, перевірте транзакції' : 'Не знайдено';
      return NextResponse.json({ error }, { status: r.reason === 'gone' ? 404 : 409 });
    }
    return NextResponse.json({ ok: true, status: r.rec.status });
  } catch (e) {
    console.error('[exchange POST]', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
