import '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Plus, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { SCAN_STATUS_COLORS } from './constants';
import { useSensitiveDataLabels } from './useSensitiveDataLabels';
import { rowsIn } from '../security/readListBody';
import { RowDevice } from '../security/RowDevice';
import { RowOrganization, useShowRowOrganization } from '../security/RowOrganization';
import { useDeviceFacts } from '../incidents/useDeviceNames';
import { useDeviceConnect } from '../remote/useDeviceConnect';
import HashLink from '../shared/HashLink';
import { ReadRegion, readBody, useRead } from '../shared/states';
import CreateScanModal from './CreateScanModal';
import ScanDrawer, { type Scan } from './ScanDrawer';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import { SENSITIVE_TABS, scanHash, shortScanId, useMayRunActions } from './sensitiveDataView';
import { readId, useHashParams } from '@/lib/useHashParams';
import { markHistoryEntry } from '@/lib/replaceUrl';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';

/** The most scans one answer holds, newest first; it does not say how many there are in all. */
const MOST = 200;
/** Set on the history entry of a scan that was opened from this list: closing it steps back to the list. */
const OPENED_HERE = 'sensitiveScanOpenedFromList';

export default function ScansTab() {
  const { t } = useTranslation('security');
  const { scanStatusLabel } = useSensitiveDataLabels();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const showOrg = useShowRowOrganization();
  const connect = useDeviceConnect();
  const { mayRun, refused } = useMayRunActions();

  // The open scan is in the address: `#scans&scan=<id>`.
  const [params, setParams] = useHashParams(SENSITIVE_TABS);
  const openId = readId(params, 'scan') ?? null;
  const clicked = useRef<string | null>(null);
  useEffect(() => {
    if (openId && openId === clicked.current) markHistoryEntry({ [OPENED_HERE]: true });
    if (openId) clicked.current = null;
  }, [openId]);
  const closeScan = () => {
    const openedHere = Boolean((window.history.state as Record<string, unknown> | null)?.[OPENED_HERE]);
    flushSync(() => setParams({ scan: null }));
    // The entry before this one is the list already: without this step the next Back would seem to do nothing.
    if (openedHere) window.history.back();
  };

  const read = useRead(
    `/sensitive-data/scans?limit=${MOST}`,
    async (url, signal) => rowsIn((await readBody<{ data?: Scan[] }>(await fetchWithAuth(url, { signal }))).data),
    { keepOnFailure: (rows) => rows.length > 0 },
  );

  const factsOf = useDeviceFacts(read.data?.map((scan) => scan.deviceId) ?? [], null, read.data, true);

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
          {mayRun && (
            <button
              type="button"
              onClick={() => setShowCreateModal(true)}
              className="inline-flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" /> {t('sensitiveDataScansTab.actions.newScan', { defaultValue: 'New Scan' })}
            </button>
          )}
        </div>
      </div>
      {refused && <p className="text-sm text-muted-foreground">{t('sensitiveDataFindingsTab.mayNotRun')}</p>}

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
              {showOrg && <th className="px-4 py-3">{t('common:labels.organization')}</th>}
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
                <td colSpan={showOrg ? 7 : 6} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('sensitiveDataScansTab.empty', {
                    defaultValue: 'No scans yet. Create a new scan to get started.',
                  })}
                </td>
              </tr>
            )}
            {scans.map((scan) => (
              <tr key={scan.id} className="text-sm hover:bg-muted/20">
                <td className="px-4 py-3 font-mono text-xs">
                  <HashLink
                    hash={scanHash(scan.id)}
                    onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) clicked.current = scan.id; }}
                    aria-label={t('sensitiveDataScansTab.detail.open', { scan: shortScanId(scan.id) })}
                    className="text-primary hover:underline"
                  >
                    {shortScanId(scan.id)}
                  </HashLink>
                </td>
                {showOrg && <td className="px-4 py-3 text-xs"><RowOrganization orgId={scan.orgId} /></td>}
                <td className="px-4 py-3 text-xs">
                  <RowDevice
                    deviceId={scan.deviceId}
                    name={scan.deviceName || scan.deviceId.slice(0, 8)}
                    facts={factsOf(scan.deviceId)}
                    onConnect={connect.open}
                  />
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

      {openId && <ScanDrawer key={openId} scanId={openId} onClose={closeScan} />}
      {connect.dialog}
      {showCreateModal && (
        <CreateScanModal
          onClose={() => setShowCreateModal(false)}
          onCreated={handleScanCreated}
        />
      )}
    </div>
  );
}
