import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { formatNumber } from '../../lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { navigateTo } from '@/lib/navigation';
import { ActionError, handleActionError, runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { formatMoney, type InvoiceReload } from './invoiceTypes';
import { formatDate } from './shared/format';

/** One line of GET /invoices/:id/time-changes: its time entry was corrected after the draft was created. */
export interface TimeChange {
  lineId: string;
  description: string | null;
  workDate: string | null;
  lineQuantity: string;
  lineTotal: string;
  entryQuantity: string;
  entryTotal: string;
}

interface Question {
  invoiceId: string;
  lines: TimeChange[];
  then: () => void;
}

/**
 * Before a draft is issued: when time entries were corrected since, ask which
 * hours to bill (#15335). `ask(then)` goes on to `then` at once when nothing
 * differs, else after the answer. `then` opens the issue's own question, so
 * nothing is issued here.
 */
export function useTimeChangesQuestion({ invoiceId, currency, hasTimeLines, canEdit, refresh }: {
  invoiceId: string;
  currency: string;
  hasTimeLines: boolean;
  canEdit: boolean;
  refresh: InvoiceReload;
}): { ask: (then: () => void) => void; checking: boolean; dialog: ReactNode } {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const busy = useRef(false);
  const shownInvoice = useRef(invoiceId);
  shownInvoice.current = invoiceId;

  const ask = useCallback((then: () => void) => {
    if (!hasTimeLines) { then(); return; }
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    void (async () => {
      let lines: TimeChange[] | null = null;
      try {
        const res = await fetchWithAuth(`/invoices/${invoiceId}/time-changes`);
        const body = res.ok ? ((await res.json()) as { data?: { lines?: TimeChange[] } }) : null;
        if (Array.isArray(body?.data?.lines)) lines = body.data.lines;
      } catch { /* said below */ }
      busy.current = false;
      setChecking(false);
      if (shownInvoice.current !== invoiceId) return;
      if (lines === null) showToast({ type: 'warning', message: stableT('invoiceActions.timeChanges.notChecked') });
      if (!lines?.length) { then(); return; }
      setLeft(new Set());
      setQuestion({ invoiceId, lines, then });
    })();
  }, [hasTimeLines, invoiceId, stableT]);

  const chosen = question?.lines.filter((l) => !left.has(l.lineId)) ?? [];
  const takeOver = async () => {
    if (!question || saving || chosen.length === 0) return;
    setSaving(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoiceId}/time-changes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lines: chosen.map(({ lineId, entryQuantity }) => ({ lineId, entryQuantity })) }),
        }),
        errorFallback: t('invoiceActions.timeChanges.error'),
        successMessage: t('invoiceActions.timeChanges.takenOver', { count: chosen.length }),
        friendly: (code) => (code === 'TIME_ENTRY_CHANGED' ? t('invoiceActions.timeChanges.changedAgain') : undefined),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // The issue's own question names the amount: read the new one first.
      await refresh();
      setQuestion(null);
      question.then();
    } catch (err) {
      handleActionError(err, t('invoiceActions.timeChanges.error'));
      if (err instanceof ActionError && err.code === 'TIME_ENTRY_CHANGED') {
        setQuestion(null);
        ask(question.then);
      }
    } finally {
      setSaving(false);
    }
  };

  const hours = (quantity: string, total: string) => t('invoiceActions.timeChanges.hours', {
    hours: formatNumber(Number(quantity), { maximumFractionDigits: 2 }), amount: formatMoney(total, currency),
  });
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
              {question?.lines.map((line) => (
                <tr key={line.lineId} data-testid={`invoice-time-change-${line.lineId}`}>
                  <td className="px-3 py-2">
                    <label className="flex items-start gap-2">
                      {canEdit && (
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={!left.has(line.lineId)}
                          disabled={saving}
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
                  </td>
                  <td className="px-3 py-2 tabular-nums">{hours(line.lineQuantity, line.lineTotal)}</td>
                  <td className="px-3 py-2 tabular-nums">{hours(line.entryQuantity, line.entryTotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-6 flex flex-wrap justify-end gap-3">
          <button type="button" onClick={close} disabled={saving} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50">
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={() => { const next = question?.then; setQuestion(null); next?.(); }}
            disabled={saving}
            data-testid="invoice-time-changes-keep"
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('invoiceActions.timeChanges.keep')}
          </button>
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
