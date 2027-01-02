// Work-type management lives with the billing profile grid in Settings → Billing → Rates.
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ActionError, runAction } from '../../lib/runAction';
import { loginPathWithNext } from '../../lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import ReadFailed from '../shared/ReadFailed';
import { showToast } from '../shared/Toast';
import { resetWorkTypeCache, type WorkTypeOption } from '../shared/WorkTypeSelect';
import { useUnsavedForm } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';

const endpoint = '/billing-profiles/work-types';
const inputClass = 'min-w-0 flex-1 rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';
const buttonClass = 'rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

export interface WorkTypesCardHandle {
  reload: () => Promise<void>;
  add: () => void;
  rename: (id: string) => void;
  archive: (id: string) => void;
}
/** `onLoadFailed` says whether active work types are missing from what `onLoad` gave last. `readOnly` hides every mutation control (add/rename/archive) and no-ops the imperative handle. */
export default function WorkTypesCard({ onLoad, onLoadFailed, ref, readOnly = false }: { onLoad?: (workTypes: WorkTypeOption[]) => void; onLoadFailed?: (missing: boolean) => void; ref?: Ref<WorkTypesCardHandle>; readOnly?: boolean }) {
  const { t } = useTranslation('settings');
  const [workTypes, setWorkTypes] = useState<WorkTypeOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /** The list was read at least once: a later read that fails takes no rows away. */
  const [everRead, setEverRead] = useState(false);
  /** Active work types that the last answer does not hold: all before the first one, then a new or a restored one. */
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
  const load = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    const read = ++readRef.current;
    if (!quiet) { setLoading(true); setFailed(false); }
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
      setFailed(false);
      setEverRead(true);
      missing.current = false;
      onLoad?.(data.workTypes);
    } catch (err) {
      if (read !== readRef.current) return;
      // Never collapse the reason to a bare flag: a card stuck on "could not
      // load" with nothing in the console is unsupportable.
      console.error('[WorkTypesCard] failed to load work types', err);
      setFailed(true);
      onLoadFailed?.(missing.current);
    } finally {
      if (read === readRef.current) setLoading(false);
    }
  }, [onLoad, onLoadFailed]);
  useEffect(() => { void load(); }, [load]);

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
      if (method === 'DELETE') {
        // The question goes and the row reads as archived at once; the list is read behind them.
        setArchiving(null);
        const next = workTypes.map((item) => (item.id === id ? { ...item, isActive: false } : item));
        setWorkTypes(next);
        onLoad?.(next);
        void load({ quiet: true });
        return;
      }
      await load();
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
      if ('isActive' in flag) missing.current = true;
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('workTypes.saveError') });
    } finally {
      setBusy(false);
    }
  }

  const notePressed = useDialogReturnFocus(archiving !== null, archiving !== null);

  return (
    <section onClickCapture={notePressed} className="mt-8 border-t pt-6" data-testid="work-types-card" aria-labelledby="work-types-title">
      <h2 id="work-types-title" className="text-lg font-semibold">{t('workTypes.title')}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{t('workTypes.description')}</p>
      {!readOnly && <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void mutate('POST'); }}>
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm font-medium">
          {t('workTypes.newName')}
          <input ref={newNameRef} data-testid="work-type-new-name" className={inputClass} maxLength={60} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </label>
        <button type="submit" data-testid="work-type-create" className={buttonClass} disabled={busy || !name.trim()}>{t('workTypes.create')}</button>
      </form>}
      {!loading && failed && everRead && <div className="mt-4">
        <ReadFailed variant="warning" message={t('common:stateParts.error.refreshFailed')} onRetry={() => load({ quiet: true })} testId="work-types-load-error" retryTestId="work-types-load-error-retry" />
      </div>}
      {loading ? <p className="mt-4 text-sm text-muted-foreground" role="status">{t('ticketCategoriesPage.loading')}</p>
        : failed && !everRead ? <div className="mt-4 flex flex-wrap items-center gap-2 text-sm" role="alert" data-testid="work-types-load-error">
          {t('workTypes.loadError')}
          <button type="button" className={buttonClass} onClick={() => void load()}>{t('ticketCategoriesPage.retry')}</button>
        </div>
        : workTypes.length === 0 ? <p className="mt-4 text-sm text-muted-foreground">{t('workTypes.empty')}</p>
        : <ul className="mt-4 divide-y">
          {workTypes.map((workType) => <li key={workType.id} data-testid={`work-type-row-${workType.id}`} className="flex flex-wrap items-center gap-3 py-3">
            {editingId === workType.id ? <form className="flex w-full flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void mutate('PATCH', workType); }}>
              <input aria-label={t('workTypes.rename')} data-testid="work-type-edit-name" className={inputClass} maxLength={60} value={editName} disabled={busy} onChange={(event) => setEditName(event.target.value)} autoFocus />
              <button type="submit" data-testid="work-type-save" className={buttonClass} disabled={busy || !editName.trim()}>{t('ticketCategoriesPage.save')}</button>
              <button type="button" className={buttonClass} disabled={busy} onClick={() => openRename(null)}>{t('ticketCategoriesPage.cancel')}</button>
            </form> : <>
              <span className="min-w-0 flex-1 break-words text-sm font-medium">{workType.name}</span>
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" data-testid={`work-type-after-hours-${workType.id}`} checked={workType.isAfterHours === true} disabled={readOnly || busy || !workType.isActive} onChange={(event) => void setFlag(workType, { isAfterHours: event.target.checked })} />
                {t('workTypes.afterHours')}
              </label>
              <span className="rounded-full bg-muted px-2 py-1 text-xs">{workType.isActive ? t('ticketCategoriesPage.active') : t('workTypes.archived')}</span>
              {!readOnly && <button type="button" data-testid={`work-type-rename-${workType.id}`} className={buttonClass} disabled={busy} onClick={() => openRename(workType)}>{t('workTypes.rename')}</button>}
              {!readOnly && workType.isActive && <button type="button" data-testid={`work-type-archive-${workType.id}`} className={buttonClass} disabled={busy} onClick={() => setArchiving(workType)}>{t('workTypes.archive')}</button>}
              {!readOnly && !workType.isActive && <button type="button" data-testid={`work-type-restore-${workType.id}`} className={buttonClass} disabled={busy} onClick={() => void setFlag(workType, { isActive: true })}>{t('workTypes.restore')}</button>}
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
