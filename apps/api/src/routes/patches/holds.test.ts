import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Work registered to run after the request transaction commits. Run at once unless a test holds it,
// so it can see that nothing was published before the commit.
const afterCommit = vi.hoisted(() => ({ hold: false, pending: [] as Array<{ label: string; work: () => unknown }> }));
vi.mock('../../db', () => ({
  db: {
    execute: vi.fn(),
  },
  runAfterDbContextCommit: vi.fn((label: string, work: () => unknown) => {
    if (afterCommit.hold) afterCommit.pending.push({ label, work });
    else void work();
  }),
}));

// The read helper's own branch logic is covered in db/partnerAxisRead tests; here
// it only has to receive the server-derived partner and run the read.
vi.mock('../../db/partnerAxisRead', () => ({
  readOwnPartnerAxisRows: vi.fn(async (_partnerId: string, fn: () => Promise<unknown>) => fn()),
}));

// Mirror prod gate semantics: requireScope refuses a scope it was not given,
// requirePermission refuses a permission the caller lacks, requireMfa throws.
let grantedPermissions: string[] = ['devices:read', 'devices:execute'];
let mfaSatisfied = true;
vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    if (!scopes.includes(c.get('auth')?.scope)) {
      return c.json({ error: 'Insufficient scope' }, 403);
    }
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (!grantedPermissions.includes(`${resource}:${action}`)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => {
    if (!mfaSatisfied) {
      throw new HTTPException(403, { message: 'MFA required' });
    }
    return next();
  }),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
  },
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/patchHolds/events', () => ({
  publishVersionHoldEvent: vi.fn(async () => undefined),
}));

vi.mock('./helpers', () => ({
  resolvePartnerIdForOrg: vi.fn(async () => null),
}));

import { holdsRoutes } from './holds';
import { db } from '../../db';
import { readOwnPartnerAxisRows } from '../../db/partnerAxisRead';
import { writeRouteAudit } from '../../services/auditEvents';
import { publishVersionHoldEvent } from '../../services/patchHolds/events';
import { resolvePartnerIdForOrg } from './helpers';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../../services/partnerWideAccess';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_PARTNER_ID = '99999999-9999-4999-8999-999999999999';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const HOLDER_ID = '44444444-4444-4444-8444-444444444444';
const ROW_ID = '55555555-5555-4555-8555-555555555555';

const PARTNER_ONLY_KEYS = ['damagedDevices', 'failedDevices', 'note', 'heldBy'] as const;

type TestAuth = {
  scope: 'organization' | 'partner' | 'system';
  partnerId: string | null;
  orgId: string | null;
  partnerOrgAccess?: 'all' | 'selected' | 'none' | null;
  accessibleOrgIds: string[] | null;
};

const ORG_USER: TestAuth = { scope: 'organization', partnerId: PARTNER_ID, orgId: ORG_ID, accessibleOrgIds: [ORG_ID] };
const PARTNER_LIMITED: TestAuth = { scope: 'partner', partnerId: PARTNER_ID, orgId: null, partnerOrgAccess: 'selected', accessibleOrgIds: [ORG_ID] };
const PARTNER_WIDE: TestAuth = { scope: 'partner', partnerId: PARTNER_ID, orgId: null, partnerOrgAccess: 'all', accessibleOrgIds: [ORG_ID] };
const SYSTEM_USER: TestAuth = { scope: 'system', partnerId: null, orgId: null, partnerOrgAccess: null, accessibleOrgIds: null };

function mountApp(auth: TestAuth) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    (c as any).set('auth', { user: { id: USER_ID, email: 'tech@example.test' }, ...auth });
    await next();
  });
  app.route('/patches', holdsRoutes);
  return app;
}

const dialect = new PgDialect();
function renderSql(call: unknown): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(call as SQL);
}

function heldDbRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    source: 'winget',
    package_id: 'Mozilla.Firefox',
    version: '128.0.1',
    state: 'held',
    origin: 'manual',
    reason_code: 'manual',
    expires_at: null,
    released_at: null,
    damaged_devices: 3,
    failed_devices: 1,
    note: 'breaks the PDF plugin',
    created_by: HOLDER_ID,
    released_by: null,
    held_by_name: 'Pat Tech',
    name: 'Firefox',
    cve_ids: ['CVE-2026-0001'],
    inserted: true,
    updated_at: new Date('2026-12-19T00:00:00Z'),
    ...overrides,
  };
}

function postJson(app: Hono, body: unknown, query = '') {
  return app.request(`/patches/held-versions${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('GET /patches/held-versions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.execute).mockReset();
    // Any read a test does not script (the advisory read, #14135) finds nothing.
    vi.mocked(db.execute).mockResolvedValue([] as never);
    grantedPermissions = ['devices:read', 'devices:execute'];
    mfaSatisfied = true;
  });

  it('lists held versions for an organization-scoped user without the partner-wide keys', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow()] as never);

    const res = await mountApp(ORG_USER).request('/patches/held-versions');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    const row = body.data[0];
    expect(row).toMatchObject({
      provider: 'winget',
      packageId: 'Mozilla.Firefox',
      version: '128.0.1',
      name: 'Firefox',
      reasonCode: 'manual',
      origin: 'manual',
      expiresAt: null,
      fixesCves: ['CVE-2026-0001'],
    });
    for (const key of PARTNER_ONLY_KEYS) {
      expect(Object.keys(row)).not.toContain(key);
    }
    // The org's own partner, from the verified token, pins the read.
    expect(readOwnPartnerAxisRows).toHaveBeenCalledWith(PARTNER_ID, expect.any(Function));
    const rendered = renderSql(vi.mocked(db.execute).mock.calls[0]![0]);
    expect(rendered.params).toContain(PARTNER_ID);
    expect(rendered.sql).toMatch(/state = 'held'/);
    expect(rendered.sql).toMatch(/expires_at IS NULL OR h\.expires_at > now\(\)/);
  });

  it('derives an organization-scoped caller\'s partner from the org when the token carries none', async () => {
    vi.mocked(resolvePartnerIdForOrg).mockResolvedValueOnce(PARTNER_ID);
    vi.mocked(db.execute).mockResolvedValueOnce([] as never);

    const res = await mountApp({ ...ORG_USER, partnerId: null }).request('/patches/held-versions');

    expect(res.status).toBe(200);
    expect(resolvePartnerIdForOrg).toHaveBeenCalledWith(ORG_ID);
    expect(readOwnPartnerAxisRows).toHaveBeenCalledWith(PARTNER_ID, expect.any(Function));
  });

  it('omits the partner-wide keys for a partner user limited to selected organizations', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow()] as never);

    const res = await mountApp(PARTNER_LIMITED).request('/patches/held-versions');

    expect(res.status).toBe(200);
    const row = (await res.json()).data[0];
    expect(row.reasonCode).toBe('manual');
    for (const key of PARTNER_ONLY_KEYS) {
      expect(Object.keys(row)).not.toContain(key);
    }
  });

  it('includes counts, note and holder for a partner-wide user', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow()] as never);

    const res = await mountApp(PARTNER_WIDE).request('/patches/held-versions');

    expect(res.status).toBe(200);
    const row = (await res.json()).data[0];
    expect(row).toMatchObject({
      damagedDevices: 3,
      failedDevices: 1,
      note: 'breaks the PDF plugin',
      heldBy: { id: HOLDER_ID, name: 'Pat Tech' },
    });
  });

  it('returns heldBy null and fixesCves [] when there is no holder or matching patch', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([
      heldDbRow({ created_by: null, held_by_name: null, cve_ids: null, name: null, origin: 'auto', reason_code: 'removes_app' }),
    ] as never);

    const res = await mountApp(PARTNER_WIDE).request('/patches/held-versions');

    const row = (await res.json()).data[0];
    expect(row.heldBy).toBeNull();
    expect(row.fixesCves).toEqual([]);
    expect(row.name).toBeNull();
  });

  it('refuses a partner user asking for another partner', async () => {
    const res = await mountApp(PARTNER_WIDE).request(`/patches/held-versions?partnerId=${OTHER_PARTNER_ID}`);
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('requires a partnerId for a system-scope caller with no partner of its own', async () => {
    const res = await mountApp(SYSTEM_USER).request('/patches/held-versions');
    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('reads the named partner for a system-scope caller', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow()] as never);

    const res = await mountApp(SYSTEM_USER).request(`/patches/held-versions?partnerId=${OTHER_PARTNER_ID}`);

    expect(res.status).toBe(200);
    expect(readOwnPartnerAxisRows).toHaveBeenCalledWith(OTHER_PARTNER_ID, expect.any(Function));
    expect((await res.json()).data[0].heldBy).toEqual({ id: HOLDER_ID, name: 'Pat Tech' });
  });

  it('refuses a caller without devices:read', async () => {
    grantedPermissions = ['devices:execute'];
    const res = await mountApp(PARTNER_WIDE).request('/patches/held-versions');
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  describe('instance advisories (#14135)', () => {
    const advisoryDbRow = (overrides: Record<string, unknown> = {}) => ({
      source: 'winget', package_id: 'Zoom.Zoom', version: '6.5.0', severity: 'removes_app',
      expires_at: new Date('2027-01-19T00:00:00Z'), name: 'Zoom', ...overrides,
    });

    it.each([['an organization-scoped', ORG_USER], ['a partner-wide', PARTNER_WIDE]])(
      'gives %s caller an advisory row with exactly seven keys',
      async (_label, user) => {
        vi.mocked(db.execute)
          .mockResolvedValueOnce([heldDbRow()] as never)
          .mockResolvedValueOnce([advisoryDbRow()] as never)
          .mockResolvedValueOnce([] as never);
        const res = await mountApp(user).request('/patches/held-versions');
        expect(res.status).toBe(200);
        const rows = (await res.json()).data as Array<Record<string, unknown>>;
        const advisory = rows.find((r) => r.origin === 'advisory')!;
        expect(Object.keys(advisory).sort()).toEqual(['expiresAt', 'name', 'origin', 'packageId', 'provider', 'severity', 'version']);
        expect(advisory).toEqual({
          provider: 'winget', packageId: 'Zoom.Zoom', name: 'Zoom', version: '6.5.0', origin: 'advisory',
          severity: 'removes_app', expiresAt: '2027-01-19T00:00:00.000Z',
        });
      },
    );

    it('reads only active, unexpired advisories for packages in the partner\'s fleet', async () => {
      vi.mocked(db.execute).mockResolvedValueOnce([] as never);
      await mountApp(ORG_USER).request('/patches/held-versions');
      const advisorySql = renderSql(vi.mocked(db.execute).mock.calls[1]![0]);
      expect(advisorySql.sql).toContain("a.state = 'active'");
      expect(advisorySql.sql).toContain('a.expires_at > now()');
      expect(advisorySql.sql).toMatch(/JOIN device_patches dp/);
      expect(advisorySql.params).toContain(PARTNER_ID);
      // Nothing listed, so no release read.
      expect(db.execute).toHaveBeenCalledTimes(2);
    });

    it('drops an advisory the partner released, case-insensitively', async () => {
      vi.mocked(db.execute)
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([advisoryDbRow(), advisoryDbRow({ version: '6.5.1' })] as never)
        .mockResolvedValueOnce([{ key: 'zoom.zoom|6.5.0' }] as never);
      const res = await mountApp(PARTNER_WIDE).request('/patches/held-versions');
      const rows = (await res.json()).data as Array<Record<string, unknown>>;
      expect(rows.map((r) => r.version)).toEqual(['6.5.1']);
      const releasedSql = renderSql(vi.mocked(db.execute).mock.calls[2]![0]);
      expect(releasedSql.sql).toContain("state = 'released'");
      expect(releasedSql.params).toEqual(expect.arrayContaining([PARTNER_ID, 'zoom.zoom']));
    });
  });
});

describe('POST /patches/held-versions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grantedPermissions = ['devices:read', 'devices:execute'];
    mfaSatisfied = true;
    afterCommit.hold = false;
    afterCommit.pending = [];
  });

  it('publishes the hold event only once the request transaction has committed (#14133)', async () => {
    afterCommit.hold = true;
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow({ inserted: true })] as never);
    const res = await postJson(mountApp(PARTNER_WIDE), holdBody);
    expect(res.status).toBe(200);
    expect(publishVersionHoldEvent).not.toHaveBeenCalled();
    expect(afterCommit.pending).toHaveLength(1);
    expect(afterCommit.pending[0]!.label).toMatch(/patchHolds/);
    await afterCommit.pending[0]!.work();
    expect(publishVersionHoldEvent).toHaveBeenCalledWith('held', expect.objectContaining({ partnerId: PARTNER_ID, actorUserId: USER_ID }));
  });

  it('publishes the release event only once the request transaction has committed (#14133)', async () => {
    afterCommit.hold = true;
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow({
      state: 'released', released_by: USER_ID, released_at: new Date('2026-12-19T01:00:00Z'), inserted: false,
    })] as never);
    const res = await postJson(mountApp(PARTNER_WIDE), { provider: 'winget', packageId: 'Mozilla.Firefox', version: '128.0.1', state: 'released' });
    expect(res.status).toBe(200);
    expect(publishVersionHoldEvent).not.toHaveBeenCalled();
    expect(afterCommit.pending.map((p) => p.label)).toEqual(['patchHolds.released.publish']);
    await afterCommit.pending[0]!.work();
    expect(publishVersionHoldEvent).toHaveBeenCalledWith('released', expect.objectContaining({ partnerId: PARTNER_ID, actorUserId: USER_ID }));
  });

  const holdBody = { provider: 'winget', packageId: 'Mozilla.Firefox', version: '128.0.1', state: 'held', note: 'breaks the PDF plugin' };

  it('refuses an organization-scoped user', async () => {
    const res = await postJson(mountApp(ORG_USER), holdBody);
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a partner user without all-organization access', async () => {
    const res = await postJson(mountApp(PARTNER_LIMITED), holdBody);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a caller without MFA', async () => {
    mfaSatisfied = false;
    const res = await postJson(mountApp(PARTNER_WIDE), holdBody);
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('refuses a caller without devices:execute', async () => {
    grantedPermissions = ['devices:read'];
    const res = await postJson(mountApp(PARTNER_WIDE), holdBody);
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it.each([
    ['packageId', { ...holdBody, packageId: 'bad id; drop' }],
    ['packageId (leading dot)', { ...holdBody, packageId: '.Mozilla' }],
    ['version', { ...holdBody, version: '1.0 beta' }],
    ['version (too long)', { ...holdBody, version: '1'.repeat(65) }],
    ['provider', { ...holdBody, provider: 'chocolatey' }],
    ['state', { ...holdBody, state: 'paused' }],
    ['note (too long)', { ...holdBody, note: 'x'.repeat(201) }],
    ['unknown key', { ...holdBody, partnerId: OTHER_PARTNER_ID }],
  ])('rejects an invalid %s with 400', async (_label, body) => {
    const res = await postJson(mountApp(PARTNER_WIDE), body);
    expect(res.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('holds a version, then releases it', async () => {
    const app = mountApp(PARTNER_WIDE);

    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow({ held_by_name: undefined })] as never);
    const held = await postJson(app, holdBody);
    expect(held.status).toBe(200);
    expect((await held.json()).data).toMatchObject({
      provider: 'winget',
      packageId: 'Mozilla.Firefox',
      version: '128.0.1',
      state: 'held',
      origin: 'manual',
      reasonCode: 'manual',
      note: 'breaks the PDF plugin',
    });

    const holdSql = renderSql(vi.mocked(db.execute).mock.calls[0]![0]);
    expect(holdSql.sql).toMatch(/INSERT INTO patch_version_holds/);
    expect(holdSql.sql).toMatch(/ON CONFLICT \(partner_id, source, lower\(package_id\), lower\(version\)\)/);
    expect(holdSql.sql).toMatch(/DO UPDATE SET/);
    expect(holdSql.sql).toMatch(/state = 'held'/);
    expect(holdSql.sql).toMatch(/expires_at = NULL/);
    expect(holdSql.sql).toMatch(/released_at = NULL/);
    expect(holdSql.sql).toMatch(/released_by = NULL/);
    expect(holdSql.params).toEqual(expect.arrayContaining([
      PARTNER_ID, 'winget', 'Mozilla.Firefox', '128.0.1', 'breaks the PDF plugin', USER_ID,
    ]));
    expect(publishVersionHoldEvent).toHaveBeenLastCalledWith('held', expect.objectContaining({
      partnerId: PARTNER_ID, provider: 'winget', packageId: 'Mozilla.Firefox', version: '128.0.1',
      origin: 'manual', reasonCode: 'manual', actorUserId: USER_ID,
    }));
    expect(writeRouteAudit).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      action: 'patch.version.hold',
      details: expect.objectContaining({ partnerId: PARTNER_ID, provider: 'winget', packageId: 'Mozilla.Firefox', version: '128.0.1' }),
    }));

    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow({
      state: 'released', released_by: USER_ID, released_at: new Date('2026-12-19T01:00:00Z'), inserted: false,
    })] as never);
    const released = await postJson(app, { provider: 'winget', packageId: 'mozilla.firefox', version: '128.0.1', state: 'released' });
    expect(released.status).toBe(200);
    expect((await released.json()).data).toMatchObject({
      state: 'released',
      releasedBy: USER_ID,
      releasedAt: '2026-12-19T01:00:00.000Z',
      // An existing row keeps its origin and reason on release.
      origin: 'manual',
      reasonCode: 'manual',
    });

    const releaseSql = renderSql(vi.mocked(db.execute).mock.calls[1]![0]);
    expect(releaseSql.sql).toMatch(/ON CONFLICT \(partner_id, source, lower\(package_id\), lower\(version\)\)/);
    expect(releaseSql.sql).toMatch(/state = 'released'/);
    expect(releaseSql.sql).toMatch(/released_at = now\(\)/);
    // A release never rewrites the hold's origin or reason.
    const releaseUpdate = releaseSql.sql.split(/DO UPDATE SET/)[1]!;
    expect(releaseUpdate).not.toMatch(/origin\s*=/);
    expect(releaseUpdate).not.toMatch(/reason_code\s*=/);
    expect(publishVersionHoldEvent).toHaveBeenLastCalledWith('released', expect.objectContaining({ partnerId: PARTNER_ID }));
    expect(writeRouteAudit).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      action: 'patch.version.release',
      details: expect.objectContaining({ provider: 'winget', packageId: 'mozilla.firefox', version: '128.0.1' }),
    }));
  });

  it('releasing a version with no row inserts a released, manual row', async () => {
    vi.mocked(db.execute).mockResolvedValueOnce([heldDbRow({
      state: 'released', note: null, created_by: null, released_by: USER_ID,
      released_at: new Date('2026-12-19T01:00:00Z'), damaged_devices: 0, failed_devices: 0, inserted: true,
    })] as never);

    const res = await postJson(mountApp(PARTNER_WIDE), { provider: 'winget', packageId: 'Contoso.App', version: '2.0', state: 'released' });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ state: 'released', origin: 'manual', reasonCode: 'manual', releasedBy: USER_ID });
    const rendered = renderSql(vi.mocked(db.execute).mock.calls[0]![0]);
    const [insertPart] = rendered.sql.split(/ON CONFLICT/);
    // The VALUES row a missing hold is created from: released now, by this user, manual origin and reason.
    expect(insertPart).toMatch(/'released'/);
    expect(insertPart).toMatch(/'manual', 'manual'/);
    expect(insertPart).toMatch(/now\(\)/);
    expect(rendered.params).toEqual(expect.arrayContaining([PARTNER_ID, 'winget', 'Contoso.App', '2.0', USER_ID]));
  });

  it('a system-scope caller must name an existing partner', async () => {
    const noPartner = await postJson(mountApp(SYSTEM_USER), holdBody);
    expect(noPartner.status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();

    vi.mocked(db.execute).mockResolvedValueOnce([] as never); // partner lookup: none
    const missing = await postJson(mountApp(SYSTEM_USER), holdBody, `?partnerId=${OTHER_PARTNER_ID}`);
    expect(missing.status).toBe(404);
    expect(db.execute).toHaveBeenCalledTimes(1);

    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ id: OTHER_PARTNER_ID }] as never)
      .mockResolvedValueOnce([heldDbRow()] as never);
    const ok = await postJson(mountApp(SYSTEM_USER), holdBody, `?partnerId=${OTHER_PARTNER_ID}`);
    expect(ok.status).toBe(200);
    expect(renderSql(vi.mocked(db.execute).mock.calls[2]![0]).params).toContain(OTHER_PARTNER_ID);
  });

  it('refuses a partner user naming another partner', async () => {
    const res = await postJson(mountApp(PARTNER_WIDE), holdBody, `?partnerId=${OTHER_PARTNER_ID}`);
    expect(res.status).toBe(403);
    expect(db.execute).not.toHaveBeenCalled();
  });
});
