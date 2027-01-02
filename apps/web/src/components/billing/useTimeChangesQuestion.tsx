import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';
import { navigateTo } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import type { InvoiceReload } from './invoiceTypes';
import { formatDate } from './shared/format';
import { comesOffText, fromHours, shownChange, sourceValue, startsUnticked, type SourceChange, type SourceChangesAnswer, type TimeChange } from './sourceChanges';

interface Question {
  invoiceId: string;
  lines: SourceChange[];
  /** The API names everything that differs and checks the answer once more at the issue; an older one knows hours only. */
  checked: boolean;
  then: Then;
}
/** The answer that the issue has to carry; undefined when the API does not check one, or nothing could be read. */
type Then = (answer?: SourceChangesAnswer) => void;

/**
 * Before a draft is issued: when time entries or parts were changed, written
 * off or deleted since, ask what to bill (#15335). `ask(then)` goes on to
 * `then` at once when nothing differs, else after the answer. `then` opens the
 * issue's own question, so nothing is issued here.
 */
export function useTimeChangesQuestion({ invoiceId, currency, hasSourceLines, canEdit, refresh }: {
  invoiceId: string;
  currency: string;
  /** A line bills a time entry or a part; else there is nothing to compare. */
  hasSourceLines: boolean;
  canEdit: boolean;
  refresh: InvoiceReload;
}): { ask: (then: Then, again?: boolean) => void; checking: boolean; dialog: ReactNode } {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const busy = useRef(false);
  const shownInvoice = useRef(invoiceId);
  shownInvoice.current = invoiceId;

  // `again`: the server just refused because something changed. Without a new answer nothing goes on then.
  const ask = useCallback((then: Then, again = false) => {
    if (!hasSourceLines) { then(); return; }
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    void (async () => {
      let lines: SourceChange[] | null = null;
      let checked = false;
      try {
        const res = await fetchWithAuth(`/invoices/${invoiceId}/time-changes`);
        const body = res.ok ? ((await res.json()) as { data?: { lines?: TimeChange[]; changes?: SourceChange[] } }) : null;
        checked = Array.isArray(body?.data?.changes);
        if (Array.isArray(body?.data?.changes)) lines = body.data.changes;
        else if (Array.isArray(body?.data?.lines)) lines = body.data.lines.map(fromHours);
      } catch { /* said below */ }
      busy.current = false;
      setChecking(false);
      if (shownInvoice.current !== invoiceId) return;
      if (lines === null) showToast({ type: 'warning', message: stableT('invoiceActions.timeChanges.notChecked') });
      if (lines === null && again) return;
      if (!lines?.length) { then(checked ? { kept: [], taken: [] } : undefined); return; }
      setLeft(startsUnticked(lines));
      setQuestion({ invoiceId, lines, checked, then });
    })();
  }, [hasSourceLines, invoiceId, stableT]);

  const ticked = (line: SourceChange) => !line.keepable || !left.has(line.lineId);
  const chosen = question?.lines.filter(ticked) ?? [];
  // Issuing refuses a line that has nothing behind it any more: the invoice cannot stay as it is.
  const mustChange = question?.lines.some((l) => !l.keepable) ?? false;
  const takeOver = async () => {
    if (!question || saving || chosen.length === 0) return;
    setSaving(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoiceId}/time-changes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(question.checked
            ? { changes: chosen.map(shownChange) }
            : { lines: chosen.map(({ lineId, sourceQuantity }) => ({ lineId, entryQuantity: sourceQuantity })) }),
        }),
        errorFallback: t('invoiceActions.timeChanges.error'),
        successMessage: t('invoiceActions.timeChanges.takenOver', { count: chosen.length }),
        friendly: (code) => (code === 'TIME_ENTRY_CHANGED' ? t('invoiceActions.timeChanges.changedAgain')
          : code === 'NO_VISIBLE_LINES' ? t('invoiceActions.timeChanges.nothingLeft') : undefined),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // The issue's own question names the amount: read the new one first.
      await refresh();
      setQuestion(null);
      question.then(question.checked
        ? { taken: chosen.map(shownChange), kept: question.lines.filter((l) => !ticked(l)).map(shownChange) } : undefined);
    } catch (err) {
      handleActionError(err, t('invoiceActions.timeChanges.error'));
      if (err instanceof ActionError && err.code === 'TIME_ENTRY_CHANGED') {
        setQuestion(null);
        ask(question.then, true);
      }
    } finally {
      setSaving(false);
    }
  };

  const keep = () => {
    if (!question) return;
    setQuestion(null);
    question.then(question.checked ? { kept: question.lines.map(shownChange), taken: [] } : undefined);
  };
  const cell = (line: SourceChange, side: 'line' | 'source') => {
    const { amount, price } = sourceValue(t, line, side, currency);
    return (
      <td className="px-3 py-2 align-top tabular-nums">
        {amount}
        {price && <span className="block text-xs text-muted-foreground">{price}</span>}
      </td>
    );
  };
  const open = question !== null && question.invoiceId === invoiceId;
  const close = () => { if (!saving) setQuestion(null); };

  const dialog = (
    <Dialog open={open} onClose={close} title={t('invoiceActions.timeChanges.title')} maxWidth="2xl" className="p-6">
      <div data-testid="invoice-time-changes">
        <h3 className="text-base font-semibold">{t('invoiceActions.timeChanges.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('invoiceActions.timeChanges.intro')}</p>
        <div className="mt-4 max-h-80 overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">{t('invoiceActions.timeChanges.line')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('invoiceActions.timeChanges.onInvoice')}</th>
                <th scope="col" className="px-3 py-2 font-medium">{t('invoiceActions.timeChanges.onTimesheet')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {question?.lines.map((line) => {
                const comesOff = comesOffText(t, line);
                const why = `invoice-time-change-why-${line.lineId}`;
                return (
                <tr key={line.lineId} data-testid={`invoice-time-change-${line.lineId}`}>
                  <td className="px-3 py-2">
                    <label className="flex items-start gap-2">
                      {canEdit && (
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={ticked(line)}
                          disabled={saving || !line.keepable}
                          aria-describedby={comesOff ? why : undefined}
                          onChange={(e) => {
                            const next = new Set(left);
                            if (e.target.checked) next.delete(line.lineId); else next.add(line.lineId);
                            setLeft(next);
                          }}
                        />
                      )}
                      <span>
                        {line.description}
                        {line.workDate && <span className="block text-xs text-muted-foreground">{formatDate(line.workDate)}</span>}
                      </span>
                    </label>
                    {comesOff && <p id={why} className="mt-1 text-xs text-muted-foreground">{comesOff}</p>}
                  </td>
                  {cell(line, 'line')}
                  {cell(line, 'source')}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {mustChange && !canEdit && <p className="mt-3 text-sm" data-testid="invoice-time-changes-no-edit">{t('invoiceActions.timeChanges.needsEditor')}</p>}
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button type="button" onClick={close} disabled={saving} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50">
            {t('common:actions.cancel')}
          </button>
          {!mustChange && (
            <button
              type="button"
              onClick={keep}
              disabled={saving}
              data-testid="invoice-time-changes-keep"
              className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
            >
              {t('invoiceActions.timeChanges.keep')}
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              onClick={() => void takeOver()}
              disabled={saving || chosen.length === 0}
              data-testid="invoice-time-changes-take"
              className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {t('invoiceActions.timeChanges.takeOver')}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
  return { ask, checking, dialog };
}
