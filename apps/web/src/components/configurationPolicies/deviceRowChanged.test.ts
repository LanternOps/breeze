import { describe, expect, it } from 'vitest';
import type { Device } from '../devices/deviceTypes';
import { deviceRowChanged } from './deviceRowChanged';

const device = (over: Partial<Device> = {}) => ({ id: 'd1', hostname: 'pc-1', displayName: 'Front desk', orgId: 'o1', status: 'online', ...over }) as Device;

describe('deviceRowChanged', () => {
  it('a device that is gone always counts', () => {
    expect(deviceRowChanged(null)).toBe(true);
  });
  it('the first look at a device changes nothing in the list', () => {
    expect(deviceRowChanged(device())).toBe(false);
  });
  it.each([
    ['another state of the connection', { status: 'offline' as const }, false],
    ['a new name', { displayName: 'Reception' }, true],
    ['another organization', { orgId: 'o2' }, true],
    ['its removal', { status: 'decommissioned' as const }, true],
  ])('%s', (_what, over, changed) => {
    expect(deviceRowChanged(device(over), device())).toBe(changed);
  });
});
