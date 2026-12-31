import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { AlertTriangle, X } from 'lucide-react';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';

const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type Priority = (typeof PRIORITIES)[number];

// Mirrors SEVERITY_TO_PRIORITY in apps/api/src/services/ticketService.ts —
// used only to prefill the select; the server applies the same default when
// priority is omitted, so drift degrades to a different prefill, not a bug.
export const SEVERITY_TO_PRIORITY: Record<string, Priority> = {
  critical: 'urgent',
  high: 'high',
  medium: 'normal',
  low: 'low',
  info: 'low'
};

type CategoryOption = {
  id: string;
  name: string;
  parentId: string | null;
  isActive: boolean;
};

// The list endpoint sorts globally by (sortOrder, name), so a child can sort
// ahead of its parent. Regroup parents-first so the em-dash child indent in
// the select always sits under its parent; orphans render unindented.
export function orderCategoriesForSelect(cats: CategoryOption[]): Array<CategoryOption & { depth: 0 | 1 }> {
  const roots = cats.filter((c) => !c.parentId || !cats.some((p) => p.id === c.parentId));
  const out: Array<CategoryOption & { depth: 0 | 1 }> = [];
  for (const r of roots) {
    out.push({ ...r, depth: 0 });
    for (const ch of cats.filter((c) => c.parentId === r.id)) {
      out.push({ ...ch, depth: 1 });
    }
  }
  const seen = new Set(out.map((c) => c.id));
  for (const c of cats.filter((cat) => !seen.has(cat.id))) {
    out.push({ ...c, depth: 0 });
  }
  return out;
}

type CreateTicketFromAlertDialogProps = {
  alertId: string;
  alertTitle: string;
  alertSeverity: string;
  initialDescription?: string;
  /** internalNumber of an open linked ticket, if one exists — shows a duplicate warning. */
  openTicketNumber: string | null;
  /** An open linked ticket exists, also when it has no number yet. */
  hasOpenTicket?: boolean;
  /** True when the linked-tickets fetch failed — "no warning" must not read as "no duplicates". */
  duplicateCheckFailed?: boolean;
  onClose: () => void;
  onCreated: () => void;
};

export default function CreateTicketFromAlertDialog({
  alertId, alertTitle, alertSeverity, initialDescription = '', openTicketNumber,
  hasOpenTicket = Boolean(openTicketNumber), duplicateCheckFailed = false, onClose, onCreated
}: CreateTicketFromAlertDialogProps) {
  const { t } = useTranslation('alerts');
  // On a device's record the header may stand on another organization.
  const fetchWithAuth = useRecordFetch();
  const [subject, setSubject] = useState(alertTitle);
  const [description, setDescription] = useState(initialDescription);
  const [priority, setPriority] = useState<Priority>(SEVERITY_TO_PRIORITY[alertSeverity] ?? 'normal');
  const [categoryId, setCategoryId] = useState('');
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [categoriesFailed, setCategoriesFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);

  // Creation stays unblocked if this fails (the category is optional), but the
  // degradation must be visible — a silently empty select reads as "no
  // categories configured" and quietly drops the category's SLA/billing defaults.
  const loadCategories = useCallback(async () => {
    setCategoriesFailed(false);
    try {
      const res = await fetchWithAuth('/ticket-categories');
      if (!res.ok) throw new Error(`categories load failed: ${res.status}`);
      const data: CategoryOption[] = (await res.json()).data ?? [];
      setCategories(data.filter((c) => c.isActive));
    } catch (err) {
      console.warn('[CreateTicketFromAlertDialog] category load failed', err);
      setCategoriesFailed(true);
    }
  }, []);

  useEffect(() => { void loadCategories(); }, [loadCategories]);

  const submit = useCallback(async () => {
    // The ref stops the second of two quick presses, which runs before a render.
    if (!subject.trim() || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    try {
      await runAction<{ data?: { internalNumber?: string } }>({
        request: () => fetchWithAuth(`/alerts/${alertId}/create-ticket`, {
          method: 'POST',
          body: JSON.stringify({
            subject: subject.trim(),
            ...(description.trim() ? { description: description.trim() } : {}),
            priority,
            ...(categoryId ? { categoryId } : {})
          })
        }),
        errorFallback: t('createTicketFromAlertDialog.failedToCreateTicket'),
        successMessage: (r) => r?.data?.internalNumber
          ? t('createTicketFromAlertDialog.ticketCreatedWithNumber', { ticket: r.data.internalNumber })
          : t('createTicketFromAlertDialog.ticketCreated'),
        onUnauthorized: () => void navigateTo('/login', { replace: true })
      });
    } catch (err) {
      handleActionError(err, t('createTicketFromAlertDialog.failedToCreateTicket'));
      return;
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
    onCreated();
  }, [subject, description, priority, categoryId, alertId, onCreated, t]);

  // Not while the ticket is being created: the outcome belongs to this dialog.
  const close = useCallback(() => {
    if (!inFlight.current) onClose();
  }, [onClose]);

  return (
    <Dialog
      open
      onClose={close}
      title={t('createTicketFromAlertDialog.createTicketFromAlert')}
      labelledBy="alert-ticket-title"
      maxWidth="md"
      className="max-h-[90vh] overflow-y-auto"
      // A click beside it must not cost the text somebody typed.
      dismissOnBackdrop={false}
    >
      <div className="p-6" data-testid="alert-ticket-dialog">
        <div className="flex items-start justify-between">
          <h2 id="alert-ticket-title" className="text-lg font-semibold">{t('createTicketFromAlertDialog.createTicketFromAlert')}</h2>
          <button type="button" onClick={close} aria-label={t('createTicketFromAlertDialog.close')} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        {hasOpenTicket ? (
          <div
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink"
            data-testid="alert-ticket-duplicate-warning"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              {openTicketNumber
                ? t('createTicketFromAlertDialog.openTicketWarning', { ticket: openTicketNumber })
                : t('createTicketFromAlertDialog.openTicketNoNumberWarning')}
            </span>
          </div>
        ) : duplicateCheckFailed ? (
          <div
            className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-warning-ink"
            data-testid="alert-ticket-duplicate-check-failed"
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t('createTicketFromAlertDialog.couldnTCheckForExistingTicketsOn')}</span>
          </div>
        ) : null}

        <div className="mt-4 space-y-3">
          <div>
            <label className="text-sm font-medium" htmlFor="alert-ticket-subject">{t('createTicketFromAlertDialog.subject')}</label>
            <input
              id="alert-ticket-subject"
              autoFocus
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              maxLength={255}
              className="mt-1 w-full rounded-md border bg-background px-3 py-1.5 text-sm"
              data-testid="alert-ticket-subject"
            />
          </div>
          <div>
            <label className="text-sm font-medium" htmlFor="alert-ticket-description">{t('createTicketFromAlertDialog.description')}</label>
            <textarea
              id="alert-ticket-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={5000}
              rows={initialDescription ? 8 : 4}
              className="mt-1 w-full resize-y rounded-md border bg-background px-3 py-1.5 text-sm"
              data-testid="alert-ticket-description"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-sm font-medium" htmlFor="alert-ticket-priority">{t('createTicketFromAlertDialog.priority')}</label>
              <select
                id="alert-ticket-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value as Priority)}
                className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                data-testid="alert-ticket-priority"
              >
                {PRIORITIES.map((p) => (
                  <option key={p} value={p}>{t(/* i18n-dynamic */ `createTicketFromAlertDialog.priorityOption.${p}`)}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-sm font-medium" htmlFor="alert-ticket-category">{t('createTicketFromAlertDialog.category')}</label>
              <select
                id="alert-ticket-category"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="mt-1 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                data-testid="alert-ticket-category"
              >
                <option value="">{t('createTicketFromAlertDialog.none')}</option>
                {orderCategoriesForSelect(categories).map((c) => (
                  <option key={c.id} value={c.id}>{c.depth === 1 ? `— ${c.name}` : c.name}</option>
                ))}
              </select>
              {categoriesFailed && (
                <p className="mt-1 text-xs text-muted-foreground" data-testid="alert-ticket-categories-failed">
                  {t('createTicketFromAlertDialog.categoriesCouldnTBeLoaded')}{' '}
                  <button type="button" onClick={() => void loadCategories()} className="underline hover:text-foreground">
                    {t('createTicketFromAlertDialog.retry')}
                  </button>
                </p>
              )}
            </div>
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={close}
            disabled={submitting}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50"
            data-testid="alert-ticket-cancel"
          >
            {t('createTicketFromAlertDialog.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!subject.trim() || submitting}
            className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            data-testid="alert-ticket-submit"
          >
            {submitting ? t('createTicketFromAlertDialog.creating') : t('createTicketFromAlertDialog.createTicket')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
