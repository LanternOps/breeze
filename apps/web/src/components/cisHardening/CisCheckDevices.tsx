import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '../../stores/orgStore';
import { DeviceListView } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
import { useListDeviceActions } from '../devices/useListDeviceActions';
import type { ListColumn } from '../shared/list';
import { parsePagedAnswer, usePagedRead, type PagedAnswer } from '../shared/list/usePagedRead';
import { MissingValue } from '../shared/states';
import { CIS_CHECK_DEVICES_PREFIX } from './CisBaselineLink';
import { cisDeviceRow, type FailedCheck } from './cisFailedChecks';

const COLUMNS = ['hostname', 'organization', 'os', 'status', 'cis.scanned', 'cis.request'] as const;
/** The most rows `GET /cis/remediations` gives in one answer. */
const REQUESTS_PER_READ = 200;

/** A fix to ask for: one check, on these devices as they were when it was asked for. */
export interface CisRequest {
  check: FailedCheck;
  devices: DeviceRow[];
  /** The devices whose request for this check waits for approval; null = not known. */
  waiting: ReadonlySet<string> | null;
}

interface CisCheckDevicesProps {
  baselineId: string;
  check: FailedCheck;
  refreshKey: number;
  onRequest: (request: CisRequest) => void;
}

/** The devices that fail one check, on the shared device list, with the request to fix it. */
export default function CisCheckDevices({ baselineId, check, refreshKey, onRequest }: CisCheckDevicesProps) {
  const { t } = useTranslation('security');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const organizations = useOrgStore((s) => s.organizations);
  // Mirrors the route's own check (devices:execute); the route asks for MFA and the device's site as well.
  const { can } = usePermissions();
  const canRequest = can('devices', 'execute');

  const context = useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );
  const actions = useListDeviceActions({ context, scopeKey: JSON.stringify([currentOrgId, baselineId, check.id]) });

  // The requests for this check that wait for approval. The search takes a part of a check id, so the rows are compared.
  const params = new URLSearchParams({ status: 'pending_approval', baselineId, search: check.id, limit: String(REQUESTS_PER_READ) });
  if (currentOrgId) params.set('orgId', currentOrgId);
  const requests = usePagedRead<PagedAnswer<{ deviceId: string; checkId: string }>>(
    `/cis/remediations?${params.toString()}`,
    { scope: JSON.stringify([currentOrgId, baselineId, check.id]), refresh: refreshKey, parse: parsePagedAnswer },
  );
  const { answer } = requests;
  // Null: not known, also when the answer does not hold them all.
  const waiting = useMemo(
    () => (answer && answer.pagination.total <= answer.data.length
      ? new Set(answer.data.filter((row) => row.checkId === check.id).map((row) => row.deviceId))
      : null),
    [answer, check.id],
  );

  const rows = useMemo(
    () => check.entries.map((entry) => cisDeviceRow(entry, organizations.find((org) => org.id === entry.result.orgId)?.name ?? '')),
    [check, organizations],
  );
  const scanned = useMemo(() => new Map(check.entries.map(({ device, result }) => [device.id, result.checkedAt])), [check]);

  const columns = useMemo<ListColumn<DeviceRow>[]>(() => [
    {
      id: 'cis.scanned',
      label: t('cisHardeningCisComplianceTab.table.lastScanned'),
      defaultVisible: true,
      cell: ({ id }) => {
        const at = scanned.get(id);
        return at ? <span className="text-xs text-muted-foreground" title={formatDateTime(at)}>{formatRelativeTime(at)}</span> : <MissingValue reason="notReported" />;
      },
    },
    {
      id: 'cis.request',
      label: t('cisHardeningCisBaselineDrawer.request'),
      defaultVisible: true,
      cell: ({ id }) => {
        if (!waiting) return <MissingValue reason="unknown" />;
        return waiting.has(id) ? <span>{t('cisHardeningCisRemediationsTab.status.pending_approval')}</span> : <MissingValue reason="none" />;
      },
    },
  ], [t, scanned, waiting]);

  const ask = useCallback((rowIds: string[]) => {
    const asked = new Set(rowIds);
    const picked = rows.filter((row) => asked.has(row.rowId));
    if (picked.length > 0) onRequest({ check, devices: picked, waiting });
  }, [rows, check, waiting, onRequest]);
  const pageActions = useMemo<DeviceAction[]>(() => (canRequest
    ? [{
        id: 'cis-remediation-request',
        label: t('cisHardeningCisRemediationRequest.action'),
        appliesTo: () => true,
        appliesToFacts: () => true,
        matching: false,
        surfaces: ['row', 'bulk'],
        primary: true,
        run: async (targets) => {
          if (targets.mode === 'ids') ask(targets.ids);
        },
      }]
    : []), [canRequest, t, ask]);

  return (
    <>
      <DeviceListView
        listId="cis.check-devices"
        hashPrefix={CIS_CHECK_DEVICES_PREFIX}
        label={t('cisHardeningCisBaselineDrawer.devicesFailing', { checkId: check.id })}
        context={context}
        staticRows={rows}
        extraColumns={columns}
        defaultColumns={COLUMNS}
        handlers={actions.handlers}
        pageActions={pageActions}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        testId="cis-check-devices"
      />
      {actions.dialogs}
    </>
  );
}
