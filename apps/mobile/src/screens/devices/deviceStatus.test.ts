import { describe, expect, it } from 'vitest';

import type { DeviceStatus } from '../../services/api';
import { deviceActionQuestion, deviceActionSent } from './deviceActionCopy';
import { deviceActionsFor, deviceStatusTone, deviceStatusWord } from './deviceStatus';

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
  const offered = (status: DeviceStatus) =>
    Object.entries(deviceActionsFor({ status })).filter(([, on]) => on).map(([name]) => name);

  it('follows the status', () => {
    expect(offered('online')).toEqual(['reboot', 'shutdown']);
    expect(offered('maintenance')).toEqual(['reboot', 'shutdown', 'wake']);
    expect(offered('offline')).toEqual(['wake']);
    expect(offered('quarantined')).toEqual(['reboot', 'wake']);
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

  it('says the same of a shutdown, and of every status but online', () => {
    for (const status of ['maintenance', 'updating', 'pending'] as const) {
      for (const action of ['reboot', 'shutdown'] as const) {
        expect(deviceActionQuestion(action, { name: 'X', status }).message).toContain('is queued and runs at its next check-in');
        expect(deviceActionSent(action, { name: 'X', status }).message).toContain('queued for X');
      }
    }
    expect(deviceActionQuestion('shutdown', { name: 'X', status: 'online' }).message).not.toContain('queued');
  });

  it('names the device in the result', () => {
    expect(deviceActionSent('shutdown', { name: 'Front desk', status: 'online' }).message).toBe('Shut down command sent to Front desk.');
    expect(deviceActionSent('reboot', { name: 'Front desk', status: 'maintenance' }).message).toBe('Reboot queued for Front desk.');
  });
});
