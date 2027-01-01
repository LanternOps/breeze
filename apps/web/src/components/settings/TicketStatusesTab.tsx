import { i18n } from '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { useStableT } from '@/lib/i18n/useStableT';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { ReadOnlyNote, useMayChangeTicketSetup } from './PermissionFieldset';
import { runAction, handleActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { invalidateTicketConfig } from '../../lib/ticketConfigApi';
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
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const mayChange = useMayChangeTicketSetup();
  const friendlyCode = (code: string): string | undefined =>
    FRIENDLY_CODE_KEYS[code] ? stableT(/* i18n-dynamic */ FRIENDLY_CODE_KEYS[code]) : undefined;
  const [statuses, setStatuses] = useState<StatusRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // Add form state
  const [addOpen, setAddOpen] = useState(false);
  const [addName, setAddName] = useState('');
  const [addCore, setAddCore] = useState<TicketStatus>('new');
  const [addColor, setAddColor] = useState(DEFAULT_COLOR);
  const [adding, setAdding] = useState(false);

  // Edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditDraft>({ name: '', coreStatus: 'new', color: DEFAULT_COLOR });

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
  const addGuard = useDiscardGuard({ dirty: addDirty, busy: adding, onClose: closeAdd });

  // Edit on another row, or Cancel, drops what was typed, so it asks.
  const nextEdit = useRef<StatusRow | null>(null);
  const editGuard = useDiscardGuard({
    dirty: editDirty,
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

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await fetchWithAuth('/ticket-config');
      if (res.ok) {
        const body = (await res.json()) as { data: { statuses: StatusRow[] } };
        setStatuses(body.data?.statuses ?? []);
      } else {
        setError(true);
      }
    } catch {
      setError(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => { void load(); }, [load]);

  const create = useCallback(async () => {
    if (!addName.trim() || adding) return;
    setAdding(true);
    const body: Record<string, unknown> = {
      name: addName.trim(),
      coreStatus: addCore,
      color: addColor,
    };
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/ticket-config/statuses', { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: stableT('ticketStatusesTab.statusCreationFailedRetry'),
        successMessage: stableT('ticketStatusesTab.statusCreated', { name: addName.trim() }),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
      });
      closeAdd();
      invalidateTicketConfig();
      void load();
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.statusCreationFailedRetry'));
    } finally {
      setAdding(false);
    }
  }, [addName, addCore, addColor, adding, closeAdd, load, stableT]);

  const saveEdit = useCallback(async (id: string, isSystem: boolean) => {
    if (!draft.name.trim()) return;
    const payload: Record<string, unknown> = { name: draft.name.trim(), color: draft.color };
    if (!isSystem) payload.coreStatus = draft.coreStatus;
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/ticket-config/statuses/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
        errorFallback: stableT('ticketStatusesTab.updateFailedRetry'),
        successMessage: stableT('ticketStatusesTab.statusUpdated'),
        friendly: friendlyCode,
        onUnauthorized: UNAUTHORIZED,
      });
      setEditingId(null);
      invalidateTicketConfig();
      void load();
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.updateFailedRetry'));
    }
  }, [draft, load, stableT]);

  const toggleActive = useCallback(async (s: StatusRow) => {
    try {
      await runAction({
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
      });
      invalidateTicketConfig();
      void load();
    } catch (err) {
      handleActionError(err, stableT('ticketStatusesTab.updateFailedRetry'));
    }
  }, [load, stableT]);

  const move = useCallback(async (s: StatusRow, dir: -1 | 1) => {
    const order = moveWithinGroup(statuses, s.id, dir);
    if (!order) return;
    // Optimistic: apply the new ranks locally, restore on failure.
    const rank = new Map(order.map((id, i) => [id, i]));
    setStatuses((prev) => prev.map((row) => (rank.has(row.id) ? { ...row, sortOrder: rank.get(row.id)! } : row)));
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/ticket-config/statuses/reorder', {
            method: 'POST',
            body: JSON.stringify({ ids: order }),
          }),
        errorFallback: stableT('ticketStatusesTab.reorderFailedRetry'),
        successMessage: stableT('ticketStatusesTab.orderSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      invalidateTicketConfig();
    } catch (err) {
      void load();
      handleActionError(err, stableT('ticketStatusesTab.reorderFailedRetry'));
    }
  }, [statuses, load, stableT]);

  // Group statuses by coreStatus in canonical order; within each group sort by rank.
  const groups = useMemo(() => {
    return CORE_STATUS_ORDER.map((coreStatus) => ({
      coreStatus,
      statuses: statuses.filter((s) => s.coreStatus === coreStatus).sort(byRank),
    }));
  }, [statuses]);

  return (
    <div className="max-w-3xl" data-testid="ticket-statuses-tab">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('ticketStatusesTab.ticketStatuses')}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('ticketStatusesTab.manageTheStatusesAvailableInYourTicketingQueueBuiltInSta')}</p>
        </div>
        {mayChange && <button
          type="button"
          onClick={() => (addOpen ? addGuard.requestClose() : setAddOpen(true))}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white"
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
                onChange={(e) => setAddCore(e.target.value as TicketStatus)}
                className="w-full rounded-md border bg-background px-2.5 py-1.5 text-sm"
                data-testid="status-form-core"
              >
                {CORE_STATUS_ORDER.map((cs) => (
                  <option key={cs} value={cs}>{statusConfig[cs].label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs font-medium" htmlFor="status-form-color-input">{t('ticketStatusesTab.color')}</label>
              <input
                id="status-form-color-input"
                type="color"
                value={addColor}
                onChange={(e) => setAddColor(e.target.value)}
                className="h-9 w-full rounded-md border"
                data-testid="status-form-color"
              />
            </div>
          </div>
          <div className="mt-3 flex gap-2">
            <button
              type="submit"
              disabled={!addName.trim() || adding}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
              data-testid="status-form-submit"
            >
              {t('ticketStatusesTab.add')}</button>
            <button
              type="button"
              onClick={addGuard.requestClose}
              className="rounded-md border px-3 py-1.5 text-sm font-medium"
              data-testid="status-form-cancel"
            >
              {t('ticketStatusesTab.cancel')}</button>
          </div>
        </form>
      )}

      <div className="mt-6 space-y-6">
        {loading ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-statuses-loading">
            {t('ticketStatusesTab.loading')}</p>
        ) : error ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-statuses-error">
            {t('ticketStatusesTab.statusesFailedToLoad')}{' '}
            <button
              type="button"
              onClick={() => void load()}
              className="underline hover:text-foreground"
              data-testid="ticket-statuses-retry"
            >
              {t('ticketStatusesTab.retry')}</button>
          </p>
        ) : statuses.length === 0 ? (
          <p className="text-center text-sm text-muted-foreground" data-testid="ticket-statuses-empty">
            {t('ticketStatusesTab.noStatusesFound')}</p>
        ) : (
          groups.map(({ coreStatus, statuses: groupStatuses }) => {
            if (groupStatuses.length === 0) return null;
            return (
              <div key={coreStatus} data-testid={`status-group-${coreStatus}`}>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {statusConfig[coreStatus].label}
                </h3>
                <table className="min-w-full divide-y">
                  <tbody className="divide-y">
                    {groupStatuses.map((s) => (
                      <Fragment key={s.id}>
                        <tr data-testid={`status-row-${s.id}`}>
                          <td className="px-4 py-2 text-sm">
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
                              disabled={moveWithinGroup(statuses, s.id, -1) === null}
                              className="text-sm text-muted-foreground hover:text-foreground disabled:opacity-30"
                              aria-label={t('ticketStatusesTab.moveUp', { name: s.name })}
                              data-testid={`status-up-${s.id}`}
                            >
                              ▲
                            </button>
                            <button
                              type="button"
                              onClick={() => void move(s, 1)}
                              disabled={moveWithinGroup(statuses, s.id, 1) === null}
                              className="text-sm text-muted-foreground hover:text-foreground disabled:opacity-30"
                              aria-label={t('ticketStatusesTab.moveDown', { name: s.name })}
                              data-testid={`status-down-${s.id}`}
                            >
                              ▼
                            </button>
                            <button
                              type="button"
                              onClick={() => openEdit(s)}
                              className="text-sm text-muted-foreground hover:text-foreground"
                              data-testid={`status-edit-${s.id}`}
                            >
                              {t('ticketStatusesTab.edit')}</button>
                            {!s.isSystem && (
                              <button
                                type="button"
                                onClick={() => void toggleActive(s)}
                                className="text-sm text-muted-foreground hover:text-foreground"
                                data-testid={`status-toggle-${s.id}`}
                              >
                                {s.isActive ? t('ticketStatusesTab.deactivate') : t('ticketStatusesTab.activate')}
                              </button>
                            )}
                            </>}
                          </td>
                        </tr>
                        {editingId === s.id && (
                          <tr key={`edit-${s.id}`}>
                            <td colSpan={2} className="bg-muted/30 px-4 py-3">
                              <div className="grid grid-cols-2 gap-3">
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
                                      <option key={cs} value={cs}>{statusConfig[cs].label}</option>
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
                              </div>
                              <div className="mt-3 flex gap-2">
                                <button
                                  type="button"
                                  onClick={() => void saveEdit(s.id, s.isSystem)}
                                  disabled={!draft.name.trim()}
                                  className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
                                  data-testid={`status-save-${s.id}`}
                                >
                                  {t('ticketStatusesTab.save')}</button>
                                <button
                                  type="button"
                                  onClick={() => openEdit(null)}
                                  className="rounded-md border px-3 py-1.5 text-sm font-medium"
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
