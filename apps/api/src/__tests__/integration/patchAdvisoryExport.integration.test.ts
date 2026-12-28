/**
 * #14138 (plan W5b Task 1, spec §10.1 and §11): publication approval and the export the feed
 * publisher reads, against real Postgres as `breeze_app`, through the real auth middleware.
 *
 * Proves:
 *   - approval needs a platform admin with MFA, and writes one audit row; a non-admin is refused;
 *   - only an active, instance-origin advisory can be approved: a feed row, a candidate or a
 *     withdrawn row cannot;
 *   - the token-gated internal export holds approved rows only, as drafts with the FeedEntryDraft
 *     keys; an approved row withdrawn later is exported as `withdrawn`; revoking removes it;
 *   - `affectedFromVersions` are the from-versions of the `missing` rows behind the advisory, at
 *     most ten, from eligible partners only;
 *   - a recursive scan of the export finds no uuid, no tenant, site, device or user name, no
 *     withdrawal reason and no number other than the schema version;
 *   - the internal route answers 404 with no token configured and 401 on a wrong one.
 *
 * Fixtures are re-seeded per test: setup.ts TRUNCATEs between tests.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { auditLogs, partners, patchAdvisories, patchInstallOutcomes, users, wingetPackageIndex } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToPartner, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { FEED_ENTRY_DRAFT_KEYS } from '../../services/patchAdvisories/feedEntry';

const { adminRoutes } = await import('../../routes/admin');
const { internalPatchAdvisoryExportRoutes } = await import('../../routes/internal/patchAdvisoryExport');

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono()
  .route('/api/v1/admin', adminRoutes)
  .route('/api/v1/internal/patch-advisories', internalPatchAdvisoryExportRoutes);

const DAY = 24 * 60 * 60 * 1000;
const TOKEN = `export-${'t'.repeat(40)}`;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const WITHDRAWAL_REASON = 'Not reproducible on the Riverside lab machine';
const PKGS = ['Contoso.Export', 'Fabrikam.Export', 'Feed.Export', 'Cand.Export', 'Ineligible.Export'];

afterEach(async () => {
  delete process.env.PATCH_ADVISORY_EXPORT_TOKEN;
  await getTestDb().delete(wingetPackageIndex).where(inArray(wingetPackageIndex.packageId, PKGS));
});

async function adminCaller(opts: { platformAdmin: boolean; mfa: boolean }) {
  const partner = await createPartner({ name: 'Northwind IT Partners' });
  const user = await createUser({ partnerId: partner.id, email: `jane.doe-${randomUUID().slice(0, 6)}@acmedental.example`, name: 'Jane Doe' });
  if (opts.platformAdmin) await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partner.id, role.id, 'all');
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId: partner.id,
    scope: 'partner', mfa: opts.mfa, aep: 1, mep: 1, sid: randomUUID(),
  });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  return {
    userId: user.id,
    approve: (id: string, approved = true) => app.request(`/api/v1/admin/patch-advisories/${id}/publish-approval`, {
      method: 'POST', headers, body: JSON.stringify({ approved }),
    }),
    withdraw: (id: string) => app.request(`/api/v1/admin/patch-advisories/${id}/withdraw`, {
      method: 'POST', headers, body: JSON.stringify({ reason: WITHDRAWAL_REASON }),
    }),
    adminExport: () => app.request('/api/v1/admin/patch-advisories/export', { headers }),
  };
}

const internalExport = (token?: string) =>
  app.request('/api/v1/internal/patch-advisories/export', token ? { headers: { Authorization: `Bearer ${token}` } } : {});

async function index(packageId: string) {
  await getTestDb().insert(wingetPackageIndex).values({
    packageId, vendorSegment: packageId.split('.')[0]!, nameSegment: packageId.split('.')[1]!, syncedCommitSha: 'test',
  }).onConflictDoNothing();
}

async function advisory(fields: Partial<typeof patchAdvisories.$inferInsert> & { packageId: string; version: string }) {
  await index(fields.packageId);
  const [row] = await getTestDb().insert(patchAdvisories).values({
    origin: 'instance', source: 'winget', severity: 'removes_app', failureClass: null, state: 'active',
    activatedAt: new Date(Date.now() - DAY), expiresAt: new Date(Date.now() + 20 * DAY), ...fields,
  }).returning({ id: patchAdvisories.id });
  return row!.id;
}

/** A partner with realistic names all the way down, `age` days old. */
async function tenant(names: { partner: string; org: string; site: string; host: string }, ageDays = 60) {
  const partner = await createPartner({ name: names.partner });
  await getTestDb().update(partners).set({ createdAt: new Date(Date.now() - ageDays * DAY) }).where(eq(partners.id, partner.id));
  const org = await createOrganization({ partnerId: partner.id, name: names.org });
  const site = await createSite({ orgId: org.id, name: names.site });
  const device = await createDevice({ orgId: org.id, siteId: site.id, hostname: names.host });
  return { orgId: org.id, deviceId: device.id };
}

async function missing(t: { orgId: string; deviceId: string }, packageId: string, version: string, fromVersion: string) {
  const commandId = randomUUID();
  await getTestDb().insert(patchInstallOutcomes).values({
    orgId: t.orgId, deviceId: t.deviceId, kind: 'install', commandId, reportedByCommandId: commandId, source: 'winget',
    packageId, fromVersion, expectedVersion: version, actedVersion: version, toVersion: null, outcome: 'missing', bound: true,
  });
}

type Export = { schemaVersion: number; generatedAt: string; entries: Array<Record<string, unknown>> };

async function readExport(): Promise<Export> {
  process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
  const res = await internalExport(TOKEN);
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return (await res.json()) as Export;
}

function walk(value: unknown, keys: string[], leaves: unknown[]): void {
  if (Array.isArray(value)) value.forEach((v) => walk(v, keys, leaves));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { keys.push(k); walk(v, keys, leaves); }
  } else leaves.push(value);
}

describe('patch advisory publication approval and export', () => {
  runDb('only a platform admin with MFA can approve; the change is audited', async () => {
    const id = await advisory({ packageId: 'Contoso.Export', version: '2.0.0' });
    const noMfa = await adminCaller({ platformAdmin: true, mfa: false });
    expect((await noMfa.approve(id)).status).toBe(403);
    const notAdmin = await adminCaller({ platformAdmin: false, mfa: true });
    expect((await notAdmin.approve(id)).status).toBe(403);
    const [still] = await getTestDb().select({ s: patchAdvisories.publishState }).from(patchAdvisories).where(eq(patchAdvisories.id, id));
    expect(still!.s).toBe('none');

    const admin = await adminCaller({ platformAdmin: true, mfa: true });
    const res = await admin.approve(id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { publishState: string } }).data.publishState).toBe('approved');
    const audits = await getTestDb().select().from(auditLogs)
      .where(and(eq(auditLogs.action, 'patch.advisory.publish_approve'), eq(auditLogs.resourceId, id)));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorId).toBe(admin.userId);
  });

  runDb('a feed row, a candidate and a withdrawn row cannot be approved', async () => {
    const admin = await adminCaller({ platformAdmin: true, mfa: true });
    const feed = await advisory({ packageId: 'Feed.Export', version: '1.0.0', origin: 'feed', feedId: 'f'.repeat(32), feedRevision: 1 });
    const candidate = await advisory({ packageId: 'Cand.Export', version: '1.0.0', state: 'candidate', activatedAt: null });
    const withdrawn = await advisory({ packageId: 'Contoso.Export', version: '1.0.0', state: 'withdrawn', withdrawnAt: new Date(), withdrawalReason: WITHDRAWAL_REASON });
    for (const [id, code] of [[feed, 'feed_origin'], [candidate, 'not_active'], [withdrawn, 'not_active']] as const) {
      const res = await admin.approve(id);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe(code);
    }
    const rows = await getTestDb().select({ s: patchAdvisories.publishState }).from(patchAdvisories);
    expect(rows.every((r) => r.s === 'none')).toBe(true);
  });

  runDb('the export holds approved rows only; withdrawn later → withdrawn; revoked → gone', async () => {
    const admin = await adminCaller({ platformAdmin: true, mfa: true });
    const approved = await advisory({ packageId: 'Contoso.Export', version: '2.0.0' });
    const notApproved = await advisory({ packageId: 'Fabrikam.Export', version: '3.1.0', severity: 'fails_to_install', failureClass: 'installer_failed' });
    expect((await admin.approve(approved)).status).toBe(200);
    expect((await admin.approve(notApproved)).status).toBe(200);
    expect((await admin.approve(notApproved, false)).status).toBe(200);
    await advisory({ packageId: 'Feed.Export', version: '1.0.0', origin: 'feed', feedId: 'f'.repeat(32), feedRevision: 1 });

    let body = await readExport();
    expect(body.schemaVersion).toBe(1);
    expect(body.entries.map((e) => `${e.packageId} ${e.version} ${e.state}`)).toEqual(['Contoso.Export 2.0.0 active']);

    expect((await admin.withdraw(approved)).status).toBe(200);
    body = await readExport();
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({ packageId: 'Contoso.Export', state: 'withdrawn' });

    expect((await admin.approve(approved, false)).status).toBe(200);
    body = await readExport();
    expect(body.entries).toEqual([]);

    // The admin route returns the same body as the internal one.
    const adminBody = (await (await admin.adminExport()).json()) as Export;
    expect(adminBody.entries).toEqual([]);
  });

  runDb('affectedFromVersions: from-versions of eligible missing rows, at most ten; privacy scan finds nothing', async () => {
    const admin = await adminCaller({ platformAdmin: true, mfa: true });
    const acme = await tenant({ partner: 'Acme Dental Group', org: 'Acme Dental — Main Street', site: 'Main Street Office', host: 'ACME-FRONTDESK-01' });
    const river = await tenant({ partner: 'Riverside Family Clinic', org: 'Riverside Clinic North', site: 'North Wing', host: 'RFC-RECEPTION-PC' });
    const young = await tenant({ partner: 'Brand New MSP', org: 'Brand New Org', site: 'Brand New Site', host: 'NEW-PC-01' }, 1);
    const id = await advisory({ packageId: 'Contoso.Export', version: '2.0.0' });
    // Each from-version seen at both eligible partners; 1.0.0 on one extra device (most devices first).
    for (let i = 0; i < 12; i += 1) {
      await missing(acme, 'Contoso.Export', '2.0.0', `1.${i}.0`);
      await missing(river, 'Contoso.Export', '2.0.0', `1.${i}.0`);
    }
    const acme2 = { orgId: acme.orgId, deviceId: (await createDevice({ orgId: acme.orgId, siteId: (await createSite({ orgId: acme.orgId })).id })).id };
    await missing(acme2, 'Contoso.Export', '2.0.0', '1.0.0');
    await missing(young, 'Contoso.Export', '2.0.0', '0.9.9'); // ineligible partner: never counted
    // One partner only, on more devices than any other value: it would rank first, and is never exported.
    for (let i = 0; i < 5; i += 1) {
      const d = await createDevice({ orgId: acme.orgId, siteId: (await createSite({ orgId: acme.orgId })).id });
      await missing({ orgId: acme.orgId, deviceId: d.id }, 'Contoso.Export', '2.0.0', 'AcmeLab-0.1');
    }
    expect((await admin.approve(id)).status).toBe(200);
    expect((await admin.withdraw(id)).status).toBe(200); // the reason is free text: must not leak

    const body = await readExport();
    expect(body.entries).toHaveLength(1);
    const entry = body.entries[0]!;
    const from = entry.affectedFromVersions as string[];
    expect(from).toHaveLength(10);
    expect(new Set(from).size).toBe(10);
    expect(from).not.toContain('0.9.9');
    expect(from).toContain('1.0.0');
    expect(from[0]).toBe('1.0.0'); // two devices: most devices first

    expect(Object.keys(body).sort()).toEqual(['entries', 'generatedAt', 'schemaVersion']);
    for (const e of body.entries) {
      for (const k of Object.keys(e)) expect((FEED_ENTRY_DRAFT_KEYS as readonly string[]).includes(k)).toBe(true);
    }
    const keys: string[] = [];
    const leaves: unknown[] = [];
    walk(body, keys, leaves);
    const forbidden = [
      'Acme Dental Group', 'Acme Dental — Main Street', 'Main Street Office', 'ACME-FRONTDESK-01',
      'Riverside Family Clinic', 'Riverside Clinic North', 'North Wing', 'RFC-RECEPTION-PC',
      'Brand New MSP', 'NEW-PC-01', 'Northwind IT Partners', 'Jane Doe', 'acmedental.example', WITHDRAWAL_REASON, 'AcmeLab',
      acme.orgId, acme.deviceId, river.orgId, river.deviceId, id,
    ];
    for (const k of keys) expect(UUID_RE.test(k)).toBe(false);
    const numbers = leaves.filter((l) => typeof l === 'number');
    expect(numbers).toEqual([1]); // schemaVersion, and nothing else: no count of partners or devices
    for (const leaf of leaves) {
      if (typeof leaf !== 'string') continue;
      expect(UUID_RE.test(leaf)).toBe(false);
      for (const f of forbidden) expect(leaf.toLowerCase()).not.toContain(f.toLowerCase());
    }
  });

  runDb('the export filter: an approved feed row or candidate is never exported; an approved expired row is, as active', async () => {
    await advisory({ packageId: 'Feed.Export', version: '1.0.0', origin: 'feed', feedId: 'f'.repeat(32), feedRevision: 1, publishState: 'approved' });
    await advisory({ packageId: 'Cand.Export', version: '1.0.0', state: 'candidate', activatedAt: null, publishState: 'approved' });
    const past = new Date(Date.now() - DAY);
    await advisory({ packageId: 'Contoso.Export', version: '3.0.0', state: 'expired', expiresAt: past, publishState: 'approved' });
    const body = await readExport();
    expect(body.entries).toEqual([expect.objectContaining({
      packageId: 'Contoso.Export', version: '3.0.0', state: 'active', expiresAt: past.toISOString(),
    })]);
  });

  runDb('internal route: 404 with no token configured, 401 on a wrong token', async () => {
    delete process.env.PATCH_ADVISORY_EXPORT_TOKEN;
    expect((await internalExport(TOKEN)).status).toBe(404);
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
    expect((await internalExport(`${TOKEN}-wrong`)).status).toBe(401);
    expect((await internalExport()).status).toBe(401);
    expect((await internalExport(TOKEN)).status).toBe(200);
  });
});
