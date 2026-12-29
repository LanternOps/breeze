import '@/lib/i18n';
import { useState } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { SCAN_STATUS_COLORS } from './constants';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import { rowsIn } from '../security/readListBody';
import { EntityLink } from '../shared/EntityLink';
import { ReadRegion, readBody, useRead } from '../shared/states';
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

/** The most scans one answer holds, newest first; it does not say how many there are in all. */
const MOST = 200;

export default function ScansTab() {
  const { t } = useTranslation('security');
  const { scanStatusLabel } = useSensitiveDataLabels();
  const [showCreateModal, setShowCreateModal] = useState(false);

  const read = useRead(
    `/sensitive-data/scans?limit=${MOST}`,
    async (url, signal) => rowsIn((await readBody<{ data?: Scan[] }>(await fetchWithAuth(url, { signal }))).data),
    { keepOnFailure: (rows) => rows.length > 0 },
  );

  const handleScanCreated = (_scans: Array<{ id: string; deviceId: string; orgId: string }>) => {
    setShowCreateModal(false);
    read.reload();
  };

  const formatDuration = (start: string | null, end: string | null): string => {
    if (!start) return '-';
    if (!end) return t('sensitiveDataScansTab.duration.running', { defaultValue: 'Running...' });
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${formatNumber(ms / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}s`;
    return `${Math.round(ms / 60000)}m`;
  };

  if (read.error?.kind === 'forbidden') return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">
          {t('sensitiveDataScansTab.heading', { defaultValue: 'Scans' })}
        </h2>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={read.reload}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className={`h-4 w-4 ${read.loading ? 'animate-spin' : ''}`} /> {t('common:actions.refresh', { defaultValue: 'Refresh' })}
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

      <ReadRegion
        read={read}
        label={t('sensitiveDataScansTab.heading', { defaultValue: 'Scans' })}
        errorTitle={t('sensitiveDataScansTab.errors.fetchScans', { defaultValue: 'Failed to fetch scans' })}
        layout="rows"
        testId="sensitive-scans"
      >
        {(scans) => (
      <div className="space-y-2">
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
            {scans.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sensitiveDataScansTab.empty', {
                    defaultValue: 'No scans yet. Create a new scan to get started.',
                  })}
                </td>
              </tr>
            )}
            {scans.map((scan) => (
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
      {scans.length >= MOST && (
        <p className="text-sm text-muted-foreground">{t('sensitiveDataScansTab.newest', { shown: formatNumber(scans.length) })}</p>
      )}
      </div>
        )}
      </ReadRegion>

      {showCreateModal && (
        <CreateScanModal
          onClose={() => setShowCreateModal(false)}
          onCreated={handleScanCreated}
        />
      )}
    </div>
  );
}
