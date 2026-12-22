import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle, ShieldAlert, XCircle } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useStableT } from '@/lib/i18n/useStableT';
import { ReasonBadge, useQuarantineActions } from './quarantineActions';

type QuarantinedDevice = {
  id: string;
  agentId: string;
  hostname: string;
  osType: string;
  quarantinedAt: string;
  quarantinedReason: string;
};

const osLabels: Record<string, string> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
  darwin: 'macOS'
};

/** The page's table, shown while the `device_list_v2` preview is off. */
export function LegacyQuarantinedTable({
  onRefreshState,
}: {
  onRefreshState: (state: { run: () => void; loading: boolean }) => void;
}) {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [devices, setDevices] = useState<QuarantinedDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  const fetchDevices = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/agents/quarantined');
      if (!response.ok) {
        throw new Error(stableT('admin.quarantinedDevices.errors.fetch'));
      }
      const data = await response.json();
      setDevices(data.devices ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : stableT('admin.quarantinedDevices.errors.generic'));
    } finally {
      setLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    fetchDevices();
  }, [fetchDevices]);

  useEffect(() => {
    onRefreshState({ run: () => void fetchDevices(), loading });
  }, [onRefreshState, fetchDevices, loading]);

  const { approve, requestDeny, busyId, denyDialog } = useQuarantineActions(fetchDevices);

  if (loading && devices.length === 0 && !error) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-sm text-muted-foreground">{t('admin.quarantinedDevices.loading')}</p>
        </div>
      </div>
    );
  }

  if (error && devices.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchDevices}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('admin.quarantinedDevices.retry')}
        </button>
      </div>
    );
  }

  return (
    <>
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {devices.length === 0 ? (
        <div className="rounded-lg border bg-card p-12 text-center">
          <ShieldAlert className="mx-auto h-12 w-12 text-muted-foreground/40" />
          <h3 className="mt-4 text-lg font-semibold">{t('admin.quarantinedDevices.empty.title')}</h3>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('admin.quarantinedDevices.empty.description')}
          </p>
        </div>
      ) : (
        <div className="rounded-lg border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t('admin.quarantinedDevices.table.hostname')}</th>
                  <th className="px-4 py-3">{t('admin.quarantinedDevices.table.os')}</th>
                  <th className="px-4 py-3">{t('admin.quarantinedDevices.table.quarantinedAt')}</th>
                  <th className="px-4 py-3">{t('admin.quarantinedDevices.table.reason')}</th>
                  <th className="px-4 py-3 text-right">{t('admin.quarantinedDevices.table.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((device) => {
                  const isActionLoading = busyId === device.id;
                  return (
                    <tr key={device.id} className="border-t">
                      <td className="px-4 py-3">
                        <div>
                          <span className="font-medium">{device.hostname}</span>
                          <p className="text-xs text-muted-foreground">{device.agentId}</p>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {osLabels[device.osType] ?? device.osType}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatDateTime(device.quarantinedAt, { fallback: '-' })}
                      </td>
                      <td className="px-4 py-3">
                        <ReasonBadge reason={device.quarantinedReason} />
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => void approve(device)}
                            disabled={isActionLoading}
                            className="inline-flex h-9 items-center gap-2 rounded-md bg-emerald-600 px-3 text-sm font-medium text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {isActionLoading ? (
                              <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
                            ) : (
                              <CheckCircle className="h-4 w-4" />
                            )}
                            {t('admin.quarantinedDevices.actions.approve')}
                          </button>
                          <button
                            type="button"
                            onClick={() => requestDeny(device)}
                            disabled={isActionLoading}
                            className="inline-flex h-9 items-center gap-2 rounded-md bg-destructive px-3 text-sm font-medium text-destructive-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <XCircle className="h-4 w-4" />
                            {t('admin.quarantinedDevices.actions.deny')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="border-t px-4 py-3">
            <p className="text-sm text-muted-foreground">
              {t('admin.quarantinedDevices.count', { count: devices.length })}
            </p>
          </div>
        </div>
      )}

      {denyDialog}
    </>
  );
}
