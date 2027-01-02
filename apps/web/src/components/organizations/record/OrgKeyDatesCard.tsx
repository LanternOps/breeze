import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CalendarClock, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { CreateKeyDateInput } from '@breeze/shared';
import {
  createKeyDate,
  deleteKeyDate,
  listKeyDates,
  updateKeyDate,
  type KeyDate,
  type KeyDateKind,
} from '@/lib/api/orgKeyDates';
import { formatDate } from '@/components/billing/shared/format';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { useListFocus } from '@/components/shared/list/useListFocus';
import { ActionError, handleActionError } from '@/lib/runAction';
import { runClientAction } from '@/lib/runClientAction';
import { usePermissions } from '@/lib/permissions';
import { useLatest, type OrgFetch } from './orgRecordFetch';
import { useStableT } from '@/lib/i18n/useStableT';

const KINDS: readonly KeyDateKind[] = [
  'insurance_renewal',
  'vendor_contract_end',
  'compliance_deadline',
  'audit',
  'other',
];

/** A failed load keeps the server's message so the card can say WHY. */
interface LoadFailure {
  failed: true;
  message: string;
}

interface FormState {
  label: string;
  kind: KeyDateKind;
  date: string;
  recursAnnually: boolean;
  remindDaysBefore: string;
  portalVisible: boolean;
  notes: string;
}

const EMPTY_FORM: FormState = {
  label: '',
  kind: 'other',
  date: '',
  recursAnnually: false,
  remindDaysBefore: '',
  portalVisible: false,
  notes: '',
};

function formFrom(row: KeyDate): FormState {
  return {
    label: row.label,
    kind: row.kind,
    date: row.date,
    recursAnnually: row.recursAnnually,
    remindDaysBefore: row.remindDaysBefore === null ? '' : String(row.remindDaysBefore),
    portalVisible: row.portalVisible,
    notes: row.notes ?? '',
  };
}

function toInput(form: FormState): CreateKeyDateInput {
  const remind = form.remindDaysBefore.trim();
  return {
    label: form.label.trim(),
    kind: form.kind,
    date: form.date,
    recursAnnually: form.recursAnnually,
    remindDaysBefore: remind === '' ? null : Number(remind),
    portalVisible: form.portalVisible,
    notes: form.notes.trim() === '' ? null : form.notes.trim(),
  };
}

const INPUT = 'w-full rounded-md border bg-background px-2 py-1.5 text-sm';
const BUTTON = 'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-accent disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60';
const ICON_BUTTON = 'rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground';

/** `key_date` rows sort with contract ends by date; ties keep label order. */
function byDate(a: KeyDate, b: KeyDate): number {
  return a.date.localeCompare(b.date) || a.label.localeCompare(b.label);
}

/**
 * Key dates for one organization (#5573 W01): insurance renewals, compliance
 * deadlines, audits — plus every active contract's end date, which the API
 * synthesizes into the same list. Contract ends are read-only here (their
 * source of truth is the contract), key dates are editable inline.
 *
 * All requests go through the record's `orgFetch`, and every mutation through
 * `runAction` so the outcome is always toasted.
 */
export default function OrgKeyDatesCard({ orgId, orgFetch }: { orgId: string; orgFetch: OrgFetch }) {
  const { t } = useTranslation('deliverables');
  // UX gate; adding, changing and deleting a key date require contracts.write.
  const canWrite = usePermissions().can('contracts', 'write');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [rows, setRows] = useState<KeyDate[] | LoadFailure | null>(null);
  // `'new'` = the add form; a row id = editing that row; null = closed.
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  /** The date the open question names. */
  const [asked, setAsked] = useState<KeyDate | null>(null);
  const [deleting, setDeleting] = useState(false);
  const latest = useLatest<KeyDate[] | LoadFailure>();
  const formId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);
  useListFocus(cardRef, t('keyDates.title'));

  const load = useCallback(async () => {
    const fallback = stableT('keyDates.errors.loadFailed');
    const result = await latest.run(
      listKeyDates(orgFetch, orgId)
        .then((list): KeyDate[] | LoadFailure => {
          if (Array.isArray(list)) return [...list].sort(byDate);
          console.error('[OrgKeyDatesCard] key dates response is not a list', list);
          return { failed: true, message: fallback };
        })
        .catch((err: unknown): LoadFailure => {
          console.error('[OrgKeyDatesCard] failed to load key dates', err);
          return { failed: true, message: err instanceof ActionError && err.message ? err.message : fallback };
        }),
    );
    if (result === undefined) return;
    setRows(result);
  }, [latest, orgFetch, orgId, stableT]);

  useEffect(() => {
    void load();
  }, [load]);

  // The form stands apart from the button that opened it.
  useEffect(() => {
    if (editing !== null) firstFieldRef.current?.focus();
  }, [editing]);

  const named = (action: string, row: KeyDate) => t('settings:orgRecordControls.named', { action, name: row.label });

  const openAdd = () => {
    if (editing === 'new') {
      firstFieldRef.current?.focus();
      return;
    }
    setForm(EMPTY_FORM);
    setEditing('new');
  };
  const openEdit = (row: KeyDate) => {
    setForm(formFrom(row));
    setEditing(row.id);
  };
  /** Closes the form of `target`; another one can be open when a late answer comes. */
  const close = (target: string) => {
    // A row's form gives the focus to its row (`useListFocus`); the form of a new date has none.
    if (target === 'new' && cardRef.current?.querySelector('[data-new-key-date]')?.contains(document.activeElement)) {
      addRef.current?.focus();
    }
    setEditing((open) => (open === target ? null : open));
  };

  const save = async () => {
    if (editing === null || saving) return;
    const body = toInput(form);
    const target = editing;
    setSaving(true);
    try {
      await runClientAction(
        () => (target === 'new' ? createKeyDate(orgFetch, orgId, body) : updateKeyDate(orgFetch, orgId, target, body)),
        { errorFallback: t('keyDates.errors.saveFailed'), successMessage: t('keyDates.toast.saved') },
      );
    } catch (err) {
      handleActionError(err, t('keyDates.errors.saveFailed'));
      return;
    } finally {
      setSaving(false);
    }
    close(target);
    await load();
  };

  const remove = async ({ id }: KeyDate) => {
    setDeleting(true);
    try {
      await runClientAction(() => deleteKeyDate(orgFetch, orgId, id), {
        errorFallback: t('keyDates.errors.saveFailed'),
        successMessage: t('keyDates.toast.deleted'),
      });
    } catch (err) {
      handleActionError(err, t('keyDates.errors.saveFailed'));
      return;
    } finally {
      setDeleting(false);
    }
    setAsked(null);
    // At once: until the list is read again the row would offer to delete it a second time.
    setRows((shown) => (Array.isArray(shown) ? shown.filter((row) => row.id !== id) : shown));
    await load();
  };

  const canSave = form.label.trim() !== '' && /^\d{4}-\d{2}-\d{2}$/.test(form.date);

  const failure = rows !== null && !Array.isArray(rows) ? rows : null;
  const editedRow = Array.isArray(rows) ? rows.find((row) => row.id === editing) : undefined;

  const renderForm = () => (
    <form
      data-testid="key-date-form"
      aria-label={editedRow ? named(t('keyDates.edit'), editedRow) : t('keyDates.add')}
      className="space-y-2 border-b bg-muted/30 px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={`${formId}-label`} className="block text-xs font-medium text-muted-foreground">
            {t('keyDates.label')}
          </label>
          <input
            ref={firstFieldRef}
            id={`${formId}-label`}
            className={INPUT}
            value={form.label}
            maxLength={200}
            onChange={(e) => setForm({ ...form, label: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor={`${formId}-kind`} className="block text-xs font-medium text-muted-foreground">
            {t('keyDates.kind.label')}
          </label>
          <select
            id={`${formId}-kind`}
            className={INPUT}
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value as KeyDateKind })}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {t(/* i18n-dynamic */ `keyDates.kind.${k}`)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={`${formId}-date`} className="block text-xs font-medium text-muted-foreground">
            {t('keyDates.date')}
          </label>
          <input
            id={`${formId}-date`}
            type="date"
            className={INPUT}
            value={form.date}
            onChange={(e) => setForm({ ...form, date: e.target.value })}
          />
        </div>
        <div>
          <label htmlFor={`${formId}-remind`} className="block text-xs font-medium text-muted-foreground">
            {t('keyDates.remindDaysBefore')}
          </label>
          <input
            id={`${formId}-remind`}
            type="number"
            min={0}
            max={365}
            className={INPUT}
            value={form.remindDaysBefore}
            onChange={(e) => setForm({ ...form, remindDaysBefore: e.target.value })}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={form.recursAnnually}
            onChange={(e) => setForm({ ...form, recursAnnually: e.target.checked })}
          />
          {t('keyDates.recursAnnually')}
        </label>
        <label className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={form.portalVisible}
            onChange={(e) => setForm({ ...form, portalVisible: e.target.checked })}
          />
          {t('keyDates.portalVisible')}
        </label>
      </div>
      <div>
        <label htmlFor={`${formId}-notes`} className="block text-xs font-medium text-muted-foreground">
          {t('keyDates.notes')}
        </label>
        <textarea
          id={`${formId}-notes`}
          className={INPUT}
          rows={2}
          maxLength={4000}
          value={form.notes}
          onChange={(e) => setForm({ ...form, notes: e.target.value })}
        />
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className={BUTTON} data-testid="key-date-form-cancel" onClick={() => { if (!saving && editing) close(editing); }} aria-disabled={saving || undefined}>
          {t('actions.cancel')}
        </button>
        <button
          type="submit"
          data-testid="key-date-form-save"
          className={`${BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`}
          disabled={!canSave}
          aria-disabled={saving || undefined}
        >
          {t('actions.save')}
        </button>
      </div>
    </form>
  );

  return (
    <section ref={cardRef} data-testid="org-key-dates" className="rounded-lg border bg-card">
      <header className="flex items-center justify-between border-b px-4 py-2.5">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <CalendarClock className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {t('keyDates.title')}
        </h2>
        {canWrite && (
          <button
            ref={addRef}
            type="button"
            data-testid="key-date-add"
            className={BUTTON}
            onClick={openAdd}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t('keyDates.add')}
          </button>
        )}
      </header>

      {editing === 'new' && <div data-new-key-date>{renderForm()}</div>}

      {/* There before its text, so that the error is read out. */}
      <div role="alert">
        {failure && <p className="px-4 py-4 text-sm text-destructive" data-testid="org-key-dates-error">{failure.message}</p>}
      </div>

      {rows === null ? (
        <div className="space-y-2 px-4 py-3">
          <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
        </div>
      ) : !Array.isArray(rows) ? null : rows.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">{t('keyDates.empty')}</p>
      ) : (
        <ul className="divide-y">
          {rows.map((row) => {
            const isContract = row.source === 'contract_end';
            if (!isContract && editing === row.id) {
              return (
                <li key={row.id} data-testid={`key-date-row-${row.id}`} data-focus-row={row.id}>
                  {renderForm()}
                </li>
              );
            }
            return (
              <li
                key={row.id}
                data-testid={`key-date-row-${row.id}`}
                // Only a row with buttons can take the focus of one that left.
                data-focus-row={isContract ? undefined : row.id}
                className="flex items-start justify-between gap-3 px-4 py-2.5 text-sm"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{row.label}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        isContract ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {isContract ? t('keyDates.contractEnd') : t(/* i18n-dynamic */ `keyDates.kind.${row.kind}`)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {[
                      formatDate(row.date),
                      row.recursAnnually ? t('keyDates.recursAnnually') : null,
                      row.remindDaysBefore !== null ? `${t('keyDates.remindDaysBefore')}: ${row.remindDaysBefore}` : null,
                      row.portalVisible ? t('keyDates.portalVisible') : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  {row.notes && <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted-foreground [overflow-wrap:anywhere]">{row.notes}</p>}
                </div>
                {canWrite && !isContract && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-testid={`key-date-edit-${row.id}`}
                      className={ICON_BUTTON}
                      aria-label={named(t('keyDates.edit'), row)}
                      title={t('keyDates.edit')}
                      onClick={() => openEdit(row)}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      data-testid={`key-date-delete-${row.id}`}
                      className={ICON_BUTTON}
                      aria-label={named(t('keyDates.delete'), row)}
                      title={t('keyDates.delete')}
                      onClick={() => setAsked(row)}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {asked && (
        <ConfirmDialog
          open
          onClose={() => setAsked(null)}
          onConfirm={() => void remove(asked)}
          isLoading={deleting}
          title={t('settings:orgRecordControls.deleteKeyDateTitle')}
          message={t('confirm.deleteKeyDate', { label: asked.label })}
          confirmLabel={t('keyDates.delete')}
          confirmTestId={`key-date-delete-confirm-${asked.id}`}
        />
      )}
    </section>
  );
}
