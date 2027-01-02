// A step of an erasure and the end of its request exclude each other: the step
// proves in its own transaction that the request is still open, and the sweep
// closes no request while such a transaction runs. Real Postgres.
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { closeAuditAdminPool } from '../../db/auditAdminPool';
import { organizations, users } from '../../db/schema';
import { startErasurePulse, type ErasurePulse } from '../../services/erasurePulse';
import {
  claimOrgJobRequest, closeLapsedErasures, createConfirmedErasureRequest, ErasureClaimLostError, erasureHasBegun, knownMergeIds,
} from '../../services/orgJobRequests';
import { __tenantCascadeTestHooks, cascadeDeleteOrg, topologicalCascadeOrder } from '../../services/tenantCascade';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 240_000;

describe('a step of an erasure', () => {
  let world: { orgId: string; partnerId: string; adminId: string };
  let pulse: ErasurePulse | null = null;
  const jobId = () => `tenant-erasure-${world.orgId}`;

  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    const partner = await createPartner({ status: 'active' });
    const org = await createOrganization({ partnerId: partner.id, status: 'active' });
    const admin = await createUser({ partnerId: partner.id, orgId: null, status: 'active' });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, admin.id));
    world = { orgId: org.id, partnerId: partner.id, adminId: admin.id };
  });
  afterEach(() => {
    delete __tenantCascadeTestHooks.afterTableStep;
    pulse?.stop();
    pulse = null;
  });

  /** An erasure that a job has just begun. */
  async function begin(): Promise<{ requestId: string; pulse: ErasurePulse }> {
    const { request } = await createConfirmedErasureRequest({
      subjectOrgId: world.orgId, subjectPartnerId: world.partnerId, requestedBy: world.adminId, confirmation: 'admin@example.test',
      mergesSeen: await withSystemDbAccessContext(() => knownMergeIds(world.orgId)),
    }, () => []);
    expect(await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: world.orgId, jobId: jobId() })).toMatchObject({ ok: true });
    pulse?.stop();
    pulse = startErasurePulse(request.id, jobId());
    return { requestId: request.id, pulse };
  }
  /** On a connection of its own: the request has given no sign of life for 31 minutes. */
  const silence = (requestId: string) =>
    getTestDb().execute(sql`UPDATE org_job_requests SET alive_at = now() - interval '31 minutes' WHERE id = ${requestId}::uuid`);
  /** Requests of other tests may lapse in the same pass. */
  const ofThisTest = (closed: Awaited<ReturnType<typeof closeLapsedErasures>>) => closed.filter(({ subjectOrgId }) => subjectOrgId === world.orgId);
  const begun = () => withSystemDbAccessContext(() => erasureHasBegun([world.orgId]));
  const count = async (query: ReturnType<typeof sql>) => (await getTestDb().execute<{ n: number }>(query))[0]!.n;

  /**
   * The erasure, paused where `pause` says so: after the check between two
   * steps, and before the next one opens its transaction. Its request is
   * closed during the pause.
   */
  async function run(pause: (step: number) => boolean) {
    const erasure = await begin();
    let steps = 0;
    let paused = false;
    const outcome = await cascadeDeleteOrg(world.orgId, world.adminId, undefined, {
      holdClaim: erasure.pulse.holdClaim,
      beforeStep: async () => {
        steps += 1;
        await erasure.pulse.beforeStep();
        if (paused || !pause(steps)) return;
        paused = true;
        await silence(erasure.requestId);
        expect(ofThisTest(await closeLapsedErasures())).toMatchObject([{ id: erasure.requestId, outcomeReason: 'lapsed_incomplete' }]);
      },
    }).then(() => 'completed' as const, (error: unknown) => error);
    return { steps, outcome };
  }

  dbCase('deletes nothing when the request was closed after the last check, whichever step it is', async () => {
    const site = await createSite({ orgId: world.orgId });
    const [device] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
      VALUES (${world.orgId}, ${site.id}, ${randomUUID()}, 'erase-step', 'windows', '11', 'x64', '1.0.0') RETURNING id`);
    await getTestDb().execute(sql`INSERT INTO device_commands (device_id, type, payload) VALUES (${device!.id}, 'reboot', '{}'::jsonb)`);

    // 3 only removes stored objects, and there are none. 6 is the first that deletes rows.
    for (const at of [1, 2, 4, 5, 6]) {
      const { steps, outcome } = await run((step) => step === at);
      expect(outcome, `step ${at}`).toBeInstanceOf(ErasureClaimLostError);
      expect(steps, `the run went on after step ${at}`).toBe(at);
    }
    expect(await count(sql`SELECT count(*)::int AS n FROM device_commands WHERE device_id = ${device!.id}`)).toBe(1);

    let cut = 0;
    for (let at = 7; ; at += 9) {
      const { steps, outcome } = await run((step) => step === at);
      if (outcome === 'completed') break;
      expect(outcome, `step ${at}`).toBeInstanceOf(ErasureClaimLostError);
      expect(steps, `the run went on after step ${at}`).toBe(at);
      cut += 1;
    }
    expect(cut).toBeGreaterThan(20);
    expect(await getTestDb().select().from(organizations).where(eq(organizations.id, world.orgId))).toEqual([]);
  }, TIMEOUT);

  dbCase('deletes no audit log either, when that has a login of its own', async () => {
    const url = new URL(process.env.DATABASE_URL_APP ?? 'postgresql://breeze_app:breeze_test@localhost:5433/breeze_test');
    url.username = 'breeze_audit_admin';
    url.password = 'audit_admin_test_pw';
    await getTestDb().execute(sql.raw(`ALTER ROLE breeze_audit_admin WITH LOGIN PASSWORD '${url.password}'`));
    await getTestDb().execute(sql`INSERT INTO audit_logs (org_id, actor_type, actor_id, action, resource_type, result)
      VALUES (${world.orgId}, 'system', gen_random_uuid(), 'step.test', 'test', 'success')`);
    const logs = () => count(sql`SELECT count(*)::int AS n FROM audit_logs WHERE org_id = ${world.orgId}`);
    const order = await topologicalCascadeOrder();
    const previous = order[order.indexOf('audit_logs') - 1];
    const before = process.env.AUDIT_ADMIN_DATABASE_URL;
    process.env.AUDIT_ADMIN_DATABASE_URL = url.toString();
    await closeAuditAdminPool();
    try {
      let next = false;
      __tenantCascadeTestHooks.afterTableStep = async (table) => { next = table === previous; };
      expect((await run(() => next)).outcome).toBeInstanceOf(ErasureClaimLostError);
      expect(await logs()).toBeGreaterThan(0);
      // Control: with an open request the same login deletes them.
      expect((await run(() => false)).outcome).toBe('completed');
      expect(await logs()).toBe(0);
    } finally {
      await closeAuditAdminPool();
      if (before === undefined) delete process.env.AUDIT_ADMIN_DATABASE_URL;
      else process.env.AUDIT_ADMIN_DATABASE_URL = before;
    }
  }, TIMEOUT);

  dbCase('keeps its request open for as long as its transaction runs, and lets it write signs of life', async () => {
    const { requestId, pulse: running } = await begin();
    await withSystemDbAccessContext(async () => {
      await running.holdClaim(db);
      await silence(requestId);
      expect(ofThisTest(await closeLapsedErasures())).toEqual([]);
    });
    expect(await begun()).toBe(true);
    expect(ofThisTest(await closeLapsedErasures())).toMatchObject([{ id: requestId }]);
    expect(await begun()).toBe(false);
  }, TIMEOUT);

  dbCase('that starts while its request is being closed waits, and deletes nothing', async () => {
    const { requestId, pulse: running } = await begin();
    await silence(requestId);
    let closing!: ReturnType<typeof closeLapsedErasures>;
    let step!: Promise<unknown>;
    const waitFor = (what: string) => vi.waitFor(async () => {
      expect(await count(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${what}`)).toBe(1);
    }, { timeout: 20_000, interval: 50 });
    await getTestDb().transaction(async (tx) => {
      // The close has written its end and cannot write its audit row yet.
      await tx.execute(sql`LOCK TABLE audit_logs IN SHARE MODE`);
      closing = closeLapsedErasures();
      await waitFor('%audit_logs%');
      step = withSystemDbAccessContext(() => running.holdClaim(db)).then(() => 'may delete', (error: unknown) => error);
      await waitFor('%pg_advisory_xact_lock_shared%');
    });
    expect(ofThisTest(await closing)).toMatchObject([{ id: requestId }]);
    expect(await step).toBeInstanceOf(ErasureClaimLostError);
  }, TIMEOUT);
});
