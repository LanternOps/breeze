import './setup';

import { randomUUID } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Count every step outside the ambient DB context taken WHILE a context is
// held. `runOutsideDbContext` is the first step of every system-context
// escalation (`readOwnPartnerAxisRows`, `readWithPartnerAxisVisibility`), each
// of which borrows a SECOND pooled connection while the claim still holds its
// own (#1105). The eligibility reads must stay on the claim's connection.
// Work deferred until the claim's context has exited (the cancel path's
// automation-action terminaliser, `runAfterDbContextExit`) holds nothing and
// is not counted.
const dbSpy = vi.hoisted(() => ({ outside: 0 }));
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return {
    ...actual,
    runOutsideDbContext: ((fn: () => unknown) => {
      if (actual.getCurrentDbAccessContext() !== undefined) dbSpy.outside += 1;
      return (actual.runOutsideDbContext as (f: () => unknown) => unknown)(fn);
    }) as typeof actual.runOutsideDbContext,
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  deviceCommands,
  deviceHardware,
  deviceOemUpdateStatus,
  devicePatches,
  devices,
  patchApprovals,
  patchJobResults,
  patchJobs,
  patchPolicies,
  patches,
} from '../../db/schema';
import { __testOnly as patchExecutorTestOnly } from '../../jobs/patchJobExecutor';
import { claimPendingCommandForDelivery, claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { computeOccurrence } from '../../services/oemUpdates/occurrence';
import { REQUESTED_PATCHES_NO_LONGER_ELIGIBLE } from '../../services/installPatchesRevalidation';
import { handleInstallPatchesResult } from '../../services/patchJobFinalizer';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { createOrganization, createPartner, deviceAgentId, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * #12493 — a queued `install_patches` from a job that names its patches (the
 * AI `manage_patches` install) is re-judged at delivery under the device's
 * LIVE policy and ring. If any delivered patch is no longer eligible the
 * whole command is cancelled (the approval pinned that exact set); otherwise
 * it is delivered. Every claim below runs as `breeze_app` under the context
 * the agent heartbeat builds (org-scoped, `currentPartnerId` = the device
 * org's partner), so the RLS visibility of every table the resolver reads is
 * what decides the outcome — mocks cannot.
 */

const AGENT_CAPS = {
  peripheralPolicyProtocolVersion: 2,
  rollbackProtocolVersion: 1,
  pamLifetimeProtocolVersion: 2,
} as const;

const AUTO_APPROVE_CRITICAL = { enabled: true, severities: ['critical'] };

type RingOpts = {
  autoApprove?: Record<string, unknown>;
  excludeCategories?: string[];
  appRules?: Array<{ source: string; packageId: string; action: 'block' }>;
  partnerId?: string;
};

describe('install_patches delivery revalidation (#12493) — real PostgreSQL, agent claim context', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    dbSpy.outside = 0;
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await clearStatementFaults();
  });

  function agentContext(): DbAccessContext {
    // The exact shape middleware/agentAuth.ts builds for a heartbeat.
    return {
      scope: 'organization',
      orgId: env.organization.id,
      accessibleOrgIds: [env.organization.id],
      accessiblePartnerIds: [],
      currentPartnerId: env.partner.id,
    };
  }

  async function makeRing(opts: RingOpts = {}) {
    const [ring] = await getTestDb()
      .insert(patchPolicies)
      .values({
        partnerId: opts.partnerId ?? env.partner.id,
        kind: 'ring',
        name: `reval ring ${randomUUID().slice(0, 8)}`,
        deferralDays: 0,
        autoApprove: opts.autoApprove ?? {},
        categoryRules: [],
        excludeCategories: opts.excludeCategories ?? [],
        appRules: opts.appRules ?? [],
      })
      .returning();
    if (!ring) throw new Error('ring fixture insert failed');
    return ring;
  }

  /**
   * A PARTNER-WIDE configuration policy (org_id NULL) linking `ringId`,
   * assigned at `level`. Partner-wide on purpose: the agent context reads it
   * only through the own-partner SELECT branch, so an invisible read would
   * resolve "no policy" and flip the control to a false cancel.
   */
  async function linkPolicy(
    ringId: string,
    level: 'organization' | 'device',
    targetId: string,
    partnerWide = true,
    sources: string[] = ['os'],
  ) {
    return withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({
          orgId: partnerWide ? null : env.organization.id,
          partnerId: partnerWide ? env.partner.id : null,
          name: `reval policy ${randomUUID().slice(0, 8)}`,
          status: 'active',
        })
        .returning({ id: configurationPolicies.id });
      const [link] = await db
        .insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ringId, inlineSettings: {} })
        .returning({ id: configPolicyFeatureLinks.id });
      await db.insert(configPolicyPatchSettings).values({ featureLinkId: link!.id, sources });
      await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
      return policy!;
    });
  }

  async function makeDevice() {
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `reval-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'linux',
        osVersion: 'test',
        architecture: 'x64',
        agentVersion: '0.0.0-test',
        status: 'offline',
      })
      .returning();
    if (!device) throw new Error('device fixture insert failed');
    return device;
  }

  async function makeOutstandingPatch(
    deviceId: string,
    over: { severity?: string; category?: string; source?: 'microsoft' | 'third_party'; packageId?: string } = {},
  ) {
    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: over.source ?? 'microsoft',
        packageId: over.packageId ?? null,
        externalId: `KB${randomUUID().slice(0, 8)}`,
        title: 'reval patch',
        severity: (over.severity ?? 'critical') as 'critical',
        category: over.category ?? 'security',
        releaseDate: '2020-01-01',
        requiresReboot: false,
      })
      .returning();
    if (!patch) throw new Error('patch fixture insert failed');
    // The device's own classification: the shared row's is not read for
    // Windows Update rows (services/patchSeverityOverlay.ts).
    await getTestDb().insert(devicePatches).values({
      deviceId, patchId: patch.id, orgId: env.organization.id, status: 'pending',
      reportedSeverity: patch.severity, reportedCategory: patch.category,
    });
    return patch;
  }

  /** The partner-wide decision for a patch, replacing any earlier one (one row per partner+patch+ring). */
  async function decide(patchId: string, status: 'approved' | 'rejected') {
    await getTestDb()
      .delete(patchApprovals)
      .where(and(eq(patchApprovals.partnerId, env.partner.id), eq(patchApprovals.patchId, patchId)));
    await getTestDb().insert(patchApprovals).values({
      partnerId: env.partner.id,
      patchId,
      ringId: null,
      status,
      ...(status === 'approved' ? { approvedAt: new Date() } : {}),
      updatedAt: new Date(),
    });
  }

  async function makeJob(patchesConfig: Record<string, unknown>, deviceIds: string[]) {
    const [job] = await getTestDb()
      .insert(patchJobs)
      .values({
        orgId: env.organization.id,
        name: `reval job ${new Date().toISOString()}`,
        patches: patchesConfig,
        targets: { deviceIds },
        status: 'running',
        startedAt: new Date(),
        devicesTotal: deviceIds.length,
        devicesPending: deviceIds.length,
      })
      .returning();
    if (!job) throw new Error('patch job fixture insert failed');
    return job;
  }

  function dispatchDevice(jobId: string, deviceId: string) {
    return patchExecutorTestOnly.processExecuteDevice({
      type: 'execute-patch-job-device',
      patchJobId: jobId,
      deviceId,
      orgId: env.organization.id,
    }) as Promise<{ kind?: string }>;
  }

  async function installCommand(deviceId: string) {
    const rows = await getTestDb()
      .select()
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  async function commandRow(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)).limit(1);
    return row!;
  }

  async function jobRow(id: string) {
    const [row] = await getTestDb().select().from(patchJobs).where(eq(patchJobs.id, id)).limit(1);
    return row!;
  }

  async function resultRows(jobId: string) {
    return getTestDb().select().from(patchJobResults).where(eq(patchJobResults.jobId, jobId));
  }

  async function claimAsAgent(deviceId: string) {
    return withDbAccessContext(agentContext(), async () =>
      claimPendingCommandsForDevice(
        { deviceId, agentId: await deviceAgentId(deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );
  }

  /**
   * The standard fixture: a partner-wide policy at org level linking a ring
   * that auto-approves critical patches; P1 is admitted by the ring's
   * auto-approve, P2 (low severity) only by a partner-wide manual approval.
   * The AI job names both, and the device is offline, so the install queues.
   */
  async function queuedAiInstall() {
    const ring = await makeRing({ autoApprove: AUTO_APPROVE_CRITICAL });
    await linkPolicy(ring.id, 'organization', env.organization.id);
    const device = await makeDevice();
    const p1 = await makeOutstandingPatch(device.id, { severity: 'critical', category: 'security' });
    const p2 = await makeOutstandingPatch(device.id, { severity: 'low', category: 'definitions' });
    await decide(p2.id, 'approved');
    const job = await makeJob({ patchIds: [p1.id, p2.id] }, [device.id]);

    expect((await dispatchDevice(job.id, device.id)).kind).toBe('queued');
    const cmd = await installCommand(device.id);
    expect(cmd.status).toBe('pending');
    expect([...((cmd.payload as { patchIds: string[] }).patchIds)].sort()).toEqual([p1.id, p2.id].sort());
    expect((await jobRow(job.id)).devicesQueued).toBe(1);
    return { ring, device, p1, p2, job, cmd };
  }

  async function expectCancelledWith(
    jobId: string,
    commandId: string,
    droppedIds: string[],
    reasons?: Record<string, string>,
  ) {
    const row = await commandRow(commandId);
    expect(row.status).toBe('cancelled');
    expect(row.result).toMatchObject({
      status: 'cancelled',
      reason: REQUESTED_PATCHES_NO_LONGER_ELIGIBLE,
      cancelledBy: 'claim_eligibility',
      detail: { ineligiblePatchIds: [...droppedIds].sort() },
    });
    const detail = (row.result as { detail: { reasons: Record<string, string> } }).detail;
    expect(Object.keys(detail.reasons).sort()).toEqual([...droppedIds].sort());
    if (reasons) expect(detail.reasons).toEqual(reasons);
    // The finalizer closed every queued per-patch row with the reason and
    // moved the device out of the queue exactly once.
    const rows = await resultRows(jobId);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.status).toBe('skipped');
      expect(r.errorMessage).toBe(REQUESTED_PATCHES_NO_LONGER_ELIGIBLE);
    }
    const job = await jobRow(jobId);
    expect(job.devicesQueued).toBe(0);
    expect(job.devicesPending).toBe(0);
    expect(job.devicesCompleted).toBe(1);
    expect(job.status).not.toBe('running');
  }

  // -------------------------------------------------------------------------
  // The claim context itself (task 4): non-bypass role, partner-axis reads in
  // place, a foreign partner's ring invisible.
  // -------------------------------------------------------------------------

  it('the claim connection is breeze_app without BYPASSRLS and sees only its own partner\'s rings', async () => {
    const own = await makeRing();
    const otherPartner = await createPartner();
    await createOrganization({ partnerId: otherPartner.id });
    const foreign = await makeRing({ partnerId: otherPartner.id });

    const probe = await withDbAccessContext(agentContext(), async () => {
      const [role] = (await db.execute(
        sql`SELECT current_user AS who, (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass`,
      )) as unknown as Array<{ who: string; bypass: boolean }>;
      const visible = await db
        .select({ id: patchPolicies.id })
        .from(patchPolicies)
        .where(sql`${patchPolicies.id} IN (${own.id}::uuid, ${foreign.id}::uuid)`);
      return { role, visible: visible.map((r) => r.id) };
    });

    expect(probe.role).toEqual({ who: 'breeze_app', bypass: false });
    expect(probe.visible).toEqual([own.id]);
  });

  // -------------------------------------------------------------------------
  // Heartbeat leg
  // -------------------------------------------------------------------------

  it('CONTROL: nothing changed — the install is delivered, with every read on the claim connection', async () => {
    const { job, cmd } = await queuedAiInstall();

    dbSpy.outside = 0;
    const claimed = await claimAsAgent(cmd.deviceId);

    expect(claimed.map((c) => c.id)).toEqual([cmd.id]);
    expect((await commandRow(cmd.id)).status).toBe('sent');
    expect(dbSpy.outside).toBe(0);
    expect((await jobRow(job.id)).devicesQueued).toBe(1);
  });

  it('(a) a patch the ring auto-approves is declined after dispatch — the whole install is cancelled', async () => {
    const { job, cmd, p1 } = await queuedAiInstall();
    await decide(p1.id, 'rejected');

    dbSpy.outside = 0;
    const claimed = await claimAsAgent(cmd.deviceId);

    expect(claimed).toEqual([]);
    expect(dbSpy.outside).toBe(0);
    await expectCancelledWith(job.id, cmd.id, [p1.id]);
  });

  it('(b) the device ring gains a rule that blocks a delivered patch — the whole install is cancelled', async () => {
    const { job, cmd, ring, p2 } = await queuedAiInstall();
    await getTestDb().update(patchPolicies).set({ excludeCategories: ['definitions'] }).where(eq(patchPolicies.id, ring.id));

    const claimed = await claimAsAgent(cmd.deviceId);

    expect(claimed).toEqual([]);
    await expectCancelledWith(job.id, cmd.id, [p2.id], { [p2.id]: 'blocked_by_category' });
  });

  it('(b2) the device ring gains an app block on a delivered patch — the whole install is cancelled', async () => {
    const ring = await makeRing({ autoApprove: AUTO_APPROVE_CRITICAL });
    await linkPolicy(ring.id, 'organization', env.organization.id, true, ['os', 'third_party']);
    const device = await makeDevice();
    const os = await makeOutstandingPatch(device.id, { severity: 'critical', category: 'security' });
    const app = await makeOutstandingPatch(device.id, {
      severity: 'low', category: 'application', source: 'third_party', packageId: 'Mozilla.Firefox',
    });
    await decide(app.id, 'approved');
    const job = await makeJob({ patchIds: [os.id, app.id] }, [device.id]);
    expect((await dispatchDevice(job.id, device.id)).kind).toBe('queued');
    const cmd = await installCommand(device.id);
    await getTestDb()
      .update(patchPolicies)
      .set({ appRules: [{ source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' }] })
      .where(eq(patchPolicies.id, ring.id));

    expect(await claimAsAgent(device.id)).toEqual([]);
    await expectCancelledWith(job.id, cmd.id, [app.id], { [app.id]: 'blocked_by_app_rule' });
  });

  it('(c) the device moves to a stricter ring — the whole install is cancelled', async () => {
    const { job, cmd, device, p1 } = await queuedAiInstall();
    // A device-level assignment beats the org-level one: the device now
    // resolves to a ring with no auto-approve that excludes security.
    const strict = await makeRing({ excludeCategories: ['security'] });
    await linkPolicy(strict.id, 'device', device.id);

    const claimed = await claimAsAgent(cmd.deviceId);

    expect(claimed).toEqual([]);
    await expectCancelledWith(job.id, cmd.id, [p1.id], { [p1.id]: 'blocked_by_category' });
  });

  it('a claim context without the partner axis HOLDS the install instead of judging it on rows it cannot see', async () => {
    const { job, cmd } = await queuedAiInstall();

    const claimed = await withDbAccessContext({ ...agentContext(), currentPartnerId: null }, async () =>
      claimPendingCommandsForDevice(
        { deviceId: cmd.deviceId, agentId: await deviceAgentId(cmd.deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );

    expect(claimed).toEqual([]);
    const row = await commandRow(cmd.id);
    expect(row.status).toBe('pending');
    expect(row.result).toBeNull();
    expect((await jobRow(job.id)).devicesQueued).toBe(1);

    // A context whose partner is not the device's is held the same way.
    const otherPartner = await createPartner();
    const wrong = await withDbAccessContext({ ...agentContext(), currentPartnerId: otherPartner.id }, async () =>
      claimPendingCommandsForDevice(
        { deviceId: cmd.deviceId, agentId: await deviceAgentId(cmd.deviceId), installIncarnation: 1 },
        10,
        'agent',
        undefined,
        { ...AGENT_CAPS },
      ),
    );
    expect(wrong).toEqual([]);
    expect((await commandRow(cmd.id)).status).toBe('pending');

    // The hold is recoverable: the next beat in the real agent context delivers it.
    const delivered = await claimAsAgent(cmd.deviceId);
    expect(delivered.map((c) => c.id)).toEqual([cmd.id]);
    expect((await commandRow(cmd.id)).status).toBe('sent');
  });

  it('a two-device job: cancelling one device\'s install leaves the other device\'s queued install and the job untouched', async () => {
    const ring = await makeRing({ autoApprove: AUTO_APPROVE_CRITICAL });
    await linkPolicy(ring.id, 'organization', env.organization.id);
    const a = await makeDevice();
    const b = await makeDevice();
    const [p] = await getTestDb()
      .insert(patches)
      .values({
        source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'shared patch',
        severity: 'critical', category: 'security', releaseDate: '2020-01-01', requiresReboot: false,
      })
      .returning();
    for (const d of [a, b]) {
      await getTestDb().insert(devicePatches).values({
        deviceId: d.id, patchId: p!.id, orgId: env.organization.id, status: 'pending',
        reportedSeverity: 'critical', reportedCategory: 'security',
      });
    }
    const job = await makeJob({ patchIds: [p!.id] }, [a.id, b.id]);
    expect((await dispatchDevice(job.id, a.id)).kind).toBe('queued');
    expect((await dispatchDevice(job.id, b.id)).kind).toBe('queued');
    const cmdA = await installCommand(a.id);
    const cmdB = await installCommand(b.id);
    // Only device A's copy stops being eligible: its device_patches row is gone from its outstanding list.
    await getTestDb()
      .update(devicePatches)
      .set({ status: 'installed' })
      .where(and(eq(devicePatches.deviceId, a.id), eq(devicePatches.patchId, p!.id)));

    expect(await claimAsAgent(a.id)).toEqual([]);

    expect((await commandRow(cmdA.id)).status).toBe('cancelled');
    expect((await commandRow(cmdB.id)).status).toBe('pending');
    const rows = await resultRows(job.id);
    expect(rows.filter((r) => r.deviceId === a.id).map((r) => [r.status, r.errorMessage])).toEqual([
      ['skipped', REQUESTED_PATCHES_NO_LONGER_ELIGIBLE],
    ]);
    expect(rows.filter((r) => r.deviceId === b.id).map((r) => r.status)).toEqual(['queued']);
    const after = await jobRow(job.id);
    expect(after.devicesQueued).toBe(1);
    expect(after.devicesCompleted).toBe(1);
    expect(after.status).toBe('running');

    // Device B, still eligible, is delivered.
    expect((await claimAsAgent(b.id)).map((c) => c.id)).toEqual([cmdB.id]);
  });

  it('a row queued before this change (no evaluationRingId) is found by its patchJobId and revalidated', async () => {
    const { job, cmd, p1 } = await queuedAiInstall();
    const payload = { ...(cmd.payload as Record<string, unknown>) };
    delete payload.evaluationRingId;
    await getTestDb().update(deviceCommands).set({ payload }).where(eq(deviceCommands.id, cmd.id));
    await decide(p1.id, 'rejected');

    expect(await claimAsAgent(cmd.deviceId)).toEqual([]);
    await expectCancelledWith(job.id, cmd.id, [p1.id]);
  });

  // -------------------------------------------------------------------------
  // Push leg (dispatchDeviceCommand → claimPendingCommandForDelivery)
  // -------------------------------------------------------------------------

  it('push leg: nothing changed — a no-op, the row is claimed', async () => {
    const { cmd } = await queuedAiInstall();

    const outcome = await claimPendingCommandForDelivery(cmd.id);

    expect(outcome.status).toBe('claimed');
    expect((await commandRow(cmd.id)).status).toBe('sent');
  });

  it('push leg: a declined patch cancels once, and a later heartbeat does not cancel or count it again', async () => {
    const { job, cmd, p1 } = await queuedAiInstall();
    await decide(p1.id, 'rejected');

    const outcome = await claimPendingCommandForDelivery(cmd.id);
    expect(outcome).toMatchObject({ status: 'cancelled', reason: REQUESTED_PATCHES_NO_LONGER_ELIGIBLE });
    await expectCancelledWith(job.id, cmd.id, [p1.id]);

    expect(await claimAsAgent(cmd.deviceId)).toEqual([]);
    await expectCancelledWith(job.id, cmd.id, [p1.id]);
  });

  // -------------------------------------------------------------------------
  // Unchanged behaviour
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // A job WITHOUT a patch list (schedule, update ring, policy): judged for
  // manual decisions only, and only the decided patches are left out.
  // -------------------------------------------------------------------------

  describe('a job without a patch list follows decisions made after it queued', () => {
    const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

    /** One decision row in one scope (a ring, or null = all rings); rows of other scopes stay. */
    async function decideIn(
      ringId: string | null,
      patchId: string,
      status: 'approved' | 'rejected' | 'deferred',
      opts: { deferUntil?: Date | null; at?: Date } = {},
    ) {
      await getTestDb().delete(patchApprovals).where(and(
        eq(patchApprovals.partnerId, env.partner.id),
        eq(patchApprovals.patchId, patchId),
        ringId ? eq(patchApprovals.ringId, ringId) : sql`${patchApprovals.ringId} IS NULL`,
      ));
      await getTestDb().insert(patchApprovals).values({
        partnerId: env.partner.id, patchId, ringId, status,
        deferUntil: opts.deferUntil ?? null, updatedAt: opts.at ?? new Date(),
      });
    }

    /** A ring that auto-approves three critical patches, its job, and the install waiting for the offline device. */
    async function queuedRingInstall() {
      const ring = await makeRing({ autoApprove: AUTO_APPROVE_CRITICAL });
      await linkPolicy(ring.id, 'organization', env.organization.id);
      const device = await makeDevice();
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await makeOutstandingPatch(device.id)).id);
      const job = await makeJob({ ringId: ring.id, autoApprove: AUTO_APPROVE_CRITICAL, categoryRules: [] }, [device.id]);
      expect((await dispatchDevice(job.id, device.id)).kind).toBe('queued');
      const cmd = await installCommand(device.id);
      expect(idsOf(cmd.payload)).toEqual([...ids].sort());
      return { ring, device, job, cmd, p1: ids[0]!, p2: ids[1]!, p3: ids[2]! };
    }

    /** What the agent would install: `patchIds` and `patches[].id` agree, or this throws. */
    function idsOf(payload: unknown): string[] {
      const { patchIds, patches: refs } = payload as { patchIds: string[]; patches?: Array<{ id: string }> };
      if (refs) expect(refs.map((r) => r.id).sort()).toEqual([...patchIds].sort());
      return [...patchIds].sort();
    }

    const legs = {
      heartbeat: async (cmd: { id: string; deviceId: string }) => {
        const [claimed, ...more] = await claimAsAgent(cmd.deviceId);
        expect(more).toEqual([]);
        return claimed ? { delivered: true, payload: claimed.payload } : { delivered: false, payload: null };
      },
      push: async (cmd: { id: string; deviceId: string }) => {
        const queued = (await commandRow(cmd.id)).payload;
        const outcome = await claimPendingCommandForDelivery(cmd.id);
        return outcome.status === 'claimed'
          // The caller pushes the payload it queued, unless the claim narrowed it.
          ? { delivered: true, payload: outcome.payload ?? queued }
          : { delivered: false, payload: null };
      },
    };
    type Leg = keyof typeof legs;
    const LEGS = Object.keys(legs) as Leg[];

    async function outcomes(jobId: string): Promise<Record<string, [string, string | null]>> {
      return Object.fromEntries((await resultRows(jobId)).map((r) => [r.patchId, [r.status, r.errorMessage]]));
    }

    /** The agent's answer to the command as stored, on the agent's own connection context. */
    async function answer(commandId: string, results: Array<{ id: string; status: 'installed' | 'failed' }>) {
      const command = await commandRow(commandId);
      const failed = results.filter((r) => r.status === 'failed').length;
      const status = failed > 0 ? 'failed' : 'completed';
      const stdout = JSON.stringify({ success: failed === 0, installedCount: results.length - failed, failedCount: failed, rebootRequired: false, results });
      await withDbAccessContext(agentContext(), () => handleInstallPatchesResult({
        agentId: 'agent', command, commandId, resolvedDeviceId: command.deviceId, stdout,
        result: { status, exitCode: failed > 0 ? 1 : 0, stdout },
      } as never));
    }

    const LEFT_OUT = [
      ['declined for all rings', 'all', 'rejected', null, 'declined'],
      ['declined for its ring', 'ring', 'rejected', null, 'declined'],
      ['deferred to a date', 'ring', 'deferred', 5, 'deferred_by_decision'],
      ['deferred without a date', 'all', 'deferred', null, 'deferred_by_decision'],
    ] as const;

    it.each(LEGS.flatMap((leg) => LEFT_OUT.map((c) => [leg, ...c] as const)))(
      '%s: a patch %s is left out, the others are delivered, and the job ends with the agent\'s answer',
      async (leg, _name, scope, status, days, reason) => {
        const { ring, job, cmd, p1, p2, p3 } = await queuedRingInstall();
        await decideIn(scope === 'ring' ? ring.id : null, p1, status, { deferUntil: days === null ? null : inDays(days) });

        dbSpy.outside = 0;
        const sent = await legs[leg](cmd);
        if (leg === 'heartbeat') expect(dbSpy.outside).toBe(0);

        expect(sent.delivered).toBe(true);
        expect(idsOf(sent.payload)).toEqual([p2, p3].sort());
        const stored = await commandRow(cmd.id);
        expect(stored.status).toBe('sent');
        expect(idsOf(stored.payload)).toEqual([p2, p3].sort());
        expect(await outcomes(job.id)).toEqual({ [p1]: ['skipped', reason], [p2]: ['queued', null], [p3]: ['queued', null] });
        expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesQueued: 1, devicesCompleted: 0, devicesFailed: 0 });

        await answer(cmd.id, [{ id: p2, status: 'installed' }, { id: p3, status: 'installed' }]);

        expect(await outcomes(job.id)).toEqual({ [p1]: ['skipped', reason], [p2]: ['completed', null], [p3]: ['completed', null] });
        expect(await jobRow(job.id)).toMatchObject({ status: 'completed', devicesQueued: 0, devicesPending: 0, devicesCompleted: 1, devicesFailed: 0 });
      },
    );

    it.each(LEGS)('%s: with two of three left out the third is still installed, and its failure is its own', async (leg) => {
      const { ring, job, cmd, p1, p2, p3 } = await queuedRingInstall();
      await decideIn(null, p1, 'rejected');
      await decideIn(ring.id, p2, 'deferred');

      expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p3]);
      await answer(cmd.id, [{ id: p3, status: 'failed' }]);

      expect(Object.fromEntries(Object.entries(await outcomes(job.id)).map(([id, [status]]) => [id, status])))
        .toEqual({ [p1]: 'skipped', [p2]: 'skipped', [p3]: 'failed' });
      expect(await jobRow(job.id)).toMatchObject({ status: 'failed', devicesQueued: 0, devicesFailed: 1, devicesCompleted: 0 });
    });

    it.each(LEGS)('%s: with every patch left out the install is cancelled and the job is finished, not failed', async (leg) => {
      const { ring, job, cmd, p1, p2, p3 } = await queuedRingInstall();
      await decideIn(null, p1, 'rejected');
      await decideIn(ring.id, p2, 'deferred');
      await decideIn(ring.id, p3, 'rejected');

      expect((await legs[leg](cmd)).delivered).toBe(false);

      const row = await commandRow(cmd.id);
      expect(row.status).toBe('cancelled');
      expect(row.result).toMatchObject({
        reason: 'all_patches_left_out_by_decision',
        detail: { ineligiblePatchIds: [p1, p2, p3].sort(), reasons: { [p1]: 'declined', [p2]: 'deferred_by_decision', [p3]: 'declined' } },
      });
      expect(await outcomes(job.id)).toEqual({
        [p1]: ['skipped', 'declined'], [p2]: ['skipped', 'deferred_by_decision'], [p3]: ['skipped', 'declined'],
      });
      expect(await jobRow(job.id)).toMatchObject({ status: 'completed', devicesQueued: 0, devicesPending: 0, devicesCompleted: 1, devicesFailed: 0 });
      // Cancelled once: a later beat finds nothing.
      expect(await claimAsAgent(cmd.deviceId)).toEqual([]);
      expect((await jobRow(job.id)).devicesCompleted).toBe(1);
    });

    it.each(LEGS)('%s: delivered whole after a deferral that is over, a decision for another ring, or a newer approval', async (leg) => {
      const { ring, job, cmd, p1, p2, p3 } = await queuedRingInstall();
      const other = await makeRing();
      await decideIn(null, p1, 'deferred', { deferUntil: inDays(-1) });
      await decideIn(other.id, p2, 'rejected');
      await decideIn(ring.id, p3, 'rejected', { at: inDays(-1) });
      await decideIn(null, p3, 'approved');

      expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p1, p2, p3].sort());

      expect((await commandRow(cmd.id)).payload).toEqual(cmd.payload);
      expect(new Set((await resultRows(job.id)).map((r) => r.status))).toEqual(new Set(['queued']));
    });

    it.each(LEGS)('%s: another partner\'s decisions about the same patches count for nothing', async (leg) => {
      const { ring, cmd, p1, p2, p3 } = await queuedRingInstall();
      const other = await createPartner();
      const otherRing = await makeRing({ partnerId: other.id });
      // The catalog is shared, so another partner decides about the same patch ids. The push leg can see these rows.
      await getTestDb().insert(patchApprovals).values([
        { partnerId: other.id, patchId: p1, ringId: null, status: 'rejected', updatedAt: new Date() },
        { partnerId: other.id, patchId: p2, ringId: otherRing.id, status: 'deferred', updatedAt: new Date() },
        // Newer than the device partner's own decline, which stands all the same.
        { partnerId: other.id, patchId: p3, ringId: null, status: 'approved', updatedAt: inDays(1) },
      ]);
      await decideIn(ring.id, p3, 'rejected');

      expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p1, p2].sort());
    });

    it('two devices with installs of the same two jobs, queued in opposite order, cancel both at the same time', async () => {
      const { ring } = await queuedRingInstall();
      for (let round = 0; round < 4; round += 1) {
        const [d1, d2] = [await makeDevice(), await makeDevice()];
        const patchId = (await makeOutstandingPatch(d1.id)).id;
        await decideIn(null, patchId, 'rejected');
        const jobs = [await makeJob({ ringId: ring.id }, [d1.id, d2.id]), await makeJob({ ringId: ring.id }, [d1.id, d2.id])];
        const jobIds = jobs.map((job) => job.id);
        await getTestDb().update(patchJobs).set({ devicesPending: 0, devicesQueued: 2 }).where(inArray(patchJobs.id, jobIds));
        for (const [deviceId, order] of [[d1.id, jobIds], [d2.id, [...jobIds].reverse()]] as const) {
          for (const [i, jobId] of order.entries()) {
            await getTestDb().insert(patchJobResults).values({ jobId, deviceId, patchId, status: 'queued', rebootRequired: false });
            await getTestDb().insert(deviceCommands).values({
              deviceId, type: 'install_patches', payload: { patchJobId: jobId, patchIds: [patchId] }, status: 'pending', targetRole: 'agent',
              submittedOrgId: env.organization.id, createdAt: new Date(Date.now() - 5_000 + i * 1_000), deliverBy: new Date(Date.now() + 3_600_000),
            });
          }
        }
        expect(await Promise.all([claimAsAgent(d1.id), claimAsAgent(d2.id)])).toEqual([[], []]);
        for (const jobId of jobIds) expect(await jobRow(jobId)).toMatchObject({ status: 'completed', devicesQueued: 0, devicesCompleted: 2, devicesFailed: 0 });
      }
    });

    it.each(LEGS)('%s: the ring that decides is the one the device is in now', async (leg) => {
      const { ring, device, cmd, p1, p2, p3 } = await queuedRingInstall();
      const now = await makeRing({ autoApprove: AUTO_APPROVE_CRITICAL });
      await linkPolicy(now.id, 'device', device.id);
      await decideIn(ring.id, p1, 'rejected');
      await decideIn(now.id, p2, 'rejected');

      expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p1, p3].sort());
    });

    it.each(LEGS)('%s: other changes (a ring rule, a superseded patch) do not leave a patch out', async (leg) => {
      const { ring, cmd, p1, p2, p3 } = await queuedRingInstall();
      await getTestDb().update(patchPolicies).set({ excludeCategories: ['security'], autoApprove: {} }).where(eq(patchPolicies.id, ring.id));
      await getTestDb().update(devicePatches).set({ status: 'installed' }).where(eq(devicePatches.patchId, p1));

      expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p1, p2, p3].sort());
    });

    it('both legs at once: one delivers the narrowed install, and the patch is recorded once', async () => {
      const { job, cmd, p1, p2, p3 } = await queuedRingInstall();
      await decideIn(null, p1, 'rejected');

      const sent = await Promise.all(LEGS.map((leg) => legs[leg](cmd)));

      expect(sent.filter((s) => s.delivered)).toHaveLength(1);
      expect(idsOf(sent.find((s) => s.delivered)!.payload)).toEqual([p2, p3].sort());
      const rows = await resultRows(job.id);
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.status === 'skipped').map((r) => r.patchId)).toEqual([p1]);
      expect(await jobRow(job.id)).toMatchObject({ status: 'running', devicesQueued: 1, devicesCompleted: 0 });
    });

    it.each(LEGS.flatMap((leg) => [[leg, 'patch_approvals'], [leg, 'config_policy_assignments']] as const))(
      '%s: a fault reading %s holds the install as it was queued',
      async (leg, faultTable) => {
        const { ring, job, cmd, p1, p2, p3 } = await queuedRingInstall();
        // For its ring, so that the ring the device is in has to be read too.
        await decideIn(ring.id, p1, 'rejected');

        await failStatementsOn(faultTable);
        try {
          expect((await legs[leg](cmd)).delivered).toBe(false);
        } finally {
          await clearStatementFaults();
        }

        const held = await commandRow(cmd.id);
        expect([held.status, held.result, held.payload]).toEqual(['pending', null, cmd.payload]);
        expect(new Set((await resultRows(job.id)).map((r) => r.status))).toEqual(new Set(['queued']));
        // The next healthy claim delivers it.
        expect(idsOf((await legs[leg](cmd)).payload)).toEqual([p2, p3].sort());
      },
    );

    it('a claim context without the partner axis holds the install', async () => {
      const { cmd } = await queuedRingInstall();
      const claimed = await withDbAccessContext({ ...agentContext(), currentPartnerId: null }, async () =>
        claimPendingCommandsForDevice(
          { deviceId: cmd.deviceId, agentId: await deviceAgentId(cmd.deviceId), installIncarnation: 1 },
          10, 'agent', undefined, { ...AGENT_CAPS },
        ));
      expect(claimed).toEqual([]);
      expect((await commandRow(cmd.id)).status).toBe('pending');
    });

    it('a command queued before this change (patch ids only) is narrowed too', async () => {
      const { job, cmd, p1, p2, p3 } = await queuedRingInstall();
      await getTestDb().update(deviceCommands).set({ payload: { patchJobId: job.id, patchIds: [p1, p2, p3] } }).where(eq(deviceCommands.id, cmd.id));
      await decideIn(null, p1, 'rejected');

      expect(idsOf((await legs.heartbeat(cmd)).payload)).toEqual([p2, p3].sort());
      expect((await outcomes(job.id))[p1]).toEqual(['skipped', 'declined']);
    });

    it('a claim that is given back and taken again keeps what the first one left out', async () => {
      const { job, cmd, p1, p2, p3 } = await queuedRingInstall();
      await decideIn(null, p1, 'rejected');
      await legs.push(cmd);
      await getTestDb().update(deviceCommands).set({ status: 'pending', executedAt: null }).where(eq(deviceCommands.id, cmd.id));
      await decideIn(null, p1, 'approved');
      await decideIn(null, p2, 'deferred');

      expect(idsOf((await legs.heartbeat(cmd)).payload)).toEqual([p3]);
      // The command names both: a task that is still polling has no rows yet and reads them here.
      expect((await commandRow(cmd.id)).payload).toMatchObject({ leftOutByDecision: { [p1]: 'declined', [p2]: 'deferred_by_decision' } });
      expect(await outcomes(job.id)).toEqual({
        [p1]: ['skipped', 'declined'], [p2]: ['skipped', 'deferred_by_decision'], [p3]: ['queued', null],
      });
    });
  });

  it('a technician\'s direct install (no patchJobId) is delivered exactly as today', async () => {
    const device = await makeDevice();
    const p1 = await makeOutstandingPatch(device.id);
    await decide(p1.id, 'rejected');
    const [cmd] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'install_patches',
        payload: { patchIds: [p1.id] },
        status: 'pending',
        targetRole: 'agent',
        submittedOrgId: env.organization.id,
        deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning();

    const claimed = await claimAsAgent(device.id);

    expect(claimed.map((c) => c.id)).toEqual([cmd!.id]);
  });

  it('a command whose patch job row is missing is HELD (fail closed, not cancelled, not delivered)', async () => {
    const device = await makeDevice();
    const p1 = await makeOutstandingPatch(device.id);
    const [cmd] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: device.id,
        type: 'install_patches',
        payload: { patchJobId: randomUUID(), patchIds: [p1.id] },
        status: 'pending',
        targetRole: 'agent',
        submittedOrgId: env.organization.id,
        deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning();

    const claimed = await claimAsAgent(device.id);

    expect(claimed).toEqual([]);
    const row = await commandRow(cmd!.id);
    expect(row.status).toBe('pending');
    expect(row.result).toBeNull();
  });

  // One table per stage of the resolver: the config-policy resolution, the
  // device's outstanding patches, and the partner-wide approvals. Nothing
  // else in the claim reads them.
  it.each(['config_policy_assignments', 'device_patches', 'patch_approvals'])(
    'a SQL failure inside the eligibility resolver (%s) HOLDS the install; the heartbeat still returns and delivers its other commands',
    async (faultTable) => {
    const { job, cmd } = await queuedAiInstall();
    const [other] = await getTestDb()
      .insert(deviceCommands)
      .values({
        deviceId: cmd.deviceId,
        type: 'list_processes',
        payload: {},
        status: 'pending',
        targetRole: 'agent',
        submittedOrgId: env.organization.id,
        deliverBy: new Date(Date.now() + 60 * 60 * 1000),
      })
      .returning();

    // A real statement failure in one of the resolver's own reads, on the
    // claim connection.
    await failStatementsOn(faultTable);
    let claimed: Awaited<ReturnType<typeof claimAsAgent>>;
    try {
      claimed = await claimAsAgent(cmd.deviceId);
    } finally {
      await clearStatementFaults();
    }

    expect(claimed.map((c) => c.id)).toEqual([other!.id]);
    expect((await commandRow(other!.id)).status).toBe('sent');
    const held = await commandRow(cmd.id);
    expect(held.status).toBe('pending');
    expect(held.result).toBeNull();
    expect((await jobRow(job.id)).devicesQueued).toBe(1);

    // Recoverable: the next healthy beat delivers it.
    const next = await claimAsAgent(cmd.deviceId);
    expect(next.map((c) => c.id)).toEqual([cmd.id]);
    expect((await commandRow(cmd.id)).status).toBe('sent');
    },
  );
  // -------------------------------------------------------------------------
  // Vendor lane: the one read path the fixtures above never reach. A driver
  // that a vendor lane starts delivering after dispatch is left to the lane
  // (`managed_by_vendor_updates`); proving it here proves the lane tables
  // (`device_oem_update_status`, the partner-wide `oem_updates` link,
  // `device_hardware`) are readable on the agent's claim connection.
  // -------------------------------------------------------------------------

  it('a driver a Dell lane starts delivering after dispatch cancels the install, read in place on the claim', async () => {
    const OEM_SCHEDULE = { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 } as const;
    const ring = await makeRing();
    await linkPolicy(ring.id, 'organization', env.organization.id);
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `reval-lane-${randomUUID()}`,
        hostname: `lane-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: '11',
        architecture: 'amd64',
        agentVersion: '0.127.0',
        status: 'offline',
      })
      .returning();
    await getTestDb().insert(deviceHardware).values({
      deviceId: device!.id, orgId: env.organization.id, manufacturer: 'Dell Inc.', model: 'Latitude 7420', biosVersion: '1.20.0',
    });
    vi.stubEnv('BREEZE_OEM_UPDATES_ENABLED', 'true');
    vi.stubEnv('BREEZE_OEM_UPDATES_LAB_DEVICE_IDS', device!.id);
    // A partner-wide Vendor updates policy with the Dell driver class armed.
    await withSystemDbAccessContext(async () => {
      const [policy] = await db
        .insert(configurationPolicies)
        .values({ orgId: null, partnerId: env.partner.id, name: `vendor updates ${randomUUID()}`, status: 'active' })
        .returning({ id: configurationPolicies.id });
      await db.insert(configPolicyFeatureLinks).values({
        configPolicyId: policy!.id,
        featureType: 'oem_updates',
        inlineSettings: {
          version: 1,
          enabled: true,
          schedule: OEM_SCHEDULE,
          catchUpNights: 7,
          reboot: 'overnight',
          vendors: { dell: { enabled: true, categories: { bios: true, firmware: true, driver: true }, blockedUpdateIds: [] } },
        },
      });
      await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: env.partner.id });
    });
    const [driver] = await getTestDb()
      .insert(patches)
      .values({
        source: 'microsoft', externalId: `wu-${randomUUID()}`, title: 'Dell Inc. - Display', severity: 'low' as 'critical',
        category: 'driver', releaseDate: '2020-01-01', requiresReboot: false,
      })
      .returning();
    await getTestDb().insert(devicePatches).values({
      deviceId: device!.id, patchId: driver!.id, orgId: env.organization.id, status: 'pending',
      reportedUpdateType: 'driver', reportedUpdateOwner: 'dell',
      reportedSeverity: 'low', reportedCategory: 'driver',
    });
    await decide(driver!.id, 'approved');
    const job = await makeJob({ patchIds: [driver!.id] }, [device!.id]);
    // No lane has delivered yet, so the approved driver is Windows Update's.
    expect((await dispatchDevice(job.id, device!.id)).kind).toBe('queued');
    const cmd = await installCommand(device!.id);

    // The lane completes this occurrence: it now owns the driver class.
    const now = new Date();
    const [run] = await getTestDb().insert(deviceCommands).values({
      deviceId: device!.id,
      type: 'oem_update_run',
      payload: { lane: 'dell', trigger: 'scheduled', categories: ['bios', 'firmware', 'driver'] },
      status: 'completed',
      submittedOrgId: env.organization.id,
      result: {
        stdout: JSON.stringify({
          lane: 'dell', outcome: 'success', toolVersion: '5.7.2', rawExitCode: 0, errorCode: null,
          rebootRequired: false, shutdownRequired: false, items: [], skippedCategories: [], takeover: 'ok',
        }),
      },
    }).returning({ id: deviceCommands.id });
    await getTestDb().insert(deviceOemUpdateStatus).values({
      lastCommandId: run!.id,
      deviceId: device!.id,
      orgId: env.organization.id,
      lane: 'dell',
      applicability: 'applicable',
      occurrenceKey: computeOccurrence({ ...OEM_SCHEDULE, catchUpNights: 7 }, 'UTC', now).occurrenceKey,
      attempts: 1,
      lastOutcome: 'success',
      lastAttemptAt: now,
      lastSuccessAt: now,
      firstCompletedAt: now,
    });

    dbSpy.outside = 0;
    const claimed = await claimAsAgent(device!.id);

    expect(claimed.filter((c) => c.type === 'install_patches')).toEqual([]);
    expect(dbSpy.outside).toBe(0);
    const row = await commandRow(cmd.id);
    expect(row.status).toBe('cancelled');
    expect(row.result).toMatchObject({
      reason: REQUESTED_PATCHES_NO_LONGER_ELIGIBLE,
      detail: { ineligiblePatchIds: [driver!.id] },
    });
  });
});
