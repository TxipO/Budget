'use client';
import { useState, useEffect, useRef } from 'react';
import { X, Save, Plus, EyeOff } from 'lucide-react';
import { TYPE_LABELS } from '@/lib/utils';
import { useCurrency } from '@/lib/useCurrency';
import { toast } from '@/lib/toast';
import { getCurrentUser, setCurrentUser } from '@/lib/currentUser';
import { useDialogFocus } from './useDialogFocus';

interface Category { id: number; name: string; type: string; color: string; isActive?: boolean }
interface User { id: number; name: string }

interface Props {
  onClose: () => void;
  onSaved: () => void;
  initial?: Partial<TxForm>;
  editId?: number;
  // The edited row's Transaction.source. A bank-synced row (mono/sparebank)
  // belongs to whoever owns that bank account — the owner is shown but locked,
  // and the server ignores a userId sent for it anyway.
  source?: string;
}

interface TxForm {
  date: string;
  type: string;
  categoryId: string;
  amount: string;
  details: string;
  userId: string;
  // Only meaningful when type === 'savings' — see Transaction.savingsWithdrawal's
  // schema comment. false ("Внесок") is the default: money set aside,
  // reduces available balance, same as "savings" always meant before this
  // existed. true ("Зняття") is money coming back out of the pot — increases
  // available balance instead of double-subtracting it.
  savingsWithdrawal: boolean;
  // Manual "не рахувати в загальний баланс" toggle — same field the
  // automatic transfer/pre-accounted-elsewhere detection already sets (see
  // Transaction.isTransfer's schema comment), just settable by hand here.
  isTransfer: boolean;
}

// Local calendar date, not toISOString() (UTC): after local midnight in Oslo
// the UTC date is still "yesterday", so new entries defaulted to the wrong day.
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export default function TransactionForm({ onClose, onSaved, initial, editId, source }: Props) {
  const ownerLocked = !!editId && (source === 'mono' || source === 'sparebank');
  const [form, setForm] = useState<TxForm>({
    date: today(), type: 'expense', categoryId: '', amount: '',
    details: '', userId: '', savingsWithdrawal: false, isTransfer: false, ...initial,
  });
  const [cats, setCats] = useState<Category[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [saving, setSaving] = useState(false);
  const { formatMoney, suffix } = useCurrency();

  // "Лише ця / Усі від мерчанта" — see GET /api/transactions/[id]/sweep-preview.
  // Set when saving an edited synced transaction's changed category would
  // otherwise touch other rows or overwrite a learned rule; the user picks,
  // then Save is pressed again.
  interface ScopeChoice { siblings: number; existingRule: { categoryName: string } | null; merchantLabel: string | null; defaultScope: 'one' | 'merchant' }
  const [scopeChoice, setScopeChoice] = useState<ScopeChoice | null>(null);
  const [scope, setScope] = useState<'one' | 'merchant'>('one');

  // Multi-amount entry ("100 + 200 + 500" -> one 800 transaction) — each
  // confirmed part sits here, the amount field itself holds only the part
  // not yet added.
  const [amountParts, setAmountParts] = useState<number[]>([]);

  useEffect(() => {
    fetch('/api/categories?includeInactive=1').then(r => r.ok ? r.json() : Promise.reject()).then(setCats).catch(() => toast('Помилка завантаження категорій', 'error'));
    fetch('/api/users').then(r => r.ok ? r.json() : Promise.reject()).then(setUsers).catch(() => toast('Помилка завантаження користувачів', 'error'));
  }, []);

  useEffect(() => {
    if (initial?.userId || editId) return; // keep original user when editing — never pre-fill the logged-in person onto an existing row
    const currentUser = getCurrentUser();
    if (currentUser && users.length) {
      const u = users.find(u => u.name === currentUser);
      if (u) setForm(f => ({ ...f, userId: String(u.id) }));
    }
  }, [users, initial?.userId, editId]);

  // An archived category is listed only as the edited row's own current one, never for new picks.
  const filteredCats = cats.filter(c => c.type === form.type && (c.isActive !== false || String(c.id) === initial?.categoryId));

  // «Поза доходом» is offered only to households that use it.
  const hasExternal = initial?.type === 'external' || cats.some(c => c.type === 'external' && c.isActive !== false);
  const types = ['income', 'expense', 'savings', ...(hasExternal ? ['external'] : [])];

  const currentInputAmount = parseFloat(form.amount) || 0;
  const totalAmount = amountParts.reduce((a, b) => a + b, 0) + currentInputAmount;

  // oldPrefix/newPrefix are both derived once, synchronously, from the
  // render-time `amountParts` — never from a ref mutated after scheduling
  // the state update. A ref written on the line right after setForm() looks
  // fine but isn't: setForm's functional updater runs later (React's actual
  // render pass), by which point the ref already held the NEW value —
  // "find the old prefix to strip" would silently strip the new one instead,
  // corrupting the breakdown on every second-and-later add/remove. Verified
  // live: 100+200+500 came out as "100+200+100+200100+200+100100+200100".
  // Deriving both prefixes from plain closure state sidesteps the ordering
  // question entirely — no timing to get wrong.
  function applyParts(newParts: number[], oldPrefix: string, clearAmountInput: boolean) {
    const newPrefix = newParts.join('+');
    setAmountParts(newParts);
    setForm(f => {
      const userText = f.details.startsWith(oldPrefix) ? f.details.slice(oldPrefix.length) : f.details;
      const separator = userText.trim() ? ' — ' : '';
      return { ...f, amount: clearAmountInput ? '' : f.amount, details: (newPrefix ? newPrefix + separator : '') + userText };
    });
  }

  function addAmountPart() {
    const val = parseFloat(form.amount);
    if (!Number.isFinite(val) || val <= 0) return;
    applyParts([...amountParts, val], amountParts.join('+'), true);
  }

  function removeAmountPart(idx: number) {
    applyParts(amountParts.filter((_, i) => i !== idx), amountParts.join('+'), false);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (totalAmount <= 0) { toast('Сума має бути більше 0', 'error'); return; }
    setSaving(true);
    try {
      // Decide the scope for an edit that changes the category. Preview
      // failing must never block saving or silently sweep — fall back to the
      // safe direction ('one': only this row, no rule change).
      let scopeToSend: 'one' | 'merchant' | undefined;
      if (editId && form.categoryId !== initial?.categoryId) {
        if (scopeChoice) {
          scopeToSend = scope;
        } else {
          const pv = await fetch(`/api/transactions/${editId}/sweep-preview?categoryId=${form.categoryId}`)
            .then(r => r.ok ? r.json() : null).catch(() => null);
          if (!pv) {
            scopeToSend = 'one';
            toast('Не вдалося перевірити інші транзакції мерчанта — змінено лише цю', 'info');
          } else if (pv.applicable && pv.needsChoice) {
            setScopeChoice({ siblings: pv.siblings, existingRule: pv.existingRule, merchantLabel: pv.merchantLabel, defaultScope: pv.defaultScope });
            setScope(pv.defaultScope);
            setSaving(false);
            return;
          } else {
            // Nothing to damage (no siblings, no rule to overwrite): a
            // brand-new merchant just learns the rule, like before.
            scopeToSend = pv.applicable ? 'merchant' : 'one';
          }
        }
      }
      const url    = editId ? `/api/transactions/${editId}` : '/api/transactions';
      const method = editId ? 'PUT' : 'POST';
      // Fold a still-unconfirmed amount into the breakdown too, but only
      // once the user has actually used "+" at least once — otherwise every
      // ordinary single-amount entry would get a pointless "500" prefix
      // stamped into its comment just for typing a number and hitting Save.
      const finalParts = amountParts.length > 0 && currentInputAmount > 0
        ? [...amountParts, currentInputAmount] : amountParts;
      const oldPrefix = amountParts.join('+');
      const userText = form.details.startsWith(oldPrefix) ? form.details.slice(oldPrefix.length) : form.details;
      const separator = userText.trim() ? ' — ' : '';
      const finalDetails = finalParts.length > 0 ? finalParts.join('+') + separator + userText : userText;
      const payload = { ...form, amount: String(totalAmount), details: finalDetails, ...(scopeToSend ? { scope: scopeToSend } : {}) };
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) throw new Error(await res.text());
      // retroactiveCount/sweep (PUT only) — only present when the user chose
      // "all from this merchant": every OTHER row of the same merchant under
      // the old category moved too. Surface that, with a real "Скасувати"
      // (revert-sweep) so a correction never does more than the user meant.
      const result = editId ? await res.json().catch(() => null) : null;
      const retroactiveCount: number = result?.retroactiveCount ?? 0;
      const sweep = result?.sweep;
      const primaryId = editId;
      toast(
        editId
          ? retroactiveCount > 0 ? `Транзакцію оновлено, також виправлено ще ${retroactiveCount}` : 'Транзакцію оновлено'
          : 'Транзакцію додано',
        'success',
        sweep && primaryId ? {
          label: 'Скасувати для решти',
          onClick: async () => {
            try {
              const undo = await fetch('/api/transactions/revert-sweep', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ primaryId, ...sweep }),
              });
              if (!undo.ok) { toast('Не вдалося скасувати', 'error'); return; }
              toast('Скасовано — змінено лише цю транзакцію', 'info');
              onSaved();
            } catch {
              toast('Помилка з’єднання', 'error');
            }
          },
        } : undefined,
        sweep ? 10000 : undefined,
      );
      onSaved();
      onClose();
    } catch (e) {
      console.error(e);
      toast('Помилка збереження транзакції', 'error');
    } finally {
      setSaving(false);
    }
  }

  // Move focus into the dialog so keyboard/screen-reader users start inside it.
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        ref={dialogRef} tabIndex={-1}
        role="dialog" aria-modal="true" aria-label={editId ? 'Редагувати транзакцію' : 'Нова транзакція'}
        className="card-elevated"
        // % of .modal-overlay (position:fixed;inset:0), not vh — vh is
        // computed against the layout viewport, which on real mobile
        // Chrome (confirmed live: Android, address bar expanded) is
        // taller than what's actually visible once the address bar and
        // gesture nav are accounted for. That gap was exactly enough to
        // push the Save button off-screen with no way to scroll to it.
        // A fixed-position ancestor's percentage height tracks the real
        // visible viewport correctly, no dvh/svh browser-support gamble
        // needed.
        style={{ width: '100%', maxWidth: 460, maxHeight: '90%', display: 'flex', flexDirection: 'column', outline: 'none' }}
        onClick={e => e.stopPropagation()}
      >
        <div className="tx-modal-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '28px 28px 20px', flexShrink: 0 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: 'var(--c-text)' }}>
            {editId ? 'Редагувати' : 'Нова транзакція'}
          </h2>
          <button onClick={onClose} className="btn-ghost" style={{ padding: '6px 8px' }} title="Закрити" aria-label="Закрити">
            <X size={16} />
          </button>
        </div>

        <form id="tx-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 14, padding: '0 28px', overflowY: 'auto', flex: 1 }}>
          {/* Date */}
          <div>
            <label htmlFor="tx-date" style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Дата
            </label>
            <input
              id="tx-date" type="date" className="input-field"
              value={form.date}
              onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
              required
            />
          </div>

          {/* Type */}
          <div>
            <label style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Тип
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              {types.map(t => (
                <button
                  key={t} type="button" aria-pressed={form.type === t}
                  onClick={() => { setScopeChoice(null); setForm(f => ({ ...f, type: t, categoryId: '' })); }}
                  style={{
                    flex: 1, padding: '11px 4px', borderRadius: 8, border: 'none',
                    cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: 'inherit',
                    background: form.type === t
                      ? t === 'income'  ? 'rgba(34,197,94,0.2)'
                      : t === 'expense' ? 'rgba(239,68,68,0.2)'
                      : t === 'external' ? 'var(--c-border-hi)'
                      : 'rgba(245,158,11,0.2)'
                      : 'var(--c-hover)',
                    color: form.type === t
                      ? t === 'income'  ? 'var(--c-pos-text)'
                      : t === 'expense' ? 'var(--c-neg-text)'
                      : t === 'external' ? 'var(--c-text)'
                      : 'var(--c-warn-text)'
                      : 'var(--c-text-muted)',
                    transition: 'all 0.15s',
                  }}
                >
                  {TYPE_LABELS[t]}
                </button>
              ))}
            </div>
          </div>

          {/* Category */}
          <div>
            <label htmlFor="tx-category" style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Категорія
            </label>
            <select
              id="tx-category" className="input-field"
              value={form.categoryId}
              onChange={e => { setScopeChoice(null); setForm(f => ({ ...f, categoryId: e.target.value })); }}
              required
            >
              <option value="">Оберіть категорію…</option>
              {filteredCats.map(c => (
                <option key={c.id} value={c.id}>{c.name}{c.isActive === false ? ' (архів)' : ''}</option>
              ))}
            </select>
          </div>

          {/* Savings direction — only matters for the "savings" type. Внесок
              (deposit) sets money aside and reduces available balance, same
              as "savings" always meant. Зняття (withdrawal) is money coming
              back out of the pot — increases available balance instead of
              double-subtracting it (see Transaction.savingsWithdrawal). */}
          {form.type === 'savings' && (
            <div>
              <label style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Напрямок
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                {([{ v: false, label: 'Внесок' }, { v: true, label: 'Зняття' }] as const).map(opt => (
                  <button
                    key={String(opt.v)} type="button" aria-pressed={form.savingsWithdrawal === opt.v}
                    onClick={() => setForm(f => ({ ...f, savingsWithdrawal: opt.v }))}
                    style={{
                      flex: 1, padding: '8px 4px', borderRadius: 8, border: 'none',
                      cursor: 'pointer', fontSize: 13, fontWeight: 600, fontFamily: 'inherit', transition: 'all 0.15s',
                      background: form.savingsWithdrawal === opt.v ? 'rgba(245,158,11,0.2)' : 'var(--c-hover)',
                      color: form.savingsWithdrawal === opt.v ? 'var(--c-warn-text)' : 'var(--c-text-muted)',
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Amount */}
          <div>
            <label htmlFor="tx-amount" style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Сума ({suffix}){amountParts.length > 0 ? ` — усього ${formatMoney(totalAmount)}` : ''}
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                id="tx-amount" type="number" className="input-field" placeholder="0"
                value={form.amount} min={0} step="0.01"
                onChange={e => setForm(f => ({ ...f, amount: e.target.value }))}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addAmountPart(); } }}
                required={amountParts.length === 0}
                style={{ flex: 1 }}
              />
              <button
                type="button" onClick={addAmountPart}
                title="Додати ще одну суму до цієї ж транзакції"
                className="btn-ghost"
                style={{ padding: '0 14px', flexShrink: 0 }}
                disabled={!form.amount || currentInputAmount <= 0}
              >
                <Plus size={16} />
              </button>
            </div>
            {amountParts.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                {amountParts.map((part, i) => (
                  <span
                    key={i}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6,
                      background: 'var(--c-hover)', color: 'var(--c-text-sec)',
                      borderRadius: 8, padding: '4px 6px 4px 10px', fontSize: 12,
                    }}
                  >
                    {formatMoney(part)}
                    <button
                      type="button" onClick={() => removeAmountPart(i)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--c-text-sub)', padding: 2, display: 'flex' }}
                      title="Прибрати суму" aria-label="Прибрати суму"
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Details */}
          <div>
            <label htmlFor="tx-details" style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, display: 'block', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Коментар
            </label>
            <input
              id="tx-details" type="text" className="input-field" placeholder="Наприклад: Starlink 364, телефони 460…"
              value={form.details}
              onChange={e => setForm(f => ({ ...f, details: e.target.value }))}
            />
          </div>

          {/* User — one-tap pills (this is also the only switcher on mobile).
              A new entry starts from the device's last explicit pick
              (currentUser), else "не вказано"; an edit shows the row's own
              person. Picking on a NEW entry is remembered for this device. */}
          {users.length > 0 && (
            <div role="group" aria-labelledby="tx-user-label">
              <div id="tx-user-label" style={{ fontSize: 12, color: 'var(--c-text-sub)', fontWeight: 600, marginBottom: 6, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Хто вносить
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {[{ id: '', name: 'Не вказано' }, ...users.map(u => ({ id: String(u.id), name: u.name }))].map(opt => {
                  const on = form.userId === opt.id;
                  return (
                    <button
                      key={opt.id || 'none'} type="button" aria-pressed={on} disabled={ownerLocked}
                      onClick={() => {
                        setForm(f => ({ ...f, userId: opt.id }));
                        if (!editId && opt.id) setCurrentUser(opt.name);
                      }}
                      style={{
                        flex: 1, padding: '11px 4px', borderRadius: 8, border: 'none', minWidth: 0,
                        cursor: ownerLocked ? 'default' : 'pointer', fontSize: 13, fontWeight: 600, fontFamily: 'inherit', transition: 'all 0.15s',
                        opacity: ownerLocked && !on ? 0.5 : 1,
                        background: on ? (opt.id ? 'rgba(249,115,22,0.2)' : 'var(--c-border-hi)') : 'var(--c-hover)',
                        color: on ? (opt.id ? 'var(--c-accent-hi)' : 'var(--c-text-sec)') : 'var(--c-text-muted)',
                      }}
                    >
                      {opt.name}
                    </button>
                  );
                })}
              </div>
              {ownerLocked && (
                <p style={{ fontSize: 12, color: 'var(--c-text-sub)', marginTop: 6 }}>з банку — власник рахунку</p>
              )}
            </div>
          )}

          {/* Manual exclude-from-totals toggle — same Transaction.isTransfer
              field the automatic transfer/pre-accounted-elsewhere detection
              already sets (see its schema comment), just user-settable here
              for whatever case doesn't fit either automatic rule. */}
          <div>
            <button
              type="button" aria-pressed={form.isTransfer}
              onClick={() => setForm(f => ({ ...f, isTransfer: !f.isTransfer }))}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
                padding: '10px 4px', borderRadius: 8, border: 'none', cursor: 'pointer',
                fontSize: 13, fontWeight: 600, fontFamily: 'inherit', transition: 'all 0.15s',
                background: form.isTransfer ? 'rgba(100,116,139,0.25)' : 'var(--c-hover)',
                color: form.isTransfer ? 'var(--c-text-sec)' : 'var(--c-text-muted)',
              }}
            >
              <EyeOff size={15} />
              Не рахувати в загальний баланс
            </button>
            {form.isTransfer && (
              <p style={{ fontSize: 12, color: 'var(--c-text-sub)', marginTop: 6, textAlign: 'center' }}>
                Транзакція лишиться у списку, але не увійде в жодну суму — дохід, витрати, збереження, накопичений залишок.
              </p>
            )}
          </div>
        </form>

        <div className="tx-modal-foot" style={{ padding: '20px 28px 28px', flexShrink: 0 }}>
          {/* Lives in the footer (not the scrolling form) so it can never be
              off-screen when Save is pressed — the modal is a bottom sheet
              on mobile with the form area shrinking to fit. In short
              (landscape) viewports .tx-scope-panel gets its own max-height +
              scroll (globals.css) so Save is never pushed out of the sheet. */}
          {scopeChoice && (
            <div className="tx-scope-panel" role="radiogroup" aria-label="Як застосувати зміну категорії" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
              <div style={{ fontSize: 13, color: 'var(--c-text-sec)', fontWeight: 600 }}>
                {scopeChoice.merchantLabel ? `«${scopeChoice.merchantLabel}»` : 'Цей мерчант'} — як застосувати?
              </div>
              {([
                { v: 'one' as const, title: 'Лише ця транзакція', sub: 'Інші та правило не зміняться' },
                {
                  v: 'merchant' as const,
                  title: `Усі від цього мерчанта${scopeChoice.siblings > 0 ? ` (ще ${scopeChoice.siblings})` : ''} і надалі`,
                  sub: scopeChoice.existingRule ? `Змінить і правило: зараз «${scopeChoice.existingRule.categoryName}»` : 'Запам’ятає категорію для майбутніх',
                },
              ]).map(opt => (
                <button
                  key={opt.v} type="button" role="radio" aria-checked={scope === opt.v}
                  onClick={() => setScope(opt.v)}
                  style={{
                    textAlign: 'left', padding: '12px 14px', minHeight: 44, borderRadius: 10, cursor: 'pointer', fontFamily: 'inherit',
                    border: `1px solid ${scope === opt.v ? '#F97316' : 'var(--c-border-hi)'}`,
                    background: scope === opt.v ? 'rgba(249,115,22,0.12)' : 'var(--c-hover)',
                    color: 'var(--c-text)', display: 'flex', flexDirection: 'column', gap: 2,
                  }}
                >
                  <span style={{ fontSize: 14, fontWeight: 600 }}>{opt.title}</span>
                  <span style={{ fontSize: 12, color: 'var(--c-text-muted)' }}>{opt.sub}</span>
                </button>
              ))}
            </div>
          )}
          <button type="submit" form="tx-form" className="btn-primary" disabled={saving} style={{ width: '100%', justifyContent: 'center' }}>
            <Save size={15} />
            {saving ? 'Збереження…' : 'Зберегти'}
          </button>
        </div>
      </div>
    </div>
  );
}
