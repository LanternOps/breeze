import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EntityLink } from '../shared/EntityLink';
import { invoiceName } from './invoiceListFilter';
import type { InvoiceSummary } from './invoiceTypes';
import { formatDate } from './shared/format';
import { comesOffText, fromHours, shownChange, sourceValue, startsUnticked, type ShownSourceChange, type SourceChange, type TimeChange } from './sourceChanges';

/** One draft of GET /invoices/bulk-time-changes: its time or parts were changed after it was created. */
interface ChangedDraft { invoiceId: string; lines: SourceChange[] }
/** `checked`: the API names everything that differs and compares the answer with it; an older one knows hours only. */
interface Read { drafts: ChangedDraft[]; checked: boolean }
type ShownLine = Pick<TimeChange, 'lineId' | 'lineQuantity' | 'lineTotal' | 'entryQuantity' | 'entryTotal'>;
/** The answer for one draft, as POST /invoices/bulk-issue takes it: the hours and amounts on both sides as they were shown. */
export interface TimeChangesAnswer {
  invoiceId: string; take: ShownLine[]; keep: ShownLine[];
  /** For an API that names everything that differs; empty for a draft in which nothing did. */
  changes?: { take: ShownSourceChange[]; keep: ShownSourceChange[] };
}

type Choice = 'leaveOut' | 'keep' | 'take';
interface Asked { ids: string[]; rows: InvoiceSummary[] }
/** What was read and answered for ONE question; another question starts anew. */
interface Held { of: Asked; drafts: ChangedDraft[] | 'reading' | 'failed'; checked: boolean; choices: Record<string, Choice>; unticked: ReadonlySet<string> }

const shownHours = (line: SourceChange): ShownLine => ({
  lineId: line.lineId, lineQuantity: line.lineQuantity, lineTotal: line.lineTotal, entryQuantity: line.sourceQuantity!, entryTotal: line.sourceTotal!,
});

function readAnswer(body: unknown): Read | null {
  const { data, changes } = (body ?? {}) as { data?: unknown; changes?: unknown };
  const listOf = (value: unknown, of: 'lines' | 'changes') => Array.isArray(value)
    && value.every((d: Record<string, unknown> | null) => typeof d?.invoiceId === 'string' && Array.isArray(d[of]));
  if (listOf(changes, 'changes')) {
    return { checked: true, drafts: (changes as Array<{ invoiceId: string; changes: SourceChange[] }>).map((d) => ({ invoiceId: d.invoiceId, lines: d.changes })) };
  }
  if (!listOf(data, 'lines')) return null;
  return { checked: false, drafts: (data as Array<{ invoiceId: string; lines: TimeChange[] }>).map((d) => ({ invoiceId: d.invoiceId, lines: d.lines.map(fromHours) })) };
}

/**
 * The question before the ticked invoices are issued. It names the drafts whose
 * time or parts were changed since they were made and offers, for each, what
 * the invoice's own Issue offers (`useTimeChangesQuestion`). A draft without an
 * answer is left out, and nothing can be issued while the changes could not
 * be read; so nothing is issued at an amount the person did not see.
 */
export function BulkIssueQuestion({ asked, records, orgName, canTakeOver, onClose, onIssue }: {
  /** The question, or null while none is open. */
  asked: Asked | null;
  records: ReactNode;
  orgName: (id: string) => string;
  /** Updating lines changes the draft: invoices:write, beside the invoices:send of the issue. */
  canTakeOver: boolean;
  onClose: () => void;
  onIssue: (ids: string[], timeChanges: TimeChangesAnswer[]) => void;
}) {
  const { t } = useTranslation('billing');
  const [held, setHeld] = useState<Held | null>(null);
  const current = held !== null && held.of === asked ? held : null;
  const seq = useRef(0);

  const read = useCallback(async (of: Asked) => {
    const mine = ++seq.current;
    setHeld({ of, drafts: 'reading', checked: false, choices: {}, unticked: new Set() });
    let answer: Read | null = null;
    try {
      const res = await fetchWithAuth(`/invoices/bulk-time-changes?ids=${of.ids.join(',')}`);
      if (res.ok) answer = readAnswer(await res.json());
    } catch { /* said in the question */ }
    if (mine !== seq.current) return;
    const unticked = startsUnticked(answer?.drafts.flatMap((d) => d.lines) ?? []);
    setHeld({ of, drafts: answer?.drafts ?? 'failed', checked: answer?.checked ?? false, choices: {}, unticked });
  }, []);
  useEffect(() => {
    if (asked) void read(asked);
    return () => { seq.current += 1; };
  }, [asked, read]);

  const drafts = Array.isArray(current?.drafts) ? current.drafts : [];
  const choiceOf = (id: string): Choice => current?.choices[id] ?? 'leaveOut';
  // A line with nothing behind it any more cannot be issued: that draft is updated or left out.
  const canKeep = (id: string) => drafts.find((d) => d.invoiceId === id)?.lines.every((l) => l.keepable) ?? true;
  const choose = (ids: string[], choice: Choice) => {
    const chosen = ids.filter((id) => choice !== 'keep' || canKeep(id));
    setHeld((h) => h && { ...h, choices: { ...h.choices, ...Object.fromEntries(chosen.map((id) => [id, choice])) } });
  };
  const tick = (lineId: string, on: boolean) => setHeld((h) => {
    if (!h) return h;
    const unticked = new Set(h.unticked);
    if (on) unticked.delete(lineId); else unticked.add(lineId);
    return { ...h, unticked };
  });

  const ticked = (line: SourceChange) => !line.keepable || !current?.unticked.has(line.lineId);

  const leftOut = new Set(drafts.filter((d) => choiceOf(d.invoiceId) === 'leaveOut').map((d) => d.invoiceId));
  const toIssue = (asked?.ids ?? []).filter((id) => !leftOut.has(id));
  const confirm = () => {
    const answers = drafts.filter((d) => !leftOut.has(d.invoiceId)).map(({ invoiceId, lines }): TimeChangesAnswer => {
      const takes = (line: SourceChange) => choiceOf(invoiceId) === 'take' && ticked(line);
      const [take, keep] = [lines.filter(takes), lines.filter((l) => !takes(l))];
      return current?.checked
        ? { invoiceId, take: [], keep: [], changes: { take: take.map(shownChange), keep: keep.map(shownChange) } }
        : { invoiceId, take: take.map(shownHours), keep: keep.map(shownHours) };
    });
    if (current?.checked) {
      // Nothing differed in these when it was read: the server leaves one out in which something does by now.
      const answered = new Set(answers.map((a) => a.invoiceId));
      for (const invoiceId of toIssue) if (!answered.has(invoiceId)) answers.push({ invoiceId, take: [], keep: [], changes: { take: [], keep: [] } });
    }
    onClose();
    onIssue(toIssue, answers);
  };

  const choices: Array<[Choice, string]> = [
    ['leaveOut', t('invoicesPage.bulkIssue.hours.leaveOut')],
    ['keep', t('invoiceActions.timeChanges.keep')],
    ...(canTakeOver ? [['take', t('invoiceActions.timeChanges.takeOver')] as [Choice, string]] : []),
  ];

  const draftQuestion = ({ invoiceId, lines }: ChangedDraft) => {
    const row = asked?.rows.find((r) => r.id === invoiceId);
    const choice = choiceOf(invoiceId);
    const value = (line: SourceChange, side: 'line' | 'source') => {
      const { amount, price } = sourceValue(t, line, side, row?.currencyCode);
      return price ? `${amount} · ${price}` : amount;
    };
    const name = row ? invoiceName(t, row) : invoiceId.slice(0, 8);
    return (
      <li key={invoiceId} className="rounded-md border p-3" data-testid={`invoices-bulk-issue-hours-${invoiceId}`}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <EntityLink kind="invoice" id={invoiceId} name={name} className="font-medium" />
          {row && <span className="text-muted-foreground">{orgName(row.orgId)}</span>}
        </div>
        <ul className="mt-2 space-y-2">
          {lines.map((line) => {
            const comesOff = comesOffText(t, line);
            const text = (
              <span className="min-w-0">
                {line.description}{line.workDate && <span className="text-muted-foreground"> · {formatDate(line.workDate)}</span>}
                <span className="block text-xs tabular-nums text-muted-foreground">
                  {t('invoiceActions.timeChanges.onInvoice')}: {value(line, 'line')}
                  <br />
                  {t('invoiceActions.timeChanges.onTimesheet')}: {value(line, 'source')}
                  {comesOff && <span className="block">{comesOff}</span>}
                </span>
              </span>
            );
            return (
              <li key={line.lineId}>
                {choice === 'take' ? (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox" className="mt-0.5" checked={ticked(line)} disabled={!line.keepable}
                      onChange={(e) => tick(line.lineId, e.target.checked)}
                      data-testid={`invoices-bulk-issue-line-${line.lineId}`}
                    />
                    {text}
                  </label>
                ) : text}
              </li>
            );
          })}
        </ul>
        {choice === 'take' && <p className="mt-2 text-xs text-muted-foreground">{t('invoicesPage.bulkIssue.hours.tickHint')}</p>}
        <div role="radiogroup" aria-label={t('invoicesPage.bulkIssue.hours.choiceFor', { name })} className="mt-2 space-y-1">
          {choices.filter(([value]) => value !== 'keep' || canKeep(invoiceId)).map(([value, label]) => (
            <label key={value} className="flex items-center gap-2">
              <input
                type="radio" name={`bulk-issue-hours-${invoiceId}`} checked={choice === value} onChange={() => choose([invoiceId], value)}
                data-testid={`invoices-bulk-issue-${value}-${invoiceId}`}
              />
              {label}
            </label>
          ))}
        </div>
        {!canTakeOver && !canKeep(invoiceId) && <p className="mt-2 text-xs text-muted-foreground">{t('invoiceActions.timeChanges.needsEditor')}</p>}
      </li>
    );
  };

  return (
    <ConfirmDialog
      open={asked !== null}
      onClose={onClose}
      onConfirm={confirm}
      variant="warning"
      title={t('invoicesPage.bulkIssue.title')}
      message={t('invoicesPage.bulkIssue.message', { count: asked?.ids.length ?? 0 })}
      confirmLabel={t('invoicesPage.bulkIssue.confirm')}
      confirmTestId="invoices-bulk-issue-confirm"
      dialogTestId="invoices-bulk-issue-question"
      isLoading={asked !== null && (current === null || current.drafts === 'reading')}
      closeWhileLoading
      confirmDisabled={toIssue.length === 0 || current?.drafts === 'failed'}
      scrollBody
    >
      {records}
      <div className="mt-4 text-sm" role="status">
        {(current === null || current.drafts === 'reading') && <p className="text-muted-foreground">{t('invoicesPage.bulkIssue.hours.checking')}</p>}
        {leftOut.size > 0 && (
          <p className="font-medium" data-testid="invoices-bulk-issue-left-out">{t('invoicesPage.bulkIssue.hours.leftOut', { count: leftOut.size })}</p>
        )}
      </div>
      {current?.drafts === 'failed' && (
        <div role="alert" className="text-sm" data-testid="invoices-bulk-issue-hours-failed">
          <p>{t('invoicesPage.bulkIssue.hours.notChecked')}</p>
          <button type="button" onClick={() => void read(current.of)} className="mt-2 rounded-md border px-3 py-1.5 font-medium hover:bg-muted" data-testid="invoices-bulk-issue-hours-retry">
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {drafts.length > 0 && (
        <section className="mt-3 space-y-3 text-sm" aria-label={t('invoicesPage.bulkIssue.hours.title', { count: drafts.length })} data-testid="invoices-bulk-issue-hours">
          <div>
            <h4 className="font-semibold">{t('invoicesPage.bulkIssue.hours.title', { count: drafts.length })}</h4>
            <p className="mt-1 text-muted-foreground">{t('invoicesPage.bulkIssue.hours.intro')}</p>
          </div>
          {drafts.length > 1 && (
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('invoicesPage.bulkIssue.hours.forAll')}>
              <span>{t('invoicesPage.bulkIssue.hours.forAll')}</span>
              {choices.map(([value, label]) => (
                <button
                  key={value} type="button" onClick={() => choose(drafts.map((d) => d.invoiceId), value)}
                  className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted" data-testid={`invoices-bulk-issue-all-${value}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <ul className="space-y-3">{drafts.map(draftQuestion)}</ul>
        </section>
      )}
    </ConfirmDialog>
  );
}
