import { useMemo } from 'react';
import { LOCK_MIN_AGENT_VERSION } from '@breeze/shared';
import type { DeviceRow } from '@/lib/deviceList/types';
import { HostedDeviceList, type HostedDeviceListProps } from './DevicesPage';
import type { DeviceListViewProps } from './list/DeviceListView';

interface FixedRowsDeviceListProps extends HostedDeviceListProps {
  /** Every device of the list, in its order. They are read again by the page, in `onDevicesChanged`. */
  rows: DeviceRow[];
}

/**
 * Lock and Send message say that a device needs a newer agent when its version
 * is missing. The answers that these rows come from name none, and that is no
 * old agent: the server decides, leaves out an older agent and says so. No list
 * of fixed rows offers the version as a column.
 */
const leaveVersionToTheServer = (row: DeviceRow): DeviceRow =>
  (row.agentVersion ? row : { ...row, agentVersion: LOCK_MIN_AGENT_VERSION });

/**
 * The actions of the Devices list on rows that the page has read itself (the
 * devices of a monitor, of a failed CIS check): `HostedDeviceList` without a
 * read of its own.
 */
export function FixedRowsDeviceList({ rows, list, ...hosted }: FixedRowsDeviceListProps) {
  const staticRows = useMemo(() => rows.map(leaveVersionToTheServer), [rows]);
  // `HostedDeviceListProps` does not name `staticRows`, but the host's settings go to the list as they are.
  const fixed: HostedDeviceListProps['list'] & Pick<DeviceListViewProps, 'staticRows'> = { ...list, staticRows };
  return <HostedDeviceList {...hosted} list={fixed} />;
}
