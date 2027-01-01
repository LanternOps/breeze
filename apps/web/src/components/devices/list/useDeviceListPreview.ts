/**
 * Whether a page mounts the shared device list (`DeviceListView`) in place of
 * its own table. Always yes. Only two pages still ask, and carry an old table
 * behind the answer "no": `RemoteDeviceLauncherPage.tsx` and
 * `QuarantinedDevices.tsx`. The hook goes when the last of them stops asking.
 */
export function useDeviceListPreview(): { available: boolean; settled: boolean } {
  return { available: true, settled: true };
}
