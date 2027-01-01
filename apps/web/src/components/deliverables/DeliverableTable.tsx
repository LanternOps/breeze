import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  deactivateDeliverable,
  listDeliverables,
  updateDeliverable,
  type Deliverable,
  type DeliverableStatus,
  type Fetcher,
} from '../../lib/api/serviceDeliverables';
import { handleActionError } from '../../lib/runAction';
import { formatNumber } from '../../lib/i18n/format';
import { formatDate } from '../billing/shared/format';
import { usePermissions } from '../../lib/permissions';
import { Dialog } from '../shared/Dialog';
import { BulkBar, gateBulkAction } from '../shared/list/BulkBar';
import type { ListRowSelection } from '../shared/list/parts';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import type { ObjectAction } from '../shared/list/types';
import { useListSelection } from '../shared/list/useListSelection';
import DeliverableForm from './DeliverableForm';
import { MoveToContractDialog } from './MoveDeliverablesDialogs';
import { MAX_RESCHEDULE, RescheduleDeliverablesDialog } from './RescheduleDeliverablesDialog';
import { useContractOptions } from './useContractOptions';
import { runClientAction } from '../../lib/runClientAction';
import { useStableT } from '@/lib/i18n/useStableT';

export interface DeliverableTableProps {
  fetcher: Fetcher;
  orgId: string;
  /** Restrict the list to one contract (the contract detail page). */
  contractId?: string;
  /** Name click — parents open the occurrence drawer. */
  onSelect?: (d: Deliverable) => void;
  /** Group rows under their contract name; standalone rows under "No contract". */
  groupByContract?: boolean;
  /** Bump to force a reload (e.g. after the parent's Add form saved). */
  refreshKey?: number;
  /** Rows can be ticked, to reschedule them or to move them to a contract (#9302), by people who may change them. */
  selectable?: boolean;
}

const STATUS_PILL: Record<DeliverableStatus, string> = {
  on_track: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  due_soon: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  late: 'bg-destructive/10 text-destructive',
  missed: 'bg-destructive/10 text-destructive',
  inactive: 'bg-muted text-muted-foreground',
};

/** `POST …/deliverables/move` takes this many at once. */
const MAX_MOVE = 200;
const deliverableId = (row: Deliverable) => row.id;

const LATE_PILL = 'inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive';

/** The actions stay in sight while the table scrolls sideways under them on a narrow screen. */
const ACTIONS_CELL = 'sticky right-0 bg-card';

interface Group {
  key: string;
  label: string | null;
  rows: Deliverable[];
}

function groupRows(rows: Deliverable[], byContract: boolean): Group[] {
  if (!byContract) return [{ key: 'all', label: null, rows }];
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const key = row.contractId ?? 'none';
    const g = groups.get(key);
    if (g) g.rows.push(row);
    else groups.set(key, { key, label: row.contractName, rows: [row] });
  }
  // Contract groups first (alphabetical by name), standalone rows last.
  return [...groups.values()].sort((a, b) => {
    if (a.key === 'none') return 1;
    if (b.key === 'none') return -1;
    return (a.label ?? '').localeCompare(b.label ?? '');
  });
}

/** A bulk action that is being asked about, with the deliverables it was opened for. */
interface BulkQuestion {
  /** Names this opening of the window; the rows in it can become fewer. */
  key: symbol;
  kind: 'reschedule' | 'move';
  /** The organization and contract its rows were read for. */
  scope: string;
  rows: Deliverable[];
}

/** The question without the deliverables that are gone; null in another organization or contract, or with none left. */
function stillAbout(question: BulkQuestion, scope: string, presentIds: ReadonlySet<string>): BulkQuestion | null {
  if (question.scope !== scope) return null;
  const rows = question.rows.filter(({ id }) => presentIds.has(id));
  if (rows.length === question.rows.length) return question;
  return rows.length > 0 ? { ...question, rows } : null;
}

export default function DeliverableTable({
  fetcher,
  orgId,
  contractId,
  onSelect,
  groupByContract = false,
  refreshKey = 0,
  selectable = false,
}: DeliverableTableProps) {
  const { t } = useTranslation(['deliverables', 'common']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [rows, setRows] = useState<Deliverable[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [editing, setEditing] = useState<Deliverable | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [asked, setAsked] = useState<BulkQuestion | null>(null);
  // What every route that changes a deliverable asks for.
  const canWrite = usePermissions().can('contracts', 'write');
  const scope = JSON.stringify([orgId, contractId ?? null]);
  const presentIds = useMemo(() => new Set(rows.map(deliverableId)), [rows]);
  // One selection for both bulk actions: move to contract (#9302) and reschedule occurrences (#9314).
  const selection = useListSelection<Deliverable>({
    getRowId: deliverableId,
    resetKey: scope,
    presentIds,
  });
  // While rendering, so that no frame shows the former rows beside another organization or contract.
  const stillAsked = asked && stillAbout(asked, scope, presentIds);
  if (stillAsked !== asked) setAsked(stillAsked);
  // Contract options are only needed once the edit dialog is open (#9302).
  const contractChoices = useContractOptions(fetcher, orgId, editing !== null);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await listDeliverables(fetcher, orgId, contractId ? { contractId } : {});
        if (!Array.isArray(data)) throw new Error(stableT('errors.loadFailed'));
        if (!cancelled) setRows(data);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error && err.message ? err.message : stableT('errors.loadFailed'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetcher, orgId, contractId, refreshKey, reloadTick, stableT]);

  const replaceRow = (next: Deliverable) => setRows((prev) => prev.map((r) => (r.id === next.id ? next : r)));

  const togglePortal = async (row: Deliverable) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      const saved = await runClientAction(
        () => updateDeliverable(fetcher, orgId, row.id, { portalVisible: !row.portalVisible }),
        { errorFallback: t('errors.saveFailed'), successMessage: t('toast.saved') },
      );
      replaceRow(saved);
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const deactivate = async (row: Deliverable) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await runClientAction(() => deactivateDeliverable(fetcher, orgId, row.id), {
        errorFallback: t('errors.saveFailed'),
        successMessage: t('toast.deactivated'),
      });
      setConfirmingId(null);
      reload();
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const groups = groupRows(rows, groupByContract);
  const drawnRows = groups.flatMap((group) => group.rows);
  const picking = selectable && canWrite;
  const rowSelection: ListRowSelection<Deliverable> | undefined = picking ? {
    isSelected: selection.isSelected,
    selectableReason: selection.selectableReason,
    onToggleRow: (row, shiftKey) => selection.toggleRow(row, { shiftKey, pageRows: drawnRows }),
    pageState: selection.pageState(drawnRows),
    onTogglePage: () => selection.togglePage(drawnRows),
    rowLabel: (row) => row.name,
  } : undefined;
  const ask = (kind: BulkQuestion['kind']) =>
    // The rows as they are now: a selection keeps each as it was when it was ticked.
    setAsked({ key: Symbol(kind), kind, scope, rows: rows.filter(({ id }) => selection.isSelected(id)) });
  const bulkActions: ObjectAction<Deliverable, unknown>[] = [
    {
      id: 'reschedule', label: t('bulk.reschedule'), surfaces: ['bulk'], appliesTo: () => true, maxTargets: MAX_RESCHEDULE,
      run: async () => ask('reschedule'),
    },
    {
      id: 'move', label: t('move.action'), surfaces: ['bulk'], appliesTo: () => true, maxTargets: MAX_MOVE,
      run: async () => ask('move'),
    },
  ];
  /** The question was carried out on these: they are unticked, and nothing that was ticked since. */
  const settled = (question: BulkQuestion, done: readonly Deliverable[]) => {
    // A late answer leaves a window opened since.
    setAsked((open) => (open?.key === question.key ? null : open));
    selection.settle({ rowIds: done.map(deliverableId) });
    reload();
  };

  return (
    <div className={picking && selection.selectedCount > 0 ? 'pb-20 sm:pb-0' : undefined} data-testid="deliverables-table">
      <span role="status" aria-live="polite" className="sr-only">{selection.announcement}</span>
      {loading ? (
        <div className="flex items-center justify-center py-8" data-testid="deliverables-loading">
          <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      ) : error ? (
        <div className="px-3 py-6 text-center text-sm text-destructive" data-testid="deliverables-error">
          {error}
        </div>
      ) : rows.length === 0 ? (
        <div className="px-3 py-8 text-center text-sm text-muted-foreground" data-testid="deliverables-empty">
          {t('section.empty')}
        </div>
      ) : (
        <>
        {rowSelection && (
          <div className="space-y-2 px-3 py-2">
            <SelectPageBox selection={rowSelection} testId="deliverables-select-all" />
            {selection.selectedCount > 0 && (
              <BulkBar
                selectedLabel={t('common:list.selection.announceSelected', { count: selection.selectedCount, formatted: formatNumber(selection.selectedCount) })}
                actions={bulkActions}
                gateFor={(action) => gateBulkAction(action, { mode: 'ids', rows: selection.tickedRows() })}
                onRun={(action) => action.run(selection.targets())}
                onClear={selection.clear}
                testId="deliverables-bulk"
              />
            )}
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                {rowSelection && <th className="w-8 px-3 py-2" />}
                <th className="px-3 py-2 font-medium">{t('table.name')}</th>
                <th className="px-3 py-2 font-medium">{t('table.cadence')}</th>
                <th className="px-3 py-2 font-medium">{t('table.nextDue')}</th>
                <th className="px-3 py-2 font-medium">{t('table.lastDelivered')}</th>
                <th className="px-3 py-2 font-medium">{t('table.status')}</th>
                <th className="px-3 py-2 font-medium">{t('table.portal')}</th>
                {canWrite && <th className={`px-3 py-2 ${ACTIONS_CELL}`} />}
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <GroupRows
                  key={group.key}
                  group={group}
                  showHeading={groupByContract}
                  selection={rowSelection}
                  canWrite={canWrite}
                  busyId={busyId}
                  confirmingId={confirmingId}
                  onSelect={onSelect}
                  onEdit={setEditing}
                  onTogglePortal={(row) => void togglePortal(row)}
                  onArmDeactivate={setConfirmingId}
                  onDeactivate={(row) => void deactivate(row)}
                />
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={t('actions.edit')}
        maxWidth="xl"
        className="p-5"
      >
        {editing && (
          <>
            <h3 className="mb-3 text-base font-semibold">{editing.name}</h3>
            <DeliverableForm
              fetcher={fetcher}
              orgId={orgId}
              contractId={contractId}
              contractOptions={contractChoices.options}
              contractsState={contractChoices.state === 'ready' ? undefined : contractChoices.state}
              initial={editing}
              onSaved={(saved) => {
                replaceRow(saved);
                setEditing(null);
                reload();
              }}
              onCancel={() => setEditing(null)}
            />
          </>
        )}
      </Dialog>

      {stillAsked?.kind === 'reschedule' && (
        <RescheduleDeliverablesDialog
          fetcher={fetcher}
          orgId={orgId}
          deliverables={stillAsked.rows}
          onClose={() => setAsked(null)}
          onDone={(moved) => settled(stillAsked, moved)}
        />
      )}

      {stillAsked?.kind === 'move' && (
        <MoveToContractDialog
          fetcher={fetcher}
          orgId={orgId}
          deliverableIds={stillAsked.rows.map(deliverableId)}
          sourceContractIds={stillAsked.rows.map((r) => r.contractId)}
          onClose={() => setAsked(null)}
          onMoved={() => settled(stillAsked, stillAsked.rows)}
        />
      )}
    </div>
  );
}

interface GroupRowsProps {
  group: Group;
  showHeading: boolean;
  /** Absent: the rows cannot be ticked. */
  selection?: ListRowSelection<Deliverable>;
  canWrite: boolean;
  busyId: string | null;
  confirmingId: string | null;
  onSelect?: (d: Deliverable) => void;
  onEdit: (d: Deliverable) => void;
  onTogglePortal: (d: Deliverable) => void;
  onArmDeactivate: (id: string | null) => void;
  onDeactivate: (d: Deliverable) => void;
}

function GroupRows({
  group,
  showHeading,
  selection,
  canWrite,
  busyId,
  confirmingId,
  onSelect,
  onEdit,
  onTogglePortal,
  onArmDeactivate,
  onDeactivate,
}: GroupRowsProps) {
  const { t } = useTranslation('deliverables');
  return (
    <>
      {showHeading && (
        <tr className="border-t bg-muted/40" data-testid={`deliverable-group-${group.key}`}>
          <th colSpan={6 + (selection ? 1 : 0) + (canWrite ? 1 : 0)} scope="rowgroup" className="px-3 py-1.5 text-left text-xs font-semibold text-muted-foreground">
            {group.label ?? t('group.noContract')}
          </th>
        </tr>
      )}
      {group.rows.map((row) => {
        const busy = busyId === row.id;
        const confirming = confirmingId === row.id;
        return (
          <tr key={row.id} className="border-t align-top" data-testid={`deliverable-row-${row.id}`}>
            {selection && (
              <td className="px-3 py-2">
                <SelectRowBox row={row} id={row.id} selection={selection} testId={`deliverable-select-${row.id}`} />
              </td>
            )}
            <td className="px-3 py-2">
              <button
                type="button"
                onClick={() => onSelect?.(row)}
                className="text-left font-medium text-primary hover:underline"
                data-testid={`deliverable-name-${row.id}`}
              >
                {row.name}
              </button>
              {row.description && (
                <div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{row.description}</div>
              )}
            </td>
            <td className="px-3 py-2 whitespace-nowrap">{t(/* i18n-dynamic */ `cadence.${row.cadence}`)}</td>
            <td className="px-3 py-2 whitespace-nowrap">{formatDate(row.nextDue)}</td>
            <td className="px-3 py-2 whitespace-nowrap">
              {row.lastDelivered ? (
                <span className="inline-flex items-center gap-1.5">
                  {formatDate(row.lastDelivered.at)}
                  {row.lastDelivered.late && <span className={LATE_PILL}>{t('drawer.late')}</span>}
                </span>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </td>
            <td className="px-3 py-2 whitespace-nowrap">
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_PILL[row.status]}`}
                data-testid={`deliverable-status-${row.id}`}
              >
                {t(/* i18n-dynamic */ `status.${row.status}`)}
              </span>
            </td>
            <td className="px-3 py-2">
              <input
                type="checkbox"
                checked={row.portalVisible}
                disabled={busy || !canWrite}
                onChange={() => onTogglePortal(row)}
                aria-label={t('form.portalVisible')}
                data-testid={`deliverable-portal-toggle-${row.id}`}
              />
            </td>
            {canWrite && <td className={`px-3 py-2 text-right ${ACTIONS_CELL} ${confirming ? 'min-w-56' : 'whitespace-nowrap'}`}>
              {confirming ? (
                <span className="inline-flex flex-wrap items-center justify-end gap-2">
                  <span className="text-xs text-muted-foreground">{t('confirm.deactivate', { name: row.name })}</span>
                  <button
                    type="button"
                    onClick={() => onDeactivate(row)}
                    disabled={busy}
                    className="rounded-md bg-destructive px-2 py-1 text-xs font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                    data-testid={`deliverable-deactivate-${row.id}`}
                  >
                    {t('actions.deactivate')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onArmDeactivate(null)}
                    disabled={busy}
                    className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                    data-testid={`deliverable-deactivate-cancel-${row.id}`}
                  >
                    {t('actions.cancel')}
                  </button>
                </span>
              ) : (
                <span className="inline-flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onEdit(row)}
                    disabled={busy}
                    className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                    data-testid={`deliverable-edit-${row.id}`}
                  >
                    {t('actions.edit')}
                  </button>
                  {row.active && (
                    <button
                      type="button"
                      onClick={() => onArmDeactivate(row.id)}
                      disabled={busy}
                      className="rounded-md border px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                      data-testid={`deliverable-deactivate-${row.id}`}
                    >
                      {t('actions.deactivate')}
                    </button>
                  )}
                </span>
              )}
            </td>}
          </tr>
        );
      })}
    </>
  );
}
