import type { JSX, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { usePermissions } from '@/lib/permissions';
import { deviceDisplayLabel, deviceSecondaryHostname } from '@/lib/deviceDisplayLabel';
import { EntityLink } from '../shared/EntityLink';
import { useRemoteDevice } from './useRemoteDevice';
import '@/lib/i18n';

interface RemoteDeviceLineProps {
  deviceId: string;
  displayName?: string | null;
  hostname?: string | null;
  /** The name to show while the device has none. */
  fallback?: string;
  orgId?: string | null;
  orgName?: string | null;
  /** Drawn after the name, such as the system. */
  children?: ReactNode;
  className?: string;
}

/** One line for the header of a remote page: the device and its organization, as links to whoever may open them. */
export function RemoteDeviceLine({
  deviceId,
  displayName,
  hostname,
  fallback = '',
  orgId,
  orgName,
  children,
  className,
}: RemoteDeviceLineProps): JSX.Element {
  const name = deviceDisplayLabel(displayName, hostname, fallback);
  const secondary = deviceSecondaryHostname(name, hostname);
  const opens = useOpensRecords();
  const opensDevice = usePermissions().can('devices', 'read');
  return (
    <div
      className={cn('flex min-w-0 flex-wrap items-center gap-x-2 text-sm text-muted-foreground', className)}
      data-testid="remote-device-line"
    >
      <EntityLink kind="device" id={opensDevice ? deviceId : ''} name={name} className="font-medium" />
      {secondary && <span className="truncate">{secondary}</span>}
      {children}
      {orgId && orgName && (
        <>
          <span aria-hidden="true">·</span>
          <EntityLink kind="org" id={opens.org ? orgId : ''} name={orgName} tone="muted" />
        </>
      )}
    </div>
  );
}

/**
 * The same line for a page that knows only the device's id. While the device is
 * read it draws nothing. A device that cannot be read keeps its link, without
 * its name: the page itself goes on.
 */
export function RemoteDeviceHeader({ deviceId, className }: { deviceId: string | null; className?: string }): JSX.Element | null {
  const { t } = useTranslation('common');
  const { data, error } = useRemoteDevice(deviceId);
  if (!deviceId || (!data && !error)) return null;
  return (
    <RemoteDeviceLine
      deviceId={deviceId}
      displayName={data?.displayName}
      hostname={data?.hostname}
      fallback={t('labels.device')}
      orgId={data?.orgId}
      orgName={data?.orgName}
      className={className}
    />
  );
}
