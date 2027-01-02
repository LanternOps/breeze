import { useEffect, useState, type JSX } from 'react';
import { Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import FeatureGate from '../shared/FeatureGate';
import { ObjectList } from '../shared/list/ObjectList';
import type { ActionTargets, ListColumn, ObjectAction } from '../shared/list/types';
import { runC2cAction } from './c2cAction';
import { C2CConfigForm } from './C2CConfigForm';
import { DateCell, useScopeLabel } from './c2cCells';
import { isRevoked, type C2CConfig, type C2CConnection } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

/** What the routes that change a configuration ask for. */
const WRITE = 'organizations:write';

interface C2CConfigsTabProps {
  orgId: string;
  connections: KeptList<C2CConnection>;
  configs: KeptList<C2CConfig>;
  /** The configuration that the address names. The page holds it, because its question about typed text depends on it. */
  linkedId: string | undefined;
  setLinkedId(id: string | null): void;
}

// Cloud Backup is a hidden feature: a file that calls its API carries the gate.
export function C2CConfigsTab(props: C2CConfigsTabProps): JSX.Element {
  return (
    <FeatureGate feature="c2c_backup">
      <ConfigsTable {...props} />
    </FeatureGate>
  );
}

function ConfigsTable({ orgId, connections, configs, linkedId, setLinkedId }: C2CConfigsTabProps): JSX.Element {
  const { t } = useTranslation('common');
  const scopeLabel = useScopeLabel();
  const canWrite = usePermissions().can('organizations', 'write');
  // The record as it was when the form or the question opened: the request goes to it.
  const [form, setForm] = useState<{ config: C2CConfig | null } | null>(null);
  const [deleting, setDeleting] = useState<C2CConfig | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const usable = connections.rows?.filter((connection) => !isRevoked(connection)) ?? [];
  const removed = new Map(connections.rows?.filter(isRevoked).map((connection) => [connection.id, connection.displayName]));
  let noNewReason: string | null = null;
  if (usable.length === 0) {
    if (connections.rows) noNewReason = t('longTail.c2c.C2CDashboard.configActions.needsConnection');
    else if (!connections.loading) noNewReason = t('longTail.c2c.C2CDashboard.configActions.connectionsUnread');
    else noNewReason = t('stateParts.loading');
  }

  // The configuration that is open is named in the address, so a reload opens it again.
  const linked = linkedId === undefined ? undefined : configs.rows?.find((config) => config.id === linkedId);
  const linkedMissing = linkedId !== undefined && !linked && form?.config?.id !== linkedId && configs.rows !== null && !configs.loading && !configs.error;
  useEffect(() => {
    setForm((open) => {
      // No configuration in the address: only the form of a new one can be open.
      if (linkedId === undefined) return open?.config ? null : open;
      if (open?.config?.id === linkedId) return open;
      return linked && canWrite ? { config: linked } : null;
    });
  }, [linkedId, linked, canWrite]);
  const openForm = (config: C2CConfig | null) => {
    setLinkedId(config?.id ?? null);
    setForm({ config });
  };
  const closeForm = () => {
    setLinkedId(null);
    setForm(null);
  };

  const remove = async (config: C2CConfig) => {
    const { id, name } = config;
    setDeleteBusy(true);
    const outcome = await runC2cAction({
      orgId,
      request: () => fetchWithAuth(`/c2c/configs/${id}`, { method: 'DELETE', orgIdOverride: orgId }),
      errorFallback: t('longTail.c2c.C2CDashboard.configActions.deleteFailed', { name }),
      unknownMessage: t('longTail.c2c.C2CDashboard.configActions.deleteUnknown', { name }),
      successMessage: t('longTail.c2c.C2CDashboard.configActions.deleted', { name }),
    });
    setDeleteBusy(false);
    setDeleting(null);
    if (outcome.kind !== 'signedOut') configs.reload();
  };

  const usersText = (config: C2CConfig) =>
    (config.targetUsers == null || Array.isArray(config.targetUsers)
      ? t('longTail.c2c.C2CDashboard.targetUsersCount', { count: config.targetUsers?.length ?? 0 })
      : t('longTail.c2c.C2CDashboard.targetUsersUnreadable'));
  const columns: ListColumn<C2CConfig>[] = [
    {
      id: 'name', label: t('common:labels.name'), sortKey: 'name', card: 'title', locked: true,
      exportValue: (config) => config.name,
      cell: (config) => (
        <div className="font-medium">
          {config.name}
          {removed.has(config.connectionId) && (
            <p className="max-w-xs text-xs font-normal text-muted-foreground">
              {t('longTail.c2c.C2CDashboard.configActions.connectionRemoved', { name: removed.get(config.connectionId) })}
              {canWrite && config.isActive && ` ${t('longTail.c2c.C2CDashboard.configActions.switchOffRemoved')}`}
            </p>
          )}
        </div>
      ),
    },
    {
      id: 'scope', label: t('longTail.c2c.C2CDashboard.table.scope'), sortKey: 'scope', card: 'subtitle',
      exportValue: (config) => scopeLabel(config.backupScope),
      cell: (config) => scopeLabel(config.backupScope),
    },
    {
      id: 'users', label: t('longTail.c2c.C2CDashboard.table.targetUsers'), sortKey: 'users',
      exportValue: (config) => (Array.isArray(config.targetUsers) ? config.targetUsers.length : config.targetUsers == null ? 0 : null),
      cell: usersText,
    },
    {
      id: 'active', label: t('common:states.active'), sortKey: 'active',
      exportValue: (config) => (config.isActive ? 0 : 1),
      cell: (config) => (config.isActive
        ? <span className="text-success-ink">{t('common:labels.yes')}</span>
        : <span className="text-muted-foreground">{t('common:labels.no')}</span>),
    },
    {
      id: 'created', label: t('common:labels.createdAt'), sortKey: 'created',
      exportValue: (config) => config.createdAt,
      cell: (config) => <DateCell value={config.createdAt} />,
    },
  ];

  const withRow = (run: (config: C2CConfig) => void) => async (targets: ActionTargets<unknown>) => {
    const config = targets.mode === 'ids' ? configs.rows?.find((row) => row.id === targets.ids[0]) : undefined;
    if (config) run(config);
  };
  const actions: ObjectAction<C2CConfig, unknown>[] = [
    {
      id: 'edit', label: t('common:actions.edit'), permission: WRITE, surfaces: ['row'], primary: true,
      accessibleName: (config) => t('longTail.c2c.C2CDashboard.configActions.editName', { name: config.name }),
      appliesTo: () => true, run: withRow(openForm),
    },
    {
      id: 'delete', label: t('common:actions.delete'), permission: WRITE, surfaces: ['row'], confirm: 'destructive',
      appliesTo: () => true, run: withRow(setDeleting),
    },
  ];

  return (
    <div className="space-y-3">
      {(linkedMissing || (linked && !canWrite)) && (
        <p role="status" className="text-sm text-muted-foreground" data-testid="c2c-config-link-problem">
          {linkedMissing
            ? t('longTail.c2c.C2CDashboard.configActions.linkMissing')
            : t('longTail.c2c.C2CDashboard.configActions.linkReadOnly', { name: linked?.name })}
        </p>
      )}
      {canWrite && (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {noNewReason && <p id="c2c-new-config-reason" className="text-xs text-muted-foreground">{noNewReason}</p>}
          <button
            type="button"
            onClick={() => openForm(null)}
            disabled={noNewReason !== null}
            aria-describedby={noNewReason ? 'c2c-new-config-reason' : undefined}
            className="inline-flex items-center gap-1 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-4 w-4" aria-hidden="true" /> {t('longTail.c2c.C2CDashboard.configActions.new')}
          </button>
        </div>
      )}
      <KeptListRegion
        list={configs}
        label={t('longTail.c2c.C2CDashboard.tabs.configs')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConfigs')}
        emptyText={t('longTail.c2c.C2CDashboard.empty.configs')}
        columns={5}
        testId="c2c-configs"
      >
        {(rows, emptyText) => (
          <ObjectList<C2CConfig>
            listId="c2c-configs"
            hashPrefix="configs"
            label={t('longTail.c2c.C2CDashboard.tabs.configs')}
            object={t('longTail.c2c.C2CDashboard.objects.configs')}
            columns={columns}
            defaultColumns={columns.map((column) => column.id)}
            source={{ kind: 'static', rows }}
            getRowId={(config) => config.id}
            getRowLabel={(config) => config.name}
            rowSelection={false}
            actions={actions}
            states={{ empty: <EmptyState title={emptyText} testId="c2c-configs-empty" /> }}
            testId="c2c-configs-table"
          />
        )}
      </KeptListRegion>

      {form && (
        <C2CConfigForm
          key={form.config?.id ?? 'new'}
          orgId={orgId}
          config={form.config}
          connections={connections}
          onClose={closeForm}
          onSettled={configs.reload}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          // Escape also closes, and the end of the request would then close the next question.
          onClose={() => {
            if (!deleteBusy) setDeleting(null);
          }}
          onConfirm={() => void remove(deleting)}
          isLoading={deleteBusy}
          title={t('longTail.c2c.C2CDashboard.configActions.deleteTitle', { name: deleting.name })}
          message={t('longTail.c2c.C2CDashboard.configActions.deleteMessage')}
          confirmLabel={t('common:actions.delete')}
        />
      )}
    </div>
  );
}
