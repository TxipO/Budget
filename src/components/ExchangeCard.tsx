'use client';
import { useCallback, useEffect, useState } from 'react';
import { ArrowLeftRight, ChevronDown } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useCurrency } from '@/lib/useCurrency';
import { plural } from '@/lib/utils';

interface InRow { id: number; date: string; sender: string; amount: number; original: number | null; currency: string | null }
interface Proposal { id: string; kind?: 'topup'; partial?: boolean; inTotal: number; outTotal: number; origTotal: number | null; origCcy: string | null; day: string; ins: InRow[] }
interface Expectation { id: string; amount: number; from: string; until: string; received: number }

export const EXCHANGE_REFRESH = 'exchange-refresh'; // the page fires this after a sync: a new proposal may have appeared

const dm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}`; // 'YYYY-MM-DD' -> 'DD.MM', no Date (timezone-proof)
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const orig = (n: number, ccy: string | null) => `${Math.round(n).toLocaleString('uk-UA')} ${ccy === 'UAH' ? 'грн' : ccy ?? ''}`.trim();
const post = (body: object) => fetch('/api/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// Home-page block for money moved between the household's own accounts through many small P2P credits: the app
// asks («Це переказ, а не дохід?») instead of deciding, and «Чекаю переказ» lets the household say it in advance.
// kind 'topup' is the reverse: own Monobank debit → SpareBank credits, asked as «переказ, а не витрата».
// Two instances on the home page: part 'ask' (the open questions, up by the stat tiles so they are not missed)
// and part 'expect' (expectation lines + the quiet «Чекаю переказ» entry). Both re-read on EXCHANGE_REFRESH.
export default function ExchangeCard({ onChanged, part }: { onChanged: () => void; part: 'ask' | 'expect' }) {
  const { formatMoney, suffix } = useCurrency();
  const [data, setData] = useState<{ proposals: Proposal[]; expectations: Expectation[] } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<{ amount: string; until: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/exchange');
      if (res.ok) setData(await res.json());
    } catch { /* the block simply stays as it was; the rest of the page is unaffected */ }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    window.addEventListener(EXCHANGE_REFRESH, load);
    return () => window.removeEventListener(EXCHANGE_REFRESH, load);
  }, [load]);

  // One request helper for every button: busy lock, error toast, then reload what changed.
  async function act(key: string, body: object, ok?: (res: Response) => void) {
    setBusy(key);
    try {
      const res = await post(body);
      if (!res.ok) { toast((await res.json().catch(() => null))?.error ?? 'Не вдалося виконати', 'error'); }
      else ok?.(res);
      window.dispatchEvent(new Event(EXCHANGE_REFRESH)); // every instance re-reads, this one included
      onChanged();
    } catch {
      toast('Помилка з’єднання', 'error');
    } finally {
      setBusy(null);
    }
  }

  const answer = (p: Proposal, yes: boolean) => act(p.id, { action: yes ? 'confirm' : 'reject', id: p.id }, () => {
    if (!yes) { toast(p.kind === 'topup' ? 'Записано як витрату' : 'Записано як дохід', 'info'); return; }
    toast('Записано як переказ', 'info', {
      label: 'Скасувати',
      onClick: () => act(p.id, { action: 'undo', id: p.id }, () => toast('Скасовано', 'info')),
    }, 10000);
  });

  if (!data) return null;
  const today = inDays(0);

  return (
    <>
      {part === 'ask' && data.proposals.map(p => {
        const open = expanded === p.id;
        const topUp = p.kind === 'topup';
        const title = topUp ? 'Схоже на переказ собі' : 'Схоже на обмін';
        return (
          <section key={p.id} className="d-card d-rise" aria-label={title}>
            <div className="d-ch" style={{ marginBottom: 6 }}>
              <h2 style={{ display: 'flex', alignItems: 'center', gap: 10, whiteSpace: 'normal' }}>
                <ArrowLeftRight size={18} color="var(--c-accent-hi)" aria-hidden="true" />{title}
              </h2>
            </div>
            <p style={{ fontSize: 15, color: 'var(--c-text)', overflowWrap: 'anywhere' }}>
              {formatMoney(p.outTotal)}{topUp ? ' з Monobank' : ''} → {p.origTotal != null ? orig(p.origTotal, p.origCcy) : formatMoney(p.inTotal)}{topUp ? ' на SpareBank' : ''}
              {' '}({p.ins.length} {plural(p.ins.length, 'надходження', 'надходження', 'надходжень')}, {dm(p.day)}). Це переказ, а не {topUp ? 'витрата' : 'дохід'}?
            </p>
            <p className="d-note" style={{ marginTop: 4 }}>
              {topUp ? 'Якщо це ваші гроші, вони не підуть у витрати.' : 'Якщо це ваші гроші, а не чийсь дохід, вони не підуть у «Дохід», а вільний залишок збережеться.'}
              {p.partial && ' Решта, ймовірно, ще на вашому валютному рахунку Monobank.'}
            </p>
            <button
              type="button" className="d-more" aria-expanded={open} aria-controls={`ex-ins-${p.id}`}
              onClick={() => setExpanded(open ? null : p.id)} style={{ minHeight: 44, margin: '12px 0 0' }}
            >
              Надходження ({p.ins.length}) <ChevronDown size={16} aria-hidden="true" />
            </button>
            {open && (
              <ul id={`ex-ins-${p.id}`} style={{ marginTop: 8 }}>
                {p.ins.map(r => (
                  <li key={r.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: '1px solid var(--c-line)', fontSize: 14 }}>
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere', color: 'var(--c-text-sec)' }}>{dm(r.date)} · {r.sender || 'Без імені'}</span>
                    <span style={{ whiteSpace: 'nowrap', color: 'var(--c-text)', fontWeight: 600 }}>
                      {formatMoney(r.amount)}{r.original != null && r.currency ? <span className="d-note"> · {orig(r.original, r.currency)}</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 16 }}>
              <button type="button" className="d-btn pr" disabled={busy !== null} onClick={() => answer(p, true)} aria-label={`Так, це переказ, а не ${topUp ? 'витрата' : 'дохід'}`}>Так, переказ</button>
              <button type="button" className="d-btn" disabled={busy !== null} onClick={() => answer(p, false)} aria-label={topUp ? 'Ні, це витрата' : 'Ні, це дохід'}>{topUp ? 'Ні, витрата' : 'Ні, дохід'}</button>
            </div>
          </section>
        );
      })}

      {part === 'expect' && data.expectations.map(x => (
        <div key={x.id} className="d-card" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '12px 18px' }}>
          <span style={{ flex: '1 1 200px', minWidth: 0, fontWeight: 600, color: 'var(--c-text)', overflowWrap: 'anywhere' }}>
            Чекаю {formatMoney(x.amount)} до {dm(x.until)} · прийшло {formatMoney(x.received)}
          </span>
          <button
            type="button" className="d-btn" disabled={busy !== null} aria-label={`Скасувати очікування переказу ${formatMoney(x.amount)}`}
            onClick={() => act(x.id, { action: 'cancel', id: x.id }, () => toast('Очікування скасовано', 'info'))}
          >Скасувати</button>
        </div>
      ))}

      {part === 'expect' && (form ? (
        <form
          className="d-card" aria-label="Чекаю переказ"
          onSubmit={e => { e.preventDefault(); act('new', { action: 'expect', amount: form.amount.replace(/[\s\u00a0]+/g, '').replace(',', '.'), until: form.until }, () => { setForm(null); toast('Чекаю переказ: надходження підуть у перекази'); }); }}
          style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
        >
          <p className="d-note">Надходження P2P «Від: …» з Monobank до обраної дати стануть переказом, а не доходом, доки сума не набереться.</p>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 140px' }}>
              <label htmlFor="ex-amount" className="d-note">Сума ({suffix})</label>
              <input id="ex-amount" className="input-field" inputMode="decimal" required autoFocus value={form.amount} onChange={e => setForm({ ...form, amount: e.target.value })} style={{ minHeight: 44 }} />
            </div>
            <div style={{ flex: '1 1 140px' }}>
              <label htmlFor="ex-until" className="d-note">До</label>
              <input id="ex-until" type="date" className="input-field" required min={today} max={inDays(30)} value={form.until} onChange={e => setForm({ ...form, until: e.target.value })} style={{ minHeight: 44 }} />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="submit" className="d-btn pr" disabled={busy !== null || !form.amount.trim() || !form.until}>Чекаю</button>
            <button type="button" className="d-btn" onClick={() => setForm(null)}>Скасувати</button>
          </div>
        </form>
      ) : (
        <div style={{ display: 'flex', justifyContent: 'flex-end', margin: '-6px 0' }}>
          <button type="button" className="d-btn sm" style={{ minHeight: 44 }} onClick={() => setForm({ amount: '', until: inDays(3) })} aria-label="Чекаю переказ: свої гроші, що прийдуть кількома надходженнями">
            <ArrowLeftRight size={16} aria-hidden="true" />Чекаю переказ
          </button>
        </div>
      ))}
    </>
  );
}
