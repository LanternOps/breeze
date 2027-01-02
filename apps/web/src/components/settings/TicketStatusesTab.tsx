import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChangeTicketSetup } from './PermissionFieldset';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { invalidateTicketConfig } from '../../lib/ticketConfigApi';
import MissingFieldsHint from '../shared/MissingFieldsHint';
import ReadFailed from '../shared/ReadFailed';
import { useListFocus } from '../shared/list/useListFocus';
import { statusConfig, type TicketStatus } from '../tickets/ticketConfig';
import { useUnsavedForm } from './unsavedForms';
import { useDiscardGuard } from './useDiscardGuard';

export interface StatusRow {
  id: string;
  partnerId: string;
  name: string;
  coreStatus: TicketStatus;
  color: string | null;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
}

interface EditDraft {
  name: string;
  coreStatus: TicketStatus;
  color: string;
}

// Canonical core-status order: new → closed (derived from statusConfig key order).
const CORE_STATUS_ORDER = Object.keys(statusConfig) as TicketStatus[];

// Flat list sorted by sortOrder asc (name tiebreak mirrors server ordering).
const byRank = (a: StatusRow, b: StatusRow) =>
  a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);

// The new id order of ALL statuses (what the endpoint ranks) after `id` trades
// places with its neighbour in its own table, the group of its core status.
// Null at the end of the group. Exported for testing.
export function moveWithinGroup(statuses: StatusRow[], id: string, dir: -1 | 1): string[] | null {
  const sorted = [...statuses].sort(byRank);
  const idx = sorted.findIndex((s) => s.id === id);
  if (idx === -1) return null;
  let swap = idx + dir;
  while (sorted[swap] && sorted[swap].coreStatus !== sorted[idx].coreStatus) swap += dir;
  if (!sorted[swap]) return null;
  const order = sorted.map((s) => s.id);
  [order[idx], order[swap]] = [order[swap], order[idx]];
  return order;
}

const FRIENDLY_CODE_KEYS: Record<string, string> = {
  STATUS_NAME_TAKEN: 'ticketStatusesTab.statusNameTaken',
  SYSTEM_STATUS_IMMUTABLE: 'ticketStatusesTab.systemStatusImmutable',
  SYSTEM_STATUS_REQUIRED: 'ticketStatusesTab.systemStatusRequired',
  STATUS_INACTIVE: 'ticketStatusesTab.statusInactive',
};

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const DEFAULT_COLOR = '#1c8a9e';

const draftOf = (s: StatusRow): EditDraft => ({ name: s.name, coreStatus: s.coreStatus, color: s.color ?? DEFAULT_COLOR });

export default function TicketStatusesTab() {
  const { t } = useTranslation(['settings', 'tickets']);
  const coreStateName = (status: TicketStatus) => t(/* i18n-dynamic */ `tickets:ticketsPage.status.${status}`);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const mayChange = useMayChangeTicketSetup();
  const friendlyCode = (code: string): string | undefined =>
    FRIENDLY_CODE_KEYS[code] ? stableT(/* i18n-dynamic */ FRIENDLY_CODE_KEYS[code]) : undefined;
  const [statuses, setStatuses] = useState<StatusRow[]>([]);
  // False until the first answer: a list that is read again stays on screen.
  const [everRead, setEverRead] = useState(false);
  // Counts the reads that failed since the last good one: each is said anew.
  const [error, setError] = useState(0);

  // What a change leaves behind: the button of the row, or of the one that took its place.
  const root = useRef<HTMLDivElement>(null);
  useListFocus(root, t('ticketStatusesTab.ticketStatuses'));

  // Add form state
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addCore, setAddCore] = useState<TicketStatus>('new');
  const [addColor, setAddColor] = useState(DEFAULT_COLOR);
  const [adding, setAdding] = useState(false);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditDraft>({ name: '', coreStatus: 'new', color: DEFAULT_COLOR });

  const [saving, setSaving] = useState(false);
  // Rows whose Activate or Deactivate is being sent: a second press sends nothing.
  const [toggling, setToggling] = useState<ReadonlySet<string>>(new Set());

  const addDirty = addOpen && (addName.trim() !== '' || addCore !== 'new' || addColor !== DEFAULT_COLOR);
  const editing = statuses.find((s) => s.id === editingId);
  const editDirty = editing !== undefined && JSON.stringify(draft) !== JSON.stringify(draftOf(editing));
  useUnsavedForm(addDirty || editDirty);

  const closeAdd = useCallback(() => {
    setAddName('');
    setAddCore('new');
    setAddColor(DEFAULT_COLOR);
    setAddOpen(false);
  }, []);
  // The form took the focus with it: back to the button that opened it, before `useListFocus` looks for a place.
  const addToggle = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !addOpen && document.activeElement === document.body) addToggle.current?.focus();
    wasOpen.current = addOpen;
  }, [addOpen]);
  const addGuard = useDiscardGuard({ dirty: addDirty, busy: adding, onClose: closeAdd });

  // Edit on another row, or Cancel, drops what was typed, so it asks.
  const nextEdit = useRef<StatusRow | null>(null);
  const editGuard = useDiscardGuard({
    dirty: editDirty,
    busy: saving,
    onClose: () => {
      setEditingId(nextEdit.current?.id ?? null);
      if (nextEdit.current) setDraft(draftOf(nextEdit.current));
    },
  });
  const openEdit = (next: StatusRow | null) => {
    if (next && next.id === editing?.id) return;
    nextEdit.current = next;
    editGuard.requestClose();
  };

  // Reads can overlap: only the latest one is shown.
  const loadSeq = useRef(0);
  // Changes that are being sent. A list read before or during one may show what
  // was there before it, so no such read is shown: the last change reads again.
  const changing = useRef(0);
  const load = useCallback(async () => {
    if (changing.current > 0) return;
    const seq = ++loadSeq.current;
    let read: StatusRow[] | null = null;
    try {
      const res = await fetchWithAuth('/ticket-config');
      if (res.ok) {
        const body = (await res.json()) as { data: { statuses: StatusRow[] } };
        read = body.data?.statuses ?? [];
      }
    } catch {
      // said where the list is
    }
    if (seq !== loadSeq.current) return;
    if (read) {
      setStatuses(read);
      setEverRead(true);
    }
    setError((was) => (read ? 0 : was + 1));
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** Sends one change; `saved` puts it into the list on screen, which is read again after it. */
  const change = useCallback(async <T,>(send: () => Promise<T>, saved?: (answer: T) => void) => {
    changing.current += 1;
    loadSeq.current += 1;
    try {
      const answer = await send();
      saved?.(answer);
      invalidateTicketConfig();
    } finally {
      changing.current -= 1;
      void load();
    }
  }, [load]);
  const keep = (id: string, sent: Partial<StatusRow>) =>
    setStatuses((prev) => prev.map((s) => (s.id === id ? { ...s, ...sent } : s)));

  const create = useCallback(async () => {
    if (!addName.trim() || adding) return;
    setAdding(true);
    const body: Record<string, unknown> = {
      name: addName.trim(),
      coreStatus: addCore,
      color: addColor,
    };
    try {
      await change(() => runAction({
        request: () =>
          fetchWithAuth('/ticket-config/statuses', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: stableT('ticketStatusesTab.statusCreationFailedRetry'),
        successMessage: stableT('ticketStatusesTab.statusCreated', { name: addName.trim() }),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
      }));
      closeAdd();
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.statusCreationFailedRetry'));
    } finally {
      setAdding(false);
    }
  }, [addName, addCore, addColor, adding, closeAdd, change]);

  const saveEdit = useCallback(async (id: string, isSystem: boolean) => {
    if (!draft.name.trim() || saving) return;
    const payload: Partial<StatusRow> = { name: draft.name.trim(), color: draft.color };
    if (!isSystem) payload.coreStatus = draft.coreStatus;
    setSaving(true);
    try {
      await change(() => runAction({
        request: () =>
          fetchWithAuth(`/ticket-config/statuses/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
        errorFallback: stableT('ticketStatusesTab.updateFailedRetry'),
        successMessage: stableT('ticketStatusesTab.statusUpdated'),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
        // In the list before the form closes: an edit that is opened now starts from it.
      }), () => keep(id, payload));
      setEditingId(null);
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.updateFailedRetry'));
    } finally {
      setSaving(false);
    }
  }, [draft, saving, change]);

  const toggleActive = useCallback(async (s: StatusRow) => {
    if (toggling.has(s.id)) return;
    setToggling((prev) => new Set(prev).add(s.id));
    try {
      await change(() => runAction({
        request: () =>
          fetchWithAuth(`/ticket-config/statuses/${s.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ isActive: !s.isActive }),
          }),
        errorFallback: stableT('ticketStatusesTab.updateFailedRetry'),
        successMessage: s.isActive
          ? stableT('ticketStatusesTab.statusDeactivated', { name: s.name })
          : stableT('ticketStatusesTab.statusActivated', { name: s.name }),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
      }), () => keep(s.id, { isActive: !s.isActive }));
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.updateFailedRetry'));
    } finally {
      setToggling((prev) => new Set([...prev].filter((id) => id !== s.id)));
    }
  }, [toggling, change]);

  const moveSeq = useRef(0);
  const move = useCallback(async (s: StatusRow, dir: -1 | 1) => {
    const order = moveWithinGroup(statuses, s.id, dir);
    if (!order) return;
    // Optimistic: apply the new ranks locally, take them back on failure.
    const rank = new Map(order.map((id, i) => [id, i]));
    const seq = ++moveSeq.current;
    setStatuses((prev) => prev.map((row) => (rank.has(row.id) ? { ...row, sortOrder: rank.get(row.id)! } : row)));
    try {
      await change(() => runAction({
        request: () =>
          fetchWithAuth('/ticket-config/statuses/reorder', {
            method: 'POST',
            body: JSON.stringify({ ids: order }),
          }),
        errorFallback: stableT('ticketStatusesTab.reorderFailedRetry'),
        successMessage: stableT('ticketStatusesTab.orderSaved'),
        onUnauthorized: UNAUTHORIZED,
      }));
    } catch (err) {
      // The read can fail too: back to the order it had, unless another move started from this one.
      if (seq === moveSeq.current) {
        const was = new Map(statuses.map((row) => [row.id, row.sortOrder]));
        setStatuses((prev) => prev.map((row) => ({ ...row, sortOrder: was.get(row.id) ?? row.sortOrder })));
      }
      handleActionError(err, stableT('ticketStatusesTab.reorderFailedRetry'));
    }
  }, [statuses, change]);

  // Group statuses by coreStatus in canonical order; within each group sort by rank.
  const groups = useMemo(() => {
    return CORE_STATUS_ORDER.map((coreStatus) => ({
      coreStatus,
      statuses: statuses.filter((s) => s.coreStatus === coreStatus).sort(byRank),
    }));
  }, [statuses]);

  return (
    <div ref={root} className="max-w-3xl" data-testid="ticket-statuses-tab">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('ticketStatusesTab.ticketStatuses')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('ticketStatusesTab.manageTheStatusesAvailableInYourTicketingQueueBuiltInSta')}</p>
        </div>
        {mayChange && <button
          ref={addToggle}
          type="button"
          onClick={() => (addOpen ? addGuard.requestClose() : setAddOpen(true))}
          className="shrink-0 whitespace-nowrap rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
          data-testid="status-add-toggle"
        >
          {addOpen ? t('ticketStatusesTab.cancel') : t('ticketStatusesTab.addStatus')}
        </button>}
      </div>

      <ReadOnlyNote allowed={mayChange} className="mt-4" />

      {addOpen && (
        <form
          className="mt-4 rounded-md border bg-muted/30 p-4"
          data-testid="status-add-form"
          onSubmit={(e) => { e.preventDefault(); void create(); }}
        >
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium" htmlFor="status-form-name-input">{t('ticketStatusesTab.name')}</label>
              <input
                id="status-form-name-input"
                value={addName}
                // Not disabled, which would drop focus: Enter in it sends the form.
                readOnly={adding}
                onChange={(e) => setAddName(e.target.value)}
                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                placeholder={t('ticketStatusesTab.statusName')}
                data-testid="status-form-name"
              />
            </div>
            <div>
              <label className="text-xs font-medium" htmlFor="status-form-core-select">{t('ticketStatusesTab.coreState')}</label>
              <select
                id="status-form-core-select"
                value={addCore}
                disabled={adding}
                onChange={(e) => setAddCore(e.target.value as TicketStatus)}
                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                data-testid="status-form-core"
              >
                {CORE_STATUS_ORDER.map((cs) => (
                  <option key={cs} value={cs}>{coreStateName(cs)}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs font-medium" htmlFor="status-form-color-input">{t('ticketStatusesTab.color')}</label>
              <input
                id="status-form-color-input"
                type="color"
                value={addColor}
                disabled={adding}
                onChange={(e) => setAddColor(e.target.value)}
                className="h-9 w-full rounded-md border"
                data-testid="status-form-color"
              />
            </div>
          </div>
          <div className="mt-3">
            <MissingFieldsHint id="status-form-missing" fields={addName.trim() ? [] : [t('ticketStatusesTab.name')]} />
          </div>
          <div className="mt-3 flex gap-2">
            <button
              type="submit"
              aria-disabled={!addName.trim() || adding}
              aria-describedby={addName.trim() ? undefined : 'status-form-missing'}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="status-form-submit"
            >
              {t('ticketStatusesTab.add')}</button>
            <button
              type="button"
              onClick={addGuard.requestClose}
              aria-disabled={adding}
              className="rounded-md border px-3 py-1.5 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="status-form-cancel"
            >
              {t('ticketStatusesTab.cancel')}</button>
          </div>
        </form>
      )}

      <div className="mt-6 space-y-6">
        {error > 0 && (
          <ReadFailed variant="warning" message={<span key={error}>{everRead ? t('common:stateParts.error.refreshFailed') : t('ticketStatusesTab.statusesFailedToLoad')}</span>} onRetry={load} testId="ticket-statuses-error" retryTestId="ticket-statuses-retry" />
        )}
        {!everRead ? error === 0 && (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-statuses-loading">
            {t('ticketStatusesTab.loading')}</p>
        ) : statuses.length === 0 ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-statuses-empty">
            {t('ticketStatusesTab.noStatusesFound')}</p>
        ) : (
          groups.map(({ coreStatus, statuses: groupStatuses }) => {
            if (groupStatuses.length === 0) return null;
            return (
              <div key={coreStatus} data-testid={`status-group-${coreStatus}`}>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {coreStateName(coreStatus)}
                </h3>
                <table className="min-w-full divide-y">
                  <tbody className="divide-y">
                    {groupStatuses.map((s) => (
                      <Fragment key={s.id}>
                        <tr data-testid={`status-row-${s.id}`} data-focus-row={s.id}>
                          <td className="[overflow-wrap:anywhere] px-4 py-2 text-sm">
                            <span
                              className="mr-1.5 inline-block h-3 w-3 rounded-full align-middle"
                              style={{ backgroundColor: s.color ?? undefined }}
                              aria-hidden="true"
                            />
                            {s.name}
                            {s.isSystem && (
                              <span
                                className="ml-2 rounded border px-1 py-0.5 text-xs text-muted-foreground"
                                data-testid={`status-system-badge-${s.id}`}
                              >
                                {t('ticketStatusesTab.builtIn')}</span>
                            )}
                            {!s.isActive && (
                              <span className="ml-2 rounded border px-1 py-0.5 text-xs text-muted-foreground">
                                {t('ticketStatusesTab.inactive')}</span>
                            )}
                          </td>
                          <td className="px-4 py-2 text-right space-x-2">
                            {mayChange && <>
                            <button
                              type="button"
                              onClick={() => void move(s, -1)}
                              aria-disabled={moveWithinGroup(statuses, s.id, -1) === null}
                              className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                              aria-label={t('ticketStatusesTab.moveUp', { name: s.name })}
                              data-testid={`status-up-${s.id}`}
                            >
                              ▲
                            </button>
                            <button
                              type="button"
                              onClick={() => void move(s, 1)}
                              aria-disabled={moveWithinGroup(statuses, s.id, 1) === null}
                              className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-30"
                              aria-label={t('ticketStatusesTab.moveDown', { name: s.name })}
                              data-testid={`status-down-${s.id}`}
                            >
                              ▼
                            </button>
                            <button
                              type="button"
                              onClick={() => openEdit(s)}
                              data-focus-first=""
                              aria-label={t('rowAction', { action: t('ticketStatusesTab.edit'), name: s.name })}
                              className="text-sm text-muted-foreground hover:text-foreground"
                              data-testid={`status-edit-${s.id}`}
                            >
                              {t('ticketStatusesTab.edit')}</button>
                            {!s.isSystem && (
                              <button
                                type="button"
                                onClick={() => void toggleActive(s)}
                                aria-disabled={toggling.has(s.id)}
                                aria-label={t('rowAction', { action: s.isActive ? t('ticketStatusesTab.deactivate') : t('ticketStatusesTab.activate'), name: s.name })}
                                className="text-sm text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                data-testid={`status-toggle-${s.id}`}
                              >
                                {s.isActive ? t('ticketStatusesTab.deactivate') : t('ticketStatusesTab.activate')}
                              </button>
                            )}
                            </>}
                          </td>
                        </tr>
                        {editingId === s.id && (
                          <tr key={`edit-${s.id}`} data-focus-row={s.id}>
                            <td colSpan={2} className="bg-muted/30 px-4 py-3">
                              {/* The edit closes with the answer: text typed meanwhile would go with it. */}
                              <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-3">
                                <div>
                                  <label className="text-xs font-medium" htmlFor={`edit-name-${s.id}`}>{t('ticketStatusesTab.name')}</label>
                                  <input
                                    id={`edit-name-${s.id}`}
                                    value={draft.name}
                                    onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                                    className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                                    data-testid={`status-edit-name-${s.id}`}
                                  />
                                </div>
                                <div>
                                  <label className="text-xs font-medium" htmlFor={`edit-core-${s.id}`}>{t('ticketStatusesTab.coreState')}</label>
                                  <select
                                    id={`edit-core-${s.id}`}
                                    value={draft.coreStatus}
                                    onChange={(e) => setDraft((d) => ({ ...d, coreStatus: e.target.value as TicketStatus }))}
                                    disabled={s.isSystem}
                                    className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm disabled:opacity-50"
                                    data-testid={`status-edit-core-${s.id}`}
                                  >
                                    {CORE_STATUS_ORDER.map((cs) => (
                                      <option key={cs} value={cs}>{coreStateName(cs)}</option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label className="text-xs font-medium" htmlFor={`edit-color-${s.id}`}>{t('ticketStatusesTab.color')}</label>
                                  <input
                                    id={`edit-color-${s.id}`}
                                    type="color"
                                    value={draft.color}
                                    onChange={(e) => setDraft((d) => ({ ...d, color: e.target.value }))}
                                    className="h-9 w-full rounded-md border"
                                    data-testid={`status-edit-color-${s.id}`}
                                  />
                                </div>
                              </fieldset>
                              <div className="mt-3">
                                <MissingFieldsHint id={`status-edit-missing-${s.id}`} fields={draft.name.trim() ? [] : [t('ticketStatusesTab.name')]} />
                              </div>
                              <div className="mt-3 flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => void saveEdit(s.id, s.isSystem)}
                                  aria-disabled={saving || !draft.name.trim()}
                                  aria-describedby={draft.name.trim() ? undefined : `status-edit-missing-${s.id}`}
                                  className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                  data-testid={`status-save-${s.id}`}
                                >
                                  {t('ticketStatusesTab.save')}</button>
                                <button
                                  type="button"
                                  onClick={() => openEdit(null)}
                                  aria-disabled={saving}
                                  className="rounded-md border px-3 py-1.5 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
                                  data-testid={`status-cancel-${s.id}`}
                                >
                                  {t('ticketStatusesTab.cancel')}</button>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })
        )}
      </div>
      {addGuard.discardDialog}
      {editGuard.discardDialog}
    </div>
  );
}
