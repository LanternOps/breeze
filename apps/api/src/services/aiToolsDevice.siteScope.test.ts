import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn() },
}));
vi.mock('./brainDeviceContext', () => ({
  getActiveDeviceContext: vi.fn(), getAllDeviceContext: vi.fn(),
  createDeviceContext: vi.fn(), resolveDeviceContext: vi.fn(),
}));

import { db } from '../db';
import { registerDeviceTools } from './aiToolsDevice';
import { createDeviceContext } from './brainDeviceContext';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';

const mockDb = db as unknown as { select: ReturnType<typeof vi.fn>; execute: ReturnType<typeof vi.fn> };
const createDeviceContextMock = createDeviceContext as unknown as ReturnType<typeof vi.fn>;
function handlerFor(name: string): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerDeviceTools(reg);
  return reg.get(name)!.handler;
}
function makeAuth(allowedSiteIds?: string[]): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: {} as any, partnerId: null, orgId: 'org-1', scope: 'organization',
    accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true,
    allowedSiteIds, canAccessSite: (s) => (!allowedSiteIds ? true : !!s && allowedSiteIds.includes(s)),
  };
}

describe('query_devices — site narrowing (cross-site enumeration)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns empty for a site-restricted caller with no in-scope devices, without enumerating', async () => {
    let listRan = false;
    mockDb.select.mockImplementation((cols?: unknown) => {
      // resolveSiteAllowedDeviceIds selects { id, siteId }
      if (cols && typeof cols === 'object' && 'id' in (cols as object) && 'siteId' in (cols as object) && Object.keys(cols as object).length === 2) {
        return { from: () => ({ where: () => Promise.resolve([{ id: 'd1', siteId: 'site-FORBIDDEN' }]) }) };
      }
      listRan = true;
      return { from: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) }) };
    });
    const r = await handlerFor('query_devices')({}, makeAuth(['site-A']));
    const parsed = JSON.parse(r);
    expect(parsed.total).toBe(0);
    expect(parsed.showing).toBe(0);
    expect(listRan).toBe(false);
  });

  it('narrows across every org the caller reaches, not just the first one (#10396, #11677)', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    let scanWhere: unknown;
    let listRan = false;
    mockDb.select.mockImplementation((cols?: unknown) => {
      if (cols && typeof cols === 'object' && 'id' in (cols as object) && 'siteId' in (cols as object) && Object.keys(cols as object).length === 2) {
        return { from: () => ({ where: (w: unknown) => { scanWhere = w; return Promise.resolve([{ id: 'd2', siteId: 'site-A' }]); } }) };
      }
      if (cols && typeof cols === 'object' && 'count' in (cols as object)) {
        return { from: () => ({ where: () => Promise.resolve([{ count: 1 }]) }) };
      }
      listRan = true;
      return { from: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([{ id: 'd2', hostname: 'h' }]) }) }) }) }) }) };
    });
    const auth = { ...makeAuth(['site-A']), orgId: null, accessibleOrgIds: ['org-1', 'org-2'] } as AuthContext;
    await handlerFor('query_devices')({}, auth);
    expect(listRan).toBe(true);
    const params = new PgDialect().sqlToQuery(scanWhere as never).params;
    expect(params).toEqual(['org-1', 'org-2']);
  });

  it('a site-restricted caller with no org list gets an empty page, never an un-narrowed list (#11677)', async () => {
    let listRan = false;
    mockDb.select.mockImplementation(() => {
      listRan = true;
      return { from: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([{ id: 'd9', hostname: 'h' }]) }) }) }) }), where: () => Promise.resolve([{ count: 1 }]) }) };
    });
    const auth = { ...makeAuth(['site-A']), orgId: null, accessibleOrgIds: null } as AuthContext;
    const parsed = JSON.parse(await handlerFor('query_devices')({}, auth));
    expect(parsed.total).toBe(0);
    expect(listRan).toBe(false);
  });

  it('unrestricted caller enumerates normally (no regression)', async () => {
    mockDb.select.mockImplementation((cols?: unknown) => {
      if (cols && typeof cols === 'object' && 'count' in (cols as object)) {
        return { from: () => ({ where: () => Promise.resolve([{ count: 1 }]) }) };
      }
      return { from: () => ({ leftJoin: () => ({ where: () => ({ orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve([{ id: 'd1', hostname: 'h' }]) }) }) }) }) }) };
    });
    const r = await handlerFor('query_devices')({}, makeAuth(undefined));
    const parsed = JSON.parse(r);
    expect(parsed.showing).toBe(1);
  });
});

describe('get_device_details — public device projection', () => {
  beforeEach(() => vi.clearAllMocks());

  const device = {
    id: 'd1', orgId: 'org-1', siteId: 'site-A', hostname: 'host-a', status: 'online',
    agentTokenHash: 'current-agent-hash', previousTokenHash: 'previous-agent-hash',
    pendingTokenHash: 'pending-agent-hash', pendingWatchdogTokenHash: 'pending-watchdog-hash',
    pendingHelperTokenHash: 'pending-helper-hash', pendingTokenExpiresAt: new Date('2030-01-01'),
    mtlsCertCfId: 'internal-cert-id', agentTokenSuspendedReason: 'internal-reason',
  };

  function limited(rows: unknown[]) {
    return { from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }) };
  }

  it('returns operational fields but no verifier, mTLS, or suspension fields for an allowed device', async () => {
    mockDb.select
      .mockReturnValueOnce(limited([device]))
      .mockReturnValueOnce(limited([]))
      .mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve([]) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve([]) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) })
      // #5351 memory modules (slot-ordered)
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }) })
      // #8134 physical placement
      .mockReturnValueOnce(limited([]))
      // #13096 stored volume forecasts
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) })
      .mockReturnValueOnce(limited([{ name: 'Allowed site' }]));

    const parsed = JSON.parse(await handlerFor('get_device_details')({ deviceId: 'd1' }, makeAuth(['site-A'])));
    expect(parsed.device).toMatchObject({ id: 'd1', hostname: 'host-a', siteName: 'Allowed site' });
    for (const key of [
      'agentTokenHash', 'previousTokenHash', 'pendingTokenHash', 'pendingWatchdogTokenHash',
      'pendingHelperTokenHash', 'pendingTokenExpiresAt', 'mtlsCertCfId', 'agentTokenSuspendedReason',
    ]) expect(parsed.device).not.toHaveProperty(key);
  });

  it('caps network interfaces and disks at 16 and reports the real counts (A-W05 5c)', async () => {
    const nics = Array.from({ length: 20 }, (_, i) => ({ id: `nic${i}`, deviceId: 'd1', interfaceName: `eth${i}` }));
    const diskRows = Array.from({ length: 20 }, (_, i) => ({ id: `disk${i}`, deviceId: 'd1', mountPoint: `/mnt${i}` }));
    mockDb.select
      .mockReturnValueOnce(limited([device]))
      .mockReturnValueOnce(limited([]))
      .mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(nics) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(diskRows) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) })
      // #5351 memory modules (slot-ordered)
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => Promise.resolve([]) }) }) })
      // #8134 physical placement
      .mockReturnValueOnce(limited([]))
      // #13096 stored volume forecasts
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: () => Promise.resolve([]) }) }) }) })
      .mockReturnValueOnce(limited([{ name: 'Allowed site' }]));

    const parsed = JSON.parse(await handlerFor('get_device_details')({ deviceId: 'd1' }, makeAuth(['site-A'])));
    expect(parsed.networkInterfaces).toHaveLength(16);
    expect(parsed.networkInterfaceCount).toBe(20);
    expect(parsed.disks).toHaveLength(16);
    expect(parsed.diskCount).toBe(20);
    for (const row of [...parsed.networkInterfaces, ...parsed.disks] as Record<string, unknown>[]) {
      expect(Object.values(row).every((v) => typeof v !== 'object' || v === null)).toBe(true);
    }
  });

  it('returns an opaque denial for a hidden-site device before subsidiary reads', async () => {
    mockDb.select.mockReturnValueOnce(limited([{ ...device, siteId: 'site-hidden' }]));
    const result = await handlerFor('get_device_details')({ deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('not found or access denied');
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });

  it('returns the same opaque denial when the org-scoped lookup finds no row', async () => {
    mockDb.select.mockReturnValueOnce(limited([]));
    const result = await handlerFor('get_device_details')({ deviceId: 'd1' }, makeAuth(['site-A']));
    expect(result).toContain('not found or access denied');
    expect(mockDb.select).toHaveBeenCalledTimes(1);
  });
});

describe('set_device_context — per-device site gating (write path)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('denies writing context for a device in a forbidden site, without calling createDeviceContext', async () => {
    // verifyDeviceAccess does db.select().from(devices)...; the device exists in
    // the org but lives in a forbidden site.
    mockDb.select.mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'd1', siteId: 'site-FORBIDDEN', status: 'online' }]) }) }) });
    const r = await handlerFor('set_device_context')(
      { deviceId: 'd1', contextType: 'issue', summary: 'note' },
      makeAuth(['site-A']),
    );
    expect(r).toContain('access denied');
    expect(createDeviceContextMock).not.toHaveBeenCalled();
  });

  it('unrestricted caller writes context normally (no regression)', async () => {
    mockDb.select.mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: 'd1', siteId: 'site-Z', status: 'online' }]) }) }) });
    createDeviceContextMock.mockResolvedValue({ id: 'ctx-1' });
    const r = await handlerFor('set_device_context')(
      { deviceId: 'd1', contextType: 'issue', summary: 'note' },
      makeAuth(undefined),
    );
    expect(r).not.toContain('access denied');
    expect(createDeviceContextMock).toHaveBeenCalled();
  });
});

describe('manage_tags list — site narrowing (tag enumeration)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('site-restricted caller with no in-scope devices gets no tags, without scanning all devices', async () => {
    let executed = false;
    mockDb.select.mockReturnValue({ from: () => ({ where: () => Promise.resolve([{ id: 'd1', siteId: 'site-FORBIDDEN' }]) }) });
    mockDb.execute.mockImplementation(() => { executed = true; return Promise.resolve([]); });
    const r = await handlerFor('manage_tags')({ action: 'list' }, makeAuth(['site-A']));
    const parsed = JSON.parse(r);
    expect(parsed.total).toBe(0);
    expect(executed).toBe(false);
  });
});
