import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { listStatusRowsMock, listThreatRowsMock } = vi.hoisted(() => ({
  listStatusRowsMock: vi.fn(),
  listThreatRowsMock: vi.fn(),
}));

vi.mock('./helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./helpers')>()),
  listStatusRows: listStatusRowsMock,
  listThreatRows: listThreatRowsMock,
}));

const pass = vi.hoisted(() => () => async (_c: unknown, next: () => Promise<void>) => next());
vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  requireScope: pass,
  requirePermission: pass,
}));

import { statusRoutes } from './status';
import { threatsRoutes } from './threats';

const NAMED = '22222222-2222-4222-8222-222222222222';
const BARE = '33333333-3333-4333-8333-333333333333';

const named = { deviceId: NAMED, deviceName: 'pc-01', deviceDisplayName: 'Front Desk' };
const bare = { deviceId: BARE, deviceName: 'pc-02', deviceDisplayName: null };

function statusRow(over: object) {
  return {
    orgId: 'org-1', os: 'windows', deviceState: 'online', provider: 'windows_defender',
    providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null, lastScanAt: null,
    lastScanType: null, realTimeProtection: true, threatCount: 0, firewallEnabled: true,
    encryptionStatus: 'encrypted', encryptionDetails: null, localAdminSummary: null,
    passwordPolicySummary: null, gatekeeperEnabled: null, ...over,
  };
}

function threatRow(over: object) {
  return {
    id: 'threat', orgId: 'org-1', provider: 'windows_defender', threatName: 'EICAR',
    threatType: 'malware', severity: 'high', status: 'active', filePath: '/tmp/x',
    detectedAt: new Date(), resolvedAt: null, resolvedBy: null, ...over,
  };
}

const app = new Hono();
app.use('*', async (c, next) => {
  c.set('auth' as never, { scope: 'organization', orgId: 'org-1', user: { id: 'user-1' } } as never);
  await next();
});
app.route('/', statusRoutes);
app.route('/', threatsRoutes);

describe.each(['/status', '/threats'])('GET %s search by device name (#14760)', (path) => {
  beforeEach(() => {
    listStatusRowsMock.mockResolvedValue([statusRow(named), statusRow(bare)]);
    listThreatRowsMock.mockResolvedValue([threatRow(named), threatRow(bare)]);
  });

  it.each([
    ['the display name, in any case', 'FRONT', [NAMED]],
    ['the hostname', 'pc-01', [NAMED]],
    ['the hostname of a device with no display name', 'PC-02', [BARE]],
    ['neither name', 'nowhere', []],
    ['a wildcard character, taken literally', '%', []],
  ])('matches %s', async (_label, search, expected) => {
    const res = await app.request(`${path}?search=${encodeURIComponent(search)}`);
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<{ deviceId: string }> };
    expect(body.data.map((row) => row.deviceId)).toEqual(expected);
  });
});
