import type { JSX } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { C2CStatus, DateCell, useProviderLabel } from './c2cCells';
import type { C2CConnection } from './c2cTypes';
import { KeptListRegion } from './KeptListRegion';
import type { KeptList } from './useKeptList';

export function C2CConnectionsTab({ connections }: { connections: KeptList<C2CConnection> }): JSX.Element {
  const { t } = useTranslation('common');
  const providerLabel = useProviderLabel();
  return (
    <KeptListRegion
      list={connections}
      label={t('longTail.c2c.C2CDashboard.tabs.connections')}
      errorTitle={t('longTail.c2c.C2CDashboard.errors.loadConnections')}
      emptyText={t('longTail.c2c.C2CDashboard.empty.connections')}
      columns={6}
      testId="c2c-connections"
    >
      {(rows, emptyText) => (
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
                rows.map((conn) => (
                  <tr key={conn.id} className="border-b last:border-0 hover:bg-muted/30">
                    <td className="px-4 py-3 font-medium">{providerLabel(conn.provider)}</td>
                    <td className="px-4 py-3">{conn.displayName}</td>
                    <td className="px-4 py-3"><C2CStatus status={conn.status} /></td>
                    <td className="px-4 py-3 text-muted-foreground"><DateCell value={conn.lastSyncAt} /></td>
                    <td className="px-4 py-3 text-muted-foreground"><DateCell value={conn.createdAt} /></td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        className="cursor-not-allowed rounded p-1 opacity-50"
                        title={t('longTail.c2c.C2CDashboard.syncNotImplemented')}
                        disabled
                      >
                        <RefreshCw className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </KeptListRegion>
  );
}
