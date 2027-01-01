import { configureStore } from '@reduxjs/toolkit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ acknowledge: vi.fn(), resolve: vi.fn(), list: vi.fn() }));
vi.mock('../services/api', () => ({ getAlerts: h.list, acknowledgeAlert: h.acknowledge, resolveAlert: h.resolve }));

import type { Alert } from '../services/api';
import alertsReducer, { acknowledgeAlertAsync, fetchAlerts, resolveAlertAsync } from './alertsSlice';

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', title: 't', message: '', severity: 'high', type: 'alert', status: 'active',
  deviceName: 'PC-1', acknowledged: false, createdAt: '', updatedAt: '', ...over,
});

async function loaded() {
  h.list.mockResolvedValue([alert(), alert({ id: 'a2' })]);
  const store = configureStore({ reducer: { alerts: alertsReducer } });
  await store.dispatch(fetchAlerts() as never);
  return store;
}

beforeEach(() => vi.clearAllMocks());

describe('the list of open alerts', () => {
  it('keeps the device name when an alert is acknowledged', async () => {
    const store = await loaded();
    h.acknowledge.mockResolvedValue(alert({ status: 'acknowledged', acknowledged: true, deviceName: undefined }));
    await store.dispatch(acknowledgeAlertAsync('a1'));
    expect(store.getState().alerts.alerts[0]).toMatchObject({ status: 'acknowledged', deviceName: 'PC-1' });
  });

  it('drops a resolved alert and passes the note on', async () => {
    const store = await loaded();
    h.resolve.mockResolvedValue(alert({ status: 'resolved' }));
    await store.dispatch(resolveAlertAsync({ alertId: 'a1', note: 'done' }));
    expect(h.resolve).toHaveBeenCalledWith('a1', 'done');
    expect(store.getState().alerts.alerts.map((a) => a.id)).toEqual(['a2']);
  });

  it("keeps the alert and gives the server's reason when resolving fails", async () => {
    const store = await loaded();
    h.resolve.mockRejectedValue({ message: 'Permission denied' });
    await expect(store.dispatch(resolveAlertAsync({ alertId: 'a1' })).unwrap()).rejects.toBe('Permission denied');
    expect(store.getState().alerts.alerts).toHaveLength(2);
  });
});
