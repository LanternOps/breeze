import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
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
import { formatDate } from '../billing/shared/format';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { usePermissions } from '../../lib/permissions';
import { CHIP_TONE } from '../shared/chipTones';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, MissingValue, StateRegion, useRead, type Read } from '../shared/states';
import DeliverableForm from './DeliverableForm';
import { MoveToContractDialog } from './MoveDeliverablesDialogs';
import { MAX_RESCHEDULE, RescheduleDeliverablesDialog } from './RescheduleDeliverablesDialog';
import { useContractOptions } from './useContractOptions';
import { runClientAction } from '../../lib/runClientAction';

export interface DeliverableTableProps {
  fetcher: Fetcher;
  orgId: string;
  /** Restrict the list to one contract (the contract detail page). */
  contractId?: string;
  /** Name click — parents open the occurrence drawer. */
  onSelect?: (d: Deliverable) => void;
  /** Name the contract of each row, and start in the order of the contracts, the rows without one last. */
  groupByContract?: boolean;
  /** Bump to force a reload (e.g. after the parent's Add form saved). */
  refreshKey?: number;
  /** The read of these deliverables, when the parent shows them elsewhere too; else the table reads them itself. */
  read?: Read<Deliverable[]>;
  /** Rows can be ticked, to reschedule them or to move them to a contract (#9302), by people who may change them. */
  selectable?: boolean;
}

const STATUSES: DeliverableStatus[] = ['on_track', 'due_soon', 'late', 'missed', 'inactive'];
const STATUS_TONE: Record<DeliverableStatus, string> = {
  on_track: CHIP_TONE.success,
  due_soon: CHIP_TONE.warning,
  late: CHIP_TONE.danger,
  missed: CHIP_TONE.danger,
  inactive: CHIP_TONE.neutral,
};
const CHIP = 'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium';
const CADENCES: Deliverable['cadence'][] = ['monthly', 'quarterly', 'semiannual', 'annual', 'one_time'];

/** `POST …/deliverables/move` takes this many at once. */
const MAX_MOVE = 200;
const NO_ROWS: Deliverable[] = [];
const deliverableId = (row: Deliverable) => row.id;

/** The filter takes one status. */
export function deliverableFilterFields(t: TFunction): FilterFieldDefinition[] {
  return [{
    key: 'status', label: t('table.status'), category: 'deliverable', categoryLabel: t('section.title'), type: 'enum', operators: ['equals'],
    enumValues: [...STATUSES], enumLabels: Object.fromEntries(STATUSES.map((status) => [status, t(/* i18n-dynamic */ `status.${status}`)])),
  }];
}

function matches(row: Deliverable, { filter, search }: ListQueryState, byContract: boolean): boolean {
  const status = valueOfField(filter, 'status');
  if (status !== null && row.status !== status) return false;
  const wanted = search.trim().toLowerCase();
  return wanted === '' || [row.name, row.description, byContract ? row.contractName : null].some((text) => text?.toLowerCase().includes(wanted));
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

interface ColumnOptions {
  t: TFunction;
  byContract: boolean;
  canWrite: boolean;
  canOpenContract: boolean;
  busyId: string | null;
  onSelect?: (d: Deliverable) => void;
  onTogglePortal: (d: Deliverable) => void;
}

function deliverableColumns({ t, byContract, canWrite, canOpenContract, busyId, onSelect, onTogglePortal }: ColumnOptions): ListColumn<Deliverable>[] {
  return [
    {
      id: 'name', label: t('table.name'), locked: true, card: 'title', sortKey: 'name',
      exportValue: (row) => row.name,
      cell: (row) => (
        <div className="min-w-0">
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); onSelect?.(row); }}
            className="text-left font-medium [overflow-wrap:anywhere] text-primary hover:underline"
            data-testid={`deliverable-name-${row.id}`}
          >
            {row.name}
          </button>
          {row.description && <div className="mt-0.5 line-clamp-1 text-xs font-normal text-muted-foreground">{row.description}</div>}
        </div>
      ),
    },
    ...(byContract ? [{
      id: 'contract', label: t('form.contract'), sortKey: 'contract',
      exportValue: (row: Deliverable) => row.contractName,
      cell: (row: Deliverable) => {
        if (row.contractId === null) return <span className="text-muted-foreground">{t('group.noContract')}</span>;
        if (!row.contractName) return <MissingValue reason="unknown" />;
        return canOpenContract ? <EntityLink kind="contract" id={row.contractId} name={row.contractName} tone="muted" /> : row.contractName;
      },
    }] : []),
    {
      id: 'cadence', label: t('table.cadence'), sortKey: 'cadence',
      // From the most often to once.
      exportValue: (row) => CADENCES.indexOf(row.cadence),
      cell: (row) => <span className="whitespace-nowrap">{t(/* i18n-dynamic */ `cadence.${row.cadence}`)}</span>,
    },
    {
      id: 'nextDue', label: t('table.nextDue'), sortKey: 'nextDue',
      exportValue: (row) => row.nextDue,
      cell: (row) => (row.nextDue ? <span className="whitespace-nowrap">{formatDate(row.nextDue)}</span> : <MissingValue reason="none" />),
    },
    {
      id: 'lastDelivered', label: t('table.lastDelivered'), sortKey: 'lastDelivered',
      exportValue: (row) => row.lastDelivered?.at ?? null,
      cell: (row) => (row.lastDelivered ? (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          {formatDate(row.lastDelivered.at)}
          {row.lastDelivered.late && <span className={`${CHIP} ${CHIP_TONE.danger}`}>{t('drawer.late')}</span>}
        </span>
      ) : <MissingValue reason="none" />),
    },
    {
      id: 'status', label: t('table.status'), sortKey: 'status',
      exportValue: (row) => STATUSES.indexOf(row.status),
      cell: (row) => (
        <span className={`${CHIP} whitespace-nowrap ${STATUS_TONE[row.status]}`} data-testid={`deliverable-status-${row.id}`}>
          {t(/* i18n-dynamic */ `status.${row.status}`)}
        </span>
      ),
    },
    {
      id: 'portal', label: t('table.portal'), sortKey: 'portal',
      exportValue: (row) => (row.portalVisible ? 0 : 1),
      cell: (row) => (
        <input
          type="checkbox"
          checked={row.portalVisible}
          disabled={busyId === row.id || !canWrite}
          onClick={(event) => event.stopPropagation()}
          onChange={() => onTogglePortal(row)}
          aria-label={`${t('form.portalVisible')}: ${row.name}`}
          data-testid={`deliverable-portal-toggle-${row.id}`}
        />
      ),
    },
  ];
}

const CONTRACT_ORDER = { key: 'contract', dir: 'asc' as const };
const DEFAULT_COLUMNS = ['name', 'contract', 'cadence', 'nextDue', 'lastDelivered', 'status', 'portal'];

/**
 * The service deliverables of one organization, or of one contract. The route
 * sends every one, so the list searches, filters, sorts and pages here.
 */
export default function DeliverableTable({
  fetcher,
  orgId,
  contractId,
  onSelect,
  groupByContract = false,
  refreshKey = 0,
  read: given,
  selectable = false,
}: DeliverableTableProps) {
  const { t } = useTranslation(['deliverables', 'common']);
  const scope = JSON.stringify([orgId, contractId ?? null]);
  const own = useRead<Deliverable[]>(given ? null : scope, async () => {
    const data = await listDeliverables(fetcher, orgId, contractId ? { contractId } : {});
    if (!Array.isArray(data)) throw new Error('deliverables: the answer has no list');
    return data;
  }, { keepOnFailure: (kept) => kept.length > 0 });
  const read = given ?? own;
  const { reload } = read;
  const firstRefresh = useRef(refreshKey);
  useEffect(() => {
    if (firstRefresh.current === refreshKey) return;
    firstRefresh.current = refreshKey;
    reload();
  }, [refreshKey, reload]);

  // Rows as a save answered them, until the list is read again.
  const [saved, setSaved] = useState<{ over: Deliverable[] | null; rows: ReadonlyMap<string, Deliverable> }>({ over: null, rows: new Map() });
  const rows = useMemo(() => {
    if (!read.data) return NO_ROWS;
    return saved.over === read.data ? read.data.map((row) => saved.rows.get(row.id) ?? row) : read.data;
  }, [read.data, saved]);
  const latest = useRef({ scope, read });
  latest.current = { scope, read };
  const replaceRow = (next: Deliverable, savedIn: string) => {
    const now = latest.current;
    if (now.scope !== savedIn) return;
    setSaved((prev) => ({ over: now.read.data, rows: new Map([...(prev.over === now.read.data ? prev.rows : []), [next.id, next]]) }));
    // A read that began before the save would bring the former row back.
    if (now.read.loading) now.read.reload();
  };

  // On a contract's own page its name would match every row.
  const matchesRow = useCallback((row: Deliverable, state: ListQueryState) => matches(row, state, groupByContract), [groupByContract]);
  const [editing, setEditing] = useState<{ scope: string; row: Deliverable } | null>(null);
  const [deactivating, setDeactivating] = useState<{ scope: string; row: Deliverable } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [asked, setAsked] = useState<BulkQuestion | null>(null);
  const [settledRows, setSettledRows] = useState<{ rowIds: string[] } | null>(null);
  const { can } = usePermissions();
  // What every route that changes a deliverable asks for.
  const canWrite = can('contracts', 'write');
  const presentIds = useMemo(() => new Set(rows.map(deliverableId)), [rows]);
  // While rendering, so that no frame shows the former rows beside another organization or contract.
  const stillAsked = asked && stillAbout(asked, scope, presentIds);
  if (stillAsked !== asked) setAsked(stillAsked);
  if (editing && editing.scope !== scope) setEditing(null);
  if (deactivating && deactivating.scope !== scope) setDeactivating(null);
  // Contract options are only needed once the edit dialog is open (#9302).
  const contractChoices = useContractOptions(fetcher, orgId, editing !== null);

  const togglePortal = async (row: Deliverable) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      const next = await runClientAction(
        () => updateDeliverable(fetcher, orgId, row.id, { portalVisible: !row.portalVisible }),
        { errorFallback: t('errors.saveFailed'), successMessage: t('toast.saved') },
      );
      replaceRow(next, scope);
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const deactivate = async ({ row }: { row: Deliverable }) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await runClientAction(() => deactivateDeliverable(fetcher, orgId, row.id), {
        errorFallback: t('errors.saveFailed'),
        successMessage: t('toast.deactivated'),
      });
      setDeactivating((open) => (open?.row.id === row.id ? null : open));
      latest.current.read.reload();
    } catch (err) {
      handleActionError(err, t('errors.saveFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const ask = (kind: BulkQuestion['kind'], ids: readonly string[]) =>
    // The rows as they are now: a selection keeps each as it was when it was ticked.
    setAsked({ key: Symbol(kind), kind, scope, rows: rows.filter(({ id }) => ids.includes(id)) });
  /** The question was carried out on these: they are unticked, and nothing that was ticked since. */
  const settled = (question: BulkQuestion, done: readonly Deliverable[]) => {
    // A late answer leaves a window opened since.
    setAsked((open) => (open?.key === question.key ? null : open));
    setSettledRows({ rowIds: done.map(deliverableId) });
    latest.current.read.reload();
  };

  const rowAction = (id: string, label: string, run: (row: Deliverable) => void, more: Partial<ObjectAction<Deliverable, never>> = {}): ObjectAction<Deliverable, never> => ({
    id, label, surfaces: ['row'],
    appliesTo: (row) => (busyId === row.id ? { reason: t('common:states.processing') } : true),
    run: async (targets) => {
      const row = targets.mode === 'ids' ? rows.find((r) => r.id === targets.ids[0]) : undefined;
      if (row) run(row);
    },
    ...more,
  });
  const bulkAction = (kind: BulkQuestion['kind'], label: string, maxTargets: number): ObjectAction<Deliverable, never> => ({
    id: kind, label, surfaces: ['bulk'], appliesTo: () => true, maxTargets,
    run: async (targets) => { if (targets.mode === 'ids') ask(kind, targets.ids); },
  });
  const actions = canWrite ? [
    rowAction('edit', t('actions.edit'), (row) => setEditing({ scope, row }), { primary: true, accessibleName: (row) => `${t('actions.edit')}: ${row.name}` }),
    rowAction('deactivate', t('actions.deactivate'), (row) => setDeactivating({ scope, row }), { confirm: 'destructive', visibleFor: (row) => row.active }),
    ...(selectable ? [bulkAction('reschedule', t('bulk.reschedule'), MAX_RESCHEDULE), bulkAction('move', t('move.action'), MAX_MOVE)] : []),
  ] : [];

  const columns = deliverableColumns({
    t, byContract: groupByContract, canWrite, canOpenContract: can('contracts', 'read'), busyId, onSelect, onTogglePortal: (row) => void togglePortal(row),
  });
  const fields = useMemo(() => deliverableFilterFields(t), [t]);
  const supports = useMemo(() => oneValuePerField({ status: STATUSES }, t('table.oneStatus')), [t]);

  return (
    <StateRegion label={t('section.title')} className="space-y-3">
      {read.error && read.data && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={reload}
          retrying={read.loading}
          testId="deliverables-stale"
        />
      )}
      <ObjectList<Deliverable, never>
        listId={groupByContract ? 'org.deliverables' : 'contract.deliverables'}
        // The address also names the tab of the organization; the keys of this list stand beside it.
        hashPrefix="deliverables"
        label={t('section.title')}
        object={t('table.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        defaultSort={groupByContract ? CONTRACT_ORDER : undefined}
        source={{ kind: 'static', rows, whole: true, matches: matchesRow, supports, loading: read.loading, error: read.data ? null : read.error, onRetry: reload }}
        sourceKey={scope}
        settledRows={settledRows}
        getRowId={deliverableId}
        getRowLabel={(row) => row.name}
        rowSelection={selectable && canWrite}
        allMatching={false}
        actions={actions}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            supports={supports}
            advanced={false}
            search={{ scope: groupByContract ? t('table.searchWithContract') : t('table.search'), wait: false }}
            testId="deliverables-filter"
          />
        )}
        states={{ empty: <EmptyState title={t('section.empty')} testId="deliverables-empty" /> }}
        testId="deliverables"
      />

      <ConfirmDialog
        open={deactivating !== null}
        onClose={() => setDeactivating(null)}
        onConfirm={() => { if (deactivating) void deactivate(deactivating); }}
        title={t('actions.deactivate')}
        message={t('confirm.deactivate', { name: deactivating?.row.name ?? '' })}
        confirmLabel={t('actions.deactivate')}
        isLoading={deactivating !== null && busyId === deactivating.row.id}
        confirmTestId="deliverable-deactivate-confirm"
      />

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={t('actions.edit')}
        maxWidth="xl"
        className="p-5"
      >
        {editing && (
          <>
            <h3 className="mb-3 text-base font-semibold">{editing.row.name}</h3>
            <DeliverableForm
              fetcher={fetcher}
              orgId={orgId}
              contractId={contractId}
              contractOptions={contractChoices.options}
              contractsState={contractChoices.state === 'ready' ? undefined : contractChoices.state}
              contractsLimited={contractChoices.limited}
              initial={editing.row}
              onSaved={(next) => {
                replaceRow(next, scope);
                // Another deliverable may be open by now, with typed text.
                setEditing((open) => (open === editing ? null : open));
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
    </StateRegion>
  );
}
