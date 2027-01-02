import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeviceRow } from '@/lib/deviceList/types';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import { useOrgStore } from '@/stores/orgStore';
import { isCommandQueueable } from './bulkActionGating';
import { deviceActionFor } from './list/deviceActions';
import type { DeviceListViewProps } from './list/DeviceListView';
import { useRemovedDeviceSkip } from './useRemovedDeviceSkip';
import { useScriptRun, type ScriptTarget } from './useScriptRun';

const toScriptTarget = (row: DeviceRow): ScriptTarget => ({
  id: row.id,
  hostname: row.displayName || row.hostname,
  os: (row.os ?? '') as ScriptTarget['os'],
  orgId: row.orgId,
  siteId: row.siteId,
});

/**
 * The actions of a device list that a report shows: Run script and Deploy
 * software, on ticked rows and on every matching device. `scopeKey` says what
 * the list shows; another value closes an open dialog without sending.
 */
export function useListDeviceActions({ context, scopeKey }: { context: DeviceListContext; scopeKey: string }): {
  handlers: DeviceListViewProps['handlers'];
  onMatchingTargets: NonNullable<DeviceListViewProps['onMatchingTargets']>;
  dialogs: ReactNode;
} {
  const { t } = useTranslation('devices');
  // The list's own action, for its rule alone: the list offers it only to a person who may run it.
  const runScript = useMemo(() => deviceActionFor('run-script', { t, can: () => true }), [t]);
  const headerOrgId = useOrgStore((state) => state.currentOrgId);
  const listOrgId = context.scope === 'org' ? context.orgId : null;
  const [busy, setBusy] = useState(false);
  const [pickedOrgId, setPickedOrgId] = useState<string | null>(null);
  const scriptRun = useScriptRun({
    scopeKey,
    // Null: devices of more than one organization, or of one that no page showed.
    orgId: listOrgId ?? pickedOrgId,
    busy,
    setBusy,
  });
  const run = (targets: ScriptTarget[]) => {
    // The scripts offered are those of the organization the devices share.
    const orgIds = new Set(targets.map((target) => target.orgId));
    const [only] = orgIds;
    setPickedOrgId(orgIds.size === 1 && only ? only : null);
    scriptRun.open(targets);
  };
  const removedSkip = useRemovedDeviceSkip<DeviceRow>({
    scopeKey,
    onProceed: (_action, rows) => run(rows.map(toScriptTarget)),
  });
  // The bar counts the rows the action applies to, but the list hands over every
  // ticked one: an asset's id is no device id. A removed device stays in for the
  // question that leaves it out.
  const startRun = (rows: DeviceRow[]) => removedSkip.start(
    'run-script',
    rows.filter((row) => runScript?.appliesTo(row) === true || !isCommandQueueable(row.status)),
  );
  // The deployment wizard works in the organization of the header.
  const canDeploy = !headerOrgId || headerOrgId === listOrgId;

  return {
    handlers: {
      'run-script': startRun,
      // The list itself hands the selection to the wizard; the handler only has to exist.
      ...(canDeploy ? { 'deploy-software': () => undefined } : {}),
    },
    onMatchingTargets: (id, targets) => {
      if (id !== 'run-script') return;
      const known = new Map(targets.knownRows.map((row) => [row.id, toScriptTarget(row)]));
      run(targets.deviceIds.map((deviceId) =>
        known.get(deviceId) ?? { id: deviceId, hostname: deviceId, os: '' as ScriptTarget['os'], orgId: listOrgId ?? '' }));
    },
    dialogs: (
      <>
        {removedSkip.dialog}
        {scriptRun.dialogs}
      </>
    ),
  };
}
