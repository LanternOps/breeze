/**
 * Whether a page mounts the shared device list (`DeviceListView`) in place of
 * its own table. Always yes since the new device list became generally
 * available (#13852 W3a4; the `device_list_v2` preview key is gone). The pages
 * that still carry their old table behind this answer lose it, and this hook,
 * in W3b.
 */
export function useDeviceListPreview(): { available: boolean; settled: boolean } {
  return { available: true, settled: true };
}
