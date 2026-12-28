/**
 * The device's display name rides next to its hostname on the fleet security
 * reads (#14589). Both come from the `devices` row each read already joins under
 * the caller's org and site scope; no extra join or query is added, and the
 * hostname field stays.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.mock('../../db', () => ({
  db: { select: vi.fn() },
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: {},
  queueCommand: vi.fn(),
}));

vi.mock('../../services/securityPosture', () => ({
  listLatestSecurityPosture: vi.fn(async () => []),
}));

import { db } from '../../db';
import { devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { listStatusRows, listThreatRows, toStatusResponse, toThreatListItem, toThreatRow } from './helpers';

const ORG = '11111111-1111-4111-8111-111111111111';
const auth = {
  scope: 'organization',
  orgId: ORG,
  accessibleOrgIds: [ORG],
  orgCondition: (column: typeof devices.orgId) => eq(column, ORG),
  canAccessOrg: (id: string) => id === ORG,
} as unknown as AuthContext;

describe('fleet security reads carry the device display name (#14589)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('listStatusRows selects display name beside hostname and maps it through', async () => {
    let projection: Record<string, unknown> | undefined;
    vi.mocked(db.select).mockImplementation(((p: Record<string, unknown>) => {
      projection = p;
      return {
        from: () => ({
          leftJoin: () => ({
            where: () => Promise.resolve([
              { deviceId: 'd1', orgId: ORG, deviceName: 'pc-01', deviceDisplayName: 'Front desk', provider: 'defender', reportDeviceId: 'd1' },
            ]),
          }),
        }),
      };
    }) as never);

    const rows = await listStatusRows(auth);

    expect(projection?.deviceName).toBe(devices.hostname);
    expect(projection?.deviceDisplayName).toBe(devices.displayName);
    expect(rows[0]).toMatchObject({ deviceName: 'pc-01', deviceDisplayName: 'Front desk' });
  });

  it('listThreatRows selects display name beside hostname and maps it through', async () => {
    let projection: Record<string, unknown> | undefined;
    vi.mocked(db.select).mockImplementation(((p: Record<string, unknown>) => {
      projection = p;
      return {
        from: () => ({
          innerJoin: () => ({
            where: () => ({
              orderBy: () => Promise.resolve([
                { id: 't1', deviceId: 'd1', orgId: ORG, deviceName: 'pc-01', deviceDisplayName: null, provider: 'defender', threatName: 'x', severity: 'low', status: 'active', detectedAt: new Date() },
              ]),
            }),
          }),
        }),
      };
    }) as never);

    const rows = await listThreatRows(auth);

    expect(projection?.deviceName).toBe(devices.hostname);
    expect(projection?.deviceDisplayName).toBe(devices.displayName);
    // A device with no display name keeps null here; the web cell falls back to the hostname.
    expect(rows[0]).toMatchObject({ deviceName: 'pc-01', deviceDisplayName: null });
  });

  it('the response mappers keep the hostname and add the display name', () => {
    const status = toStatusResponse({
      deviceId: 'd1', orgId: ORG, deviceName: 'pc-01', deviceDisplayName: 'Front desk', os: 'windows', deviceState: 'online',
      provider: 'windows_defender', providerVersion: null, definitionsVersion: null, definitionsDate: null,
      realTimeProtection: true, threatCount: 0, firewallEnabled: true, encryptionStatus: 'encrypted',
      encryptionDetails: null, localAdminSummary: null, passwordPolicySummary: null, gatekeeperEnabled: null,
      lastScan: null, lastScanType: null, hasStatusRow: true,
    } as never);
    expect(status).toMatchObject({ deviceName: 'pc-01', deviceDisplayName: 'Front desk' });

    const threatRow = toThreatRow({
      id: 't1', deviceId: 'd1', deviceSiteId: null, orgId: ORG, deviceName: 'pc-01', deviceDisplayName: 'Front desk',
      provider: 'defender', threatName: 'x', threatType: null, severity: 'low', filePath: null, status: 'active',
      detectedAt: new Date(), resolvedAt: null, details: null,
    } as never);
    expect(toThreatListItem(threatRow)).toMatchObject({ deviceName: 'pc-01', deviceDisplayName: 'Front desk' });
  });
});
