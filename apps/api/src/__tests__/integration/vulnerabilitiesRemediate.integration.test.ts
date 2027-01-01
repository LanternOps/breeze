import './setup';

import { beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';

import { db, withSystemDbAccessContext } from '../../db';
import {
  auditLogs,
  deviceCommands,
  devicePatches,
  devices,
  deviceVulnerabilities,
  patchApprovals,
  patches,
  softwareInventory,
  softwareProductResolutions,
  softwareProducts,
  softwareVulnerabilities,
  vulnerabilities,
  vulnerabilitySources,
} from '../../db/schema';
import { vulnerabilityRoutes } from '../../routes/vulnerabilities';
import { createAccessToken } from '../../services/jwt';
import { getTestDb } from './setup';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/vulnerabilities', vulnerabilityRoutes);
  return app;
}

async function mfaHeaders(env: TestEnvironment): Promise<Record<string, string>> {
  // setupTestEnvironment issues an mfa:false token; the remediate route requires
  // requireMfa(), so forge an mfa-satisfied token for the same user/role/org.
  const token = await createAccessToken({
    sub: env.user.id,
    email: env.user.email,
    roleId: env.role.id,
    orgId: env.organization.id,
    partnerId: env.partner.id,
    scope: 'organization',
    mfa: true,
    // Epoch claims (core-auth PR 1): authMiddleware rejects access tokens
    // missing aep/mep/sid or stale vs users.auth_epoch/mfa_epoch (DB default 1).
    aep: 1,
    mep: 1,
    sid: 'it-session',
  });
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

beforeEach(async () => {
  await withSystemDbAccessContext(async () => {
    await db.delete(deviceVulnerabilities);
    await db.delete(softwareVulnerabilities);
    await db.delete(softwareProductResolutions);
    await db.delete(softwareProducts);
    await db.delete(vulnerabilities);
    await db.delete(vulnerabilitySources);
  });
});

async function seedDevice(env: TestEnvironment, osType: 'windows' | 'macos' | 'linux' = 'windows'): Promise<string> {
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId: env.organization.id,
      siteId: env.site.id,
      agentId: uniq('rem-agent'),
      hostname: uniq('rem-host'),
      osType,
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
    })
    .returning({ id: devices.id });
  if (!device) throw new Error('failed to seed device');
  return device.id;
}

async function seedVuln(cveId: string): Promise<string> {
  const [row] = await getTestDb()
    .insert(vulnerabilities)
    .values({
      cveId,
      source: 'msrc',
      description: `${cveId} remediation test`,
      severity: 'critical',
      cvssVersion: '3.1',
      cvssScore: '9.8',
      knownExploited: true,
      patchAvailable: true,
      rawPayload: { test: true },
    })
    .returning({ id: vulnerabilities.id });
  if (!row) throw new Error('failed to seed vulnerability');
  return row.id;
}

async function seedDeviceVuln(
  orgId: string,
  deviceId: string,
  vulnerabilityId: string,
  softwareInventoryId?: string,
): Promise<string> {
  const [row] = await getTestDb()
    .insert(deviceVulnerabilities)
    .values({
      orgId,
      deviceId,
      vulnerabilityId,
      softwareInventoryId: softwareInventoryId ?? null,
      status: 'open',
      riskScore: '100.00',
      detectedAt: new Date('2026-06-23T12:00:00Z'),
    })
    .returning({ id: deviceVulnerabilities.id });
  if (!row) throw new Error('failed to seed device vulnerability');
  return row.id;
}

/** Full remediable state: device + open device-vuln + a pending, non-superseded
 *  patch advertising the CVE + (optionally) a partner-wide approval. */
async function seedRemediableDeviceVuln(opts: { cveId: string; approved?: boolean }): Promise<{
  env: TestEnvironment;
  orgId: string;
  deviceId: string;
  dvId: string;
}> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const deviceId = await seedDevice(env);
  const vulnerabilityId = await seedVuln(opts.cveId);
  const dvId = await seedDeviceVuln(env.organization.id, deviceId, vulnerabilityId);

  const [patch] = await getTestDb()
    .insert(patches)
    .values({
      source: 'microsoft',
      externalId: uniq('KB'),
      title: 'Cumulative security update',
      severity: 'critical',
      cveIds: [opts.cveId],
      supersededBy: null,
      releaseDate: '2026-06-01',
    })
    .returning({ id: patches.id });
  if (!patch) throw new Error('failed to seed patch');

  await getTestDb().insert(devicePatches).values({
    deviceId,
    orgId: env.organization.id,
    patchId: patch.id,
    status: 'pending',
  });

  if (opts.approved !== false) {
    await getTestDb().insert(patchApprovals).values({
      partnerId: env.partner.id,
      patchId: patch.id,
      status: 'approved',
    });
  }

  return { env, orgId: env.organization.id, deviceId, dvId };
}

/**
 * Third-party finding shape: the finding is tied to an installed-software row
 * and the device has a pending winget-style patch for the same product that
 * does NOT advertise the CVE (cveIds empty — the production norm, since only
 * OSV-enriched catalog packages ever get cveIds). Remediation must fall back
 * to product-identity matching.
 */
async function seedThirdPartyFinding(opts: {
  cveId: string;
  patchTitle?: string;
  patchPackageId?: string;
  patchVersion?: string;
  invName?: string;
  invVendor?: string;
  invScope?: 'user';
  extraPatch?: { title: string; packageId: string };
  vulnerableRange?: { versionEndExcluding: string };
  approved?: boolean;
}): Promise<{ env: TestEnvironment; orgId: string; deviceId: string; dvId: string }> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const deviceId = await seedDevice(env);
  const vulnerabilityId = await seedVuln(opts.cveId);

  const [inv] = await getTestDb()
    .insert(softwareInventory)
    .values({
      deviceId,
      orgId: env.organization.id,
      name: opts.invName ?? 'Mozilla Firefox (x64 en-US)',
      version: '128.0',
      vendor: opts.invVendor ?? 'Mozilla',
      scope: opts.invScope,
    })
    .returning({ id: softwareInventory.id });
  if (!inv) throw new Error('failed to seed software inventory');

  const dvId = await seedDeviceVuln(env.organization.id, deviceId, vulnerabilityId, inv.id);

  const patchRows: Array<{ title: string; packageId: string }> = [
    { title: opts.patchTitle ?? 'Mozilla Firefox', packageId: opts.patchPackageId ?? 'Mozilla.Firefox' },
    ...(opts.extraPatch ? [opts.extraPatch] : []),
  ];
  for (const p of patchRows) {
    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: 'third_party',
        externalId: uniq(p.packageId),
        title: p.title,
        packageId: p.packageId,
        version: opts.patchVersion ?? '129.0',
        severity: 'unknown',
        supersededBy: null,
        releaseDate: '2026-07-01',
      })
      .returning({ id: patches.id });
    if (!patch) throw new Error('failed to seed third-party patch');

    await getTestDb().insert(devicePatches).values({
      deviceId,
      orgId: env.organization.id,
      patchId: patch.id,
      status: 'pending',
    });

    if (opts.approved !== false) {
      await getTestDb().insert(patchApprovals).values({
        partnerId: env.partner.id,
        patchId: patch.id,
        status: 'approved',
      });
    }
  }

  if (opts.vulnerableRange) {
    const [product] = await getTestDb()
      .insert(softwareProducts)
      .values({
        normalizedName: 'mozilla firefox',
        normalizedVendor: 'mozilla',
        cpe: 'cpe:2.3:a:mozilla:firefox',
        cpeConfidence: 'curated',
      })
      .returning({ id: softwareProducts.id });
    if (!product) throw new Error('failed to seed software product');
    await getTestDb().insert(softwareProductResolutions).values({
      lookupName: 'mozilla firefox (x64 en-us)',
      lookupVendor: 'mozilla',
      normalizedName: 'mozilla firefox',
      softwareProductId: product.id,
      confidence: 'curated',
      matchedVia: 'curated',
      resolverVersion: 1,
      resolvedAt: new Date('2026-07-01T00:00:00Z'),
    });
    await getTestDb().insert(softwareVulnerabilities).values({
      productId: product.id,
      vulnerabilityId,
      versionEndExcluding: opts.vulnerableRange.versionEndExcluding,
    });
  }

  return { env, orgId: env.organization.id, deviceId, dvId };
}

/**
 * One CVE on two installed products of one device, each with a pending 2.0
 * upgrade: 2.0 is still vulnerable for alpha (fixed in 3.0) and fixed for beta
 * (fixed in 1.5).
 */
async function seedOneCveOnTwoProducts() {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const deviceId = await seedDevice(env);
  const vulnerabilityId = await seedVuln('CVE-2025-60010');
  const dvIds = { alpha: '', beta: '' };
  const patchIds = { alpha: '', beta: '' };
  for (const [key, fixedIn] of [['alpha', '3.0'], ['beta', '1.5']] as const) {
    const name = `Acme ${key}`;
    const [inv] = await getTestDb()
      .insert(softwareInventory)
      .values({ deviceId, orgId: env.organization.id, name, version: '1.0', vendor: 'Acme' })
      .returning({ id: softwareInventory.id });
    dvIds[key] = await seedDeviceVuln(env.organization.id, deviceId, vulnerabilityId, inv!.id);

    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: 'third_party',
        externalId: uniq(`Acme.${key}`),
        title: name,
        packageId: `Acme.${key}`,
        version: '2.0',
        severity: 'unknown',
        releaseDate: '2026-07-01',
      })
      .returning({ id: patches.id });
    patchIds[key] = patch!.id;
    await getTestDb().insert(devicePatches)
      .values({ deviceId, orgId: env.organization.id, patchId: patch!.id, status: 'pending' });
    await getTestDb().insert(patchApprovals)
      .values({ partnerId: env.partner.id, patchId: patch!.id, status: 'approved' });

    const [product] = await getTestDb()
      .insert(softwareProducts)
      .values({
        normalizedName: name.toLowerCase(),
        normalizedVendor: 'acme',
        cpe: `cpe:2.3:a:acme:${key}`,
        cpeConfidence: 'curated',
      })
      .returning({ id: softwareProducts.id });
    await getTestDb().insert(softwareProductResolutions).values({
      lookupName: name.toLowerCase(),
      lookupVendor: 'acme',
      normalizedName: name.toLowerCase(),
      softwareProductId: product!.id,
      confidence: 'curated',
      matchedVia: 'curated',
      resolverVersion: 1,
      resolvedAt: new Date('2026-07-01T00:00:00Z'),
    });
    await getTestDb().insert(softwareVulnerabilities)
      .values({ productId: product!.id, vulnerabilityId, versionEndExcluding: fixedIn });
  }
  return { env, deviceId, dvIds, patchIds };
}

/**
 * Windows OS finding shape (#2733): the finding has NO software link (the shape
 * the fleet view groups as "Windows updates") and the device has pending
 * microsoft-source patches that do NOT advertise the CVE (the production norm —
 * WUA scans carry no CVE data). Remediation must fall back to the newest
 * pending, approved, non-superseded cumulative/security update.
 */
async function seedWindowsOsFinding(opts: {
  cveId: string;
  osType?: 'windows' | 'macos' | 'linux';
  osPatches: Array<{
    title: string;
    category?: string;
    releaseDate: string;
    approved?: boolean;
    superseded?: boolean;
  }>;
}): Promise<{
  env: TestEnvironment;
  orgId: string;
  deviceId: string;
  dvId: string;
  patchIdByTitle: Record<string, string>;
}> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const deviceId = await seedDevice(env, opts.osType ?? 'windows');
  const vulnerabilityId = await seedVuln(opts.cveId);
  const dvId = await seedDeviceVuln(env.organization.id, deviceId, vulnerabilityId);

  const patchIdByTitle: Record<string, string> = {};
  for (const p of opts.osPatches) {
    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: 'microsoft',
        externalId: uniq('KB'),
        title: p.title,
        category: p.category ?? 'security',
        severity: 'critical',
        supersededBy: p.superseded ? uniq('KB-newer') : null,
        releaseDate: p.releaseDate,
      })
      .returning({ id: patches.id });
    if (!patch) throw new Error('failed to seed microsoft patch');
    patchIdByTitle[p.title] = patch.id;

    // The device's own classification: the shared row's is not read on
    // Windows Update rows (services/patchSeverityOverlay.ts).
    await getTestDb().insert(devicePatches).values({
      deviceId,
      orgId: env.organization.id,
      patchId: patch.id,
      status: 'pending',
      reportedSeverity: 'critical',
      reportedCategory: p.category ?? 'security',
    });

    if (p.approved !== false) {
      await getTestDb().insert(patchApprovals).values({
        partnerId: env.partner.id,
        patchId: patch.id,
        status: 'approved',
      });
    }
  }

  return { env, orgId: env.organization.id, deviceId, dvId, patchIdByTitle };
}

/** Open device-vuln with NO matching pending patch. */
async function seedDeviceVulnNoPatch(): Promise<{ env: TestEnvironment; dvId: string }> {
  const env = await setupTestEnvironment({ scope: 'organization' });
  const deviceId = await seedDevice(env);
  const vulnerabilityId = await seedVuln(uniq('CVE-NOPATCH'));
  const dvId = await seedDeviceVuln(env.organization.id, deviceId, vulnerabilityId);
  return { env, dvId };
}

async function auditCount(action: string, orgId: string): Promise<number> {
  const rows = await getTestDb()
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, action), eq(auditLogs.orgId, orgId)));
  return rows.length;
}

describe('POST /api/v1/vulnerabilities/remediate', () => {
  runDb('queues an install command for a remediable device vuln', async () => {
    const { env, orgId, deviceId, dvId } = await seedRemediableDeviceVuln({ cveId: 'CVE-2025-50165' });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: unknown[] };
    expect(body.scheduled).toBe(1);

    const cmds = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds.length).toBe(1);

    // Audit is fire-and-forget (createAuditLogAsync is void) — poll for the row.
    await expect.poll(() => auditCount('vulnerability.remediate', orgId), {
      timeout: 5000,
      interval: 100,
    }).toBeGreaterThanOrEqual(1);
  });

  runDb('skips a vuln whose patch is unapproved', async () => {
    const { env, dvId } = await seedRemediableDeviceVuln({ cveId: 'CVE-2025-50166', approved: false });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('patch_not_approved');
  });

  runDb('skips a vuln with no pending matching patch', async () => {
    const { env, dvId } = await seedDeviceVulnNoPatch();
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('no_available_patch');
  });

  runDb('falls back to product matching for a third-party finding without cveIds', async () => {
    const { env, deviceId, dvId } = await seedThirdPartyFinding({ cveId: 'CVE-2025-60001' });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: unknown[] };
    expect(body.scheduled).toBe(1);
    expect(body.skipped).toEqual([]);

    const cmds = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds.length).toBe(1);
  });

  runDb('installs nothing for a program that one user installed (#15396)', async () => {
    const { env, deviceId, dvId } = await seedThirdPartyFinding({ cveId: 'CVE-2025-60396', invScope: 'user' });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(await res.json()).toMatchObject({ scheduled: 0, skipped: [{ reason: 'no_available_patch' }] });
    const cmds = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
    expect(cmds).toEqual([]);
  });

  runDb('matches a vendor-prefixed inventory name against a bare patch title when the packageId corroborates the vendor', async () => {
    // Inventory "Mozilla Firefox" but the pending patch title is just "Firefox"
    // (no vendor prefix), so the exact nameKey ("mozilla firefox") misses and
    // the vendor-stripped key ("firefox") is tried. packageId "Mozilla.Firefox"
    // names the same vendor, so the fallback fires. This is the branch the
    // earlier fallback test never exercised (its title matched nameKey directly).
    const { env, deviceId, dvId } = await seedThirdPartyFinding({
      cveId: 'CVE-2025-60010',
      invName: 'Mozilla Firefox',
      invVendor: 'Mozilla',
      patchTitle: 'Firefox',
      patchPackageId: 'Mozilla.Firefox',
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number };
    expect(body.scheduled).toBe(1);
    const cmds = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds.length).toBe(1);
  });

  runDb('refuses a vendor-stripped match against a different vendor\'s pending patch (no wrong-product install)', async () => {
    // Inventory "Adobe Reader" (vendor Adobe) has no "adobe reader" patch, so the
    // stripped key "reader" is tried. The only pending patch titled "Reader"
    // belongs to a DIFFERENT product (packageId "Foxit.Reader"). Without vendor
    // corroboration this would remediate Foxit's patch for the Adobe finding —
    // the wrong product. The guard must decline instead.
    const { env, deviceId, dvId } = await seedThirdPartyFinding({
      cveId: 'CVE-2025-60011',
      invName: 'Adobe Reader',
      invVendor: 'Adobe',
      patchTitle: 'Reader',
      patchPackageId: 'Foxit.Reader',
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('no_available_patch');
    const cmds = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds.length).toBe(0);
  });

  runDb('keeps the approval gate on the third-party fallback path', async () => {
    const { env, dvId } = await seedThirdPartyFinding({ cveId: 'CVE-2025-60002', approved: false });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('patch_not_approved');
  });

  runDb('skips a third-party fallback patch whose version is still vulnerable', async () => {
    // Pending upgrade targets 129.0 but the CVE is only fixed in 130.0 —
    // installing it cannot resolve the finding, so nothing is scheduled.
    const { env, dvId } = await seedThirdPartyFinding({
      cveId: 'CVE-2025-60003',
      patchVersion: '129.0',
      vulnerableRange: { versionEndExcluding: '130.0' },
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('no_available_patch');
  });

  // Remediate keeps the request order, so running both orders makes each product
  // the first of the range read once.
  for (const order of [['alpha', 'beta'], ['beta', 'alpha']] as const) {
    runDb(`applies each product's own range when one CVE is on two products (${order.join(', ')})`, async () => {
      const { env, deviceId, dvIds, patchIds } = await seedOneCveOnTwoProducts();
      const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
        method: 'POST',
        headers: await mfaHeaders(env),
        body: JSON.stringify({ deviceVulnerabilityIds: order.map((key) => dvIds[key]) }),
      });
      const body = await res.json() as { scheduled: number; skipped: Array<{ id: string; reason: string }> };
      expect(body.scheduled).toBe(1);
      expect(body.skipped).toEqual([{ id: dvIds.alpha, reason: 'no_available_patch' }]);

      const commands = await getTestDb()
        .select({ payload: deviceCommands.payload })
        .from(deviceCommands)
        .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
      expect(commands).toHaveLength(1);
      expect((commands[0]!.payload as { patchIds: string[] }).patchIds).toEqual([patchIds.beta]);
    });
  }

  runDb('schedules a third-party fallback patch whose version clears the vulnerable range', async () => {
    const { env, dvId } = await seedThirdPartyFinding({
      cveId: 'CVE-2025-60004',
      patchVersion: '130.0',
      vulnerableRange: { versionEndExcluding: '130.0' },
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: unknown[] };
    expect(body.scheduled).toBe(1);
  });

  runDb('drops an ambiguous normalized title (two packageIds) instead of guessing', async () => {
    const { env, dvId } = await seedThirdPartyFinding({
      cveId: 'CVE-2025-60005',
      // Same normalized name ("mozilla firefox") from a different packageId —
      // the x64/x86-twin shape. Neither may be picked.
      extraPatch: { title: 'Mozilla Firefox (x86)', packageId: 'Mozilla.Firefox.x86' },
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('no_available_patch');
  });

  runDb('targets the newest pending OS cumulative for a Windows OS finding', async () => {
    const { env, deviceId, dvId, patchIdByTitle } = await seedWindowsOsFinding({
      cveId: 'CVE-2025-70001',
      osPatches: [
        // Newest security update overall is the .NET cumulative — the OS
        // cumulative must still win (rank), and the newer of the two OS
        // cumulatives must be picked (release date within rank).
        { title: '2026-07 Cumulative Update for .NET Framework 3.5 and 4.8.1 for Windows 11 (KB5041002)', releaseDate: '2026-07-09' },
        { title: '2026-07 Cumulative Update for Windows 11 Version 23H2 for x64-based Systems (KB5040442)', releaseDate: '2026-07-08' },
        { title: '2026-06 Cumulative Update for Windows 11 Version 23H2 for x64-based Systems (KB5039212)', releaseDate: '2026-06-11' },
        // Non-security categories must never be targeted.
        { title: 'Security Intelligence Update for Microsoft Defender Antivirus (KB2267602)', category: 'definitions', releaseDate: '2026-07-20' },
      ],
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { scheduled: number; skipped: unknown[] };
    expect(body.scheduled).toBe(1);
    expect(body.skipped).toEqual([]);

    const cmds = await getTestDb()
      .select({ payload: deviceCommands.payload })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds.length).toBe(1);
    expect(cmds[0]!.payload).toEqual({
      patchIds: [patchIdByTitle['2026-07 Cumulative Update for Windows 11 Version 23H2 for x64-based Systems (KB5040442)']],
    });
  });

  runDb('skips superseded and unapproved cumulatives on the OS fallback path', async () => {
    const { env, deviceId, dvId, patchIdByTitle } = await seedWindowsOsFinding({
      cveId: 'CVE-2025-70002',
      osPatches: [
        { title: '2026-07 Cumulative Update for Windows 11 Version 23H2 (KB5040442)', releaseDate: '2026-07-08', superseded: true },
        { title: '2026-06 Cumulative Update for Windows 11 Version 23H2 (KB5039212)', releaseDate: '2026-06-11', approved: false },
        { title: '2026-05 Cumulative Update for Windows 11 Version 23H2 (KB5037771)', releaseDate: '2026-05-14' },
      ],
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: unknown[] };
    expect(body.scheduled).toBe(1);

    const cmds = await getTestDb()
      .select({ payload: deviceCommands.payload })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(cmds[0]!.payload).toEqual({
      patchIds: [patchIdByTitle['2026-05 Cumulative Update for Windows 11 Version 23H2 (KB5037771)']],
    });
  });

  runDb('keeps the approval gate on the OS fallback path', async () => {
    const { env, dvId } = await seedWindowsOsFinding({
      cveId: 'CVE-2025-70003',
      osPatches: [
        { title: '2026-07 Cumulative Update for Windows 11 Version 23H2 (KB5040442)', releaseDate: '2026-07-08', approved: false },
      ],
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('patch_not_approved');
  });

  runDb('does not apply the OS fallback to non-Windows devices', async () => {
    const { env, dvId } = await seedWindowsOsFinding({
      cveId: 'CVE-2025-70004',
      osType: 'macos',
      osPatches: [
        { title: '2026-07 Cumulative Update for Windows 11 Version 23H2 (KB5040442)', releaseDate: '2026-07-08' },
      ],
    });
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: await mfaHeaders(env),
      body: JSON.stringify({ deviceVulnerabilityIds: [dvId] }),
    });
    const body = await res.json() as { scheduled: number; skipped: Array<{ reason: string }> };
    expect(body.scheduled).toBe(0);
    expect(body.skipped[0]!.reason).toBe('no_available_patch');
  });

  runDb('rejects an unauthenticated caller', async () => {
    const res = await buildApp().request('/api/v1/vulnerabilities/remediate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceVulnerabilityIds: ['00000000-0000-0000-0000-000000000000'] }),
    });
    expect(res.status).toBe(401);
  });
});
