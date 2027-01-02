import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { DeviceRow } from '@/lib/deviceList/types';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '../../stores/orgStore';
import { FixedRowsDeviceList } from '../devices/FixedRowsDeviceList';
import { DeviceListView } from '../devices/list/DeviceListView';
import type { DeviceAction } from '../devices/list/deviceActions';
import { useFixedRowFacts } from '../devices/useFixedRowFacts';
import { useListDeviceActions } from '../devices/useListDeviceActions';
import type { ListColumn } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { LoadingState, MissingValue } from '../shared/states';
import { CIS_CHECK_DEVICES_PREFIX } from './CisBaselineLink';
import { cisDeviceRow, type FailedCheck } from './cisFailedChecks';
import type { Baseline } from './types';
import { useWaitingDevices } from './useCisList';

const COLUMNS = ['hostname', 'organization', 'os', 'status', 'cis.scanned', 'cis.request'] as const;
/** A fix to ask for: one check of one baseline, on these devices as they were when it was asked for. */
export interface CisRequest {
  baselineId: string;
  check: FailedCheck;
  devices: DeviceRow[];
  /** Devices that were picked too, but that the server would refuse. */
  leftOut: { device: DeviceRow; reason: string }[];
}

interface CisCheckDevicesProps {
  baseline: Baseline;
  check: FailedCheck;
  refreshKey: number;
  onRequest: (request: CisRequest) => void;
}

/**
 * The devices that fail one check, on the shared device list, with the request
 * to fix it and every action of the Devices list. The result says which devices
 * these are; their status, maintenance and site come from the device options.
 */
export default function CisCheckDevices({ baseline, check, refreshKey, onRequest }: CisCheckDevicesProps) {
  const { t } = useTranslation(['security', 'common']);
  const { id: baselineId, orgId: ownerOrgId, partnerId: ownerPartnerId, osType } = baseline;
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

  const { waiting } = useWaitingDevices(baselineId, check.id, refreshKey);

  const ids = useMemo(() => check.entries.map(({ device }) => device.id), [check]);
  const facts = useFixedRowFacts(ids, can('devices', 'read'));
  // The server answers for devices in use only: one that it knew before and no longer names was removed.
  const [known, setKnown] = useState<ReadonlySet<string>>(new Set());
  if (facts.options.some(({ id }) => !known.has(id))) setKnown(new Set([...known, ...facts.options.map(({ id }) => id)]));
  const rows = useMemo(() => {
    const byId = new Map(facts.options.map((option) => [option.id, option]));
    return check.entries.map((entry) => {
      const row = cisDeviceRow(entry, organizations.find((org) => org.id === entry.result.orgId)?.name ?? '');
      const now = byId.get(row.id);
      if (now) return { ...row, status: now.status, maintenanceUntil: now.maintenanceUntil ?? null, siteId: now.siteId, siteName: now.siteName };
      return facts.settled && known.has(row.id) ? { ...row, status: 'decommissioned' } : row;
    });
  }, [check, organizations, facts.options, facts.settled, known]);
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

  // The conditions of POST /cis/remediate. An old result stays after the baseline was changed.
  const verdict = useCallback((row: DeviceRow): true | { reason: string } => {
    if (row.os !== osType) return { reason: t('cisHardeningCisRemediationRequest.otherOs') };
    // The partner of an organization that is not in the list is not known: the server decides.
    const partnerId = organizations.find((org) => org.id === row.orgId)?.partnerId ?? ownerPartnerId;
    const covered = ownerPartnerId ? partnerId === ownerPartnerId : ownerOrgId === row.orgId;
    return covered || { reason: t('cisHardeningCisRemediationRequest.otherOwner') };
  }, [osType, ownerOrgId, ownerPartnerId, organizations, t]);

  const ask = useCallback((rowIds: string[]) => {
    const asked = new Set(rowIds);
    const devices: DeviceRow[] = [];
    const leftOut: CisRequest['leftOut'] = [];
    for (const row of rows) {
      if (!asked.has(row.rowId)) continue;
      const answer = verdict(row);
      if (answer === true) devices.push(row);
      else leftOut.push({ device: row, reason: answer.reason });
    }
    if (devices.length > 0) onRequest({ baselineId, check, devices, leftOut });
  }, [rows, verdict, baselineId, check, onRequest]);
  const pageActions = useMemo<DeviceAction[]>(() => {
    if (!canRequest) return [];
    const request: DeviceAction = {
      id: 'cis-remediation-request',
      label: t('cisHardeningCisRemediationRequest.action'),
      // No `appliesToFacts`: every row of this list is here, and the facts name no operating system.
      appliesTo: verdict,
      explainIneligible: true,
      matching: false,
      surfaces: ['bulk'],
      primary: true,
      run: async (targets) => {
        if (targets.mode === 'ids') ask(targets.ids);
      },
    };
    // One of its own for the row: the list gives the place beside the menu to a page's action only when it is no bulk action.
    return [request, { ...request, id: 'cis-remediation-request-row', surfaces: ['row'] }];
  }, [canRequest, t, verdict, ask]);

  const label = t('cisHardeningCisBaselineDrawer.devicesFailing', { checkId: check.id });
  if (facts.loading) return <LoadingState layout="rows" label={label} testId="cis-check-devices-loading" />;

  const list = {
    listId: 'cis.check-devices',
    hashPrefix: CIS_CHECK_DEVICES_PREFIX,
    label,
    extraColumns: columns,
    defaultColumns: COLUMNS,
    pageActions,
    testId: 'cis-check-devices',
  };
  return (
    <div className="space-y-3">
      {facts.failed && (
        <ReadFailed
          variant="warning"
          message={t('common:stateParts.error.refreshFailed')}
          onRetry={facts.retry}
          testId="cis-check-devices-facts-failed"
          retryTestId="cis-check-devices-facts-retry"
        />
      )}
      {known.size > 0 ? (
        <FixedRowsDeviceList context={context} rows={rows} list={list} onDevicesChanged={facts.retry} />
      ) : (
        // The server said nothing about the devices: only the actions that need no more than the device.
        <DeviceListView
          {...list}
          context={context}
          staticRows={rows}
          handlers={actions.handlers}
          messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        />
      )}
      {actions.dialogs}
    </div>
  );
}
