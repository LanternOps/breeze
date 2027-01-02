/**
 * Fleet hygiene findings — end-to-end integration suite (Task 11).
 *
 * Exercises the full pipeline against a REAL Postgres + Redis: producers ->
 * reconcileOrgFindings -> the findings feed (partner/org/foreign-partner/
 * site-restricted reads) -> remediation dispatch against the real
 * `device_commands` table -> RLS forge on `fleet_findings` itself.
 *
 * Route calls go through the real Hono app + authMiddleware (mirroring
 * vulnerabilitiesRemediate.integration.test.ts's `buildApp()`/`mfaHeaders()`
 * pattern) so `listFleetFindings`/`createRemediationRun` are exercised with a
 * genuine, request-shaped AuthContext (org-axis closures, site allowlist,
 * MFA gate) rather than a hand-built stand-in. `dispatchRunChunk` and
 * `pollRunProgress` have no HTTP route (per dispatch.ts's own docstring they
 * are BullMQ-worker-only functions) — those are called directly, wrapped in
 * `withSystemDbAccessContext`, exactly like `jobs/fleetRemediationDispatch.ts`
 * wraps them in production.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  deviceCommands,
  devices,
  fleetFindingDevices,
  fleetFindings,
  fleetRemediationRunTargets,
  fleetRemediationRuns,
  organizationUsers,
  scripts,
} from '../../db/schema';
import { metricAnomalies } from '../../db/schema/analytics';
import { logCorrelationRules, logCorrelations } from '../../db/schema/eventLogs';
import { deviceReliability } from '../../db/schema/reliability';
import type { AuthContext } from '../../middleware/auth';
import { getFleetRemediationDispatchQueue } from '../../jobs/fleetRemediationDispatch';
import { fleetFindingsRoutes } from '../../routes/fleetFindings';
import { dispatchRunChunk, pollRunProgress, recalculateRunRollup } from '../../services/fleetFindings/dispatch';
import { deriveRunStatus, summarizeRunTargets } from '../../services/fleetFindings/runProjection';
import {
  applyFleetFindingLifecycle,
  getFleetFinding,
  getFleetFindingCounts,
  listFleetFindings,
} from '../../services/fleetFindings/query';
import {
  produceLogCorrelationFindings,
  produceMetricAnomalyPatterns,
  produceReliabilityOffenders,
} from '../../services/fleetFindings/producers';
import { reconcileOrgFindings } from '../../services/fleetFindings/reconcile';
import { createAccessToken } from '../../services/jwt';
import { seedEpisode } from './metricAnomalyEpisodeFixtures';
import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function buildApp(): Hono {
  const app = new Hono();
  app.route('/fleet/findings', fleetFindingsRoutes);
  return app;
}

function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

/** A hand-built partner AuthContext (optionally site-restricted) for direct service calls. */
function lifecycleAuth(f: Fixture, allowedSiteIds?: string[]): AuthContext {
  return {
    principal: { kind: 'unknown' },
    token: null,
    user: { id: f.partnerUser.userId, email: 'lifecycle@example.test', name: 'Lifecycle', isPlatformAdmin: false },
    partnerId: f.partner.id,
    orgId: null,
    scope: 'partner',
    accessibleOrgIds: [f.orgA.id, f.orgB.id],
    allowedSiteIds,
    orgCondition: () => undefined,
    canAccessOrg: (id) => id === f.orgA.id || id === f.orgB.id,
  } as AuthContext;
}

function releaseGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

interface TokenSubject {
  userId: string;
  email: string;
  roleId: string;
  orgId: string | null;
  partnerId: string | null;
  scope: 'system' | 'partner' | 'organization';
}

async function tokenHeaders(subject: TokenSubject, opts: { mfa?: boolean } = {}): Promise<Record<string, string>> {
  const token = await createAccessToken({
    sub: subject.userId,
    email: subject.email,
    roleId: subject.roleId,
    orgId: subject.orgId,
    partnerId: subject.partnerId,
    scope: subject.scope,
    mfa: opts.mfa ?? false,
    aep: 1,
    mep: 1,
    sid: uniq('it-session'),
  });
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

/** Full fixture: one partner with two member orgs + a foreign partner/org. */
interface Fixture {
  partner: Awaited<ReturnType<typeof createPartner>>;
  orgA: Awaited<ReturnType<typeof createOrganization>>;
  orgB: Awaited<ReturnType<typeof createOrganization>>;
  siteA1: Awaited<ReturnType<typeof createSite>>;
  siteA2: Awaited<ReturnType<typeof createSite>>;
  siteB1: Awaited<ReturnType<typeof createSite>>;
  foreignPartner: Awaited<ReturnType<typeof createPartner>>;
  orgC: Awaited<ReturnType<typeof createOrganization>>;
  partnerUser: TokenSubject;
  orgAUser: TokenSubject;
  readOnlyUser: TokenSubject;
  /** Org-A user whose organization_users.site_ids restricts them to siteA1. */
  siteRestrictedUser: TokenSubject;
  foreignUser: TokenSubject;
  devA1: string; // site A1 — reliability offender member
  devA2: string; // site A1 — metric anomaly member
  devA3: string; // site A2 — metric anomaly member (pairs with devA2)
  devA4: string; // site A2 — sole log-correlation member
  devB1: string; // org B — reliability offender member
}

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: uniq('ff-agent'),
      hostname: uniq('ff-host'),
      osType: 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
    })
    .returning({ id: devices.id });
  if (!device) throw new Error('failed to seed device');
  return device.id;
}

async function seedOrphanRawAnomaly(
  orgId: string,
  deviceId: string,
  opts: { metricName: string; anomalyType: string; score: number }
): Promise<void> {
  const windowStart = new Date();
  const windowEnd = new Date(windowStart.getTime() + 5 * 60_000);
  await getTestDb().insert(metricAnomalies).values({
    orgId,
    deviceId,
    metricType: 'cpu',
    metricName: opts.metricName,
    anomalyType: opts.anomalyType,
    status: 'open',
    windowStart,
    windowEnd,
    observedValue: 95,
    baselineValue: 20,
    score: opts.score,
    confidence: 0.95,
  });
}

async function seedLogCorrelationFinding(
  orgId: string,
  deviceId: string,
  hostname: string
): Promise<void> {
  const now = new Date();
  const [rule] = await getTestDb()
    .insert(logCorrelationRules)
    .values({
      orgId,
      name: uniq('disk-full-pattern'),
      pattern: 'disk is full',
    })
    .returning({ id: logCorrelationRules.id });
  if (!rule) throw new Error('failed to seed log correlation rule');

  await getTestDb().insert(logCorrelations).values({
    orgId,
    ruleId: rule.id,
    pattern: 'disk is full',
    firstSeen: now,
    lastSeen: now,
    occurrences: 12,
    affectedDevices: [{ deviceId, hostname, count: 12 }],
    status: 'active',
  });
}

async function seedReliabilityOffender(orgId: string, deviceId: string, score: number): Promise<void> {
  await getTestDb().insert(deviceReliability).values({
    deviceId,
    orgId,
    reliabilityScore: score,
    uptimeScore: 50,
    crashScore: 50,
    hangScore: 50,
    serviceFailureScore: 50,
    hardwareErrorScore: 50,
    uptime7d: 90,
    uptime30d: 90,
    uptime90d: 90,
    trendDirection: 'stable',
  });
}

async function runProducersAndReconcile(orgId: string): Promise<void> {
  await withSystemDbAccessContext(async () => {
    const candidates = [
      ...(await produceMetricAnomalyPatterns(orgId)),
      ...(await produceLogCorrelationFindings(orgId)),
      ...(await produceReliabilityOffenders(orgId)),
    ];
    await reconcileOrgFindings(orgId, candidates);
  });
}

async function createTenantUser(opts: {
  partnerId: string;
  orgId: string | null;
  scope: 'partner' | 'organization';
  /** Defaults to full access. Narrow it to prove a permission gate bites. */
  permissions?: Array<{ resource: string; action: string }>;
}): Promise<TokenSubject> {
  const user = await createUser({ partnerId: opts.partnerId, orgId: opts.orgId, withMembership: false });
  const role = await createRole({
    scope: opts.scope,
    partnerId: opts.scope === 'partner' ? opts.partnerId : undefined,
    orgId: opts.scope === 'organization' ? (opts.orgId ?? undefined) : undefined,
  });
  await grantRolePermissions(role.id, opts.permissions ?? [{ resource: '*', action: '*' }]);

  if (opts.scope === 'partner') {
    await assignUserToPartner(user.id, opts.partnerId, role.id, 'all');
  } else {
    await assignUserToOrganization(user.id, opts.orgId!, role.id);
  }

  return {
    userId: user.id,
    email: user.email,
    roleId: role.id,
    orgId: opts.scope === 'organization' ? opts.orgId : null,
    partnerId: opts.partnerId,
    scope: opts.scope,
  };
}

async function buildFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA1 = await createSite({ orgId: orgA.id });
  const siteA2 = await createSite({ orgId: orgA.id });
  const siteB1 = await createSite({ orgId: orgB.id });

  const foreignPartner = await createPartner();
  const orgC = await createOrganization({ partnerId: foreignPartner.id });
  await createSite({ orgId: orgC.id });

  const partnerUser = await createTenantUser({ partnerId: partner.id, orgId: null, scope: 'partner' });
  const orgAUser = await createTenantUser({ partnerId: partner.id, orgId: orgA.id, scope: 'organization' });
  const foreignUser = await createTenantUser({ partnerId: foreignPartner.id, orgId: orgC.id, scope: 'organization' });
  // Read-only org-A tech: can see findings, must not be able to remediate.
  const readOnlyUser = await createTenantUser({
    partnerId: partner.id,
    orgId: orgA.id,
    scope: 'organization',
    permissions: [{ resource: 'devices', action: 'read' }],
  });

  // Site-restricted org-A user: a fresh membership row with site_ids narrowed
  // to siteA1 only (services/permissions.ts populates allowedSiteIds from
  // organization_users.site_ids).
  const siteRestrictedUserRow = await createUser({ partnerId: partner.id, orgId: orgA.id, withMembership: false });
  const siteRestrictedRole = await createRole({ scope: 'organization', orgId: orgA.id });
  await grantRolePermissions(siteRestrictedRole.id, [{ resource: '*', action: '*' }]);
  const membership = await assignUserToOrganization(siteRestrictedUserRow.id, orgA.id, siteRestrictedRole.id);
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds: [siteA1.id] })
    .where(eq(organizationUsers.id, membership.id));
  const siteRestrictedUser: TokenSubject = {
    userId: siteRestrictedUserRow.id,
    email: siteRestrictedUserRow.email,
    roleId: siteRestrictedRole.id,
    orgId: orgA.id,
    partnerId: partner.id,
    scope: 'organization',
  };

  const devA1 = await seedDevice(orgA.id, siteA1.id);
  const devA2 = await seedDevice(orgA.id, siteA1.id);
  const devA3 = await seedDevice(orgA.id, siteA2.id);
  const devA4 = await seedDevice(orgA.id, siteA2.id);
  const devB1 = await seedDevice(orgB.id, siteB1.id);

  // Reliability offender: devA1 only (score < 50).
  await seedReliabilityOffender(orgA.id, devA1, 30);
  // Metric anomaly pattern: devA2 (site A1) + devA3 (site A2) — >=2 devices
  // with an OPEN episode on the same (anomaly_type, metric_family), the
  // producer's hard minimum.
  const episodeStart = new Date(Date.now() - 30 * 60_000);
  for (const deviceId of [devA2, devA3]) {
    await seedEpisode({
      orgId: orgA.id,
      deviceId,
      memberCount: 1,
      start: episodeStart,
      metricName: 'cpu_percent',
      metricFamily: 'cpu',
      anomalyType: 'spike',
    });
  }
  // Orphan raw rows (open, never assembled into an episode — the prod
  // pre-release backlog) on two devices: the producer reads episodes, so
  // these must NOT surface as a second anomaly finding (#6650 follow-up).
  await seedOrphanRawAnomaly(orgA.id, devA1, { metricName: 'top_process_cpu_percent_max', anomalyType: 'process_runaway', score: 5 });
  await seedOrphanRawAnomaly(orgA.id, devA4, { metricName: 'top_process_cpu_percent_max', anomalyType: 'process_runaway', score: 5 });
  // Log correlation: devA4 (site A2) only — sole member, entirely outside site A1.
  await seedLogCorrelationFinding(orgA.id, devA4, 'devA4-host');

  // Org B: one reliability offender so the partner-scope read has a
  // second org's finding to prove visibility across both member orgs.
  await seedReliabilityOffender(orgB.id, devB1, 20);

  await runProducersAndReconcile(orgA.id);
  await runProducersAndReconcile(orgB.id);

  return {
    partner,
    orgA,
    orgB,
    siteA1,
    siteA2,
    siteB1,
    foreignPartner,
    orgC,
    partnerUser,
    orgAUser,
    readOnlyUser,
    siteRestrictedUser,
    foreignUser,
    devA1,
    devA2,
    devA3,
    devA4,
    devB1,
  };
}

interface ListedFinding {
  id: string;
  orgId: string;
  kind: string;
  deviceCount: number;
}

describe('fleet findings — end-to-end (Task 11)', () => {
  runDb('(a) partner/org/foreign-partner reads', async () => {
    const f = await buildFixture();
    const app = buildApp();

    // Partner-scope: sees both member orgs' findings (3 in org A + 1 in org B).
    const partnerRes = await app.request('/fleet/findings', { headers: await tokenHeaders(f.partnerUser) });
    expect(partnerRes.status).toBe(200);
    const partnerBody = (await partnerRes.json()) as { findings: ListedFinding[]; total: number };
    expect(partnerBody.total).toBe(4);
    const partnerOrgIds = new Set(partnerBody.findings.map((r) => r.orgId));
    expect(partnerOrgIds).toEqual(new Set([f.orgA.id, f.orgB.id]));

    // Org-scope: only its own org's findings (3: reliability, anomaly, log correlation).
    const orgRes = await app.request('/fleet/findings', { headers: await tokenHeaders(f.orgAUser) });
    expect(orgRes.status).toBe(200);
    const orgBody = (await orgRes.json()) as { findings: ListedFinding[]; total: number };
    expect(orgBody.total).toBe(3);
    expect(orgBody.findings.every((r) => r.orgId === f.orgA.id)).toBe(true);
    expect(new Set(orgBody.findings.map((r) => r.kind))).toEqual(
      new Set(['reliability_offenders', 'metric_anomaly_pattern', 'log_correlation'])
    );

    // Foreign partner: sees nothing from partner P1's orgs.
    const foreignRes = await app.request('/fleet/findings', { headers: await tokenHeaders(f.foreignUser) });
    expect(foreignRes.status).toBe(200);
    const foreignBody = (await foreignRes.json()) as { findings: ListedFinding[]; total: number };
    expect(foreignBody.total).toBe(0);
    expect(foreignBody.findings).toEqual([]);
  });

  runDb('(b) site-restricted read filters membership, recomputes deviceCount, omits zero-member findings', async () => {
    const f = await buildFixture();
    const app = buildApp();

    const res = await app.request('/fleet/findings', { headers: await tokenHeaders(f.siteRestrictedUser) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { findings: ListedFinding[]; total: number };

    // log_correlation (sole member devA4, site A2) has zero members in site
    // A1 — omitted entirely, not just filtered down to deviceCount 0.
    expect(body.total).toBe(2);
    const byKind = new Map(body.findings.map((r) => [r.kind, r]));
    expect(byKind.has('log_correlation')).toBe(false);

    // reliability_offenders: sole member devA1 IS in site A1 — visible, deviceCount unchanged at 1.
    const reliability = byKind.get('reliability_offenders');
    expect(reliability?.deviceCount).toBe(1);

    // metric_anomaly_pattern: org-wide deviceCount is 2 (devA2 + devA3), but
    // only devA2 (site A1) is in scope — recomputed down to 1.
    const anomaly = byKind.get('metric_anomaly_pattern');
    expect(anomaly?.deviceCount).toBe(1);
    // The producer's cached title/summary/evidence describe both members
    // (including devA3's id/hostname); the restricted caller gets metadata
    // rebuilt from what it can see.
    expect(anomaly).toEqual(expect.objectContaining({
      title: 'Metric anomaly pattern: 1 device', summary: null, evidence: { totalDevices: 1 },
    }));
    expect(JSON.stringify(body)).not.toContain(f.devA3);
    expect(JSON.stringify(body)).not.toContain(f.devA4);
  });

  runDb('(a2) a device moved to another org stops counting as a member of its old finding', async () => {
    const f = await buildFixture();
    const app = buildApp();

    const findingRows = await withSystemDbAccessContext(() =>
      db
        .select({ id: fleetFindings.id, kind: fleetFindings.kind })
        .from(fleetFindings)
        .where(eq(fleetFindings.orgId, f.orgA.id))
    );
    const reliabilityFinding = findingRows.find((row) => row.kind === 'reliability_offenders');
    const mixedFinding = findingRows.find((row) => row.kind === 'metric_anomaly_pattern');
    if (!reliabilityFinding || !mixedFinding) throw new Error('expected org-A fixture findings');

    // The partner can read BOTH orgs, so RLS alone does not hide a membership
    // row that followed its device to org B. Move the sole member of one
    // finding and one member of the mixed finding.
    await getTestDb().update(devices).set({ orgId: f.orgB.id, siteId: f.siteB1.id }).where(eq(devices.id, f.devA1));
    await getTestDb().update(devices).set({ orgId: f.orgB.id, siteId: f.siteB1.id }).where(eq(devices.id, f.devA3));

    const headers = await tokenHeaders(f.partnerUser, { mfa: true });
    const listResponse = await app.request('/fleet/findings', { headers });
    expect(listResponse.status).toBe(200);
    const listBody = (await listResponse.json()) as { findings: ListedFinding[]; total: number };
    expect(listBody.findings.some((finding) => finding.id === reliabilityFinding.id)).toBe(false);
    expect(listBody.findings.find((finding) => finding.id === mixedFinding.id)).toEqual(
      expect.objectContaining({ orgId: f.orgA.id, deviceCount: 1 })
    );
    expect(JSON.stringify(listBody)).not.toContain(f.devA1);
    expect(JSON.stringify(listBody)).not.toContain(f.devA3);

    const countsResponse = await app.request('/fleet/findings/counts', { headers });
    expect(countsResponse.status).toBe(200);
    const counts = (await countsResponse.json()) as { total: number; byOrg: Record<string, number> };
    expect(counts.total).toBe(3);
    expect(counts.byOrg[f.orgA.id]).toBe(2);
    expect(counts.byOrg[f.orgB.id]).toBe(1);

    const movedOnlyDetail = await app.request(`/fleet/findings/${reliabilityFinding.id}`, { headers });
    expect(movedOnlyDetail.status).toBe(404);

    const mixedDetail = await app.request(`/fleet/findings/${mixedFinding.id}`, { headers });
    expect(mixedDetail.status).toBe(200);
    const mixedBody = (await mixedDetail.json()) as { deviceCount: number; members: Array<{ deviceId: string }> };
    expect(mixedBody.deviceCount).toBe(1);
    expect(mixedBody.members.map((member) => member.deviceId)).toEqual([f.devA2]);
    expect(mixedBody).toEqual(expect.objectContaining({
      title: 'Metric anomaly pattern: 1 device', summary: null, evidence: { totalDevices: 1 },
    }));
    expect(JSON.stringify(mixedBody)).not.toContain(f.devA3);

    // System scope gets the same current-member view.
    const systemAuth = {
      principal: { kind: 'unknown' },
      user: { id: f.partnerUser.userId, email: 'system@example.test', name: 'System', isPlatformAdmin: true },
      token: null,
      partnerId: null,
      orgId: null,
      scope: 'system',
      accessibleOrgIds: null,
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    } as AuthContext;
    await withDbAccessContext(SYSTEM_CTX, async () => {
      expect(await getFleetFinding(systemAuth, reliabilityFinding.id)).toBeNull();
      const detail = await getFleetFinding(systemAuth, mixedFinding.id);
      expect(detail?.members.map((member) => member.deviceId)).toEqual([f.devA2]);
      const list = await listFleetFindings(systemAuth, { statuses: ['open'], limit: 100, offset: 0 });
      expect(list.findings.find((finding) => finding.id === mixedFinding.id)?.deviceCount).toBe(1);
      expect(list.findings.some((finding) => finding.id === reliabilityFinding.id)).toBe(false);
      const systemCounts = await getFleetFindingCounts(systemAuth);
      expect(systemCounts.byOrg[f.orgA.id]).toBe(2);
    });

    // Implicit expansion uses the same current-member projection, so the
    // moved device never reaches the run even for a partner who can see both orgs.
    const remediateResponse = await app.request(`/fleet/findings/${mixedFinding.id}/remediate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ actionKind: 'command', commandType: 'restart_service', parameters: {} }),
    });
    expect(remediateResponse.status).toBe(202);
    const remediation = (await remediateResponse.json()) as { runId: string; targetCount: number };
    expect(remediation.targetCount).toBe(1);
    const persistedTargets = await getTestDb()
      .select({ deviceId: fleetRemediationRunTargets.targetDeviceUuid })
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, remediation.runId));
    expect(persistedTargets).toEqual([{ deviceId: f.devA2 }]);
  });

  runDb('(b2) POST /remediate is gated on MFA and devices:execute, before any run row is created', async () => {
    // The remediate route is the only write path in this feature that reaches
    // real devices, and its two gates (requireMfa + requireFindingsExecute)
    // are middleware — nothing in the handler re-checks them. A middleware
    // reorder or a dropped gate is exactly the kind of change unit tests
    // (which mock authMiddleware to a pass-through) cannot see.
    const f = await buildFixture();
    const app = buildApp();

    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')))
    );
    if (!findingRow) throw new Error('reliability_offenders finding not found');

    const body = JSON.stringify({
      actionKind: 'command',
      commandType: 'restart_service',
      parameters: {},
      deviceIds: [f.devA1],
    });

    // (i) A fully-permissioned org user WITHOUT an MFA-stamped token.
    const noMfaRes = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.orgAUser, { mfa: false }),
      body,
    });
    expect([401, 403]).toContain(noMfaRes.status);

    // (ii) An MFA'd user holding devices:read but NOT devices:execute.
    const readOnlyRes = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.readOnlyUser, { mfa: true }),
      body,
    });
    expect(readOnlyRes.status).toBe(403);

    // The same read-only token CAN read the finding — proving the 403 above
    // is the execute gate biting, not a broken fixture.
    const readRes = await app.request(`/fleet/findings/${findingRow.id}`, {
      headers: await tokenHeaders(f.readOnlyUser, { mfa: true }),
    });
    expect(readRes.status).toBe(200);

    // Neither rejected call may leave a run or a target behind.
    const runs = await getTestDb()
      .select()
      .from(fleetRemediationRuns)
      .where(eq(fleetRemediationRuns.findingId, findingRow.id));
    expect(runs).toHaveLength(0);
  });

  runDb('(b3) site-restricted remediation and run history cover only the visible members', async () => {
    const f = await buildFixture();
    const app = buildApp();

    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'metric_anomaly_pattern')))
    );
    if (!findingRow) throw new Error('metric_anomaly_pattern finding not found');

    // No deviceIds: the finding has devA2 (visible site) and devA3 (hidden
    // site); the run must expand to devA2 only.
    const response = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.siteRestrictedUser, { mfa: true }),
      body: JSON.stringify({ actionKind: 'command', commandType: 'restart_service', parameters: {} }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { runId: string; targetCount: number; skipped: unknown[] };
    expect(body.targetCount).toBe(1);
    expect(body.skipped).toEqual([]);

    const persistedTargets = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, body.runId));
    expect(persistedTargets.map((target) => target.targetDeviceUuid)).toEqual([f.devA2]);

    // Explicitly naming the hidden device: reported like a non-member, with
    // no hostname/site recorded for it.
    const explicitResponse = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.siteRestrictedUser, { mfa: true }),
      body: JSON.stringify({ actionKind: 'command', commandType: 'restart_service', parameters: {}, deviceIds: [f.devA3] }),
    });
    expect(explicitResponse.status).toBe(202);
    const explicitBody = (await explicitResponse.json()) as { runId: string; skipped: unknown[] };
    expect(explicitBody.skipped).toEqual([{ deviceId: f.devA3, reason: 'not_member' }]);
    const [explicitTarget] = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, explicitBody.runId));
    expect(explicitTarget).toEqual(expect.objectContaining({ hostnameSnapshot: null, siteIdSnapshot: null }));

    // Eleven newer hidden-only runs: visibility must be applied before the
    // ten-row history cap, or the older visible run would be crowded out.
    const hiddenRuns = await getTestDb()
      .insert(fleetRemediationRuns)
      .values(
        Array.from({ length: 11 }, (_, index) => ({
          orgId: f.orgA.id,
          findingId: findingRow.id,
          findingRevision: findingRow.revision,
          actionKind: 'command' as const,
          commandType: 'restart_service',
          status: 'succeeded' as const,
          targetCount: 1,
          succeededCount: 1,
          failedCount: 0,
          skippedCount: 0,
          createdBy: f.siteRestrictedUser.userId,
          createdAt: new Date(Date.now() + (index + 1) * 1_000),
        }))
      )
      .returning({ id: fleetRemediationRuns.id });
    await getTestDb().insert(fleetRemediationRunTargets).values(
      hiddenRuns.map((run) => ({
        runId: run.id,
        orgId: f.orgA.id,
        targetDeviceUuid: f.devA3,
        hostnameSnapshot: 'H-AT-CREATION',
        siteIdSnapshot: f.siteA2.id,
        status: 'succeeded' as const,
      }))
    );

    const findingResponse = await app.request(`/fleet/findings/${findingRow.id}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(findingResponse.status).toBe(200);
    const findingBody = (await findingResponse.json()) as {
      runs: Array<{ id: string; targetCount: number; succeededCount: number; failedCount: number; skippedCount: number }>;
    };
    expect(findingBody.runs).toHaveLength(1);
    expect(findingBody.runs[0]).toEqual(
      expect.objectContaining({ id: body.runId, targetCount: 1, succeededCount: 0, failedCount: 0, skippedCount: 0 })
    );

    const runResponse = await app.request(`/fleet/findings/runs/${body.runId}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(runResponse.status).toBe(200);
    const runBody = (await runResponse.json()) as { targetCount: number; targets: Array<{ deviceId: string }> };
    expect(runBody.targetCount).toBe(1);
    expect(runBody.targets.map((target) => target.deviceId)).toEqual([f.devA2]);

    // A run that touched both a visible and a hidden device reports only the
    // visible part, counts included.
    await getTestDb().insert(fleetRemediationRunTargets).values({
      runId: hiddenRuns[0]!.id,
      orgId: f.orgA.id,
      targetDeviceUuid: f.devA2,
      hostnameSnapshot: 'V-AT-CREATION',
      siteIdSnapshot: f.siteA1.id,
      status: 'failed' as const,
    });
    const mixedRunResponse = await app.request(`/fleet/findings/runs/${hiddenRuns[0]!.id}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(mixedRunResponse.status).toBe(200);
    const mixedRun = (await mixedRunResponse.json()) as {
      targetCount: number; succeededCount: number; failedCount: number; targets: Array<{ deviceId: string }>;
    };
    expect(mixedRun).toEqual(expect.objectContaining({ targetCount: 1, succeededCount: 0, failedCount: 1 }));
    expect(JSON.stringify(mixedRun)).not.toContain(f.devA3);
    expect(JSON.stringify(mixedRun)).not.toContain('H-AT-CREATION');

    // The device's CURRENT site decides visibility, not the snapshot.
    await getTestDb().update(devices).set({ siteId: f.siteA2.id }).where(eq(devices.id, f.devA2));
    const movedOutResponse = await app.request(`/fleet/findings/runs/${body.runId}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(movedOutResponse.status).toBe(404);

    await getTestDb().update(devices).set({ siteId: f.siteA1.id }).where(eq(devices.id, f.devA3));
    const movedInResponse = await app.request(`/fleet/findings/runs/${hiddenRuns[1]!.id}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(movedInResponse.status).toBe(200);
    const movedInBody = (await movedInResponse.json()) as { targetCount: number; targets: Array<{ deviceId: string; siteId: string }> };
    expect(movedInBody.targetCount).toBe(1);
    expect(movedInBody.targets).toEqual([expect.objectContaining({ deviceId: f.devA3, siteId: f.siteA1.id })]);

    // And a target device moved to another org drops out of its old run.
    await getTestDb().update(devices).set({ orgId: f.orgB.id, siteId: f.siteB1.id }).where(eq(devices.id, f.devA3));
    const movedOrgResponse = await app.request(`/fleet/findings/runs/${hiddenRuns[1]!.id}`, {
      headers: await tokenHeaders(f.siteRestrictedUser),
    });
    expect(movedOrgResponse.status).toBe(404);
  });

  runDb('(b3.1) a site-restricted caller gets run progress from visible targets, no dismissal note', async () => {
    const f = await buildFixture();
    const app = buildApp();
    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'metric_anomaly_pattern')))
    );
    if (!findingRow) throw new Error('metric_anomaly_pattern finding not found');
    await getTestDb().update(fleetFindings)
      .set({ status: 'dismissed', dismissNotes: 'H-NOTE' })
      .where(eq(fleetFindings.id, findingRow.id));

    const minute = (m: number) => new Date(Date.UTC(2026, 7, 7, 12, m));
    const [run] = await getTestDb().insert(fleetRemediationRuns).values({
      orgId: f.orgA.id, findingId: findingRow.id, findingRevision: findingRow.revision,
      actionKind: 'command', commandType: 'restart_service', status: 'partial',
      targetCount: 2, succeededCount: 1, failedCount: 1, createdBy: f.orgAUser.userId,
      createdAt: minute(0), startedAt: minute(1), completedAt: minute(50),
    }).returning({ id: fleetRemediationRuns.id });
    const target = { runId: run!.id, orgId: f.orgA.id };
    await getTestDb().insert(fleetRemediationRunTargets).values([
      { ...target, targetDeviceUuid: f.devA2, status: 'succeeded', queuedAt: minute(5), completedAt: minute(9) },
      { ...target, targetDeviceUuid: f.devA3, status: 'failed', queuedAt: minute(2), completedAt: minute(49) },
    ]);

    type RunBody = { status: string; startedAt: string | null; completedAt: string | null; createdBy: string };
    const read = async (user: TokenSubject) => {
      const headers = await tokenHeaders(user);
      const detail = await app.request(`/fleet/findings/runs/${run!.id}`, { headers });
      const finding = await app.request(`/fleet/findings/${findingRow.id}`, { headers });
      expect([detail.status, finding.status]).toEqual([200, 200]);
      const findingBody = (await finding.json()) as { dismissNotes: string | null; runs: RunBody[] };
      return { detail: (await detail.json()) as RunBody, listed: findingBody.runs[0]!, note: findingBody.dismissNotes };
    };

    // The SQL aggregates of the list and the in-memory ones of the detail agree.
    const visible = {
      status: 'succeeded', startedAt: minute(5).toISOString(), completedAt: minute(9).toISOString(),
      createdBy: f.orgAUser.userId,
    };
    const limited = await read(f.siteRestrictedUser);
    expect(limited.detail).toMatchObject(visible);
    expect(limited.listed).toMatchObject(visible);
    expect(limited.note).toBeNull();

    const stored = { status: 'partial', startedAt: minute(1).toISOString(), completedAt: minute(50).toISOString() };
    const full = await read(f.orgAUser);
    expect(full.detail).toMatchObject(stored);
    expect(full.listed).toMatchObject(stored);
    expect(full.note).toBe('H-NOTE');

    // Only the hidden device has been started: the visible part is still queued.
    await getTestDb().update(fleetRemediationRuns).set({ status: 'running', completedAt: null })
      .where(eq(fleetRemediationRuns.id, run!.id));
    await getTestDb().update(fleetRemediationRunTargets)
      .set({ status: 'pending', queuedAt: null, completedAt: null })
      .where(and(eq(fleetRemediationRunTargets.runId, run!.id), eq(fleetRemediationRunTargets.targetDeviceUuid, f.devA2)));
    const waiting = { status: 'queued', startedAt: null, completedAt: null };
    const later = await read(f.siteRestrictedUser);
    expect(later.detail).toMatchObject(waiting);
    expect(later.listed).toMatchObject(waiting);
  });

  runDb('(b3.2) script parameters and results of a run need scripts:read, and bound parameters stay masked', async () => {
    const f = await buildFixture();
    const app = buildApp();
    const [findingRow] = await withSystemDbAccessContext(() =>
      db.select().from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')))
    );
    if (!findingRow) throw new Error('reliability_offenders finding not found');
    // A partner-wide script, as shared libraries are; the run's reader is an org user.
    const [script] = await getTestDb().insert(scripts).values({
      orgId: null, partnerId: f.partner.id, name: uniq('ff-script'), osTypes: ['windows'],
      language: 'powershell', content: 'exit 0', runAs: 'system',
      parameters: [
        { name: 'path', type: 'string', required: false, source: 'runtime' },
        { name: 'licence', type: 'string', required: true, source: 'tenantSecret', variableKey: 'licence_key' },
      ],
    }).returning({ id: scripts.id });
    const [run] = await getTestDb().insert(fleetRemediationRuns).values({
      orgId: f.orgA.id, findingId: findingRow.id, findingRevision: findingRow.revision,
      actionKind: 'script', scriptId: script!.id, status: 'succeeded', targetCount: 1, succeededCount: 1,
      parameterSnapshot: { path: 'C:/Temp', licence: 'LIC-12345' }, createdBy: f.orgAUser.userId,
    }).returning({ id: fleetRemediationRuns.id });
    await getTestDb().insert(fleetRemediationRunTargets).values({
      runId: run!.id, orgId: f.orgA.id, targetDeviceUuid: f.devA1, status: 'succeeded',
      resultSummary: '{"exitCode":0,"stdout":"OUTPUT-MARKER"}',
    });

    const read = async (user: TokenSubject) => {
      const res = await app.request(`/fleet/findings/runs/${run!.id}`, { headers: await tokenHeaders(user) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { parameterSnapshot: unknown; targets: Array<{ status: string; resultSummary: unknown }> };
      return { parameters: body.parameterSnapshot, status: body.targets[0]!.status, result: body.targets[0]!.resultSummary };
    };
    // devices:read only
    expect(await read(f.readOnlyUser)).toEqual({ parameters: null, status: 'succeeded', result: null });
    const full = {
      parameters: { path: 'C:/Temp', licence: '[REDACTED]' }, status: 'succeeded', result: '{"exitCode":0,"stdout":"OUTPUT-MARKER"}',
    };
    expect(await read(f.orgAUser)).toEqual(full);
    expect(await read(f.partnerUser)).toEqual(full);
  });

  runDb('(b4) PATCH lifecycle requires MFA and access to every member device', async () => {
    const f = await buildFixture();
    const app = buildApp();
    const rows = await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.orgId, f.orgA.id));
    // devA2 (site A1, visible) + devA3 (site A2, hidden from the restricted user).
    const mixed = rows.find((row) => row.kind === 'metric_anomaly_pattern')!;
    // devA1 only (site A1) — fully visible to the restricted user.
    const sole = rows.find((row) => row.kind === 'reliability_offenders')!;
    const patchBody = JSON.stringify({ action: 'acknowledge' });

    // Without an MFA-stamped token the gate refuses before any write.
    const noMfa = await app.request(`/fleet/findings/${sole.id}`, {
      method: 'PATCH', headers: await tokenHeaders(f.orgAUser, { mfa: false }), body: patchBody,
    });
    expect([401, 403]).toContain(noMfa.status);

    // A transition is one shared row for every member: a caller who can see
    // only devA2 must not acknowledge it for devA3 as well.
    const partial = await app.request(`/fleet/findings/${mixed.id}`, {
      method: 'PATCH', headers: await tokenHeaders(f.siteRestrictedUser, { mfa: true }), body: patchBody,
    });
    expect(partial.status).toBe(403);
    expect(JSON.stringify(await partial.json())).not.toContain(f.devA3);

    const [mixedAfter] = await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.id, mixed.id));
    const [soleAfterNoMfa] = await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.id, sole.id));
    expect(mixedAfter?.status).toBe('open');
    expect(soleAfterNoMfa?.status).toBe('open');

    // Every member visible: allowed.
    const full = await app.request(`/fleet/findings/${sole.id}`, {
      method: 'PATCH', headers: await tokenHeaders(f.siteRestrictedUser, { mfa: true }), body: patchBody,
    });
    expect(full.status).toBe(200);
    expect(await full.json()).toEqual(expect.objectContaining({ status: 'acknowledged' }));

    // An unrestricted org user with MFA can still act on the mixed finding.
    const orgWide = await app.request(`/fleet/findings/${mixed.id}`, {
      method: 'PATCH', headers: await tokenHeaders(f.orgAUser, { mfa: true }), body: patchBody,
    });
    expect(orgWide.status).toBe(200);
  });

  runDb('(b5) lifecycle denies a finding whose only member moved to another org the caller can also read', async () => {
    const f = await buildFixture();
    const [sole] = await getTestDb().select().from(fleetFindings).where(and(
      eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')
    ));
    if (!sole) throw new Error('sole-member fixture missing');

    // Same-partner destination: RLS alone still shows the membership row to
    // this partner, so the current-org check is what has to refuse it.
    await getTestDb().update(devices).set({ orgId: f.orgB.id, siteId: f.siteB1.id }).where(eq(devices.id, f.devA1));
    for (const siteCeiling of [[f.siteB1.id], undefined]) {
      const result = await withDbAccessContext(SYSTEM_CTX, () => applyFleetFindingLifecycle(
        lifecycleAuth(f, siteCeiling), sole.id, 'acknowledge', undefined, f.partnerUser.userId
      ));
      expect(result).toEqual({ ok: false, status: 404, error: 'Finding not found' });
    }
    const [unchanged] = await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.id, sole.id));
    expect(unchanged?.status).toBe('open');
  });

  runDb.each(['move', 'lifecycle'] as const)('(b6) lifecycle vs site move ordering: %s wins the row lock', async (winner) => {
    const f = await buildFixture();
    const [finding] = await getTestDb().select().from(fleetFindings).where(and(
      eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')
    ));
    if (!finding) throw new Error('sole-member fixture missing');
    const auth = lifecycleAuth(f, [f.siteA1.id]);
    const held = releaseGate();
    const release = releaseGate();
    let holderPid = 0;
    const transition = () => applyFleetFindingLifecycle(auth, finding.id, 'acknowledge', undefined, f.partnerUser.userId);

    // Each barrier holds a real PostgreSQL transaction open. Observed
    // blocking (pg_blocking_pids), not a timing sleep, proves the contending
    // statement reached the lock before the winner is released.
    const first = winner === 'move'
      ? getTestDb().transaction(async (tx) => {
          const [backend] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
          holderPid = Number(backend!.pid);
          await tx.update(devices).set({ siteId: f.siteA2.id }).where(eq(devices.id, f.devA1));
          held.release();
          await release.promise;
        })
      : withDbAccessContext(SYSTEM_CTX, async () => {
          const [backend] = await db.execute(sql`SELECT pg_backend_pid() AS pid`);
          holderPid = Number(backend!.pid);
          const result = await transition();
          held.release();
          await release.promise;
          return result;
        });
    await Promise.race([held.promise, first]);
    const second = winner === 'move'
      ? withDbAccessContext(SYSTEM_CTX, transition)
      : getTestDb().update(devices).set({ siteId: f.siteA2.id }).where(eq(devices.id, f.devA1)).execute();
    try {
      await vi.waitFor(async () => {
        const blocked = await getTestDb().execute(sql`
          SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        expect(blocked.length).toBeGreaterThan(0);
      }, { timeout: 10000, interval: 20 });
    } finally {
      release.release();
      await Promise.allSettled([first, second]);
    }
    const result = winner === 'move' ? await second : await first;
    expect(result).toEqual(winner === 'move'
      ? { ok: false, status: 404, error: 'Finding not found' }
      : expect.objectContaining({ ok: true }));
    const [stored] = await getTestDb().select().from(fleetFindings).where(eq(fleetFindings.id, finding.id));
    expect(stored?.status).toBe(winner === 'move' ? 'open' : 'acknowledged');
    const [device] = await getTestDb().select().from(devices).where(eq(devices.id, f.devA1));
    expect(device?.siteId).toBe(f.siteA2.id);
  });

  runDb('a remediation run is committed before its jobs are queued', async () => {
    const f = await buildFixture();
    const [findingRow] = await getTestDb().select().from(fleetFindings)
      .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')));
    const queue = getFleetRemediationDispatchQueue();
    const seenByAWorker: number[] = [];
    // What a worker would read, on its own connection, once the first job exists.
    const upsert = vi.spyOn(queue, 'upsertJobScheduler').mockImplementation((async (_id: string, _repeat: unknown, job: { data: { runId: string } }) => {
      const rows = await getTestDb().select({ id: fleetRemediationRuns.id }).from(fleetRemediationRuns)
        .where(eq(fleetRemediationRuns.id, job.data.runId));
      seenByAWorker.push(rows.length);
    }) as never);
    try {
      const res = await buildApp().request(`/fleet/findings/${findingRow!.id}/remediate`, {
        method: 'POST',
        headers: await tokenHeaders(f.orgAUser, { mfa: true }),
        body: JSON.stringify({ actionKind: 'command', commandType: 'restart_service', parameters: {}, deviceIds: [f.devA1] }),
      });
      expect(res.status).toBe(202);
      expect(seenByAWorker).toEqual([1]);
    } finally {
      upsert.mockRestore();
    }
  });

  runDb('(c) createRemediationRun + dispatchRunChunk against the real device_commands table', async () => {
    const f = await buildFixture();
    const app = buildApp();

    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')))
    );
    if (!findingRow) throw new Error('reliability_offenders finding not found');

    const remediateRes = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.orgAUser, { mfa: true }),
      body: JSON.stringify({
        actionKind: 'command',
        commandType: 'restart_service',
        parameters: {},
        deviceIds: [f.devA1],
      }),
    });
    expect(remediateRes.status).toBe(202);
    const remediateBody = (await remediateRes.json()) as { runId: string; targetCount: number; skipped: unknown[] };
    expect(remediateBody.targetCount).toBe(1);
    expect(remediateBody.skipped).toEqual([]);

    const runId = remediateBody.runId;

    // Run created with the correct org + a target snapshot before dispatch.
    const [run] = await getTestDb().select().from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, runId));
    if (!run) throw new Error('remediation run not found');
    expect(run.orgId).toBe(f.orgA.id);
    expect(run.findingId).toBe(findingRow.id);
    expect(run.targetCount).toBe(1);
    expect(run.status).toBe('queued');

    const [targetBeforeDispatch] = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, runId));
    if (!targetBeforeDispatch) throw new Error('remediation run target not found');
    expect(targetBeforeDispatch.orgId).toBe(f.orgA.id);
    expect(targetBeforeDispatch.targetDeviceUuid).toBe(f.devA1);
    expect(targetBeforeDispatch.status).toBe('pending');

    // dispatchRunChunk fans out via queueCommandForExecution — a real
    // device_commands row lands, attributed to devA1 (an org-A device).
    await withSystemDbAccessContext(() => dispatchRunChunk(runId, 0));

    const cmds = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, f.devA1), eq(deviceCommands.type, 'restart_service')));
    expect(cmds.length).toBe(1);
    const command = cmds[0]!;

    const [targetAfterDispatch] = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, runId));
    expect(targetAfterDispatch?.status).toBe('queued');
    expect(targetAfterDispatch?.deviceCommandId).toBe(command.id);

    // The chunk's own roll-up recompute (#3637) already ran — the run left
    // `queued` without waiting for a poll tick. With the target still in
    // flight the recompute must hold the run OPEN: `running`, no completedAt,
    // and no count credited to a target that has not resolved. A recompute
    // that derived in-flight from anything other than the live target rows
    // would terminalize here and the poll scheduler would unschedule itself
    // before ever reconciling this command.
    const [runAfterDispatch] = await getTestDb()
      .select()
      .from(fleetRemediationRuns)
      .where(eq(fleetRemediationRuns.id, runId));
    expect(runAfterDispatch?.status).toBe('running');
    expect(runAfterDispatch?.completedAt).toBeNull();
    expect(runAfterDispatch?.succeededCount).toBe(0);
    expect(runAfterDispatch?.failedCount).toBe(0);
    expect(runAfterDispatch?.skippedCount).toBe(0);

    // Simulate the agent completing the command.
    await getTestDb()
      .update(deviceCommands)
      .set({ status: 'completed', result: { ok: true }, completedAt: new Date() })
      .where(eq(deviceCommands.id, command.id));

    await withSystemDbAccessContext(() => pollRunProgress(runId));

    const [targetFinal] = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, runId));
    expect(targetFinal?.status).toBe('succeeded');

    const [runFinal] = await getTestDb().select().from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, runId));
    expect(runFinal?.status).toBe('succeeded');
    expect(runFinal?.succeededCount).toBe(1);
    expect(runFinal?.failedCount).toBe(0);
    expect(runFinal?.completedAt).not.toBeNull();
  });

  runDb('(c2) #3637: the run roll-up is fresh the moment a dispatch chunk ends, with no poll tick', async () => {
    // THE regression. `dispatchRunChunk`'s markTargetSkipped/markTargetFailed
    // used to write the target row and nothing else, so the run's
    // succeeded/failed/skipped columns kept their creation-time values until
    // `pollRunProgress` next fired — up to 30 seconds later. The web UI was
    // patched to count target rows itself (#3633), but the run-detail and
    // run-list API responses, AI tools and reports all read the columns and so
    // reported a finished run as all-zeros-and-still-queued.
    //
    // Both devices are offline, so the whole chunk resolves inside dispatch
    // (skipped/unreachable) with no device_commands and nothing for a poll to
    // reconcile. `pollRunProgress` is deliberately NEVER called in this test:
    // if the roll-up is only correct after a poll, this fails.
    const f = await buildFixture();
    const app = buildApp();

    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, f.devA2));
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, f.devA3));

    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'metric_anomaly_pattern')))
    );
    if (!findingRow) throw new Error('metric_anomaly_pattern finding not found');

    const remediateRes = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.orgAUser, { mfa: true }),
      body: JSON.stringify({
        actionKind: 'command',
        commandType: 'restart_service',
        parameters: {},
        deviceIds: [f.devA2, f.devA3],
      }),
    });
    expect(remediateRes.status).toBe(202);
    const { runId } = (await remediateRes.json()) as { runId: string };

    await withSystemDbAccessContext(() => dispatchRunChunk(runId, 0));

    const targets = await getTestDb()
      .select()
      .from(fleetRemediationRunTargets)
      .where(eq(fleetRemediationRunTargets.runId, runId));
    expect(targets.length).toBe(2);
    expect(targets.every((t) => t.status === 'skipped' && t.skipReason === 'unreachable')).toBe(true);
    // Nothing was ever sent to a device, so there is no command for a poll to
    // resolve — the run is fully determined by what dispatch already wrote.
    expect(targets.every((t) => t.deviceCommandId === null)).toBe(true);

    const [run] = await getTestDb().select().from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, runId));
    expect(run?.skippedCount).toBe(2);
    expect(run?.succeededCount).toBe(0);
    expect(run?.failedCount).toBe(0);
    expect(run?.status).toBe('failed');
    expect(run?.completedAt).not.toBeNull();
  });

  runDb('(c3) the roll-up recompute is idempotent and never resurrects a cancelled run', async () => {
    // Two properties the ABSOLUTE recompute buys over the per-target atomic
    // increment the issue also floated. (1) A BullMQ retry re-runs a chunk
    // whose targets are already terminal; an increment would double-count them
    // permanently, a recompute cannot. (2) Cancellation is an operator
    // decision about the RUN, not a fact about its targets — a recompute
    // triggered by a late chunk or poll must not rewrite `cancelled` back to a
    // target-derived status, which would restart the run in every UI reading
    // the column.
    const f = await buildFixture();
    const app = buildApp();

    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, f.devA1));

    const [findingRow] = await withSystemDbAccessContext(() =>
      db
        .select()
        .from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')))
    );
    if (!findingRow) throw new Error('reliability_offenders finding not found');

    const remediateRes = await app.request(`/fleet/findings/${findingRow.id}/remediate`, {
      method: 'POST',
      headers: await tokenHeaders(f.orgAUser, { mfa: true }),
      body: JSON.stringify({
        actionKind: 'command',
        commandType: 'restart_service',
        parameters: {},
        deviceIds: [f.devA1],
      }),
    });
    expect(remediateRes.status).toBe(202);
    const { runId } = (await remediateRes.json()) as { runId: string };

    await withSystemDbAccessContext(() => dispatchRunChunk(runId, 0));
    const [afterFirst] = await getTestDb()
      .select()
      .from(fleetRemediationRuns)
      .where(eq(fleetRemediationRuns.id, runId));
    expect(afterFirst?.skippedCount).toBe(1);

    // Replay the identical chunk, exactly as a BullMQ retry would.
    await withSystemDbAccessContext(() => dispatchRunChunk(runId, 0));
    const [afterReplay] = await getTestDb()
      .select()
      .from(fleetRemediationRuns)
      .where(eq(fleetRemediationRuns.id, runId));
    expect(afterReplay?.skippedCount).toBe(1);
    expect(afterReplay?.completedAt).toEqual(afterFirst?.completedAt);

    // Now cancel the run and let a late poll fire against it.
    await getTestDb()
      .update(fleetRemediationRuns)
      .set({ status: 'cancelled' })
      .where(eq(fleetRemediationRuns.id, runId));

    await withSystemDbAccessContext(() => pollRunProgress(runId));

    const [afterCancel] = await getTestDb()
      .select()
      .from(fleetRemediationRuns)
      .where(eq(fleetRemediationRuns.id, runId));
    expect(afterCancel?.status).toBe('cancelled');
  });

  runDb('(c4) the status a limited caller gets follows the same rule as the stored roll-up', async () => {
    const f = await buildFixture();
    const [findingRow] = await withSystemDbAccessContext(() =>
      db.select().from(fleetFindings)
        .where(and(eq(fleetFindings.orgId, f.orgA.id), eq(fleetFindings.kind, 'reliability_offenders')))
    );
    if (!findingRow) throw new Error('reliability_offenders finding not found');

    const statuses = ['pending', 'queued', 'succeeded', 'failed', 'skipped'] as const;
    // Every set of target statuses, the empty one included.
    for (let mask = 0; mask < 2 ** statuses.length; mask += 1) {
      const present = statuses.filter((_, bit) => mask & (1 << bit));
      const [run] = await getTestDb().insert(fleetRemediationRuns).values({
        orgId: f.orgA.id, findingId: findingRow.id, findingRevision: findingRow.revision,
        actionKind: 'command', commandType: 'restart_service', targetCount: present.length,
      }).returning({ id: fleetRemediationRuns.id });
      if (present.length > 0) {
        await getTestDb().insert(fleetRemediationRunTargets).values(present.map((status) => ({
          runId: run!.id, orgId: f.orgA.id, targetDeviceUuid: randomUUID(), status,
        })));
      }
      await withSystemDbAccessContext(() => recalculateRunRollup(run!.id));
      const [stored] = await getTestDb().select({ status: fleetRemediationRuns.status })
        .from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, run!.id));

      const targets = await getTestDb().select().from(fleetRemediationRunTargets)
        .where(eq(fleetRemediationRunTargets.runId, run!.id));

      expect(deriveRunStatus(summarizeRunTargets(targets)), `targets: ${present.join(', ') || 'none'}`).toBe(stored!.status);
    }
  });

  runDb('(d) RLS forge: cross-tenant INSERT into fleet_findings fails with 42501', async () => {
    const f = await buildFixture();

    await expect(
      withDbAccessContext(orgContext(f.orgB.id), () =>
        db
          .insert(fleetFindings)
          .values({
            orgId: f.orgA.id,
            kind: 'reliability_offenders',
            semanticKey: 'reliability:forged',
            title: 'Forged finding',
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          })
          .returning()
      )
    ).rejects.toMatchObject({ cause: { code: '42501' } });

    // Sanity: the legitimate org-A context CAN insert into its own org.
    const inserted = await withDbAccessContext(orgContext(f.orgA.id), () =>
      db
        .insert(fleetFindings)
        .values({
          orgId: f.orgA.id,
          kind: 'reliability_offenders',
          semanticKey: 'reliability:sanity-check',
          title: 'Sanity-check finding',
          firstSeenAt: new Date(),
          lastSeenAt: new Date(),
        })
        .returning({ id: fleetFindings.id }),
    );
    expect(inserted).toHaveLength(1);

    // Cross-tenant SELECT of a real org-A finding is invisible to org B.
    const [realFinding] = await withSystemDbAccessContext(() =>
      db.select({ id: fleetFindings.id }).from(fleetFindings).where(eq(fleetFindings.orgId, f.orgA.id)).limit(1),
    );
    if (realFinding) {
      const visibleToOrgB = await withDbAccessContext(orgContext(f.orgB.id), () =>
        db.select({ id: fleetFindings.id }).from(fleetFindings).where(eq(fleetFindings.id, realFinding.id)),
      );
      expect(visibleToOrgB).toEqual([]);
    }

    // fleet_finding_devices carries the same shape-1 direct org_id policy —
    // forging membership under a mismatched org also fails 42501.
    await expect(
      withDbAccessContext(orgContext(f.orgB.id), () =>
        db
          .insert(fleetFindingDevices)
          .values({
            findingId: inserted[0]!.id,
            orgId: f.orgA.id,
            deviceId: f.devA1,
            sourceKind: 'device_reliability',
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          })
          .returning(),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });
});
