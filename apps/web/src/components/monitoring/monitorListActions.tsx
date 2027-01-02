import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MONITOR_BULK_MAX, type BulkItemsResult, type MonitorBulkCode, type MonitorKind } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '../../lib/i18n/format';
import { handleActionError, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showBulkResult, type BulkResultAction } from '../shared/list/bulkResultToast';
import type { ActionTargets, ObjectAction } from '../shared/list/types';
import { MONITOR_ATTACH_MAX } from './attachMonitors';
import DeployMonitorDialog from './DeployMonitorDialog';
import { useListSetChange } from '../shared/list/useListSetChange';
import '../../lib/i18n';

export type MonitorRow = {
  id: string;
  name: string;
  kind: MonitorKind;
  severity: string;
  enabled: boolean;
  orgId: string | null;
  partnerId: string | null;
  builtinKey?: string | null;
  attachmentCount?: number;
};

type AskedDisable = { ids: string[]; monitors: AskedMonitor[] };
type BulkAction = 'enable' | 'disable' | 'delete';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
// Every monitor write is gated on this (`routes/monitorDefinitions.ts`).
const WRITE = 'alerts:write';
const DONE: Record<BulkAction, BulkResultAction> = { enable: 'enabled', disable: 'disabled', delete: 'deleted' };

const idsOf = <Q,>(targets: ActionTargets<Q>): string[] => (targets.mode === 'ids' ? [...targets.ids] : []);

/** A monitor that a question is about; `attachmentCount` null: it could not be read how many policies use it. */
export type AskedMonitor = { name: string; attachmentCount?: number | null };

/** Switching off asks only when a policy uses the monitor, or when that is not known. */
export const asksBeforeDisable = (monitor: AskedMonitor): boolean => monitor.attachmentCount === null || (monitor.attachmentCount ?? 0) > 0;

/** Clears a question, and leaves one that was asked since. Each question is an object of its own. */
const unless = <T extends object>(asked: T) => (now: T | null) => (now === asked ? null : now);

/** What the attachments of these monitors mean for a question about them, or null when none is attached. */
function useAttachedNote(): (monitors: AskedMonitor[]) => string | null {
  const { t } = useTranslation('monitoring');
  return (monitors) => {
    const attached = monitors.filter(asksBeforeDisable);
    if (attached.length === 0) return null;
    if (monitors.length > 1) return t('monitoring:list.bulk.attached', { count: attached.length, formatted: formatNumber(attached.length) });
    const policies = attached[0]!.attachmentCount ?? null;
    return policies === null
      ? t('monitoring:list.attachedUnknown')
      : t('monitoring:list.attachedOne', { count: policies, formatted: formatNumber(policies) });
  };
}

/** The question before monitors are switched off: one for the list, its bulk bar and the page of a monitor. */
export function DisableMonitorsQuestion({ monitors, onClose, onConfirm, isLoading, testId }: {
  /** Null while nothing is asked. */
  monitors: AskedMonitor[] | null;
  onClose: () => void;
  onConfirm: () => void;
  isLoading?: boolean;
  /** `<testId>-disable-dialog` and `<testId>-disable-confirm`. */
  testId: string;
}) {
  const { t } = useTranslation(['monitoring', 'common']);
  const attachedNote = useAttachedNote();
  const asked = monitors ?? [];
  return (
    <ConfirmDialog
      open={monitors !== null}
      variant="warning"
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('monitoring:list.bulk.disableTitle', { count: asked.length, formatted: formatNumber(asked.length), name: asked[0]?.name ?? '' })}
      message={[t('monitoring:list.bulk.disableMessage'), attachedNote(asked)].filter(Boolean).join(' ')}
      confirmLabel={t('common:actions.disable')}
      isLoading={isLoading}
      confirmTestId={`${testId}-disable-confirm`}
      dialogTestId={`${testId}-disable-dialog`}
    />
  );
}

/**
 * Enable and Disable (ticked rows, one bulk request), Attach to a policy and Delete (row menu and
 * bulk bar, confirmed as destructive) for the Monitors list (#7947 W7b).
 * Disable asks when one of the monitors is attached to a policy, and both
 * questions say how many are, because their alerts stop. `askDisable` puts the
 * same question before the switch of a row.
 */
export function useMonitorListActions({ rows, refresh, listKey = '' }: {
  rows: MonitorRow[];
  refresh: () => void;
  /** Which list the rows are of; a question asked on one closes on the next. */
  listKey?: string;
}): {
  actions: ObjectAction<MonitorRow, never>[];
  element: ReactNode;
  askDisable: (monitor: AskedMonitor, run: () => void) => void;
  /** The row as a question names it: without a number while it is not known. */
  askedOf: (row: MonitorRow) => AskedMonitor;
  /** Reads the list again after monitors were attached; until it answers, no row knows its number. */
  refreshAttached: () => void;
} {
  const { t } = useTranslation(['monitoring', 'common']);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
  // Which question has its request under way: an answer that comes late is of a question closed by then.
  const [deleting, setDeleting] = useState<string[] | null>(null);
  // With the monitors as they were when it was asked: the list can be read again meanwhile.
  const [pendingDisable, setPendingDisable] = useState<AskedDisable | null>(null);
  const [disabling, setDisabling] = useState<AskedDisable | null>(null);
  // The switch of a row that waits for its answer; the row stays the one that was pressed.
  const [pendingSwitch, setPendingSwitch] = useState<{ monitor: AskedMonitor; run: () => void } | null>(null);
  // Another filter, search or list: the monitors a question names may not be on screen any more.
  // The monitors whose Attach dialog is open.
  const [attaching, setAttaching] = useState<string[] | null>(null);
  const dropQuestions = () => {
    setAttaching(null);
    setPendingDelete(null);
    setPendingDisable(null);
    setPendingSwitch(null);
  };
  useListSetChange(dropQuestions);
  useEffect(dropQuestions, [listKey]);
  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  // Attached since the list was read, so the number in the row is an old one; 'all' when it is not known which.
  const [outdated, setOutdated] = useState<readonly string[] | 'all'>([]);
  // Every answer of the list is a new array.
  useEffect(() => setOutdated([]), [rows]);
  const askedOf = useCallback(
    (row: MonitorRow): AskedMonitor => ({
      name: row.name,
      attachmentCount: outdated === 'all' || outdated.includes(row.id) ? null : row.attachmentCount,
    }),
    [outdated],
  );
  const refreshAttached = useCallback(() => {
    setOutdated('all');
    refresh();
  }, [refresh]);

  const fallbackFor = (action: BulkAction) =>
    action === 'delete' ? t('monitoring:list.errors.delete') : t('monitoring:list.errors.toggle');

  const writeBulk = async (action: BulkAction, ids: string[]) => {
    const result = await runAction<BulkItemsResult<string, MonitorBulkCode>>({
      request: () =>
        fetchWithAuth('/monitor-definitions/bulk', { method: 'POST', body: JSON.stringify({ action, ids }) }),
      errorFallback: fallbackFor(action),
      onUnauthorized: UNAUTHORIZED,
    });
    showBulkResult<MonitorBulkCode>(result, {
      NOT_FOUND: t('monitoring:list.bulk.codeNotFound'),
      OWNERSHIP_FORBIDDEN: t('monitoring:list.bulk.codeOwnershipForbidden'),
      MONITOR_HAS_DEPENDENTS: t('monitoring:list.bulk.codeHasDependents'),
      VALIDATION_FAILED: t('monitoring:list.bulk.codeValidationFailed'),
    }, { action: DONE[action], nameOf: (id) => rowById.get(id)?.name });
    refresh();
  };

  const confirmDelete = async () => {
    const asked = pendingDelete;
    if (!asked) return;
    const [first] = asked;
    setDeleting(asked);
    try {
      if (asked.length === 1) {
        await runAction({
          request: () => fetchWithAuth(`/monitor-definitions/${first}`, { method: 'DELETE' }),
          errorFallback: fallbackFor('delete'),
          successMessage: t('monitoring:list.deleted', { name: rowById.get(first!)?.name ?? '' }),
          onUnauthorized: UNAUTHORIZED,
        });
        refresh();
      } else {
        await writeBulk('delete', asked);
      }
      setPendingDelete(unless(asked));
    } catch (err) {
      handleActionError(err, fallbackFor('delete'));
    } finally {
      setDeleting(unless(asked));
    }
  };

  const switchBulk = async (action: 'enable' | 'disable', ids: string[]) => {
    try {
      await writeBulk(action, ids);
    } catch (err) {
      handleActionError(err, fallbackFor(action));
    }
  };

  const confirmDisable = async () => {
    const asked = pendingDisable;
    if (!asked) return;
    setDisabling(asked);
    await switchBulk('disable', asked.ids);
    setDisabling(unless(asked));
    setPendingDisable(unless(asked));
  };

  const toggle = (
    id: 'enable' | 'disable',
    label: string,
    run: (ids: string[]) => Promise<void> | void,
  ): ObjectAction<MonitorRow, never> => ({
    id,
    label,
    permission: WRITE,
    appliesTo: () => true,
    maxTargets: MONITOR_BULK_MAX,
    surfaces: ['bulk'],
    run: async (targets) => run(idsOf(targets)),
  });

  const actions: ObjectAction<MonitorRow, never>[] = [
    toggle('enable', t('common:actions.enable'), (ids) => switchBulk('enable', ids)),
    toggle('disable', t('common:actions.disable'), (ids) => {
      // A row that is not in the list any more: what uses it is not known.
      const monitors = ids.map((id) => {
        const row = rowById.get(id);
        return row ? askedOf(row) : { name: '', attachmentCount: null };
      });
      return monitors.some(asksBeforeDisable) ? setPendingDisable({ ids, monitors }) : switchBulk('disable', ids);
    }),
    {
      id: 'attach',
      label: t('monitoring:deploy.attachToPolicy'),
      permission: WRITE,
      appliesTo: () => true,
      maxTargets: MONITOR_ATTACH_MAX,
      surfaces: ['row', 'bulk'],
      run: async (targets) => setAttaching(idsOf(targets)),
    },
    {
      id: 'delete',
      label: t('monitoring:editor.actions.delete'),
      permission: WRITE,
      appliesTo: () => true,
      maxTargets: MONITOR_BULK_MAX,
      confirm: 'destructive',
      surfaces: ['row', 'bulk'],
      run: async (targets) => setPendingDelete(idsOf(targets)),
    },
  ];

  const pendingName = pendingDelete?.length === 1 ? (rowById.get(pendingDelete[0]!)?.name ?? '') : '';

  const attachedNote = useAttachedNote();
  // A monitor that is gone from the list has nothing left to say.
  const deleteNote = attachedNote((pendingDelete ?? []).map((id) => {
    const row = rowById.get(id);
    return row ? askedOf(row) : { name: '' };
  }));

  const attachRows = (attaching ?? []).flatMap((id) => rowById.get(id) ?? []);
  const element = (
    <>
      {attachRows.length > 0 && (
        <DeployMonitorDialog
          open
          monitors={attachRows}
          onClose={() => setAttaching(null)}
          onDeployed={() => {
            setAttaching(unless(attaching!));
            setOutdated((before) => (before === 'all' ? before : [...before, ...attaching!]));
            refresh();
          }}
        />
      )}
      <DisableMonitorsQuestion
        monitors={pendingDisable && pendingDisable.monitors}
        onClose={() => setPendingDisable(null)}
        onConfirm={() => void confirmDisable()}
        isLoading={disabling !== null && disabling === pendingDisable}
        testId="monitors-list"
      />
      <DisableMonitorsQuestion
        monitors={pendingSwitch && [pendingSwitch.monitor]}
        onClose={() => setPendingSwitch(null)}
        onConfirm={() => {
          setPendingSwitch(null);
          pendingSwitch?.run();
        }}
        testId="monitors-list"
      />
      <ConfirmDialog
        open={!!pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => void confirmDelete()}
        title={t('monitoring:editor.actions.delete')}
        message={
          <>
            {pendingDelete && pendingDelete.length > 1
              ? t('monitoring:list.bulk.deleteConfirm', {
                  count: pendingDelete.length,
                  formatted: formatNumber(pendingDelete.length),
                })
              : t('monitoring:list.deleteConfirm', { name: pendingName })}
            {deleteNote && <> {deleteNote}</>}
          </>
        }
        confirmLabel={t('monitoring:editor.actions.delete')}
        isLoading={deleting !== null && deleting === pendingDelete}
        confirmTestId="monitors-list-delete-confirm"
        dialogTestId="monitors-list-delete-dialog"
      />
    </>
  );

  return { actions, element, askDisable: (monitor, run) => setPendingSwitch({ monitor, run }), askedOf, refreshAttached };
}
