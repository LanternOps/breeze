import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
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
  // What the menu read about the device is newer than the list it was read
  // beside, not than a later one. `null`: the device is gone.
  const [answer, setAnswer] = useState<{ beside: typeof facts; device: Device | null } | null>(null);
  const device = answer && answer.beside === facts ? answer.device : undefined;
  const status = device === undefined ? facts?.status ?? null : device?.status ?? null;
  const name = facts?.name ?? null;
  // A device the list request left out is not this person's to act on.
  const here = Boolean(facts) && device !== null;
  const reason = status === null ? undefined : deviceLiveSessionReason(status, t);

  return (
    <li className="flex min-w-0 items-center gap-3 py-1.5" data-testid={`incident-device-${deviceId}`}>
      <span className="min-w-0 flex-1 truncate">
        <IncidentDeviceLink deviceId={deviceId} name={facts === undefined ? undefined : name} />
      </span>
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
            onClick={() => { if (!reason) onConnect({ id: deviceId, hostname: name }); }}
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
          onRead={(read) => setAnswer({ beside: facts, device: read })}
        />
      )}
    </li>
  );
}
