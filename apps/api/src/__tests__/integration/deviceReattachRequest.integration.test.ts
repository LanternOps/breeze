/**
 * Creating and cancelling reattach intents against real PostgreSQL (#8318
 * wave 1b, spec docs/superpowers/specs/installer-enrollment/2026-10-12-reinstall-reattach-design.md
 * §4.3, §6.5 "Competing reattachments", §8 "Gates" and "Refusals").
 *
 * No HTTP route creates an intent in wave 1b (that is wave 2, §8): the
 * service is driven directly, as the wave 2 route will call it.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/deviceReattachRequest.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { auditLogs, devicePoolAssignmentEvents, deviceReattachIntents, deviceReattachments, devices, organizations, partnerUsers } from '../../db/schema';
import { agentCredentialUseKey } from '../../services/agentCredentialUse';
import { setAgentPresence } from '../../services/agentPresence';
import { loadReattachActor } from '../../services/deviceReattach/access';
import { cancelReattachIntent, requestDeviceReattach } from '../../services/deviceReattach/requestIntent';
import { assignParkedDevice, type ParkedAssignmentActor } from '../../services/unassignedPool/assignParkedDevice';
import { getRedis } from '../../services/redis';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

// Redis down for one test: every getRedis() caller sees "not configured".
const redisSeam = vi.hoisted(() => ({ down: false }));
vi.mock('../../services/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/redis')>();
  return {
    ...actual,
    getRedis: (...args: Parameters<typeof actual.getRedis>) => (redisSeam.down ? null : actual.getRedis(...args)),
  };
});
beforeEach(() => {
  redisSeam.down = false;
});
import {
  parkedSource,
  readDevice,
  recordParkedEnrollment,
  setTechnicianTriage,
  readIntent,
  targetVersionOf,
  seedAgentDevice,
  seedReattachTenant,
  silentTarget,
  type ReattachTenant,
} from './deviceReattachFixtures';
import { getTestDb } from './setup';

async function request(tenant: ReattachTenant, sourceDeviceId: string, targetDeviceId: string, overrides: Partial<Parameters<typeof requestDeviceReattach>[0]> = {}) {
  // The typed confirmation of `hint` evidence (wave 2-2): the target's name.
  const targetRow = await readDevice(targetDeviceId);
  return requestDeviceReattach({
    actor: { userId: tenant.admin.id },
    sourceDeviceId,
    targetDeviceId,
    targetVersion: await targetVersionOf(targetDeviceId),
    expectedEvidenceLevel: 'hint',
    restoreDecommissioned: false,
    confirmTargetName: targetRow?.hostname ?? null,
    stepUp: { kind: 'not_required' },
    ...overrides,
  });
}

async function auditRows(action: string, resourceId: string) {
  return getTestDb().select({ orgId: auditLogs.orgId, actorId: auditLogs.actorId, details: auditLogs.details })
    .from(auditLogs)
    .where(and(eq(auditLogs.action, action), eq(auditLogs.resourceId, resourceId)));
}

describe('requestDeviceReattach (#8318 §8)', () => {
  it('creates a requested intent with the versions the human authorized, audited in both orgs', async () => {
    const tenant = await seedReattachTenant();
    const source = await parkedSource(tenant);
    const target = await silentTarget(tenant.orgA);
    const before = Date.now();

    const result = await request(tenant, source.id, target.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const intent = await readIntent(result.intent.id);
    expect(intent).toMatchObject({
      partnerId: tenant.partnerId,
      sourceDeviceId: source.id,
      targetDeviceId: target.id,
      state: 'requested',
      evidenceLevel: 'hint',
      restoreDecommissioned: false,
      requestedBy: tenant.admin.id,
      // Only a verified, consumed grant is ever recorded (none here: 2FA off).
      stepUpGrantRef: null,
      sourceAgentId: source.agentId,
      sourceOrgId: tenant.pool.orgId,
      sourceParked: true,
      targetAgentId: target.agentId,
      targetIncarnation: 1,
      targetOrgId: tenant.orgA.orgId,
      stagedAgentId: null,
      confirmationTokenHash: null,
    });
    const ttl = intent!.expiresAt.getTime() - intent!.requestedAt.getTime();
    expect(ttl).toBe(60 * 60 * 1000);
    expect(intent!.requestedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);

    const audits = await auditRows('device.reinstall.requested', target.id);
    expect(audits.map((a) => a.orgId).sort()).toEqual([tenant.orgA.orgId, tenant.pool.orgId].sort());
    expect(audits.every((a) => a.actorId === tenant.admin.id)).toBe(true);
  });

  it('a second request for the same target is refused at creation (409 device_in_open_intent)', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA);
    const first = await request(tenant, (await parkedSource(tenant)).id, target.id);
    expect(first.ok).toBe(true);
    const second = await request(tenant, (await parkedSource(tenant)).id, target.id);
    expect(second).toMatchObject({ ok: false, status: 409, code: 'device_in_open_intent' });
  });

  it('a device that is the source of an open intent cannot be requested as a target (409), nor as a source again', async () => {
    const tenant = await seedReattachTenant();
    const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
    const first = await request(tenant, source.id, (await silentTarget(tenant.orgA)).id);
    expect(first.ok).toBe(true);
    const asTarget = await request(tenant, (await parkedSource(tenant)).id, source.id);
    expect(asTarget).toMatchObject({ ok: false, status: 409, code: 'device_in_open_intent' });
    const asSourceAgain = await request(tenant, source.id, (await silentTarget(tenant.orgA)).id);
    expect(asSourceAgain).toMatchObject({ ok: false, status: 409, code: 'device_in_open_intent' });
  });

  it('two racing requests for one target: exactly one succeeds', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA);
    const [s1, s2] = [await parkedSource(tenant), await parkedSource(tenant)];
    const results = await Promise.all([request(tenant, s1.id, target.id), request(tenant, s2.id, target.id)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ status: 409, code: 'device_in_open_intent' });
  });

  it('refuses a source that does not speak the rebind protocol', async () => {
    const tenant = await seedReattachTenant();
    const source = await parkedSource(tenant, { rebindProtocolVersion: 0 });
    expect(await request(tenant, source.id, (await silentTarget(tenant.orgA)).id))
      .toMatchObject({ ok: false, status: 409, code: 'rebind_unsupported' });
  });

  it.each([
    ['a quarantined target', 'target', { status: 'quarantined' as const }, 'device_quarantined'],
    ['an ephemeral target', 'target', { isEphemeral: true }, 'target_ephemeral'],
    ['a decommissioned target without restoreDecommissioned', 'target', { status: 'decommissioned' as const }, 'target_decommissioned'],
    ['a quarantined source', 'source', { status: 'quarantined' as const }, 'device_quarantined'],
    ['a decommissioned source', 'source', { status: 'decommissioned' as const }, 'source_decommissioned'],
  ])('refuses %s', async (_label, role, options, code) => {
    const tenant = await seedReattachTenant();
    const source = role === 'source' ? await parkedSource(tenant, options) : await parkedSource(tenant);
    const target = role === 'target' ? await silentTarget(tenant.orgA, options) : await silentTarget(tenant.orgA);
    expect(await request(tenant, source.id, target.id)).toMatchObject({ ok: false, status: 409, code });
  });

  it('refuses a device whose agent credentials are suspended', async () => {
    const tenant = await seedReattachTenant();
    const source = await parkedSource(tenant);
    const target = await silentTarget(tenant.orgA);
    await getTestDb().update(devices).set({ agentTokenSuspendedAt: new Date(), agentTokenSuspendedReason: 'cross-tenant-probe' })
      .where(eq(devices.id, target.id));
    expect(await request(tenant, source.id, target.id)).toMatchObject({ ok: false, status: 409, code: 'device_suspended' });
  });

  it('restores a decommissioned target only when asked to', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA, { status: 'decommissioned' });
    const result = await request(tenant, (await parkedSource(tenant)).id, target.id, { restoreDecommissioned: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.intent.restoreDecommissioned).toBe(true);
  });

  it('refuses when either org is draining', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA);
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, tenant.orgA.orgId));
    expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
      .toMatchObject({ ok: false, status: 409, code: 'org_draining' });
  });

  it('refuses a target in a hidden org (a parked device is never a target)', async () => {
    const tenant = await seedReattachTenant();
    const parkedTarget = await parkedSource(tenant);
    expect(await request(tenant, (await parkedSource(tenant)).id, parkedTarget.id))
      .toMatchObject({ ok: false, status: 409, code: 'target_ineligible' });
  });

  it('refuses a target that was the source of a confirmed reattach (retired)', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA);
    await getTestDb().insert(deviceReattachments).values({
      partnerId: tenant.partnerId,
      intentId: randomUUID(),
      sourceDeviceId: target.id,
      sourceAgentId: target.agentId,
      sourceOrgId: tenant.orgA.orgId,
      sourceParked: false,
      targetDeviceId: randomUUID(),
      targetOrgId: tenant.orgA.orgId,
      targetSiteId: tenant.orgA.siteId,
      targetPreviousAgentId: 'old',
      stagedAgentId: 'new',
      targetPreviousIncarnation: 1,
      targetNewIncarnation: 2,
      actorUserId: tenant.admin.id,
      evidenceLevel: 'hint',
      confirmationTokenHash: 'a'.repeat(64),
    });
    expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
      .toMatchObject({ ok: false, status: 409, code: 'target_retired' });
  });

  // Wave 2-2 review: a device of another partner is indistinguishable from one
  // that does not exist (partner_mismatch is kept for a move during the request).
  it('answers a device of another partner with the same 404 as an unknown device', async () => {
    const tenant = await seedReattachTenant();
    const otherPartner = await createPartner();
    const otherOrg = await createOrganization({ partnerId: otherPartner.id });
    const otherSite = await createSite({ orgId: otherOrg.id });
    const foreignTarget = await silentTarget({ orgId: otherOrg.id, siteId: otherSite.id });
    const source = await parkedSource(tenant);
    const foreign = await request(tenant, source.id, foreignTarget.id);
    const unknown = await request(tenant, source.id, randomUUID());
    expect(foreign).toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
    expect(foreign).toEqual(unknown);
  });

  it('refuses the same device as source and target, and an unknown device', async () => {
    const tenant = await seedReattachTenant();
    const source = await parkedSource(tenant);
    expect(await request(tenant, source.id, source.id)).toMatchObject({ ok: false, status: 400, code: 'same_device' });
    expect(await request(tenant, source.id, randomUUID())).toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
  });

  // Review of wave 1b-2, finding 5: the §8 refusals target_alive and
  // liveness_unknown apply at request, with the §6.5 rule (requested_at = now).
  describe('target liveness at request (§6.5)', () => {
    it('refuses a target whose agent heartbeated within the 10-minute quiet period', async () => {
      const tenant = await seedReattachTenant();
      const target = await seedAgentDevice(tenant.orgA, { status: 'online', lastSeenAt: new Date(Date.now() - 5 * 60_000) });
      expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
        .toMatchObject({ ok: false, status: 409, code: 'target_alive' });
    });

    it('refuses a target whose watchdog beat within the quiet period', async () => {
      const tenant = await seedReattachTenant();
      const target = await silentTarget(tenant.orgA, { watchdogLastSeen: new Date(Date.now() - 60_000) });
      expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
        .toMatchObject({ ok: false, status: 409, code: 'target_alive' });
    });

    it('refuses a target whose credentials were used recently (the credential-use marker)', async () => {
      const tenant = await seedReattachTenant();
      const target = await silentTarget(tenant.orgA);
      await getRedis()!.set(agentCredentialUseKey(target.id), String(Date.now() - 60_000), 'EX', 3600);
      expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
        .toMatchObject({ ok: false, status: 409, code: 'target_alive' });
    });

    it('refuses a target holding a live WebSocket (the presence lease)', async () => {
      const tenant = await seedReattachTenant();
      const target = await silentTarget(tenant.orgA);
      await setAgentPresence(target.agentId, { instanceId: 'test-instance', connectionToken: 'tok' });
      expect(await request(tenant, (await parkedSource(tenant)).id, target.id))
        .toMatchObject({ ok: false, status: 409, code: 'target_alive' });
    });

    it('fails closed without Redis: 409 liveness_unknown, nothing written', async () => {
      const tenant = await seedReattachTenant();
      const source = await parkedSource(tenant);
      const target = await silentTarget(tenant.orgA);
      redisSeam.down = true;
      try {
        expect(await request(tenant, source.id, target.id)).toMatchObject({ ok: false, status: 409, code: 'liveness_unknown' });
      } finally {
        redisSeam.down = false;
      }
      expect((await request(tenant, source.id, target.id)).ok).toBe(true);
    });
  });

  // Review of wave 1b-2, finding 1: the access rule counts the LIVE reachable set.
  it('loadReattachActor reaches only live orgs: a selected org that is suspended or deleted grants nothing', async () => {
    const tenant = await seedReattachTenant();
    const suspended = await createOrganization({ partnerId: tenant.partnerId, status: 'suspended' });
    const deleted = await createOrganization({ partnerId: tenant.partnerId, deletedAt: new Date() });
    await getTestDb().update(partnerUsers)
      .set({ orgIds: [tenant.orgA.orgId, suspended.id, deleted.id, tenant.pool.orgId] })
      .where(eq(partnerUsers.userId, tenant.techA.id));
    const tech = await withSystemDbAccessContext(() => loadReattachActor(db, tenant.techA.id, tenant.partnerId));
    expect([...(tech!.membership!.reachableOrgIds)].sort()).toEqual([tenant.orgA.orgId]);
    const admin = await withSystemDbAccessContext(() => loadReattachActor(db, tenant.admin.id, tenant.partnerId));
    expect([...(admin!.membership!.reachableOrgIds)].sort()).toEqual([tenant.orgA.orgId, tenant.orgB.orgId].sort());
  });

  describe('the §8 access rule', () => {
    it('a technician limited to org A may reattach a real org A source onto an org A target', async () => {
      const tenant = await seedReattachTenant();
      const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
      const target = await silentTarget(tenant.orgA);
      const result = await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } });
      expect(result.ok).toBe(true);
    });

    it('answers the technician a real source in an org they lack with 404 device_not_found', async () => {
      const tenant = await seedReattachTenant();
      const source = await seedAgentDevice(tenant.orgB, { rebindProtocolVersion: 1 });
      const target = await silentTarget(tenant.orgA);
      expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
        .toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
    });

    it('answers the technician a target in an org they lack with 404 device_not_found', async () => {
      const tenant = await seedReattachTenant();
      const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
      const target = await silentTarget(tenant.orgB);
      expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
        .toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
    });

    it('answers the technician a parked target, a Quick Support target and a device in a suspended org with the same 404', async () => {
      const tenant = await seedReattachTenant();
      const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
      const unknown = await request(tenant, source.id, randomUUID(), { actor: { userId: tenant.techA.id } });
      expect(unknown).toMatchObject({ ok: false, status: 404, code: 'device_not_found' });

      const parkedTarget = await parkedSource(tenant);
      expect(await request(tenant, source.id, parkedTarget.id, { actor: { userId: tenant.techA.id } })).toEqual(unknown);

      const quickSupport = await createOrganization({ partnerId: tenant.partnerId, type: 'quick_support' });
      const qsSite = await createSite({ orgId: quickSupport.id });
      const qsTarget = await silentTarget({ orgId: quickSupport.id, siteId: qsSite.id });
      expect(await request(tenant, source.id, qsTarget.id, { actor: { userId: tenant.techA.id } })).toEqual(unknown);

      // A suspended org the technician does not reach (it is not in their
      // live set, whatever org_ids says): no org_draining oracle.
      const suspended = await createOrganization({ partnerId: tenant.partnerId, status: 'suspended' });
      const suspendedSite = await createSite({ orgId: suspended.id });
      await getTestDb().update(partnerUsers)
        .set({ orgIds: [tenant.orgA.orgId, suspended.id] })
        .where(eq(partnerUsers.userId, tenant.techA.id));
      const inSuspended = await silentTarget({ orgId: suspended.id, siteId: suspendedSite.id });
      expect(await request(tenant, source.id, inSuspended.id, { actor: { userId: tenant.techA.id } })).toEqual(unknown);

      // Nothing was locked or written for any of them.
      expect(await getTestDb().select({ id: deviceReattachIntents.id }).from(deviceReattachIntents)
        .where(eq(deviceReattachIntents.sourceDeviceId, source.id))).toHaveLength(0);
    });

    it('a parked source needs a full partner admin while technician triage is off (403 full_admin_required)', async () => {
      const tenant = await seedReattachTenant();
      const target = await silentTarget(tenant.orgA);
      const source = await parkedSource(tenant);
      await recordParkedEnrollment(tenant, source, null);
      expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
        .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });
    });

    // #8318 §9.3 (wave H): with the partner's switch on.
    describe('technician triage on (§9.3)', () => {
      it('a technician reattaches a parked source no deploy key parked, into their org', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const source = await parkedSource(tenant);
        await recordParkedEnrollment(tenant, source, null);
        const target = await silentTarget(tenant.orgA);
        const result = await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(await readIntent(result.intent.id)).toMatchObject({ requestedBy: tenant.techA.id, sourceParked: true, evidenceLevel: 'hint' });
      });

      it('a hint-only reattach of a key-parked source stays with full partner admins', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const source = await parkedSource(tenant);
        await recordParkedEnrollment(tenant, source, randomUUID());
        const target = await silentTarget(tenant.orgA);
        expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });
        // Nothing was written for the refused request.
        expect(await getTestDb().select({ id: deviceReattachIntents.id }).from(deviceReattachIntents)
          .where(eq(deviceReattachIntents.sourceDeviceId, source.id))).toHaveLength(0);
        // The same request from a full partner admin is accepted.
        const byAdmin = await request(tenant, source.id, target.id);
        expect(byAdmin.ok).toBe(true);
      });

      it('fails closed: a parked source with no enrolled ledger row counts as key-parked', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const target = await silentTarget(tenant.orgA);
        expect(await request(tenant, (await parkedSource(tenant)).id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });
      });

      // #14051 review: the rule follows how the source was parked, not where it
      // sits. A technician assigns a key-parked device into their org (allowed
      // with the switch on), then asks for a hint-only reattach of it as an
      // ordinary org A source: still a full partner admin's call.
      it('a key-parked source the technician assigned into their org first is still refused hint-only', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const source = await parkedSource(tenant);
        await recordParkedEnrollment(tenant, source, randomUUID());
        const target = await silentTarget(tenant.orgA);

        const technician: ParkedAssignmentActor = {
          partnerId: tenant.partnerId,
          allowedSiteIds: undefined,
          auth: {
            scope: 'partner',
            partnerId: tenant.partnerId,
            partnerOrgAccess: 'selected',
            accessibleOrgIds: [tenant.orgA.orgId],
            user: { id: tenant.techA.id, email: tenant.techA.email, name: 'Tech' },
          } as never,
        };
        const assigned = await assignParkedDevice({
          actor: technician,
          item: { deviceId: source.id, targetOrgId: tenant.orgA.orgId, targetSiteId: tenant.orgA.siteId },
          stepUp: null,
          audit: { req: { header: () => undefined } } as never,
        });
        expect(assigned).toMatchObject({ ok: true });
        expect((await readDevice(source.id))?.orgId).toBe(tenant.orgA.orgId);

        expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });
        expect(await getTestDb().select({ id: deviceReattachIntents.id }).from(deviceReattachIntents)
          .where(eq(deviceReattachIntents.sourceDeviceId, source.id))).toHaveLength(0);

        // Switch off makes no difference once the device is out of the park.
        await setTechnicianTriage(tenant, false);
        expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });

        // A full partner admin may still do it.
        expect((await request(tenant, source.id, target.id)).ok).toBe(true);
      });

      it('a source a deploy key did not park keeps the technician\'s hint-only reattach after assignment', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const source = await parkedSource(tenant);
        await recordParkedEnrollment(tenant, source, null);
        const target = await silentTarget(tenant.orgA);
        // The assignment as the service records it: moved, with its ledger row.
        await getTestDb().update(devices)
          .set({ orgId: tenant.orgA.orgId, siteId: tenant.orgA.siteId })
          .where(eq(devices.id, source.id));
        await getTestDb().insert(devicePoolAssignmentEvents).values({
          partnerId: tenant.partnerId,
          deviceId: source.id,
          deviceAgentId: source.agentId,
          eventType: 'assigned',
          fromOrgId: tenant.pool.orgId,
          toOrgId: tenant.orgA.orgId,
          assignmentMethod: 'manual',
          assignedByUserId: tenant.admin.id,
          parkedAt: new Date(Date.now() - 60_000),
          parkedDurationSeconds: 60,
        });
        const result = await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(await readIntent(result.intent.id)).toMatchObject({ requestedBy: tenant.techA.id, sourceParked: false });
      });

      it('fails closed: an assigned source with holding-area history but no enrolled row counts as key-parked', async () => {
        const tenant = await seedReattachTenant();
        const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
        await getTestDb().insert(devicePoolAssignmentEvents).values({
          partnerId: tenant.partnerId,
          deviceId: source.id,
          deviceAgentId: source.agentId,
          eventType: 'assigned',
          fromOrgId: tenant.pool.orgId,
          toOrgId: tenant.orgA.orgId,
          assignmentMethod: 'manual',
          assignedByUserId: tenant.admin.id,
          parkedAt: new Date(Date.now() - 60_000),
          parkedDurationSeconds: 60,
        });
        const target = await silentTarget(tenant.orgA);
        expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 403, code: 'full_admin_required' });
      });

      it('the target must still be in an org the technician reaches', async () => {
        const tenant = await seedReattachTenant();
        await setTechnicianTriage(tenant, true);
        const source = await parkedSource(tenant);
        await recordParkedEnrollment(tenant, source, null);
        const target = await silentTarget(tenant.orgB);
        expect(await request(tenant, source.id, target.id, { actor: { userId: tenant.techA.id } }))
          .toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
      });
    });

    it('a customer-org user never can (403 not_partner_user)', async () => {
      const tenant = await seedReattachTenant();
      const customer = await createUser({ partnerId: tenant.partnerId, orgId: tenant.orgA.orgId, email: `cust-${randomUUID()}@reattach.test`, withMembership: true });
      const source = await seedAgentDevice(tenant.orgA, { rebindProtocolVersion: 1 });
      expect(await request(tenant, source.id, (await silentTarget(tenant.orgA)).id, { actor: { userId: customer.id } }))
        .toMatchObject({ ok: false, status: 403, code: 'not_partner_user' });
    });

    it('a user of another partner gets the same 404 as for an unknown device', async () => {
      const tenant = await seedReattachTenant();
      const other = await seedReattachTenant();
      const source = await parkedSource(tenant);
      const foreign = await request(tenant, source.id, (await silentTarget(tenant.orgA)).id, { actor: { userId: other.admin.id } });
      expect(foreign).toMatchObject({ ok: false, status: 404, code: 'device_not_found' });
      expect(foreign).toEqual(await request(tenant, source.id, randomUUID(), { actor: { userId: other.admin.id } }));
    });

    it('a target that re-enrolled since its version was read is refused (409 target_changed)', async () => {
      const tenant = await seedReattachTenant();
      const target = await silentTarget(tenant.orgA);
      const shown = await targetVersionOf(target.id);
      await getTestDb().update(devices).set({ agentId: `${target.agentId.slice(0, 60)}beef` }).where(eq(devices.id, target.id));
      expect(await request(tenant, (await parkedSource(tenant)).id, target.id, { targetVersion: shown }))
        .toMatchObject({ ok: false, status: 409, code: 'target_changed' });
    });
  });
});

describe('cancelReattachIntent', () => {
  it('cancels an open intent once, keeps it terminal, and audits it', async () => {
    const tenant = await seedReattachTenant();
    const target = await silentTarget(tenant.orgA);
    const created = await request(tenant, (await parkedSource(tenant)).id, target.id);
    if (!created.ok) throw new Error('setup');

    expect(await cancelReattachIntent(created.intent.id, 'admin', { actorUserId: tenant.admin.id }))
      .toEqual({ cancelled: true, intentId: created.intent.id });
    expect(await readIntent(created.intent.id)).toMatchObject({ state: 'cancelled', cancelReason: 'admin' });
    expect(await cancelReattachIntent(created.intent.id, 'admin'))
      .toEqual({ cancelled: false, intentId: created.intent.id, reason: 'not_open', state: 'cancelled' });
    expect(await cancelReattachIntent(randomUUID(), 'admin')).toMatchObject({ cancelled: false, reason: 'not_found' });

    const audits = await auditRows('device.reinstall.cancelled', target.id);
    expect(audits).toHaveLength(2); // target org + holding org
    expect(audits.every((a) => (a.details as Record<string, unknown>).cancelReason === 'admin')).toBe(true);

    // The target is free again.
    const again = await request(tenant, (await parkedSource(tenant)).id, target.id);
    expect(again.ok).toBe(true);
  });

  it('frees both devices for a later request (no open intent left)', async () => {
    const tenant = await seedReattachTenant();
    const source = await parkedSource(tenant);
    const target = await silentTarget(tenant.orgA);
    const created = await request(tenant, source.id, target.id);
    if (!created.ok) throw new Error('setup');
    await cancelReattachIntent(created.intent.id, 'key_revoked');
    const rows = await getTestDb().select({ id: devices.id }).from(devices).where(inArray(devices.id, [source.id, target.id]));
    expect(rows).toHaveLength(2);
    expect((await request(tenant, source.id, target.id)).ok).toBe(true);
  });
});
