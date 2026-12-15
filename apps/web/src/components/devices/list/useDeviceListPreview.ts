import { useFeatureAvailable } from '@/lib/featureMaturity';

/**
 * Whether the Devices page mounts the new list (`DeviceListView`): the hidden
 * key `device_list_v2`, which a platform administrator can switch on per
 * partner. `settled` is false until the answer is known; the page reads
 * nothing for either list before then.
 */
export function useDeviceListPreview(): { available: boolean; settled: boolean } {
  const preview = useFeatureAvailable('device_list_v2');
  return { available: preview.available, settled: preview.settled };
}
