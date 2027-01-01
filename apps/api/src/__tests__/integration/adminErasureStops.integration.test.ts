// What can stop an erasure that a platform admin confirmed, and what staff are
// told: a second confirmation, a withdrawal, the restore of an archived
// organization, and a run that takes long. The real worker, sweep and queue on real Postgres and Redis.
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import {
  auditLogs, organizations, orgMergeEvents, sites, users,
} from '../../db/schema';
import { orgJobRequests } from '../../db/schema/orgJobRequests';
import { createTenantErasureWorker, enqueueTenantErasure, getTenantErasureQueue } from '../../jobs/tenantErasure';
import { OrgErasureBegunError, OrgPartlyErasedError, restoreOrgFromArchive } from '../../services/orgArchive';
import {
  claimOrgJobRequest, createConfirmedErasureRequest, createOrgJobRequest, ErasureClaimLostError, erasureHasBegun, knownMergeIds,
  OrganizationBusyError, withdrawConfirmedErasure,
} from '../../services/orgJobRequests';
import { startErasurePulse } from '../../services/erasurePulse';
import { __tenantCascadeTestHooks } from '../../services/tenantCascade';
import { sweepOffboardingTenants } from '../../services/tenantOffboarding';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 90_000;

describe('a confirmed erasure', () => {
  let world: { partnerId: string; orgId: string; adminId: string };
  let worker: ReturnType<typeof createTenantErasureWorker> | null = null;

  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    const partner = await createPartner({ status: 'active' });
    const org = await createOrganization({ partnerId: partner.id, status: 'active' });
    const admin = await createUser({ partnerId: partner.id, orgId: null, status: 'active' });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, admin.id));
    world = { partnerId: partner.id, orgId: org.id, adminId: admin.id };
    await getTenantErasureQueue().obliterate({ force: true });
  });
  afterEach(async () => {
    delete __tenantCascadeTestHooks.afterTableStep;
    await worker?.close();
    worker = null;
  });

  const jobId = () => `tenant-erasure-${world.orgId}`;
  const confirm = async (over: Partial<Parameters<typeof createConfirmedErasureRequest>[0]> = {}) => createConfirmedErasureRequest({
    subjectOrgId: world.orgId, subjectPartnerId: world.partnerId, requestedBy: world.adminId, confirmation: 'admin@example.test',
    mergesSeen: await withSystemDbAccessContext(() => knownMergeIds(world.orgId)), ...over,
  }, () => []);
  const claim = (requestId: string) => claimOrgJobRequest({ requestId, kind: 'tenant_erasure', subjectOrgId: world.orgId, jobId: jobId() });
  const adjust = (requestId: string, set: ReturnType<typeof sql>) =>
    withSystemDbAccessContext(() => db.execute(sql`UPDATE org_job_requests SET ${set} WHERE id = ${requestId}::uuid`));
  const request = async (id: string) =>
    (await withSystemDbAccessContext(() => db.select().from(orgJobRequests).where(eq(orgJobRequests.id, id))))[0]!;
  const organization = async () => (await getTestDb().select().from(organizations).where(eq(organizations.id, world.orgId)))[0];
  const audits = (action: string) => getTestDb().select().from(auditLogs)
    .where(and(eq(auditLogs.resourceId, world.orgId), eq(auditLogs.action, action)));
  const begun = () => withSystemDbAccessContext(() => erasureHasBegun([world.orgId]));
  /** Runs the real worker on this request until it is closed. */
  async function work(requestId: string) {
    await enqueueTenantErasure({ orgId: world.orgId, requestId, source: 'platform_admin' });
    worker ??= createTenantErasureWorker();
    return vi.waitFor(async () => {
      const row = await request(requestId);
      expect(row.closedAt).not.toBeNull();
      return row;
    }, { timeout: 60_000, interval: 200 });
  }

  describe('confirmed again before it began', () => {
    dbCase('is the same request, also when both arrive at once', async () => {
      const both = await Promise.all([confirm(), confirm(), confirm()]);
      expect(new Set(both.map((entry) => entry.request.id)).size).toBe(1);
      expect(both.filter((entry) => !entry.existing)).toHaveLength(1);
    }, TIMEOUT);

    dbCase.each([
      ['another organization was merged into it since', () => getTestDb().insert(orgMergeEvents).values({
        partnerId: world.partnerId, loserOrgId: randomUUID(), loserOrgName: 'Merged in', survivorOrgId: world.orgId, summary: {}, createdAt: sql`clock_timestamp()`,
      })],
      ['the first admin may no longer erase', () => getTestDb().update(users).set({ isPlatformAdmin: false }).where(eq(users.id, world.adminId))],
    ] as const)('is a new request when %s', async (_name, change) => {
      const first = await confirm();
      await change();
      const other = await createUser({ partnerId: world.partnerId, orgId: null, status: 'active' });
      const second = await confirm({ requestedBy: other.id });
      expect(second).toMatchObject({ existing: false });
      expect(await request(first.request.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'superseded', confirmation: null });
    }, TIMEOUT);

    dbCase('waits for a short lock on the organization, and not for a merge that ends meanwhile', async () => {
      const lock = (ms: number, then: (tx: Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0]) => Promise<unknown> = async () => undefined) => {
        let held!: () => void;
        const isHeld = new Promise<void>((resolve) => { held = resolve; });
        const done = getTestDb().transaction(async (tx) => {
          await tx.select().from(organizations).where(eq(organizations.id, world.orgId)).for('no key update');
          held();
          await new Promise((resolve) => setTimeout(resolve, ms));
          await then(tx);
        });
        return isHeld.then(() => ({ done }));
      };
      const short = await lock(250);
      expect(await confirm()).toMatchObject({ existing: false });
      await short.done;
      await withdrawConfirmedErasure(world.orgId, { actorId: world.adminId, why: 'withdrawn_by_admin' });

      const merge = await lock(250, (tx) => tx.insert(orgMergeEvents).values({
        partnerId: world.partnerId, loserOrgId: randomUUID(), loserOrgName: 'Merged in', survivorOrgId: world.orgId, summary: {}, createdAt: sql`clock_timestamp()`,
      }));
      await expect(confirm()).rejects.toBeInstanceOf(OrganizationBusyError);
      await merge.done;
    }, TIMEOUT);

    dbCase('is refused when a merge had recorded itself already and commits while this waits', async () => {
      let recorded!: () => void;
      const isRecorded = new Promise<void>((resolve) => { recorded = resolve; });
      const merge = getTestDb().transaction(async (tx) => {
        await tx.select().from(organizations).where(eq(organizations.id, world.orgId)).for('no key update');
        await tx.insert(orgMergeEvents).values({
          partnerId: world.partnerId, loserOrgId: randomUUID(), loserOrgName: 'Merged in', survivorOrgId: world.orgId, summary: {}, createdAt: sql`clock_timestamp()`,
        });
        recorded();
        await new Promise((resolve) => setTimeout(resolve, 400)); // what the merge still has to do before it commits
      });
      await isRecorded;
      await expect(confirm()).rejects.toBeInstanceOf(OrganizationBusyError);
      await merge;
    }, TIMEOUT);

    dbCase('ends quietly when the organization is gone', async () => {
      const waiting = await createOrgJobRequest({
        kind: 'tenant_erasure', subjectOrgId: randomUUID(), basis: 'platform_admin', requestedBy: world.adminId, confirmation: 'x',
      });
      const started = await createOrgJobRequest({
        kind: 'tenant_erasure', subjectOrgId: randomUUID(), basis: 'platform_admin', requestedBy: world.adminId, confirmation: 'x',
      });
      await adjust(waiting.id, sql`created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'`);
      await adjust(started.id, sql`created_at = now() - interval '9 hours', claimed_at = now() - interval '8 hours', claimed_by_job = 'x'`);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await sweepOffboardingTenants();
      const said = errors.mock.calls.flat().join(' ');
      errors.mockRestore();
      expect(await request(waiting.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'organization_gone' });
      expect(await request(started.id)).toMatchObject({ outcome: 'completed', outcomeReason: 'organization_gone' });
      expect(said).not.toMatch(/adminErasureSweep/);
    }, TIMEOUT);
  });

  describe('that is withdrawn', () => {
    const withdraw = () => withdrawConfirmedErasure(world.orgId, { actorId: world.adminId, why: 'withdrawn_by_admin' });

    dbCase('does not run, also when its job is still in the queue', async () => {
      const { request: confirmed } = await confirm();
      expect(await withdraw()).toMatchObject({ withdrawn: [{ id: confirmed.id }], begun: false });
      expect(await request(confirmed.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'withdrawn', confirmation: null });
      expect(await audits('tenant.erasure.withdrawn')).toHaveLength(1);
      await enqueueTenantErasure({ orgId: world.orgId, requestId: confirmed.id, source: 'platform_admin' });
      worker = createTenantErasureWorker();
      await vi.waitFor(async () => {
        const job = await getTenantErasureQueue().getJob(jobId());
        expect(job?.returnvalue).toEqual({ skipped: true, reason: 'request_withdrawn' });
      }, { timeout: 30_000, interval: 100 });
      expect(await organization()).toMatchObject({ status: 'active' });
      expect(await audits('tenant.erasure.refused_no_request')).toHaveLength(0);
      expect(await withdraw()).toMatchObject({ withdrawn: [], begun: false });
    }, TIMEOUT);

    dbCase('is told that it has begun when it has', async () => {
      const { request: confirmed } = await confirm();
      await claim(confirmed.id);
      expect(await withdraw()).toMatchObject({ withdrawn: [], begun: true });
      expect((await request(confirmed.id)).closedAt).toBeNull();
    }, TIMEOUT);

    dbCase('leaves an erasure alone that the state of the organization calls for, and says so', async () => {
      const system = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: world.orgId, basis: 'archive_purge' });
      expect(await withdraw()).toMatchObject({ withdrawn: [], begun: false, bySystem: true });
      expect((await request(system.id)).closedAt).toBeNull();
    }, TIMEOUT);

    dbCase('meets the claim of its job: exactly one of them wins', async () => {
      const wins = { withdrawn: 0, claimed: 0 };
      for (let round = 0; round < 12; round += 1) {
        const { request: confirmed } = await confirm();
        const [taken, gone] = await Promise.all([claim(confirmed.id), withdraw()]);
        expect(taken.ok).toBe(gone.withdrawn.length === 0);
        expect(gone.begun).toBe(taken.ok);
        wins[taken.ok ? 'claimed' : 'withdrawn'] += 1;
        await adjust(confirmed.id, sql`closed_at = now(), outcome = 'refused', confirmation = NULL`);
      }
      expect(wins.claimed + wins.withdrawn).toBe(12);
    }, TIMEOUT);
  });

  describe('of an archived organization that is restored', () => {
    const restore = () => restoreOrgFromArchive({ orgId: world.orgId, actor: world.adminId });
    const archive = () => getTestDb().update(organizations).set({ status: 'archived', archivedAt: new Date() }).where(eq(organizations.id, world.orgId));

    dbCase('is withdrawn when it has not begun', async () => {
      await archive();
      const { request: confirmed } = await confirm();
      expect(await restore()).toMatchObject({ status: 'active', erasureWithdrawn: true });
      expect(await request(confirmed.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'withdrawn' });
      expect(await audits('tenant.erasure.withdrawn')).toMatchObject([{ actorId: world.adminId, details: { why: 'organization_restored' } }]);
    }, TIMEOUT);

    dbCase('stops the restore when it has begun, and nothing of the restore stays', async () => {
      await archive();
      const { request: confirmed } = await confirm();
      await claim(confirmed.id);
      await expect(restore()).rejects.toBeInstanceOf(OrgErasureBegunError);
      expect(await organization()).toMatchObject({ status: 'archived' });
    }, TIMEOUT);

    dbCase('stays when the restore itself is refused', async () => {
      const { request: confirmed } = await confirm();
      await expect(restore()).rejects.toThrow('is not archived');
      expect((await request(confirmed.id)).closedAt).toBeNull();
    }, TIMEOUT);

    dbCase.each([
      ['stopped after it had deleted a part', 'failed', 'erasure_error:cascade', false],
      ['was silent for too long', 'failed', 'lapsed_incomplete', false],
      ['failed before it deleted anything', 'failed', 'erasure_error:before_delete', true],
      ['was refused before it began', 'refused', 'LEGAL_HOLD_ACTIVE', true],
    ] as const)('an earlier erasure that %s decides whether it can come back', async (_name, outcome, reason, comesBack) => {
      await archive();
      const { request: earlier } = await confirm();
      await adjust(earlier.id, sql`claimed_at = now(), claimed_by_job = 'x', closed_at = now(), outcome = ${outcome}, outcome_reason = ${reason}, confirmation = NULL`);
      const { request: later } = await confirm();
      const restored = await restore().catch((error: unknown) => error);
      if (comesBack) expect(restored).toMatchObject({ status: 'active', erasureWithdrawn: true });
      else expect(restored).toBeInstanceOf(OrgPartlyErasedError);
      expect(await organization()).toMatchObject({ status: comesBack ? 'active' : 'archived' });
      expect((await request(later.id)).closedAt === null).toBe(!comesBack);
    }, TIMEOUT);

    /** Resolves once a second connection waits for a row lock. */
    const waiting = () => vi.waitFor(async () => {
      const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%org_job_requests%'`);
      expect(row!.n).toBeGreaterThan(0);
    }, { timeout: 20_000, interval: 50 });

    dbCase('two connections: a claim that is not committed yet makes the restore wait, and then refuses it', async () => {
      await archive();
      const { request: confirmed } = await confirm();
      let restoring!: Promise<unknown>;
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`UPDATE org_job_requests SET claimed_at = now(), claimed_by_job = ${jobId()} WHERE id = ${confirmed.id}::uuid AND closed_at IS NULL`);
        restoring = restore().catch((error: unknown) => error);
        await waiting();
      });
      expect(await restoring).toBeInstanceOf(OrgErasureBegunError);
      expect(await organization()).toMatchObject({ status: 'archived' });
    }, TIMEOUT);

    dbCase('two connections: a restore that is not committed yet makes the claim wait, and then it finds nothing', async () => {
      await archive();
      const { request: confirmed } = await confirm();
      let claiming!: ReturnType<typeof claim>;
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`UPDATE org_job_requests SET closed_at = now(), outcome = 'refused', outcome_reason = 'withdrawn', claimed_at = now(),
          claimed_by_job = 'withdrawn', confirmation = NULL WHERE id = ${confirmed.id}::uuid AND claimed_at IS NULL`);
        claiming = claim(confirmed.id);
        await waiting();
      });
      expect(await claiming).toEqual({ ok: false, reason: 'not_claimable' });
    }, TIMEOUT);

    dbCase('in any order, the organization is either restored whole or erased', async () => {
      for (let round = 0; round < 8; round += 1) {
        await archive();
        const { request: confirmed } = await confirm();
        const [taken, restored] = await Promise.all([claim(confirmed.id), restore().catch((error: unknown) => error)]);
        expect(taken.ok).toBe(restored instanceof OrgErasureBegunError);
        expect(await organization()).toMatchObject({ status: taken.ok ? 'archived' : 'active' });
        await adjust(confirmed.id, sql`closed_at = now(), outcome = 'refused', confirmation = NULL`);
      }
    }, TIMEOUT);
  });

  dbCase('after an earlier one was interrupted, nobody is told that nothing was deleted', async () => {
    const { request: earlier } = await confirm();
    await adjust(earlier.id, sql`claimed_at = now(), claimed_by_job = 'x', closed_at = now(), outcome = 'failed', outcome_reason = 'erasure_error:cascade', confirmation = NULL`);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Withdrawn, lapsed, and refused on its first claim.
    await confirm();
    expect(await withdrawConfirmedErasure(world.orgId, { actorId: world.adminId, why: 'withdrawn_by_admin' })).toMatchObject({ partlyErased: true });
    const { request: lapsing } = await confirm();
    await adjust(lapsing.id, sql`created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'`);
    await sweepOffboardingTenants();
    const { request: refused } = await confirm();
    await adjust(refused.id, sql`subject_partner_id = ${randomUUID()}::uuid`);
    expect(await work(refused.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'organization_changed' });
    const said = errors.mock.calls.flat().map(String).filter((line) => /never ran|refused for org/.test(line));
    errors.mockRestore();
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const line of said) {
      expect(line).toMatch(/may be partly erased/);
      expect(line).not.toMatch(/nothing was deleted/);
    }
  }, TIMEOUT);

  describe('that takes long', () => {
    dbCase('is not closed after six hours while it gives signs of life, and its end counts', async () => {
      const { request: confirmed } = await confirm();
      let middle: { closed: boolean; begun: boolean } | undefined;
      __tenantCascadeTestHooks.afterTableStep = async () => {
        if (middle) return;
        await adjust(confirmed.id, sql`created_at = now() - interval '8 hours', claimed_at = now() - interval '7 hours'`);
        await sweepOffboardingTenants();
        middle = { closed: (await request(confirmed.id)).closedAt !== null, begun: await begun() };
      };
      expect(await work(confirmed.id)).toMatchObject({ outcome: 'completed' });
      expect(middle).toEqual({ closed: false, begun: true });
      expect(await organization()).toBeUndefined();
      expect(await audits('tenant.erasure.lapsed')).toHaveLength(0);
    }, TIMEOUT);

    dbCase('deletes nothing more once its request was closed', async () => {
      const { request: confirmed } = await confirm();
      const site = await createSite({ orgId: world.orgId });
      let steps = 0;
      __tenantCascadeTestHooks.afterTableStep = async () => {
        steps += 1;
        if (steps > 1) return;
        await adjust(confirmed.id, sql`created_at = now() - interval '8 hours', claimed_at = now() - interval '7 hours', alive_at = now() - interval '31 minutes'`);
        await sweepOffboardingTenants();
      };
      expect(await work(confirmed.id)).toMatchObject({ outcome: 'failed', outcomeReason: 'lapsed_incomplete' });
      await worker!.close(); worker = null;
      expect(steps).toBe(1);
      expect(await getTestDb().select().from(sites).where(eq(sites.id, site.id))).toHaveLength(1);
      expect(await audits('tenant.erasure.lapsed')).toHaveLength(1);
      expect(await begun()).toBe(false);
    }, TIMEOUT);

    dbCase('holds a merge off for as long as it is open, and no longer', async () => {
      const { request: confirmed } = await confirm();
      expect(await begun()).toBe(false);
      await claim(confirmed.id);
      await adjust(confirmed.id, sql`created_at = now() - interval '3 days', claimed_at = now() - interval '2 days', alive_at = now() - interval '29 minutes'`);
      await sweepOffboardingTenants();
      expect(await begun()).toBe(true);
      await adjust(confirmed.id, sql`alive_at = now() - interval '31 minutes'`);
      await sweepOffboardingTenants();
      expect(await begun()).toBe(false);
    }, TIMEOUT);

    dbCase('of the system is closed without a report when it is silent', async () => {
      const system = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: world.orgId, basis: 'archive_purge' });
      await adjust(system.id, sql`created_at = now() - interval '9 hours', claimed_at = now() - interval '8 hours', claimed_by_job = 'x'`);
      expect(await begun()).toBe(true);
      await sweepOffboardingTenants();
      expect(await begun()).toBe(false);
      expect(await audits('tenant.erasure.lapsed')).toHaveLength(0);
    }, TIMEOUT);

    dbCase('writes its sign of life every minute, and stops at a closed request', async () => {
      const { request: confirmed } = await confirm();
      await claim(confirmed.id);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      const pulse = startErasurePulse(confirmed.id, jobId());
      try {
        await adjust(confirmed.id, sql`alive_at = now() - interval '20 minutes'`);
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(async () => expect((await request(confirmed.id)).aliveAt!.getTime()).toBeGreaterThan(Date.now() - 10 * 60_000));
        // A step that hangs for more than six hours is no sign of life.
        vi.setSystemTime(Date.now() + 7 * 60 * 60_000);
        await adjust(confirmed.id, sql`alive_at = now() - interval '20 minutes'`);
        const before = (await request(confirmed.id)).aliveAt;
        await vi.advanceTimersByTimeAsync(180_000);
        expect((await request(confirmed.id)).aliveAt).toEqual(before);
        await pulse.beforeStep();
        await adjust(confirmed.id, sql`closed_at = now(), outcome = 'failed', confirmation = NULL`);
        await expect(pulse.beforeStep()).rejects.toBeInstanceOf(ErasureClaimLostError);
      } finally {
        pulse.stop();
        vi.useRealTimers();
      }
    }, TIMEOUT);
  });
});
