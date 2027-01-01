import { describe, expect, it, vi } from 'vitest';

vi.mock('../../services/api', () => ({
  mapStatus: (s: string | null) => (s === 'maintenance' ? s : 'unknown'),
}));

import { alertFromSearch, deviceFromSearch } from './searchTargets';

const found = (meta: object = {}) =>
  ({
    kind: 'alert', id: 'a1', title: 'Disk full', subtitle: '',
    meta: { orgId: 'o1', severity: 'info', status: 'resolved', deviceId: 'd1', deviceName: 'PC', message: null, triggeredAt: null, ...meta },
  }) as Parameters<typeof alertFromSearch>[0];

describe('alertFromSearch', () => {
  it('keeps the status: a resolved alert is not an acknowledged one', () => {
    expect(alertFromSearch(found())).toMatchObject({ status: 'resolved', acknowledged: false, organizationId: 'o1' });
    expect(alertFromSearch(found({ status: 'acknowledged' })).acknowledged).toBe(true);
  });

  it('keeps the severity, and never makes up a date', () => {
    expect(alertFromSearch(found())).toMatchObject({ severity: 'info', createdAt: '' });
  });
});

describe('deviceFromSearch', () => {
  it("takes the server's status", () => {
    const result = {
      kind: 'device', id: 'd1', title: '', subtitle: '',
      meta: { orgId: 'o1', siteId: null, hostname: 'PC-1', displayName: ' ', osType: null, status: 'maintenance', lastSeenAt: null, siteName: null },
    } as Parameters<typeof deviceFromSearch>[0];
    expect(deviceFromSearch(result)).toMatchObject({ status: 'maintenance', name: 'PC-1' });
  });
});
