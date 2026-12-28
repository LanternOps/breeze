import { Fragment, useState, type JSX } from 'react';
import { Activity, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { usePermissions } from '@/lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import FeatureGate from '../shared/FeatureGate';
import { runC2cAction } from './c2cAction';
import { C2CStatus, DateCell, ROW_BUTTON, useProviderLabel } from './c2cCells';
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
  const canWrite = usePermissions().can('organizations', 'write');
  const providerLabel = useProviderLabel();
  // The record as it was when the question opened: the request goes to it, whatever the list holds by then.
  const [removing, setRemoving] = useState<C2CConnection | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const remove = async (connection: C2CConnection) => {
    const { id, displayName: name } = connection;
    setRemoveBusy(true);
    const outcome = await runC2cAction({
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

  return (
    <div className="space-y-3">
      <KeptListRegion
        list={connections}
        label={t('longTail.c2c.C2CDashboard.tabs.connections')}
        errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConnections')}
        emptyText={t('longTail.c2c.C2CDashboard.empty.connections')}
        columns={6}
        testId="c2c-connections"
      >
        {(rows, emptyText) => (
          <div className="space-y-2">
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.provider')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.displayName')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('common:labels.status')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('longTail.c2c.C2CDashboard.table.lastSync')}</th>
                    <th className="px-4 py-3 text-left font-medium">{t('common:labels.createdAt')}</th>
                    <th className="px-4 py-3 text-right font-medium">{t('common:labels.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">{emptyText}</td>
                    </tr>
                  ) : (
                    rows.map((conn) => {
                      const name = conn.displayName;
                      const busy = tests.running.has(conn.id);
                      const result = isRevoked(conn) ? undefined : tests.results[conn.id];
                      return (
                        <Fragment key={conn.id}>
                          <tr className="border-b last:border-0 hover:bg-muted/30">
                            <td className="px-4 py-3 font-medium">{providerLabel(conn.provider)}</td>
                            <td className="px-4 py-3">{name}</td>
                            <td className="px-4 py-3"><C2CStatus status={conn.status} /></td>
                            <td className="px-4 py-3 text-muted-foreground"><DateCell value={conn.lastSyncAt} /></td>
                            <td className="px-4 py-3 text-muted-foreground"><DateCell value={conn.createdAt} /></td>
                            <td className="px-4 py-3">
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  className={ROW_BUTTON}
                                  aria-label={t('longTail.c2c.C2CDashboard.connectionActions.syncName', { name })}
                                  aria-describedby="c2c-sync-reason"
                                  disabled
                                >
                                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {t('longTail.c2c.C2CDashboard.connectionActions.sync')}
                                </button>
                                {canWrite && !isRevoked(conn) && (
                                  <>
                                    <button
                                      type="button"
                                      className={ROW_BUTTON}
                                      aria-label={t('longTail.c2c.C2CDashboard.connectionActions.testName', { name })}
                                      aria-disabled={busy || undefined}
                                      onClick={() => void tests.run(conn)}
                                    >
                                      {busy
                                        ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                        : <Activity className="h-3.5 w-3.5" aria-hidden="true" />}{' '}
                                      {t('longTail.c2c.C2CDashboard.connectionActions.test')}
                                    </button>
                                    <button
                                      type="button"
                                      className={ROW_BUTTON}
                                      aria-label={t('longTail.c2c.C2CDashboard.connectionActions.removeName', { name })}
                                      onClick={() => setRemoving(conn)}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> {t('common:actions.remove')}
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                          {result && (
                            <tr className="border-b last:border-0">
                              <td colSpan={6} className="px-4 pb-3">
                                <div
                                  role="status"
                                  className={`rounded-md border px-3 py-2 text-xs ${TONES[result.tone]}`}
                                  data-tone={result.tone}
                                  data-testid={`c2c-connection-test-${conn.id}`}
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
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            {rows.length > 0 && (
              <p id="c2c-sync-reason" className="text-xs text-muted-foreground">
                {t('longTail.c2c.C2CDashboard.syncNotImplemented')}
              </p>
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
