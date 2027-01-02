// Work-type management lives with the billing profile grid in Settings → Billing → Rates.
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { loginPathWithNext } from '../../lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import ReadFailed from '../shared/ReadFailed';
import { showToast } from '../shared/Toast';
import { useListFocus } from '../shared/list/useListFocus';
import { resetWorkTypeCache, type WorkTypeOption } from '../shared/WorkTypeSelect';
import { useUnsavedForm } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';

const endpoint = '/billing-profiles/work-types';
const inputClass = 'min-w-0 flex-1 rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const buttonClass = 'rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

export interface WorkTypesCardHandle {
  reload: () => Promise<void>;
  add: () => void;
  rename: (id: string) => void;
  archive: (id: string) => void;
}
/** `onLoadFailed` says whether active work types are missing from what `onLoad` gave last. `readOnly` hides every mutation control (add/rename/archive) and no-ops the imperative handle. */
export default function WorkTypesCard({ onLoad, onLoadFailed, ref, readOnly = false }: { onLoad?: (workTypes: WorkTypeOption[]) => void; onLoadFailed?: (missing: boolean) => void; ref?: Ref<WorkTypesCardHandle>; readOnly?: boolean }) {
  const { t } = useTranslation('settings');
  const [workTypes, setRows] = useState<WorkTypeOption[]>([]);
  /** As `workTypes`, for an answer that comes after the list was read again. */
  const latest = useRef(workTypes);
  const setWorkTypes = (rows: WorkTypeOption[]) => { latest.current = rows; setRows(rows); };
  // Counts the reads that failed since the last good one: each is said anew.
  const [failed, setFailed] = useState(0);
  /** The list was read at least once: a later read takes no rows away, also when it fails. */
  const [everRead, setEverRead] = useState(false);
  /** Active work types that the last answer does not hold: all before the first one, then a new one. */
  const missing = useRef(true);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  // The work type the question is about, also when the list is read again.
  const [archiving, setArchiving] = useState<WorkTypeOption | null>(null);
  const editing = workTypes.find(item => item.id === editingId);
  const renameDirty = editing !== undefined && editName.trim() !== editing.name;
  useUnsavedForm(name.trim() !== '' || renameDirty);
  // Another name, or Cancel, drops the one being typed, so it asks.
  const nextRename = useRef<WorkTypeOption | null>(null);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: renameDirty,
    busy,
    onClose: () => {
      setEditingId(nextRename.current?.id ?? null);
      setEditName(nextRename.current?.name ?? '');
    },
  });
  const openRename = (next: WorkTypeOption | null) => {
    if (next && next.id === editing?.id) return;
    nextRename.current = next;
    requestClose();
  };
  const newNameRef = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({
    reload: () => load(),
    add: () => { if (!readOnly) newNameRef.current?.focus(); },
    rename: (id) => {
      const workType = workTypes.find(item => item.id === id);
      if (workType && !readOnly) openRename(workType);
    },
    archive: (id) => { if (!readOnly && !busy) setArchiving(workTypes.find(item => item.id === id) ?? null); },
  }));

  // An older answer never replaces a newer one.
  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    try {
      const response = await fetchWithAuth(`${endpoint}?includeInactive=true`);
      if (read !== readRef.current) return;
      // A 401 is an expired session, not "work types are unavailable" —
      // rendering a retry button over it just makes the user click into the
      // same 401. Hand it to the auth redirect, the repo's 401 pattern.
      if (response.status === 401) {
        void navigateTo(loginPathWithNext(), { replace: true });
        return;
      }
      if (!response.ok) throw new Error(`Work type list unavailable (HTTP ${response.status})`);
      const data = await response.json();
      if (!Array.isArray(data?.workTypes)) throw new Error('Invalid work type list: missing workTypes array');
      if (read !== readRef.current) return;
      setWorkTypes(data.workTypes);
      setFailed(0);
      setEverRead(true);
      missing.current = false;
      onLoad?.(data.workTypes);
    } catch (err) {
      if (read !== readRef.current) return;
      // Never collapse the reason to a bare flag: a card stuck on "could not
      // load" with nothing in the console is unsupportable.
      console.error('[WorkTypesCard] failed to load work types', err);
      setFailed((was) => was + 1);
      onLoadFailed?.(missing.current);
    }
  }, [onLoad, onLoadFailed]);
  useEffect(() => { void load(); }, [load]);

  /** A change that was saved, in the row at once; the list is read behind it. */
  const keep = (id: string, sent: Partial<WorkTypeOption>) => {
    const next = latest.current.map((item) => (item.id === id ? { ...item, ...sent } : item));
    setWorkTypes(next);
    onLoad?.(next);
  };

  async function mutate(method: 'POST' | 'PATCH' | 'DELETE', target?: WorkTypeOption) {
    const id = target?.id;
    const nextName = (method === 'POST' ? name : editName).trim();
    if (readOnly || busy || (method !== 'DELETE' && (!nextName || nextName.length > 60))) return;
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(id ? `${endpoint}/${id}` : endpoint, {
          method,
          ...(method === 'DELETE' ? {} : { body: JSON.stringify({ name: nextName }) }),
        }),
        // Archiving ALSO clears the work type off every ticket category that
        // used it as a default (server side, one transaction). Report that —
        // silently rewriting a tech's category configuration is exactly the
        // kind of invisible mutation runAction exists to prevent.
        successMessage: (data: unknown) => {
          const cleared = method === 'DELETE' && data && typeof data === 'object'
            ? (data as { clearedCategoryCount?: unknown }).clearedCategoryCount
            : undefined;
          return typeof cleared === 'number' && cleared > 0
            ? t('workTypes.archivedClearedDefaults', { count: cleared })
            : method === 'DELETE' ? t('workTypes.archivedToast', { name: target?.name }) : t('workTypes.saveSuccess');
        },
        errorFallback: t('workTypes.saveError'),
        friendly: (code) => code === 'WORK_TYPE_NAME_TAKEN' ? t('workTypes.nameTaken') : undefined,
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      resetWorkTypeCache();
      if (method === 'POST') {
        setName('');
        missing.current = true;
      } else if (id === editingId) setEditingId(null);
      if (method === 'DELETE') setArchiving(null);
      if (id) keep(id, method === 'DELETE' ? { isActive: false } : { name: nextName });
      void load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('workTypes.saveError') });
    } finally {
      setBusy(false);
    }
  }

  // A PATCH of just one flag; the server leaves the name untouched. After-hours
  // is the customer approval policy (#8196), `isActive` restores an archived one.
  async function setFlag(workType: WorkTypeOption, flag: { isAfterHours: boolean } | { isActive: true }) {
    if (readOnly || busy) return;
    setBusy(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`${endpoint}/${workType.id}`, {
          method: 'PATCH',
          body: JSON.stringify(flag),
        }),
        successMessage: 'isActive' in flag ? t('workTypes.restored', { name: workType.name }) : t('workTypes.saveSuccess'),
        errorFallback: t('workTypes.saveError'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
      });
      resetWorkTypeCache();
      keep(workType.id, flag);
      void load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('workTypes.saveError') });
    } finally {
      setBusy(false);
    }
  }

  const root = useRef<HTMLElement>(null);
  useListFocus(root, t('workTypes.title'));
  const notePressed = useDialogReturnFocus(archiving !== null, archiving !== null);

  return (
    <section ref={root} onClickCapture={notePressed} className="mt-8 border-t pt-6" data-testid="work-types-card" aria-labelledby="work-types-title">
      <h2 id="work-types-title" className="text-lg font-semibold">{t('workTypes.title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('workTypes.description')}</p>
      {!readOnly && <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (!name.trim()) newNameRef.current?.focus(); void mutate('POST'); }}>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium">
          {t('workTypes.newName')}
          <input ref={newNameRef} data-testid="work-type-new-name" className={inputClass} maxLength={60} value={name} readOnly={busy} onChange={(event) => setName(event.target.value)} />
        </label>
        <button type="submit" data-testid="work-type-create" className={buttonClass} aria-disabled={busy || !name.trim()} aria-describedby={name.trim() ? undefined : 'work-type-new-missing'}>{t('workTypes.create')}</button>
        {/* Seen at once: the field beside the button is empty. */}
        <div className="sr-only"><MissingFieldsHint id="work-type-new-missing" fields={name.trim() ? [] : [t('workTypes.newName')]} /></div>
      </form>}
      {failed > 0 && <div className="mt-4">
        <ReadFailed variant="warning" message={<span key={failed}>{everRead ? t('common:stateParts.error.refreshFailed') : t('workTypes.loadError')}</span>} onRetry={load} testId="work-types-load-error" retryTestId="work-types-load-error-retry" />
      </div>}
      {!everRead ? failed === 0 && <p className="mt-4 text-sm text-muted-foreground" role="status">{t('ticketCategoriesPage.loading')}</p>
        : workTypes.length === 0 ? <p className="mt-4 text-sm text-muted-foreground">{t('workTypes.empty')}</p>
        : <ul className="mt-4 divide-y">
          {workTypes.map((workType) => <li key={workType.id} data-testid={`work-type-row-${workType.id}`} data-focus-row={workType.id} className="flex flex-wrap items-center gap-3 py-3">
            {editingId === workType.id ? <form className="flex w-full flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void mutate('PATCH', workType); }}>
              <input aria-label={t('rowAction', { action: t('workTypes.rename'), name: workType.name })} data-testid="work-type-edit-name" className={inputClass} maxLength={60} value={editName} readOnly={busy} onChange={(event) => setEditName(event.target.value)} autoFocus />
              <button type="submit" data-testid="work-type-save" className={buttonClass} aria-disabled={busy || !editName.trim()} aria-describedby={editName.trim() ? undefined : 'work-type-edit-missing'}>{t('ticketCategoriesPage.save')}</button>
              <button type="button" className={buttonClass} aria-disabled={busy} onClick={() => openRename(null)}>{t('ticketCategoriesPage.cancel')}</button>
              <div className="sr-only"><MissingFieldsHint id="work-type-edit-missing" fields={editName.trim() ? [] : [t('ticketCategoriesPage.name')]} /></div>
            </form> : <>
              <span className="min-w-0 flex-1 break-words text-sm font-medium">{workType.name}</span>
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" data-testid={`work-type-after-hours-${workType.id}`} checked={workType.isAfterHours === true} disabled={readOnly || !workType.isActive} aria-disabled={busy} aria-label={t('rowAction', { action: t('workTypes.afterHours'), name: workType.name })} onChange={(event) => void setFlag(workType, { isAfterHours: event.target.checked })} />
                {t('workTypes.afterHours')}
              </label>
              <span className="rounded-full bg-muted px-2 py-1 text-xs">{workType.isActive ? t('ticketCategoriesPage.active') : t('workTypes.archived')}</span>
              {!readOnly && <button type="button" data-testid={`work-type-rename-${workType.id}`} className={buttonClass} data-focus-first="" aria-label={t('rowAction', { action: t('workTypes.rename'), name: workType.name })} aria-disabled={busy} onClick={() => openRename(workType)}>{t('workTypes.rename')}</button>}
              {/* One button that changes its word: the focus stays on it. */}
              {!readOnly && <button
                type="button"
                data-testid={`work-type-${workType.isActive ? 'archive' : 'restore'}-${workType.id}`}
                className={buttonClass}
                aria-disabled={busy}
                aria-label={t('rowAction', { action: workType.isActive ? t('workTypes.archive') : t('workTypes.restore'), name: workType.name })}
                onClick={() => {
                  if (busy) return;
                  if (workType.isActive) setArchiving(workType);
                  else void setFlag(workType, { isActive: true });
                }}
              >{workType.isActive ? t('workTypes.archive') : t('workTypes.restore')}</button>}
            </>}
          </li>)}
        </ul>}
      {discardDialog}
      <ConfirmDialog
        open={archiving !== null}
        onClose={() => { if (!busy) setArchiving(null); }}
        onConfirm={() => { if (archiving) void mutate('DELETE', archiving); }}
        title={t('workTypes.archiveTitle')}
        message={t('workTypes.archiveMessage', { name: archiving?.name })}
        confirmLabel={t('workTypes.archive')}
        variant="warning"
        isLoading={busy}
        confirmTestId="work-type-archive-confirm"
        dialogTestId="work-type-archive-dialog"
      />
    </section>
  );
}
