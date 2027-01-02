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
import { ObjectList } from '../shared/list/ObjectList';
import type { ListColumn } from '../shared/list/types';
import { EmptyState, ReadRegion, readBody, useRead } from '../shared/states';
import CreateScanModal from './CreateScanModal';
import ScanDrawer, { type Scan } from './ScanDrawer';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import { SENSITIVE_TABS, scanHash, shortScanId, useMayRunActions } from './sensitiveDataView';
import { useHashParam } from '@/lib/useHashParam';
import { readId, useHashParams } from '@/lib/useHashParams';
import { markHistoryEntry } from '@/lib/replaceUrl';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';

/** The most scans one answer holds, newest first; it does not say how many there are in all. */
const MOST = 200;
/** On a phone the name of the device has the first line; its state, Connect and its menu stand under it. */
const NAME_ON_ITS_OWN_LINE = 'max-sm:[&>div]:flex-wrap max-sm:[&>div]:gap-y-1 max-sm:[&>div>:first-child]:basis-full max-sm:[&>div>:first-child]:max-w-full';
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
  const [page] = useHashParam('page');
  const [size] = useHashParam('size');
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

  const columns: ListColumn<Scan>[] = [
    {
      id: 'scan', label: t('sensitiveDataScansTab.table.scanId'), locked: true, card: 'title',
      cell: (scan) => (
        <HashLink
          // The list's page and page size stay in the address beside the open scan.
          hash={scanHash(scan.id, { page, size })}
          onClick={(e) => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey) clicked.current = scan.id; }}
          aria-label={t('sensitiveDataScansTab.detail.open', { scan: shortScanId(scan.id) })}
          className="font-mono text-xs text-primary hover:underline"
        >
          {shortScanId(scan.id)}
        </HashLink>
      ),
    },
    ...(showOrg
      ? [{ id: 'organization', label: t('common:labels.organization'), cell: (scan: Scan) => <span className="text-xs"><RowOrganization orgId={scan.orgId} /></span> }]
      : []),
    {
      id: 'device', label: t('sensitiveDataScansTab.table.device'),
      cell: (scan) => (
        <div data-scan-device="" className={`text-xs ${NAME_ON_ITS_OWN_LINE}`}>
          <RowDevice
            deviceId={scan.deviceId}
            name={scan.deviceName || scan.deviceId.slice(0, 8)}
            facts={factsOf(scan.deviceId)}
            onConnect={connect.open}
          />
        </div>
      ),
    },
    {
      id: 'status', label: t('sensitiveDataScansTab.table.status'),
      cell: (scan) => (
        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${SCAN_STATUS_COLORS[scan.status] ?? ''}`}>
          {scanStatusLabel(scan.status)}
        </span>
      ),
    },
    {
      id: 'findings', label: t('sensitiveDataScansTab.table.findings'), align: 'right',
      cell: (scan) => <span className="text-xs">{scan.summary?.findings?.total ?? '-'}</span>,
    },
    {
      id: 'started', label: t('sensitiveDataScansTab.table.started'),
      cell: (scan) => {
        const at = scan.startedAt ?? scan.createdAt;
        return <span className="text-xs text-muted-foreground">{at ? formatDateTime(at) : '-'}</span>;
      },
    },
    {
      id: 'duration', label: t('sensitiveDataScansTab.table.duration'),
      cell: (scan) => <span className="text-xs text-muted-foreground">{formatDuration(scan.startedAt, scan.completedAt)}</span>,
    },
  ];

  if (read.error?.kind === 'forbidden') return <SensitiveDataAccessDenied />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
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
        label={t('sensitiveDataScansTab.heading')}
        errorTitle={t('sensitiveDataScansTab.errors.fetchScans', { defaultValue: 'Failed to fetch scans' })}
        layout="rows"
        testId="sensitive-scans"
      >
        {(scans) => (
          <div className="space-y-2">
            {/* No column can be sorted: the route has one order, and the list may hold only its newest part. */}
            <ObjectList<Scan>
              listId="sensitive-data.scans"
              label={t('sensitiveDataScansTab.heading')}
              object={t('sensitiveDataScansTab.heading')}
              columns={columns}
              defaultColumns={columns.map((column) => column.id)}
              source={{ kind: 'static', rows: scans, whole: true }}
              sortAllowed={() => false}
              getRowId={(scan) => scan.id}
              getRowLabel={(scan) => shortScanId(scan.id)}
              rowSelection={false}
              states={{ empty: <EmptyState title={mayRun ? t('sensitiveDataScansTab.empty') : t('sensitiveDataScansTab.emptyNone')} testId="sensitive-scans-empty" /> }}
              testId="sensitive-scans-list"
            />
            {scans.length >= MOST && (
              <p className="text-sm text-muted-foreground">{t('sensitiveDataScansTab.newest', { shown: formatNumber(scans.length) })}</p>
            )}
          </div>
        )}
      </ReadRegion>

      {/* One layer at a time: a scan that Back opens waits for the dialog that is open. */}
      {openId && !showCreateModal && !connect.dialog && <ScanDrawer key={openId} scanId={openId} onClose={closeScan} />}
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
