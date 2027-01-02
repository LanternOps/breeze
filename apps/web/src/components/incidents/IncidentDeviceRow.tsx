import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
import { deviceLabelWithHostname } from '@/lib/deviceDisplayLabel';
import { cn } from '@/lib/utils';
import { DeviceMenuOnDemand } from '../devices/DeviceMenu';
import type { Device } from '../devices/deviceTypes';
import { deviceLiveSessionReason, type DeviceRegistryActionId } from '../devices/list/deviceActions';
import type { ConnectTarget } from '../remote/useDeviceConnect';
import { IncidentDeviceLink } from './IncidentDeviceLink';
import type { DeviceFacts } from './useDeviceNames';

/** Isolate and Release have a section of their own on the incident. */
const OWN_SECTION: readonly DeviceRegistryActionId[] = ['isolation'];

const DOT_CLASS: Record<string, string> = {
  online: 'bg-success',
  offline: 'bg-muted-foreground',
  decommissioned: 'bg-muted-foreground',
};

/** A device of an incident: its name and state, Connect, and the menu of its record. */
export function IncidentDeviceRow({ deviceId, facts, onConnect }: {
  deviceId: string;
  /** From `useDeviceFacts`: `undefined` while it loads, `null` when the device could not be read. */
  facts: DeviceFacts | null | undefined;
  onConnect: (target: ConnectTarget) => void;
}) {
  const { t } = useTranslation(['devices', 'common']);
  const { can } = usePermissions();
  const reasonId = useId();
  // What the menu read about the device; `null`: it is gone. Of this and the
  // list's answer the one that was asked for last holds, whichever came first.
  const [own, setOwn] = useState<{ device: Device | null; asked: number } | null>(null);
  const device = own && own.asked > (facts?.asked ?? 0) ? own.device : undefined;
  const status = device === undefined ? facts?.status ?? null : device?.status ?? null;
  const name = (device && deviceLabelWithHostname(device.displayName, device.hostname)) || (facts?.name ?? null);
  // A device the list request left out is not this person's to act on, unless
  // its own read brought it: one just removed can be restored until the next read.
  const gone = device === null || (device === undefined && facts?.left === true);
  const here = Boolean(facts) && !gone;
  const reason = status === null ? undefined : deviceLiveSessionReason(status, t);

  return (
    <li className="flex min-w-0 items-center gap-3 py-1.5" data-testid={`incident-device-${deviceId}`}>
      <span className="min-w-0 flex-1 truncate">
        <IncidentDeviceLink deviceId={deviceId} name={facts === undefined ? undefined : name} />
      </span>
      {gone && (
        <span className="shrink-0 text-xs text-muted-foreground" data-testid={`incident-device-gone-${deviceId}`}>
          {t('common:longTail.incidents.IncidentDetailPage.affectedDevices.gone')}
        </span>
      )}
      {status !== null && (
        <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground" data-testid={`incident-device-status-${deviceId}`} data-status={status}>
          <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', DOT_CLASS[status] ?? 'bg-warning')} />
          {t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${status}`, { defaultValue: status })}
        </span>
      )}
      {here && can('remote', 'access') && (
        <>
          <button
            type="button"
            onClick={() => { if (!reason) onConnect({ id: deviceId, displayName: name }); }}
            aria-disabled={reason ? true : undefined}
            aria-describedby={reason ? reasonId : undefined}
            title={reason}
            data-testid={`incident-device-connect-${deviceId}`}
            className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background pointer-coarse:h-11"
          >
            {t('devices:deviceListV2.actions.connect')}
          </button>
          {reason && <span id={reasonId} className="sr-only">{reason}</span>}
        </>
      )}
      {here && (
        <DeviceMenuOnDemand
          deviceId={deviceId}
          name={name ?? deviceId.slice(0, 8)}
          testId={`incident-device-menu-${deviceId}`}
          leaveOut={OWN_SECTION}
          onRead={(read, asked) => setOwn({ device: read, asked })}
        />
      )}
    </li>
  );
}
