/**
 * #14133 (W3a Task 7): `GET/POST /patches/held-versions` against real Postgres as `breeze_app`,
 * through the real auth middleware and request RLS context.
 *
 * Proves:
 *   - a partner-wide user holds a version with one upsert, and releases it case-insensitively
 *     (the same row; origin and reason kept);
 *   - releasing a version with no row creates a `released`, manual row;
 *   - an organization-scoped user and a partner user limited to selected organizations list the
 *     hold (name and CVEs included) without `damagedDevices`, `failedDevices`, `note` or `heldBy`;
 *     a partner-wide user gets all four, with the holder's name;
 *   - another partner never sees the hold; an organization-scoped user cannot write one.
 *
 * Fixtures are re-seeded per test: setup.ts TRUNCATEs between tests.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { patches, patchVersionHolds, wingetPackageIndex } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createUser, grantRolePermissions,
} from './db-utils';

const { patchRoutes } = await import('../../routes/patches');

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/api/v1/patches', patchRoutes);

const PARTNER_ONLY_KEYS = ['damagedDevices', 'failedDevices', 'note', 'heldBy'];

interface Caller {
  userId: string;
  get(path: string): Promise<Response>;
  post(path: string, body: unknown): Promise<Response>;
}

async function caller(opts: { partnerId: string; orgId?: string; orgAccess?: 'all' | 'selected'; name?: string }): Promise<Caller> {
  const scope = opts.orgId ? 'organization' : 'partner';
  const user = await createUser({
    partnerId: opts.partnerId, orgId: opts.orgId, email: `holds-${randomUUID()}@example.com`, name: opts.name ?? 'Holds Tester',
  });
  const role = opts.orgId
    ? await createRole({ scope: 'organization', orgId: opts.orgId })
    : await createRole({ scope: 'partner', partnerId: opts.partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (opts.orgId) await assignUserToOrganization(user.id, opts.orgId, role.id);
  else await assignUserToPartner(user.id, opts.partnerId, role.id, opts.orgAccess ?? 'all');
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: opts.orgId ?? null, partnerId: opts.partnerId,
    scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    userId: user.id,
    get: async (path) => app.request(`/api/v1/patches${path}`, { headers }),
    post: async (path, body) => app.request(`/api/v1/patches${path}`, { method: 'POST', headers, body: JSON.stringify(body) }),
  };
}

async function listHeld(c: Caller): Promise<Array<Record<string, unknown>>> {
  const res = await c.get('/held-versions');
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
}

async function seed() {
  const partner = await createPartner();
  const otherPartner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: otherPartner.id });
  const packageId = `Contoso.Holds${randomUUID().slice(0, 8)}`;
  await getTestDb().insert(wingetPackageIndex).values({
    packageId, vendorSegment: 'Contoso', nameSegment: 'Contoso Holds App', latestVersion: '2.0.0', syncedCommitSha: 'a'.repeat(40),
  });
  // The catalog row's external id and version differ in case from the hold: both matches are case-insensitive.
  await getTestDb().insert(patches).values({
    source: 'third_party', externalId: `winget:${packageId.toLowerCase()}`, version: '2.0.0-RC1', title: 'Contoso Holds App',
    severity: 'important', category: 'application', releaseDate: '2026-12-01', requiresReboot: false,
    cveIds: ['CVE-2026-11111'],
  });
  return { partner, otherPartner, org, otherOrg, packageId };
}

describe('/patches/held-versions', () => {
  runDb('hold, list by audience, release, and release without a row', async () => {
    const { partner, otherPartner, org, otherOrg, packageId } = await seed();
    const wide = await caller({ partnerId: partner.id, name: 'Pat Wide' });
    const limited = await caller({ partnerId: partner.id, orgAccess: 'selected' });
    const orgUser = await caller({ partnerId: partner.id, orgId: org.id });
    const outsider = await caller({ partnerId: otherPartner.id, orgId: otherOrg.id });

    // An organization-scoped user cannot hold a version.
    const refused = await orgUser.post('/held-versions', { provider: 'winget', packageId, version: '2.0.0-rc1', state: 'held' });
    expect(refused.status).toBe(403);

    const held = await wide.post('/held-versions', {
      provider: 'winget', packageId, version: '2.0.0-rc1', state: 'held', note: 'breaks the add-in',
    });
    expect(held.status).toBe(200);
    const heldRow = ((await held.json()) as { data: Record<string, unknown> }).data;
    expect(heldRow).toMatchObject({ state: 'held', origin: 'manual', reasonCode: 'manual', note: 'breaks the add-in', createdBy: wide.userId });

    for (const narrow of [orgUser, limited]) {
      const rows = await listHeld(narrow);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: 'winget', packageId, version: '2.0.0-rc1', name: 'Contoso Holds App',
        reasonCode: 'manual', origin: 'manual', expiresAt: null, fixesCves: ['CVE-2026-11111'],
      });
      for (const key of PARTNER_ONLY_KEYS) expect(Object.keys(rows[0]!)).not.toContain(key);
    }

    const wideRows = await listHeld(wide);
    expect(wideRows[0]).toMatchObject({
      damagedDevices: 0, failedDevices: 0, note: 'breaks the add-in', heldBy: { id: wide.userId, name: 'Pat Wide' },
    });

    expect(await listHeld(outsider)).toEqual([]);

    // Release with a different casing: the same row, origin and reason kept.
    const released = await wide.post('/held-versions', {
      provider: 'winget', packageId: packageId.toUpperCase(), version: '2.0.0-RC1', state: 'released',
    });
    expect(released.status).toBe(200);
    const releasedRow = ((await released.json()) as { data: Record<string, unknown> }).data;
    expect(releasedRow).toMatchObject({ id: heldRow.id, state: 'released', origin: 'manual', reasonCode: 'manual', releasedBy: wide.userId });
    expect(releasedRow.releasedAt).toEqual(expect.any(String));
    expect(await listHeld(orgUser)).toEqual([]);

    // Hold again: back to held, release fields cleared.
    const reheld = await wide.post('/held-versions', { provider: 'winget', packageId, version: '2.0.0-rc1', state: 'held' });
    expect(((await reheld.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      id: heldRow.id, state: 'held', releasedAt: null, releasedBy: null, note: null,
    });

    // A release with no row creates a released, manual row.
    const fresh = await wide.post('/held-versions', { provider: 'winget', packageId, version: '3.1.0', state: 'released' });
    expect(fresh.status).toBe(200);
    const stored = await getTestDb().select().from(patchVersionHolds).where(and(
      eq(patchVersionHolds.partnerId, partner.id), eq(patchVersionHolds.version, '3.1.0'),
    ));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      state: 'released', origin: 'manual', reasonCode: 'manual', releasedBy: wide.userId, createdBy: null, expiresAt: null,
    });
    expect(stored[0]!.releasedAt).toBeInstanceOf(Date);
  });

  runDb('a hold limited to one organization is listed to those who reach it, and holding it by hand opens it', async () => {
    const { partner, org, packageId } = await seed();
    const sibling = await createOrganization({ partnerId: partner.id });
    await getTestDb().insert(patchVersionHolds).values({
      partnerId: partner.id, source: 'winget', packageId, version: '2.0.0-rc1', origin: 'auto', reasonCode: 'removes_app',
      damagedDevices: 1, expiresAt: new Date(Date.now() + 86_400_000), limitedToOrgId: org.id,
    });
    const wide = await caller({ partnerId: partner.id });
    const own = await caller({ partnerId: partner.id, orgId: org.id });
    const other = await caller({ partnerId: partner.id, orgId: sibling.id });
    const nowhere = await caller({ partnerId: partner.id, orgAccess: 'selected' });
    expect((await listHeld(wide))[0]).toMatchObject({ packageId, limitedToOrg: { id: org.id, name: org.name } });
    expect((await listHeld(own))[0]).toMatchObject({ packageId, limitedToOrg: { id: org.id } });
    expect(await listHeld(other)).toEqual([]);
    expect(await listHeld(nowhere)).toEqual([]);

    expect((await wide.post('/held-versions', { provider: 'winget', packageId, version: '2.0.0-rc1', state: 'held' })).status).toBe(200);
    expect((await listHeld(other))[0]).toMatchObject({ packageId, origin: 'manual', expiresAt: null, limitedToOrg: null });
  });
});
