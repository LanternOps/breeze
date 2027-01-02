import { describe, expect, it } from 'vitest';

import type { DeviceStatus } from '../../services/api';
import { deviceActionFailed, deviceActionQuestion, deviceActionResult } from './deviceActionCopy';
import { connectionStatus, deviceActionsFor, deviceStatusTone, deviceStatusWord, maintenanceText } from './deviceStatus';

describe('the word of a status', () => {
  it('is the web\'s word for each', () => {
    const words: Record<DeviceStatus, string> = {
      online: 'Online', offline: 'Offline', maintenance: 'Maintenance', decommissioned: 'Removed',
      quarantined: 'Quarantined', updating: 'Updating', pending: 'Pending', unknown: 'Unknown',
    };
    for (const [status, word] of Object.entries(words)) {
      expect(deviceStatusWord(status as DeviceStatus)).toBe(word);
    }
  });

  it('gives only offline the tone of a device that is down', () => {
    expect(deviceStatusTone('offline')).toBe('down');
    expect(deviceStatusTone('maintenance')).toBe('attention');
    expect(deviceStatusTone('online')).toBe('good');
    expect(deviceStatusTone('unknown')).toBe('none');
  });
});

describe('deviceActionsFor', () => {
  const now = Date.parse('2026-08-18T12:00:00Z');
  const offered = (status: DeviceStatus, lastSeen?: string) =>
    Object.entries(deviceActionsFor({ status, lastSeen }, now)).filter(([, on]) => on).map(([name]) => name);

  it('follows the status', () => {
    expect(offered('online')).toEqual(['reboot', 'shutdown']);
    expect(offered('offline')).toEqual(['wake']);
    expect(offered('quarantined')).toEqual(['reboot', 'wake']);
  });

  it('offers Shut down only for a device that is connected', () => {
    expect(offered('maintenance', '2026-08-18T11:55:00Z')).toContain('shutdown');
    expect(offered('maintenance', '2026-08-18T11:54:59Z')).toEqual(['reboot', 'wake']);
    expect(offered('maintenance')).toEqual(['reboot', 'wake']);
    expect(offered('updating')).toEqual(['reboot', 'wake']);
    expect(offered('pending')).toEqual(['reboot', 'wake']);
  });

  it('offers nothing for a removed device or one whose status is not known yet', () => {
    expect(offered('decommissioned')).toEqual([]);
    expect(offered('unknown')).toEqual([]);
  });

  it('leaves Wake to the server where it decided', () => {
    const wakeAvailability = { show: false, mode: 'm', state: 's', testWakeAllowed: false, flaggedTimeouts: false };
    expect(deviceActionsFor({ status: 'offline', wakeAvailability }).wake).toBe(false);
  });
});

describe('maintenance beside the connection', () => {
  const now = Date.parse('2026-08-18T12:00:00Z');
  const until = '2026-08-18T14:00:00Z';

  it('shows while the window runs, although each heartbeat writes online', () => {
    expect(maintenanceText({ status: 'online', maintenanceUntil: until }, now)).toBe(
      `In maintenance until ${new Date(until).toLocaleString()}.`
    );
    expect(maintenanceText({ status: 'online', maintenanceUntil: '2026-08-18T11:00:00Z' }, now)).toBeNull();
    expect(maintenanceText({ status: 'online', maintenanceUntil: null }, now)).toBeNull();
  });

  it('shows without an end where only the status says it, and never over quarantine', () => {
    expect(maintenanceText({ status: 'maintenance' }, now)).toBe('In maintenance.');
    expect(maintenanceText({ status: 'quarantined', maintenanceUntil: until }, now)).toBeNull();
  });

  it('leaves the connection to when the device was last seen', () => {
    expect(connectionStatus({ status: 'maintenance', lastSeen: '2026-08-18T11:58:00Z' }, now)).toBe('online');
    expect(connectionStatus({ status: 'maintenance', lastSeen: '2026-08-18T11:00:00Z' }, now)).toBe('offline');
    expect(connectionStatus({ status: 'updating' }, now)).toBe('updating');
  });
});

describe('the question before a device goes down', () => {
  it('has the web\'s words and the name of the device', () => {
    expect(deviceActionQuestion('shutdown', { name: 'Front desk', status: 'online' })).toEqual({
      title: 'Shut down device',
      message: 'Are you sure you want to shut down Front desk? The device will go offline and will need to be manually powered on again.',
      confirm: 'Shut down',
    });
    expect(deviceActionQuestion('reboot', { name: 'Front desk', status: 'online' })).toEqual({
      title: 'Reboot Device',
      message: 'Are you sure you want to reboot Front desk? This will temporarily disconnect the device and any active sessions.',
      confirm: 'Reboot',
    });
  });

  it('says when a reboot only waits', () => {
    expect(deviceActionQuestion('reboot', { name: 'X', status: 'maintenance' }).message).toContain('runs at its next check-in');
    expect(deviceActionQuestion('reboot', { name: 'X', status: 'quarantined' }).message).toContain('only after somebody approves the device');
  });

  it('says the same of a shutdown in maintenance, and of a reboot in every status but online', () => {
    for (const status of ['maintenance', 'updating', 'pending'] as const) {
      expect(deviceActionQuestion('reboot', { name: 'X', status }).message).toContain('is queued and runs at its next check-in');
    }
    expect(deviceActionQuestion('shutdown', { name: 'X', status: 'maintenance' }).message).toContain('is queued and runs at its next check-in');
    expect(deviceActionQuestion('shutdown', { name: 'X', status: 'online' }).message).not.toContain('queued');
  });
});

describe('the result of a command', () => {
  const told = (delivery?: string, over = {}) => deviceActionResult('shutdown', 'Front desk', { delivery, ...over });

  it('is worded from the delivery', () => {
    for (const delivery of ['delivered', 'queued_live']) {
      expect(told(delivery)).toEqual({ state: 'sent', title: 'Shut down sent', message: 'Shut down command sent to Front desk.' });
    }
    expect(told('queued_offline')).toMatchObject({ state: 'waiting', title: 'Shut down waits' });
    expect(told('queued_offline').message).toBe('The shutdown has not reached Front desk yet. It waits and runs when the device is back.');
    expect(told('indeterminate')).toMatchObject({ state: 'unclear', title: 'Not clear' });
    expect(told('indeterminate').message).toContain('whether the shutdown reached Front desk');
    expect(told('cancelled', { cancelReason: 'requester_access' })).toEqual({
      state: 'cancelled', title: 'Shut down cancelled',
      message: 'The shutdown was not sent to Front desk: the command was cancelled (requester_access).',
    });
  });

  it('says until when it waits', () => {
    const deliverBy = '2026-08-25T12:00:00Z';
    expect(told('queued_offline', { deliverBy }).message).toContain(`expires ${new Date(deliverBy).toLocaleString()}`);
  });

  it('claims no delivery that an answer does not name', () => {
    for (const delivery of [undefined, 'something_new']) {
      expect(told(delivery)).toMatchObject({ state: 'unclear' });
    }
  });

  it('without an answer is not a failure', () => {
    const unclear = {
      state: 'unclear', title: 'Not clear',
      message: 'No answer came back, so it is not known whether the shutdown reached Front desk. Look at the device before you send it again.',
    };
    expect(deviceActionFailed('shutdown', 'Front desk', Object.assign(new Error('Request timed out'), { name: 'FetchTimeoutError' }))).toEqual(unclear);
    expect(deviceActionFailed('shutdown', 'Front desk', new TypeError('Network request failed'))).toEqual(unclear);
    // The same list as for a ticket or a timer: a proxy gave up waiting.
    for (const statusCode of [408, 502, 504, 520, 522, 523, 524]) {
      expect(deviceActionFailed('shutdown', 'Front desk', { statusCode, message: 'x' })).toEqual(unclear);
    }
  });

  it('that the server refused is a failure with its reason', () => {
    expect(deviceActionFailed('reboot', 'Front desk', { statusCode: 409, message: 'A reboot is already waiting for this device' })).toEqual({
      state: 'failed', title: 'Failed', message: 'Front desk: A reboot is already waiting for this device',
    });
    expect(deviceActionFailed('reboot', 'X', { code: 'session_superseded', message: 'old' }).state).toBe('failed');
  });
});
