import { useCallback, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

import { reportInternalError } from '../../lib/errorReporting';
import { getDevices } from '../../services/api';
import { listOrganizations } from '../../services/systems';

import { createDeviceList, type DeviceList, type DeviceListSnapshot } from './deviceListCoordinator';

/** The device list of one organization or of all, read on focus and on return to the app. */
export function useDeviceList(
  orgId: string | null,
  orgName: string | null
): DeviceListSnapshot & Pick<DeviceList, 'setQuery' | 'setStatus' | 'refresh' | 'loadMore'> {
  const create = () =>
    createDeviceList({
      orgId,
      orgName,
      read: getDevices,
      organizations: listOrganizations,
      report: (reason) => reportInternalError(reason, 'devices-list'),
    });
  // Another organization is another list: none of the old rows may stay.
  const [held, setHeld] = useState(() => ({ orgId, list: create() }));
  let { list } = held;
  if (held.orgId !== orgId) {
    list = create();
    setHeld({ orgId, list });
  }
  const snapshot = useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);

  useFocusEffect(
    useCallback(() => {
      void list.refresh();
      const subscription = AppState.addEventListener('change', (next) => {
        if (next === 'active') void list.refresh();
      });
      return () => {
        subscription.remove();
        list.pause();
      };
    }, [list])
  );

  const { setQuery, setStatus, refresh, loadMore } = list;
  return { ...snapshot, setQuery, setStatus, refresh, loadMore };
}
