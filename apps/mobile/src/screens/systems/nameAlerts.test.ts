import { describe, expect, it } from 'vitest';

import type { Alert, Device } from '../../services/api';
import { nameAlerts } from './nameAlerts';

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: 'a1', title: 't', message: '', severity: 'high', type: 'alert', acknowledged: false,
  organizationId: 'o1', deviceId: 'd1', deviceName: 'PC-1', createdAt: '', updatedAt: '', ...over,
});
const device = (over: Partial<Device> = {}): Device => ({
  id: 'd1', name: 'Front desk', status: 'online', createdAt: '', updatedAt: '', ...over,
});

describe('nameAlerts', () => {
  it('adds the organization and the name the device list shows', () => {
    expect(nameAlerts([alert()], [{ id: 'o1', name: 'Example Org' }], [device()])[0]).toMatchObject({
      organizationName: 'Example Org', deviceName: 'Front desk',
    });
  });

  it('takes the organization from a device where the list of organizations did not load', () => {
    const rows = [device({ id: 'd2', organizationId: 'o1', organizationName: 'Example Org' })];
    expect(nameAlerts([alert()], [], rows)[0]).toMatchObject({ organizationName: 'Example Org', deviceName: 'PC-1' });
  });

  it('keeps the host name, and no name at all, where nothing is known', () => {
    expect(nameAlerts([alert()], [], [])[0]).toMatchObject({ organizationName: undefined, deviceName: 'PC-1' });
  });
});
