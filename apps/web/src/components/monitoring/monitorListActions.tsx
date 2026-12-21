import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MONITOR_BULK_MAX, type BulkItemsResult, type MonitorBulkCode, type MonitorKind } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatNumber } from '../../lib/i18n/format';
import { handleActionError, runAction } from '../../lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showBulkResult } from '../shared/list/bulkResultToast';
import type { ActionTargets, ObjectAction } from '../shared/list/types';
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

type BulkAction = 'enable' | 'disable' | 'delete';
// The route (#14662) also answers VALIDATION_FAILED. Widened here so this file
// compiles with and without that member in the shared union.
type SkipCode = MonitorBulkCode | 'VALIDATION_FAILED';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
// Every monitor write is gated on this (`routes/monitorDefinitions.ts`).
const WRITE = 'alerts:write';

const idsOf = <Q,>(targets: ActionTargets<Q>): string[] => (targets.mode === 'ids' ? targets.ids : []);

/**
 * Enable and Disable (ticked rows, one bulk request) and Delete (row menu and
 * bulk bar, confirmed as destructive) for the Monitors list (#7947 W7b).
 */
export function useMonitorListActions({ rows, refresh }: { rows: MonitorRow[]; refresh: () => void }): {
  actions: ObjectAction<MonitorRow, never>[];
  element: ReactNode;
} {
  const { t } = useTranslation(['monitoring', 'common']);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fallbackFor = (action: BulkAction) =>
    action === 'delete' ? t('monitoring:list.errors.delete') : t('monitoring:list.errors.toggle');

  const writeBulk = async (action: BulkAction, ids: string[]) => {
    const result = await runAction<BulkItemsResult<string, MonitorBulkCode>>({
      request: () =>
        fetchWithAuth('/monitor-definitions/bulk', { method: 'POST', body: JSON.stringify({ action, ids }) }),
      errorFallback: fallbackFor(action),
      onUnauthorized: UNAUTHORIZED,
    });
    showBulkResult<SkipCode>(result, {
      NOT_FOUND: t('monitoring:list.bulk.codeNotFound'),
      OWNERSHIP_FORBIDDEN: t('monitoring:list.bulk.codeOwnershipForbidden'),
      MONITOR_HAS_DEPENDENTS: t('monitoring:list.bulk.codeHasDependents'),
      VALIDATION_FAILED: t('monitoring:list.bulk.codeValidationFailed'),
    });
    refresh();
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const [first] = pendingDelete;
    setDeleting(true);
    try {
      if (pendingDelete.length === 1) {
        await runAction({
          request: () => fetchWithAuth(`/monitor-definitions/${first}`, { method: 'DELETE' }),
          errorFallback: fallbackFor('delete'),
          onUnauthorized: UNAUTHORIZED,
        });
        refresh();
      } else {
        await writeBulk('delete', pendingDelete);
      }
      setPendingDelete(null);
    } catch (err) {
      handleActionError(err, fallbackFor('delete'));
    } finally {
      setDeleting(false);
    }
  };

  const toggle = (id: 'enable' | 'disable', label: string): ObjectAction<MonitorRow, never> => ({
    id,
    label,
    permission: WRITE,
    appliesTo: () => true,
    maxTargets: MONITOR_BULK_MAX,
    surfaces: ['bulk'],
    run: async (targets) => {
      try {
        await writeBulk(id, idsOf(targets));
      } catch (err) {
        handleActionError(err, fallbackFor(id));
      }
    },
  });

  const actions: ObjectAction<MonitorRow, never>[] = [
    toggle('enable', t('common:actions.enable')),
    toggle('disable', t('common:actions.disable')),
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

  const pendingName = useMemo(
    () => (pendingDelete?.length === 1 ? (rows.find((r) => r.id === pendingDelete[0])?.name ?? '') : ''),
    [rows, pendingDelete],
  );

  const element = (
    <ConfirmDialog
      open={!!pendingDelete}
      onClose={() => setPendingDelete(null)}
      onConfirm={() => void confirmDelete()}
      title={t('monitoring:editor.actions.delete')}
      message={
        pendingDelete && pendingDelete.length > 1
          ? t('monitoring:list.bulk.deleteConfirm', {
              count: pendingDelete.length,
              formatted: formatNumber(pendingDelete.length),
            })
          : t('monitoring:list.deleteConfirm', { name: pendingName })
      }
      confirmLabel={t('monitoring:editor.actions.delete')}
      isLoading={deleting}
      confirmTestId="monitors-list-delete-confirm"
    />
  );

  return { actions, element };
}
