// The OS display rules live in `@breeze/shared` so the server CSV export
// (`POST /devices/query/export`) writes the OS version the list shows.
export { formatDeviceDetailOsVersion, formatDeviceOsVersion, formatDeviceSummaryOs } from '@breeze/shared';
