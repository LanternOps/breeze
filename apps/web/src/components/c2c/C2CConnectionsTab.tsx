import { useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import FeatureGate from '../shared/FeatureGate';
import { ObjectList } from '../shared/list/ObjectList';
import type { ActionTargets, ListColumn, ObjectAction } from '../shared/list/types';
import { runC2cAction } from './c2cAction';
import { C2CStatus, DateCell, useProviderLabel, useStatusLabel } from './c2cCells';
import { isRevoked, type C2CConfig, type C2CConnection } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { ConnectionTests } from './useConnectionTests';
import type { KeptList } from './useKeptList';

interface C2CConnectionsTabProps {
  orgId: string;
  connections: KeptList<C2CConnection>;
  configs: KeptList<C2CConfig>;
  tests: ConnectionTests;
}

/** What the routes that change a connection ask for. */
const WRITE = 'organizations:write';

const TONES = {
  success: 'border-success/40 bg-success/10',
  neutral: 'border-border bg-muted/40',
  failed: 'border-destructive/40 bg-destructive/10',
} as const;

// Cloud Backup is a hidden feature: a file that calls its API carries the gate.
export function C2CConnectionsTab(props: C2CConnectionsTabProps): JSX.Element {
  return (
    <FeatureGate feature="c2c_backup">
      <ConnectionsTable {...props} />
    </FeatureGate>
  );
}

function ConnectionsTable({ orgId, connections, configs, tests }: C2CConnectionsTabProps): JSX.Element {
  const { t } = useTranslation('common');
  const providerLabel = useProviderLabel();
  // The record as it was when the question opened: the request goes to it, whatever the list holds by then.
  const [removing, setRemoving] = useState<C2CConnection | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const remove = async (connection: C2CConnection) => {
    const { id, displayName: name } = connection;
    setRemoveBusy(true);
    const outcome = await runC2cAction({
      orgId,
      request: () => fetchWithAuth(`/c2c/connections/${id}`, { method: 'DELETE', orgIdOverride: orgId }),
      errorFallback: t('longTail.c2c.C2CDashboard.connectionActions.removeFailed', { name }),
      unknownMessage: t('longTail.c2c.C2CDashboard.connectionActions.removeUnknown', { name }),
      successMessage: t('longTail.c2c.C2CDashboard.connectionActions.removed', { name }),
    });
    setRemoveBusy(false);
    setRemoving(null);
    if (outcome.kind === 'signedOut') return;
    if (outcome.kind === 'done') tests.forget(id);
    connections.reload();
  };

  const statusLabel = useStatusLabel();
  const columns: ListColumn<C2CConnection>[] = [
    {
      id: 'name', label: t('longTail.c2c.C2CDashboard.table.displayName'), sortKey: 'name', card: 'title', locked: true,
      exportValue: (connection) => connection.displayName,
      cell: (connection) => <span className="font-medium">{connection.displayName}</span>,
    },
    {
      id: 'provider', label: t('longTail.c2c.C2CDashboard.table.provider'), sortKey: 'provider', card: 'subtitle',
      exportValue: (connection) => providerLabel(connection.provider),
      cell: (connection) => providerLabel(connection.provider),
    },
    {
      // The result of a test stands here too, so the column cannot be hidden.
      id: 'status', label: t('common:labels.status'), sortKey: 'status', locked: true,
      exportValue: (connection) => statusLabel(connection.status),
      cell: (connection) => (
        <div className="space-y-2">
          <C2CStatus status={connection.status} />
          <TestResult connection={connection} tests={tests} />
        </div>
      ),
    },
    {
      id: 'lastSync', label: t('longTail.c2c.C2CDashboard.table.lastSync'), sortKey: 'lastSync',
      exportValue: (connection) => connection.lastSyncAt,
      cell: (connection) => <DateCell value={connection.lastSyncAt} />,
    },
    {
      id: 'created', label: t('common:labels.createdAt'), sortKey: 'created',
      exportValue: (connection) => connection.createdAt,
      cell: (connection) => <DateCell value={connection.createdAt} />,
    },
  ];

  const usable = (connection: C2CConnection) => !isRevoked(connection);
  const withRow = (run: (connection: C2CConnection) => void) => async (targets: ActionTargets<unknown>) => {
    const connection = targets.mode === 'ids' ? connections.rows?.find((row) => row.id === targets.ids[0]) : undefined;
    if (connection) run(connection);
  };
  const actions: ObjectAction<C2CConnection, unknown>[] = [
    {
      id: 'test', label: t('longTail.c2c.C2CDashboard.connectionActions.test'), permission: WRITE, surfaces: ['row'], primary: true,
      accessibleName: (connection) => t('longTail.c2c.C2CDashboard.connectionActions.testName', { name: connection.displayName }),
      visibleFor: usable,
      appliesTo: (connection) =>
        (tests.running.has(connection.id) ? { reason: t('longTail.c2c.C2CDashboard.connectionActions.testRunning') } : true),
      run: withRow((connection) => void tests.run(connection)),
    },
    {
      id: 'sync', label: t('longTail.c2c.C2CDashboard.connectionActions.sync'), permission: WRITE, surfaces: ['row'],
      visibleFor: usable,
      appliesTo: () => ({ reason: t('longTail.c2c.C2CDashboard.syncNotImplemented') }),
      run: async () => {},
    },
    {
      id: 'remove', label: t('common:actions.remove'), permission: WRITE, surfaces: ['row'], confirm: 'destructive',
      visibleFor: usable,
      appliesTo: () => true,
      run: withRow(setRemoving),
    },
  ];

  return (
    <div className="space-y-3">
      <KeptListRegion
        list={connections}
        label={t('longTail.c2c.C2CDashboard.tabs.connections')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConnections')}
        emptyText={t('longTail.c2c.C2CDashboard.empty.connections')}
        columns={5}
        testId="c2c-connections"
      >
        {(rows, emptyText) => (
          <div className="space-y-2">
            <ObjectList<C2CConnection>
              listId="c2c-connections"
              hashPrefix="connections"
              label={t('longTail.c2c.C2CDashboard.tabs.connections')}
              object={t('longTail.c2c.C2CDashboard.objects.connections')}
              columns={columns}
              defaultColumns={columns.map((column) => column.id)}
              source={{ kind: 'static', rows }}
              getRowId={(connection) => connection.id}
              getRowLabel={(connection) => connection.displayName}
              rowSelection={false}
              actions={actions}
              states={{ empty: <EmptyState title={emptyText} testId="c2c-connections-empty" /> }}
              testId="c2c-connections-table"
            />
            {rows.length > 0 && (
              <p className="text-xs text-muted-foreground">{t('longTail.c2c.C2CDashboard.syncNotImplemented')}</p>
            )}
          </div>
        )}
      </KeptListRegion>

      {removing && (
        <ConfirmDialog
          open
          // Escape also closes, and the end of the request would then close the next question.
          onClose={() => {
            if (!removeBusy) setRemoving(null);
          }}
          onConfirm={() => void remove(removing)}
          isLoading={removeBusy}
          title={t('longTail.c2c.C2CDashboard.connectionActions.removeTitle', { name: removing.displayName })}
          message={t('longTail.c2c.C2CDashboard.connectionActions.removeMessage')}
          confirmLabel={t('common:actions.remove')}
        >
          <ConnectionUses connection={removing} configs={configs} />
        </ConfirmDialog>
      )}
    </div>
  );
}

/** What the last test of a connection said, until it is tested again or removed. */
function TestResult({ connection, tests }: { connection: C2CConnection; tests: ConnectionTests }): JSX.Element | null {
  const { t } = useTranslation('common');
  const result = isRevoked(connection) ? undefined : tests.results[connection.id];
  if (!result) return null;
  return (
    <div
      role="status"
      className={`max-w-md rounded-md border px-3 py-2 text-xs ${TONES[result.tone]}`}
      data-tone={result.tone}
      data-testid={`c2c-connection-test-${connection.id}`}
    >
      {result.tone === 'failed' && (
        <p className="font-medium text-foreground">
          {t('longTail.c2c.C2CDashboard.connectionActions.resultFailed', { message: result.message })}
        </p>
      )}
      {/* A passed test: the server's sentence claims more than was tested, so only this one stands. */}
      <p className={result.tone === 'failed' ? 'text-muted-foreground' : 'font-medium text-foreground'}>
        {result.askedForToken
          ? t('longTail.c2c.C2CDashboard.connectionActions.triedToken')
          : t('longTail.c2c.C2CDashboard.connectionActions.triedStatus')}
      </p>
      {result.checkedAt && (
        <p className="text-muted-foreground">
          {t('longTail.c2c.C2CDashboard.connectionActions.checkedAt', { time: formatDateTime(result.checkedAt) })}
        </p>
      )}
    </div>
  );
}

/** What a removal means for the configurations: the route does not touch them. */
function ConnectionUses({ connection, configs }: { connection: C2CConnection; configs: KeptList<C2CConfig> }): JSX.Element {
  const { t } = useTranslation('common');
  if (configs.rows === null || configs.error) {
    return (
      <p className="text-sm text-muted-foreground">
        {configs.loading
          ? t('longTail.c2c.C2CDashboard.connectionActions.usesLoading')
          : t('longTail.c2c.C2CDashboard.connectionActions.usesUnknown', { tab: t('longTail.c2c.C2CDashboard.tabs.configs') })}
      </p>
    );
  }
  const uses = configs.rows.filter((config) => config.connectionId === connection.id);
  if (uses.length === 0) return <p className="text-sm text-muted-foreground">{t('longTail.c2c.C2CDashboard.connectionActions.usesNone')}</p>;
  return (
    <div className="text-sm text-muted-foreground">
      <p>{t('longTail.c2c.C2CDashboard.connectionActions.uses', { tab: t('longTail.c2c.C2CDashboard.tabs.configs') })}</p>
      <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5 text-foreground">
        {uses.map((config) => <li key={config.id}>{config.name}</li>)}
      </ul>
    </div>
  );
}
