/**
 * #14135 (W4a Task 4): the platform review routes and the tenant advisory rows, against real
 * Postgres as `breeze_app`, through the real auth middleware and request RLS context.
 *
 * Proves:
 *   - every admin route refuses a non-admin (403); activate and withdraw refuse an admin without MFA;
 *   - the admin list returns every state with counts computed now; activate moves a candidate to
 *     active and withdraw (reason required) moves it to withdrawn, each with an audit row;
 *   - GET /patches/held-versions carries an active advisory only for a package in the caller's own
 *     fleet, with exactly the keys provider, packageId, name, version, origin, severity, expiresAt;
 *     never a candidate, withdrawn or expired one; a partner's release removes it for that partner
 *     only;
 *   - two partners under different orgs with identical damage never see each other's rows; an
 *     org-limited caller gets no more than a partner-wide caller.
 *
 * Fixtures are re-seeded per test: setup.ts TRUNCATEs between tests.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import {
  auditLogs, devicePatches, partners, patchAdvisories, patches, patchInstallOutcomes, patchVersionHolds, users,
  wingetPackageIndex,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite,
  createUser, grantRolePermissions,
} from './db-utils';
import { partnerUsers } from '../../db/schema';

const { patchRoutes } = await import('../../routes/patches');
const { adminRoutes } = await import('../../routes/admin');

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/api/v1/patches', patchRoutes).route('/api/v1/admin', adminRoutes);

const DAY = 24 * 60 * 60 * 1000;
const ADVISORY_KEYS = ['expiresAt', 'name', 'origin', 'packageId', 'provider', 'severity', 'version'];

interface Caller {
  userId: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
}

async function caller(opts: {
  partnerId: string; orgId?: string; orgAccess?: 'all' | 'selected'; orgIds?: string[]; platformAdmin?: boolean; mfa?: boolean;
}): Promise<Caller> {
  const scope = opts.orgId ? 'organization' : 'partner';
  const user = await createUser({ partnerId: opts.partnerId, orgId: opts.orgId, email: `adv-${randomUUID()}@example.com`, name: 'Adv Tester' });
  if (opts.platformAdmin) await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  const role = opts.orgId
    ? await createRole({ scope: 'organization', orgId: opts.orgId })
    : await createRole({ scope: 'partner', partnerId: opts.partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  if (opts.orgId) await assignUserToOrganization(user.id, opts.orgId, role.id);
  else await assignUserToPartner(user.id, opts.partnerId, role.id, opts.orgAccess ?? 'all');
  if (opts.orgIds) await getTestDb().update(partnerUsers).set({ orgIds: opts.orgIds }).where(eq(partnerUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: opts.orgId ?? null, partnerId: opts.partnerId,
    scope, mfa: opts.mfa ?? true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    userId: user.id,
    get: async (path) => app.request(`/api/v1${path}`, { headers }),
    post: async (path, body) => app.request(`/api/v1${path}`, {
      method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}

async function listHeld(c: Caller): Promise<Array<Record<string, unknown>>> {
  const res = await c.get('/patches/held-versions');
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { data: Array<Record<string, unknown>> }).data;
}

const advisoryRows = (rows: Array<Record<string, unknown>>) => rows.filter((r) => r.origin === 'advisory');

async function indexedPackage(prefix: string, name: string) {
  const packageId = `${prefix}${randomUUID().slice(0, 8)}`;
  await getTestDb().insert(wingetPackageIndex).values({
    packageId, vendorSegment: prefix, nameSegment: name, latestVersion: '2.0.0', syncedCommitSha: 'a'.repeat(40),
  });
  // The shared catalog row's external id differs in case from the advisory: the match is case-insensitive.
  const [patch] = await getTestDb().insert(patches).values({
    source: 'third_party', externalId: `winget:${packageId.toLowerCase()}`, version: '9.9.9', title: name,
    severity: 'important', category: 'application', releaseDate: '2026-12-01', requiresReboot: false,
  }).returning({ id: patches.id });
  return { packageId, patchId: patch!.id };
}

async function deviceWith(orgId: string, patchId: string) {
  const site = await createSite({ orgId });
  const device = await createDevice({ orgId, siteId: site.id });
  await getTestDb().insert(devicePatches).values({ deviceId: device.id, orgId, patchId, status: 'pending', availableVersion: '2.0.0' });
  return device;
}

async function advisory(packageId: string, version: string, state: 'candidate' | 'active' | 'withdrawn' | 'expired', expiresInDays = 30) {
  const [row] = await getTestDb().insert(patchAdvisories).values({
    origin: 'instance', source: 'winget', packageId, version, severity: 'removes_app', failureClass: null, state,
    activatedAt: state === 'active' ? new Date() : null,
    withdrawnAt: state === 'withdrawn' ? new Date() : null,
    withdrawalReason: state === 'withdrawn' ? 'not reproducible' : null,
    expiresAt: new Date(Date.now() + expiresInDays * DAY),
  }).returning({ id: patchAdvisories.id });
  return row!.id;
}

async function seed() {
  const partnerA = await createPartner();
  const partnerB = await createPartner();
  for (const p of [partnerA, partnerB]) {
    await getTestDb().update(partners).set({ createdAt: new Date(Date.now() - 60 * DAY) }).where(eq(partners.id, p.id));
  }
  const orgA = await createOrganization({ partnerId: partnerA.id });
  const orgA2 = await createOrganization({ partnerId: partnerA.id });
  const orgB = await createOrganization({ partnerId: partnerB.id });
  const shared = await indexedPackage('Contoso.Adv', 'Contoso Adv App');
  const onlyB = await indexedPackage('Fabrikam.Adv', 'Fabrikam Adv App');
  await deviceWith(orgA.id, shared.patchId);
  await deviceWith(orgB.id, shared.patchId);
  await deviceWith(orgB.id, onlyB.patchId);

  // Identical damage on both partners: each has its own automatic hold with its own counts.
  for (const partnerId of [partnerA.id, partnerB.id]) {
    await getTestDb().insert(patchVersionHolds).values({
      partnerId, source: 'winget', packageId: shared.packageId, version: '2.0.0', origin: 'auto', reasonCode: 'removes_app',
      damagedDevices: 1, expiresAt: new Date(Date.now() + 7 * DAY),
    });
  }
  const active = await advisory(shared.packageId, '2.0.0', 'active');
  const activeOnlyB = await advisory(onlyB.packageId, '1.0.0', 'active');
  const candidate = await advisory(shared.packageId, '2.0.1', 'candidate');
  const withdrawn = await advisory(shared.packageId, '1.9.0', 'withdrawn');
  const expired = await advisory(shared.packageId, '1.8.0', 'expired');
  const lapsed = await advisory(shared.packageId, '1.7.0', 'active', -1);
  return { partnerA, partnerB, orgA, orgA2, orgB, shared, onlyB, ids: { active, activeOnlyB, candidate, withdrawn, expired, lapsed } };
}

describe('GET /patches/held-versions advisory rows (#14135)', () => {
  runDb('an advisory appears only for packages in the caller\'s fleet, with exactly seven keys', async () => {
    const { partnerA, partnerB, orgA, orgA2, orgB, shared, onlyB } = await seed();
    const wideA = await caller({ partnerId: partnerA.id });
    const orgUserA = await caller({ partnerId: partnerA.id, orgId: orgA.id });
    const orgUserA2 = await caller({ partnerId: partnerA.id, orgId: orgA2.id });
    const limitedA = await caller({ partnerId: partnerA.id, orgAccess: 'selected' });
    const wideB = await caller({ partnerId: partnerB.id });
    const orgUserB = await caller({ partnerId: partnerB.id, orgId: orgB.id });

    const expectedShared = {
      provider: 'winget', packageId: shared.packageId, name: 'Contoso Adv App', version: '2.0.0',
      origin: 'advisory', severity: 'removes_app',
    };
    for (const c of [wideA, orgUserA]) {
      const rows = advisoryRows(await listHeld(c));
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]!).sort()).toEqual(ADVISORY_KEYS);
      expect(rows[0]).toMatchObject(expectedShared);
      expect(rows[0]!.expiresAt).toEqual(expect.any(String));
    }
    // Org-limited callers get no more than partner-wide ones: an org with no device on the package,
    // and a partner user limited to organizations without it, see no advisory row; the same user
    // limited to the org that has it does.
    expect(advisoryRows(await listHeld(orgUserA2))).toEqual([]);
    expect(advisoryRows(await listHeld(limitedA))).toEqual([]);
    const limitedA2 = await caller({ partnerId: partnerA.id, orgAccess: 'selected', orgIds: [orgA2.id] });
    expect(advisoryRows(await listHeld(limitedA2))).toEqual([]);
    const limitedToA = await caller({ partnerId: partnerA.id, orgAccess: 'selected', orgIds: [orgA.id] });
    expect(advisoryRows(await listHeld(limitedToA))).toEqual([expect.objectContaining(expectedShared)]);

    for (const c of [wideB, orgUserB]) {
      const rows = advisoryRows(await listHeld(c));
      expect(rows.map((r) => r.packageId).sort()).toEqual([shared.packageId, onlyB.packageId].sort());
      for (const r of rows) expect(Object.keys(r).sort()).toEqual(ADVISORY_KEYS);
    }
  });

  runDb('two partners with identical damage never see each other\'s rows through any tenant route', async () => {
    const { partnerA, partnerB, orgA, orgB } = await seed();
    const [holdA] = await getTestDb().select({ id: patchVersionHolds.id }).from(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerA.id));
    const [holdB] = await getTestDb().select({ id: patchVersionHolds.id }).from(patchVersionHolds).where(eq(patchVersionHolds.partnerId, partnerB.id));
    const views = [
      { c: await caller({ partnerId: partnerA.id }), own: holdA!.id, other: holdB!.id, otherPartner: partnerB.id },
      { c: await caller({ partnerId: partnerA.id, orgId: orgA.id }), own: holdA!.id, other: holdB!.id, otherPartner: partnerB.id },
      { c: await caller({ partnerId: partnerB.id }), own: holdB!.id, other: holdA!.id, otherPartner: partnerA.id },
      { c: await caller({ partnerId: partnerB.id, orgId: orgB.id }), own: holdB!.id, other: holdA!.id, otherPartner: partnerA.id },
    ];
    for (const v of views) {
      const rows = await listHeld(v.c);
      const body = JSON.stringify(rows);
      expect(rows.filter((r) => r.origin !== 'advisory').map((r) => r.id)).toEqual([v.own]);
      expect(body).not.toContain(v.other);
      expect(body).not.toContain(v.otherPartner);
      // No count, failure class or id on an advisory row.
      for (const r of advisoryRows(rows)) {
        for (const key of ['id', 'damagedDevices', 'failedDevices', 'failureClass', 'reasonCode', 'counts', 'partners', 'devices']) {
          expect(Object.keys(r)).not.toContain(key);
        }
      }
    }
    // A partner cannot read the other partner's holds by naming it.
    const res = await views[0]!.c.get(`/patches/held-versions?partnerId=${partnerB.id}`);
    expect(res.status).toBe(403);
  });

  runDb('a candidate, withdrawn, expired or lapsed advisory never appears; a release removes it for that partner only', async () => {
    const { partnerA, partnerB, shared } = await seed();
    const wideA = await caller({ partnerId: partnerA.id });
    const wideB = await caller({ partnerId: partnerB.id });
    const versionsA = async () => advisoryRows(await listHeld(wideA)).map((r) => r.version);
    expect(await versionsA()).toEqual(['2.0.0']);

    const released = await wideA.post('/patches/held-versions', {
      provider: 'winget', packageId: shared.packageId.toUpperCase(), version: '2.0.0', state: 'released',
    });
    expect(released.status).toBe(200);
    expect(await versionsA()).toEqual([]);
    expect(advisoryRows(await listHeld(wideB)).map((r) => r.version)).toContain('2.0.0');
  });
});

describe('/admin/patch-advisories (#14135)', () => {
  runDb('a non-admin gets 403 on every admin route; activate and withdraw need MFA', async () => {
    const { partnerA, ids } = await seed();
    const tech = await caller({ partnerId: partnerA.id });
    expect((await tech.get('/admin/patch-advisories')).status).toBe(403);
    expect((await tech.post(`/admin/patch-advisories/${ids.candidate}/activate`)).status).toBe(403);
    expect((await tech.post(`/admin/patch-advisories/${ids.active}/withdraw`, { reason: 'false positive' })).status).toBe(403);

    const noMfa = await caller({ partnerId: partnerA.id, platformAdmin: true, mfa: false });
    expect((await noMfa.get('/admin/patch-advisories')).status).toBe(200);
    const activate = await noMfa.post(`/admin/patch-advisories/${ids.candidate}/activate`);
    expect(activate.status).toBe(403);
    expect(await activate.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect((await noMfa.post(`/admin/patch-advisories/${ids.active}/withdraw`, { reason: 'false positive' })).status).toBe(403);

    const rows = await getTestDb().select({ id: patchAdvisories.id, state: patchAdvisories.state }).from(patchAdvisories);
    expect(rows.find((r) => r.id === ids.candidate)?.state).toBe('candidate');
    expect(rows.find((r) => r.id === ids.active)?.state).toBe('active');
  });

  runDb('the list carries every state with counts computed now', async () => {
    const { partnerA, orgA, orgB, shared, ids } = await seed();
    const commandId = () => randomUUID();
    const outcome = async (orgId: string, outcome: 'missing' | 'updated', deviceId = randomUUID()) => {
      const cmd = commandId();
      await getTestDb().insert(patchInstallOutcomes).values({
        orgId, deviceId, kind: 'install', commandId: cmd, reportedByCommandId: cmd, source: 'winget',
        packageId: shared.packageId, actedVersion: '2.0.0', outcome, bound: true,
      });
    };
    await outcome(orgA.id, 'missing');
    await outcome(orgA.id, 'updated');
    await outcome(orgB.id, 'missing');
    // Unbound: not counted.
    const cmd = commandId();
    await getTestDb().insert(patchInstallOutcomes).values({
      orgId: orgB.id, deviceId: randomUUID(), kind: 'install', commandId: cmd, reportedByCommandId: cmd, source: 'winget',
      packageId: shared.packageId, actedVersion: '2.0.0', outcome: 'missing', bound: false,
    });

    const admin = await caller({ partnerId: partnerA.id, platformAdmin: true });
    const res = await admin.get('/admin/patch-advisories');
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Array<Record<string, any>> }).data;
    expect(new Set(data.map((d) => d.state))).toEqual(new Set(['candidate', 'active', 'withdrawn', 'expired']));
    expect(data[0]!.state).toBe('candidate');
    const active = data.find((d) => d.id === ids.active)!;
    expect(active.counts).toEqual({
      windowDays: 14, partners: 2, devices: 3, attempts: 3, missingPartners: 2, failingPartners: 0, failingDevices: 0,
      byOutcome: { updated: 1, unchanged: 0, missing: 2, other: 0, unverified: 0 },
    });
    expect(data.find((d) => d.id === ids.withdrawn)).toMatchObject({ withdrawalReason: 'not reproducible' });

    const filtered = await admin.get('/admin/patch-advisories?state=candidate');
    expect(((await filtered.json()) as { data: unknown[] }).data).toHaveLength(1);
    expect((await admin.get('/admin/patch-advisories?state=bogus')).status).toBe(400);
  });

  runDb('pages, order, search and total: every advisory once, and nobody else reads more than before', async () => {
    const { partnerA, orgA, shared } = await seed();
    // One moment for all of them: only the id tells their places apart.
    const at = new Date(Date.now() - DAY);
    const prefix = `Paged${randomUUID().slice(0, 6)}.`;
    await getTestDb().insert(patchAdvisories).values(Array.from({ length: 7 }, (_, i) => ({
      origin: 'instance' as const, source: 'winget' as const, packageId: `${prefix}App${i % 2}`, version: `1.${i + 5}.0`,
      severity: 'removes_app' as const, state: 'candidate' as const, firstFlaggedAt: at, expiresAt: new Date(Date.now() + 30 * DAY),
    })));
    const admin = await caller({ partnerId: partnerA.id, platformAdmin: true });
    type Body = { data: Array<{ id: string; packageId: string; version: string; state: string }>; pagination?: { total: number; limit: number; offset: number } };
    const read = async (query: string) => {
      const res = await admin.get(`/admin/patch-advisories${query}`);
      if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
      return (await res.json()) as Body;
    };

    const whole = await read('');
    expect(whole.pagination).toBeUndefined();
    expect(whole.data).toHaveLength(13);

    const walk = async (query: string) => {
      const seen: string[] = [];
      for (let offset = 0; offset < 13; offset += 3) {
        const page = await read(`?limit=3&offset=${offset}${query}`);
        expect(page.pagination).toEqual({ total: 13, limit: 3, offset });
        seen.push(...page.data.map((row) => row.id));
      }
      return seen;
    };
    // Without an order the pages are the list of before, cut in pieces.
    expect(await walk('')).toEqual(whole.data.map((row) => row.id));
    for (const sort of ['package', 'version', 'severity', 'state', 'expires']) {
      for (const order of ['asc', 'desc']) expect(new Set(await walk(`&sort=${sort}&order=${order}`)).size).toBe(13);
    }

    // Case does not matter, the total is of what was found, and a version is ordered by its numbers.
    const found = await read(`?limit=3&search=${prefix.toUpperCase()}&sort=version&order=asc`);
    expect(found.pagination!.total).toBe(7);
    expect(found.data.map((row) => row.version)).toEqual(['1.5.0', '1.6.0', '1.7.0']);
    expect((await read(`?limit=3&offset=4&search=${prefix}&sort=version`)).data.map((row) => row.version)).toEqual(['1.9.0', '1.10.0', '1.11.0']);
    expect((await read(`?search=${prefix}&state=active`)).pagination!.total).toBe(0);
    expect((await read('?search=%25')).pagination!.total).toBe(0);
    expect((await read(`?search=${shared.packageId}&limit=1`)).pagination!.total).toBe(5);

    // Each column has an order of its own here, so that one cannot stand in for another.
    const mark = `Sorted${randomUUID().slice(0, 6)}.`;
    const day = (n: number) => new Date(Date.now() + n * DAY);
    await getTestDb().insert(patchAdvisories).values(([
      ['b', '1.0', 'fails_to_install', 'active', 30],
      ['A', '2.0', 'removes_app', 'candidate', 20],
      ['c', '3.0', 'fails_to_install', 'expired', 10],
    ] as const).map(([name, version, severity, state, expires], i) => ({
      origin: 'instance' as const, source: 'winget' as const, packageId: `${mark}${name}`, version, severity, state,
      firstFlaggedAt: day(-1 - i), expiresAt: day(expires), activatedAt: state === 'candidate' ? null : day(-1),
    })));
    const sorted = async (query: string) =>
      (await read(`?search=${mark}&${query}`)).data.map((row) => row.packageId.slice(mark.length)).join('');
    expect({
      package: await sorted('sort=package&order=asc'), packageDown: await sorted('sort=package&order=desc'),
      severity: await sorted('sort=severity&order=asc'), severityDown: await sorted('sort=severity&order=desc'),
      state: await sorted('sort=state&order=asc'), stateDown: await sorted('sort=state&order=desc'),
      expires: await sorted('sort=expires&order=asc'), expiresDown: await sorted('sort=expires&order=desc'),
    }).toEqual({
      package: 'Abc', packageDown: 'cbA',
      // Of the same severity: the usual order, active before expired.
      severity: 'bcA', severityDown: 'Abc',
      state: 'Abc', stateDown: 'cbA',
      expires: 'cAb', expiresDown: 'bAc',
    });

    const page = '/admin/patch-advisories?limit=3&offset=0&sort=package&search=a';
    for (const c of [
      await caller({ partnerId: partnerA.id }),
      await caller({ partnerId: partnerA.id, orgAccess: 'selected', orgIds: [orgA.id] }),
      await caller({ partnerId: partnerA.id, orgId: orgA.id }),
    ]) expect((await c.get(page)).status).toBe(403);
    expect((await app.request(`/api/v1${page}`)).status).toBe(401);
    expect((await (await caller({ partnerId: partnerA.id, platformAdmin: true, mfa: false })).get(page)).status).toBe(200);
  });

  runDb('activate a candidate and withdraw an active advisory, each audited', async () => {
    const { partnerA, ids, shared } = await seed();
    const admin = await caller({ partnerId: partnerA.id, platformAdmin: true });
    const wideA = await caller({ partnerId: partnerA.id });

    const activated = await admin.post(`/admin/patch-advisories/${ids.candidate}/activate`);
    expect(activated.status).toBe(200);
    expect(((await activated.json()) as { data: Record<string, unknown> }).data).toMatchObject({ state: 'active', version: '2.0.1' });
    const [row] = await getTestDb().select().from(patchAdvisories).where(eq(patchAdvisories.id, ids.candidate));
    expect(row).toMatchObject({ state: 'active', reviewedBy: admin.userId });
    expect(row!.activatedAt).toBeInstanceOf(Date);
    // Now enforced and listed for a tenant with the package in its fleet.
    expect(advisoryRows(await listHeld(wideA)).map((r) => r.version).sort()).toEqual(['2.0.0', '2.0.1']);

    // Only a candidate can be activated; an unknown id is 404.
    expect((await admin.post(`/admin/patch-advisories/${ids.candidate}/activate`)).status).toBe(409);
    expect((await admin.post(`/admin/patch-advisories/${ids.withdrawn}/activate`)).status).toBe(409);
    expect((await admin.post(`/admin/patch-advisories/${randomUUID()}/activate`)).status).toBe(404);

    // Withdraw needs a reason.
    expect((await admin.post(`/admin/patch-advisories/${ids.active}/withdraw`, {})).status).toBe(400);
    expect((await admin.post(`/admin/patch-advisories/${ids.active}/withdraw`, { reason: '  ' })).status).toBe(400);
    const withdrawn = await admin.post(`/admin/patch-advisories/${ids.active}/withdraw`, { reason: 'vendor fixed the installer' });
    expect(withdrawn.status).toBe(200);
    const [w] = await getTestDb().select().from(patchAdvisories).where(eq(patchAdvisories.id, ids.active));
    expect(w).toMatchObject({ state: 'withdrawn', withdrawalReason: 'vendor fixed the installer', reviewedBy: admin.userId });
    expect((await admin.post(`/admin/patch-advisories/${ids.active}/withdraw`, { reason: 'again' })).status).toBe(409);
    expect((await admin.post(`/admin/patch-advisories/${ids.expired}/withdraw`, { reason: 'old one' })).status).toBe(409);
    expect(advisoryRows(await listHeld(wideA)).map((r) => r.version)).toEqual(['2.0.1']);

    const audits = await getTestDb().select().from(auditLogs).where(and(eq(auditLogs.resourceType, 'patch_advisory')));
    expect(audits.map((a) => a.action).sort()).toEqual(['patch.advisory.activate', 'patch.advisory.withdraw']);
    const wAudit = audits.find((a) => a.action === 'patch.advisory.withdraw')!;
    expect(wAudit).toMatchObject({ actorId: admin.userId, resourceId: ids.active, orgId: null });
    expect(wAudit.details).toMatchObject({
      packageId: shared.packageId, version: '2.0.0', from: 'active', to: 'withdrawn', reason: 'vendor fixed the installer',
    });
  });
});
