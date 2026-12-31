import type { DeviceSummary } from '@breeze/shared';

export type { DeviceListPage, DeviceListQuery, DeviceSummary } from '@breeze/shared';

/** A row of the device list is the shared summary as the server sends it. */
export type DeviceRow = DeviceSummary;
