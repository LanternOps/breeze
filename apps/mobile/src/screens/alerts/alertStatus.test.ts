import { describe, expect, it } from 'vitest';

import type { Alert, AlertStatus } from '../../services/api';
import {
  actionRefused,
  alertReadFailure,
  alertStatusOf,
  alertStatusWord,
  applyAnswer,
  canAcknowledge,
  canResolve,
  deviceOfAlert,
  handledValue,
  mergeAlert,
} from './alertStatus';

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', title: 'Disk full', message: 'm', severity: 'high', type: 'alert', status: 'active',
  deviceId: 'd1', deviceName: 'Front desk', organizationName: 'Example Org',
  acknowledged: false, createdAt: '2026-08-18T00:00:00Z', updatedAt: '2026-08-18T00:00:00Z', ...over,
});

describe('status and buttons', () => {
  it('offers each action from the statuses the server takes it from', () => {
    const offered = (status: AlertStatus | null) => [canAcknowledge(status), canResolve(status)];
    expect(offered('active')).toEqual([true, true]);
    expect(offered('acknowledged')).toEqual([false, true]);
    expect(offered('suppressed')).toEqual([false, true]);
    expect(offered('resolved')).toEqual([false, false]);
    expect(offered('dismissed')).toEqual([false, false]);
    expect(offered(null)).toEqual([false, false]);
  });

  it('does not take a card without a status for an active alert', () => {
    expect(alertStatusOf({ acknowledged: false })).toBeNull();
    expect(alertStatusOf({ acknowledged: true })).toBe('acknowledged');
    expect(alertStatusOf({ acknowledged: false, status: 'resolved' })).toBe('resolved');
    expect(alertStatusWord('resolved')).toBe('Resolved');
  });
});

describe('mergeAlert', () => {
  it('takes the state from the record and keeps a name only the list knew', () => {
    const record = alert({ status: 'resolved', deviceName: undefined, organizationName: undefined, title: 'New title' });
    expect(mergeAlert(alert(), record)).toMatchObject({
      status: 'resolved', title: 'New title', deviceName: 'Front desk', organizationName: 'Example Org',
    });
  });

  it('keeps the category, which only the inbox sends', () => {
    expect(mergeAlert(alert({ category: 'Disk' }), alert()).category).toBe('Disk');
  });

  it('never mixes two alerts or two devices', () => {
    const row = alert();
    expect(mergeAlert(row, alert({ id: 'a2', status: 'resolved' }))).toBe(row);
    expect(mergeAlert(row, alert({ deviceId: 'd2', deviceName: undefined })).deviceName).toBeUndefined();
  });
});

describe('applyAnswer', () => {
  it('changes the state and keeps the names, which the answer does not have', () => {
    const answer = alert({ status: 'acknowledged', acknowledged: true, acknowledgedAt: 'x', deviceName: undefined, organizationName: undefined });
    const shown = applyAnswer(alert(), answer);
    expect(shown).toMatchObject({ status: 'acknowledged', acknowledged: true, acknowledgedAt: 'x', deviceName: 'Front desk', organizationName: 'Example Org' });
    expect(shown.metadata?.status).toBe('acknowledged');
  });
});

describe('applyAnswer and the people', () => {
  it('does not put the name of one person behind the action of another', () => {
    const before = alert({ acknowledgedBy: 'u2', acknowledgedByName: 'Tech Two' });
    const mine = applyAnswer(before, alert({ status: 'acknowledged', acknowledgedBy: 'u1' }));
    expect(mine.acknowledgedByName).toBeUndefined();
    const resolved = applyAnswer(before, alert({ status: 'resolved', acknowledgedBy: 'u2' }));
    expect(resolved.acknowledgedByName).toBe('Tech Two');
  });
});

describe('actionRefused', () => {
  it('says who was faster', () => {
    const now = alert({ status: 'acknowledged', acknowledged: true, acknowledgedBy: 'u2', acknowledgedByName: 'Tech Two' });
    expect(actionRefused('acknowledge', now, 'Alert is already acknowledged', 'u1')).toEqual({
      title: 'Already acknowledged', message: 'Tech Two has acknowledged this alert.', settled: true,
    });
  });

  it('names who dismissed it', () => {
    const now = alert({ status: 'dismissed', dismissedBy: 'u2', dismissedByName: 'Tech Two' });
    expect(actionRefused('resolve', now, 'x', 'u1').message).toBe('Tech Two has dismissed this alert.');
  });

  it('says only that it is handled where the answer has no name', () => {
    expect(actionRefused('resolve', alert({ status: 'dismissed' }), 'x', 'u1')).toEqual({
      title: 'Already dismissed', message: 'This alert is already dismissed.', settled: true,
    });
  });

  it('a request that timed out but was carried out is done', () => {
    const now = alert({ status: 'resolved', resolvedBy: 'u1', resolvedByName: 'Tech One' });
    expect(actionRefused('resolve', now, 'timeout', 'u1')).toMatchObject({ title: 'Resolved', settled: true });
  });

  it('gives the reason of the server, which the thunk passes on as a text', () => {
    expect(actionRefused('acknowledge', alert(), 'Permission denied', 'u1')).toEqual({
      title: 'Failed', message: 'Permission denied', settled: false,
    });
    expect(actionRefused('resolve', null, new Error('No connection'), 'u1').message).toBe('No connection');
    expect(actionRefused('resolve', null, undefined, null).message).toBe('Could not resolve.');
  });

  it('an alert that was acknowledged meanwhile can still be resolved, so that refusal is a failure', () => {
    expect(actionRefused('resolve', alert({ status: 'acknowledged' }), 'Server error', 'u1').settled).toBe(false);
  });
});

describe('the rest of the page', () => {
  it('names a person only where the answer has one', () => {
    expect(handledValue('Tech One', '5m ago')).toBe('Tech One · 5m ago');
    expect(handledValue(undefined, '5m ago')).toBe('5m ago');
  });

  it('tells an alert that is gone from a read that failed', () => {
    expect(alertReadFailure(null)).toBeNull();
    expect(alertReadFailure({ statusCode: 404 })?.gone).toBe(true);
    expect(alertReadFailure(new Error('x'))?.gone).toBe(false);
  });

  it('opens the device of the alert without claiming a status', () => {
    expect(deviceOfAlert(alert())).toMatchObject({ id: 'd1', name: 'Front desk', status: 'unknown' });
    expect(deviceOfAlert(alert({ deviceId: undefined }))).toBeNull();
  });
});
