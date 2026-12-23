import '@/lib/i18n';
import { useState, useEffect, useCallback } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { SCAN_STATUS_COLORS } from './constants';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import { EntityLink } from '../shared/EntityLink';
import CreateScanModal from './CreateScanModal';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';

type Scan = {
  id: string;
  orgId: string;
  deviceId: string;
  deviceName?: string;
  policyId: string | null;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  summary?: { findings?: { total?: number } } & Record<string, unknown>;
  createdAt: string | null;
};

export default function ScansTab() {
  const { t } = useTranslation('security');
  const { scanStatusLabel } = useSensitiveDataLabels();
  const [scans, setScans] = useState<Scan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [forbidden, setForbidden] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);

  const fetchRecentScans = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      setForbidden(false);

      const res = await fetchWithAuth('/sensitive-data/scans');
      if (res.status === 403) {
        setScans([]);
        setForbidden(true);
        return;
      }
      if (!res.ok) {
        throw new Error(
          t('sensitiveDataScansTab.errors.fetchScans', { defaultValue: 'Failed to fetch scans' }),
        );
      }
      const json = await res.json();
      setScans(json.data ?? []);
    } catch (err) {
      setScans([]);
      setError(
        err instanceof Error
          ? err.message
          : t('sensitiveDataScansTab.errors.generic', { defaultValue: 'An error occurred' }),
      );
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchRecentScans();
  }, []);

  const handleScanCreated = (_scans: Array<{ id: string; deviceId: string; orgId: string }>) => {
    setShowCreateModal(false);
    fetchRecentScans();
  };

  const formatDuration = (start: string | null, end: string | null): string => {
    if (!start) return '-';
    if (!end) return t('sensitiveDataScansTab.duration.running', { defaultValue: 'Running...' });
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${formatNumber(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s`;
    return `${Math.round(ms / 60000)}m`;
  };

  if (forbidden) return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">
          {t('sensitiveDataScansTab.heading', { defaultValue: 'Scans' })}
        </h2>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={fetchRecentScans}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" /> {t('common:actions.refresh', { defaultValue: 'Refresh' })}
          </button>
          <button
            type="button"
            onClick={() => setShowCreateModal(true)}
            className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" /> {t('sensitiveDataScansTab.actions.newScan', { defaultValue: 'New Scan' })}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
      )}

      <div className="overflow-x-auto rounded-lg border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.scanId', { defaultValue: 'Scan ID' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.device', { defaultValue: 'Device' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.status', { defaultValue: 'Status' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.findings', { defaultValue: 'Findings' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.started', { defaultValue: 'Started' })}</th>
              <th className="px-4 py-3">{t('sensitiveDataScansTab.table.duration', { defaultValue: 'Duration' })}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {loading && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center">
                  <div className="mx-auto h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
                </td>
              </tr>
            )}
            {!loading && scans.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sensitiveDataScansTab.empty', {
                    defaultValue: 'No scans yet. Create a new scan to get started.',
                  })}
                </td>
              </tr>
            )}
            {!loading && scans.map((scan) => (
              <tr key={scan.id} className="text-sm hover:bg-muted/20">
                <td className="px-4 py-3 font-mono text-xs">{scan.id.slice(0, 8)}</td>
                <td className="px-4 py-3 text-xs">
                  <EntityLink kind="device" id={scan.deviceId} name={scan.deviceName || scan.deviceId.slice(0, 8)} />
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${SCAN_STATUS_COLORS[scan.status] ?? ''}`}>
                    {scanStatusLabel(scan.status)}
                  </span>
                </td>
                <td className="px-4 py-3 text-xs">{scan.summary?.findings?.total ?? '-'}</td>
                <td className="px-4 py-3 text-xs text-muted-foreground">
                  {scan.startedAt ? formatDateTime(scan.startedAt) : scan.createdAt ? formatDateTime(scan.createdAt) : '-'}
                </td>
                <td className="px-4 py-3 text-xs text-muted-foreground">
                  {formatDuration(scan.startedAt, scan.completedAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showCreateModal && (
        <CreateScanModal
          onClose={() => setShowCreateModal(false)}
          onCreated={handleScanCreated}
        />
      )}
    </div>
  );
}
