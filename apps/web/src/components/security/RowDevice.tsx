import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { DeviceMenuOnDemand } from '../devices/DeviceMenu';
import type { Device } from '../devices/deviceTypes';
import { deviceLiveSessionReason } from '../devices/list/deviceActions';
import type { DeviceFacts } from '../incidents/useDeviceNames';
import type { ConnectTarget } from '../remote/useDeviceConnect';
import { EntityLink } from '../shared/EntityLink';

/** The device of a row that is about something else: its name and state, Connect, and the menu of its record. */
export function RowDevice({ deviceId, name, facts, onConnect, linkTestId }: {
  deviceId: string;
  name: string | null | undefined;
  /** From `useDeviceFacts`: `undefined` while it loads, `null` when the device could not be read. */
  facts: DeviceFacts | null | undefined;
  onConnect: (target: ConnectTarget) => void;
  linkTestId?: string;
}) {
  const { t } = useTranslation(['devices', 'common']);
  const { can } = usePermissions();
  const reasonId = useId();
  // Of the list's answer and the menu's own read, the one asked for last holds.
  const [own, setOwn] = useState<{ device: Device | null; asked: number } | null>(null);
  const device = own && own.asked > (facts?.asked ?? 0) ? own.device : undefined;
  const status = device === undefined ? facts?.status ?? null : device?.status ?? null;
  const here = Boolean(facts) && device !== null && (device !== undefined || facts?.left !== true);
  const shown = name || facts?.name || null;
  const reason = status === null ? undefined : deviceLiveSessionReason(status, t);

  return (
    <div className="flex items-center gap-2 whitespace-nowrap">
      {shown
        ? <EntityLink kind="device" id={deviceId} name={shown} testId={linkTestId} className="max-w-48 truncate" />
        : <span className="font-mono text-xs text-muted-foreground">{deviceId.slice(0, 8)}...</span>}
      {status !== null && (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', status === 'online' ? 'bg-success' : status === 'offline' || status === 'decommissioned' ? 'bg-muted-foreground' : 'bg-warning')} />
          {t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${status}`, { defaultValue: status })}
        </span>
      )}
      {here && can('remote', 'access') && (
        <>
          <button
            type="button"
            onClick={() => { if (!reason) onConnect({ id: deviceId, displayName: shown }); }}
            aria-disabled={reason ? true : undefined}
            aria-describedby={reason ? reasonId : undefined}
            title={reason}
            data-testid={`row-device-connect-${deviceId}`}
            className="inline-flex h-7 items-center rounded-md border bg-background px-2.5 text-xs font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background pointer-coarse:h-11"
          >
            {t('devices:deviceListV2.actions.connect')}
          </button>
          {reason && <span id={reasonId} className="sr-only">{reason}</span>}
        </>
      )}
      {here && (
        <DeviceMenuOnDemand
          deviceId={deviceId}
          name={shown ?? deviceId.slice(0, 8)}
          testId={`row-device-menu-${deviceId}`}
          onRead={(read, asked) => setOwn({ device: read, asked })}
        />
      )}
    </div>
  );
}
