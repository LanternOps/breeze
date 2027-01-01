import { useEffect, useMemo, useState, type ReactNode } from 'react';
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

/** A new monitor that starts as a copy of this one; MonitorEditor reads the key. */
export const cloneMonitorHref = (id: string): string => `/alerts/monitors/new#clone=${encodeURIComponent(id)}`;

type BulkAction = 'enable' | 'disable' | 'delete';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
// Every monitor write is gated on this (`routes/monitorDefinitions.ts`).
const WRITE = 'alerts:write';
const DONE: Record<BulkAction, BulkResultAction> = { enable: 'enabled', disable: 'disabled', delete: 'deleted' };

const idsOf = <Q,>(targets: ActionTargets<Q>): string[] => (targets.mode === 'ids' ? [...targets.ids] : []);

/** Clears a question, and leaves one that was asked since. Each question is an array of its own. */
const unless = (asked: string[]) => (now: string[] | null) => (now === asked ? null : now);

/**
 * Enable and Disable (ticked rows, one bulk request), Attach to a policy and Delete (row menu and
 * bulk bar, confirmed as destructive) for the Monitors list (#7947 W7b).
 * Disable asks first, and both questions say how many of the monitors are
 * attached to policies, because their alerts stop.
 */
export function useMonitorListActions({ rows, refresh, listKey = '' }: {
  rows: MonitorRow[];
  refresh: () => void;
  /** Which list the rows are of; a question asked on one closes on the next. */
  listKey?: string;
}): {
  actions: ObjectAction<MonitorRow, never>[];
  element: ReactNode;
} {
  const { t } = useTranslation(['monitoring', 'common']);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
  // Which question has its request under way: an answer that comes late is of a question closed by then.
  const [deleting, setDeleting] = useState<string[] | null>(null);
  const [pendingDisable, setPendingDisable] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState<string[] | null>(null);
  // Another filter, search or list: the monitors a question names may not be on screen any more.
  // The monitors whose Attach dialog is open.
  const [attaching, setAttaching] = useState<string[] | null>(null);
  const dropQuestions = () => {
    setAttaching(null);
    setPendingDelete(null);
    setPendingDisable(null);
  };
  useListSetChange(dropQuestions);
  useEffect(dropQuestions, [listKey]);
  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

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
    await switchBulk('disable', asked);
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
    toggle('disable', t('common:actions.disable'), setPendingDisable),
    {
      id: 'clone',
      label: t('monitoring:editor.actions.clone'),
      permission: WRITE,
      appliesTo: () => true,
      surfaces: ['row'],
      run: async (targets) => {
        const [id] = idsOf(targets);
        if (id) void navigateTo(cloneMonitorHref(id));
      },
    },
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

  /** What the attachments of these monitors mean for the question, or null when none is attached. */
  const attachedNote = (ids: string[] | null): string | null => {
    const attached = (ids ?? []).map((id) => rowById.get(id)?.attachmentCount ?? 0).filter((n) => n > 0);
    if (attached.length === 0) return null;
    return ids!.length === 1
      ? t('monitoring:list.attachedOne', { count: attached[0]!, formatted: formatNumber(attached[0]!) })
      : t('monitoring:list.bulk.attached', { count: attached.length, formatted: formatNumber(attached.length) });
  };
  const deleteNote = attachedNote(pendingDelete);
  const disableNote = attachedNote(pendingDisable);
  const disableCount = pendingDisable?.length ?? 0;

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
            refresh();
          }}
        />
      )}
      <ConfirmDialog
        open={!!pendingDisable}
        variant="warning"
        onClose={() => setPendingDisable(null)}
        onConfirm={() => void confirmDisable()}
        title={t('monitoring:list.bulk.disableTitle', { count: disableCount, formatted: formatNumber(disableCount) })}
        message={[t('monitoring:list.bulk.disableMessage'), disableNote].filter(Boolean).join(' ')}
        confirmLabel={t('common:actions.disable')}
        isLoading={disabling !== null && disabling === pendingDisable}
        confirmTestId="monitors-list-disable-confirm"
        dialogTestId="monitors-list-disable-dialog"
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

  return { actions, element };
}
