// An erasure is begun once. What happens when a run ends without a record, when
// its job is delivered twice, when the request comes from the version before
// this one, and when the organization changed while it was being confirmed. The
// real worker, sweep and queue on real Postgres and Redis.
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import {
  auditLogs, backupConfigs, backupJobs, backupSnapshots, devices, organizations, orgMergeEvents, sites, users,
} from '../../db/schema';
import { orgJobRequests } from '../../db/schema/orgJobRequests';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createTenantErasureWorker, enqueueTenantErasure, getTenantErasureQueue } from '../../jobs/tenantErasure';
import {
  claimOrgJobRequest, createConfirmedErasureRequest, createOrgJobRequest, knownMergeIds, OrganizationBusyError,
  withdrawConfirmedErasure,
} from '../../services/orgJobRequests';
import { EVIDENCE_HOLD_SCOPED_ERASURE_KEY } from '../../services/orgEvidenceHold';
import { ARCHIVE_PURGING_RECOVERY_ATTEMPTS_KEY, ARCHIVE_PURGING_RECOVERY_MAX_ATTEMPTS, sweepOffboardingTenants } from '../../services/tenantOffboarding';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 90_000;

describe('an erasure begins once', () => {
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
    await clearStatementFaults();
    await worker?.close();
    worker = null;
  });

  const jobId = () => `tenant-erasure-${world.orgId}`;
  const confirm = async (mergesSeen?: string[]) => createConfirmedErasureRequest({
    subjectOrgId: world.orgId, subjectPartnerId: world.partnerId, requestedBy: world.adminId, confirmation: 'admin@example.test',
    mergesSeen: mergesSeen ?? await withSystemDbAccessContext(() => knownMergeIds(world.orgId)),
  }, () => []);
  const claim = (requestId: string, job = jobId()) =>
    claimOrgJobRequest({ requestId, kind: 'tenant_erasure', subjectOrgId: world.orgId, jobId: job });
  const adjust = (requestId: string, set: ReturnType<typeof sql>) =>
    withSystemDbAccessContext(() => db.execute(sql`UPDATE org_job_requests SET ${set} WHERE id = ${requestId}::uuid`));
  const request = async (id: string) =>
    (await withSystemDbAccessContext(() => db.select().from(orgJobRequests).where(eq(orgJobRequests.id, id))))[0]!;
  const organization = async () => (await getTestDb().select().from(organizations).where(eq(organizations.id, world.orgId)))[0];
  const audits = (action: string) => getTestDb().select().from(auditLogs)
    .where(and(eq(auditLogs.resourceId, world.orgId), eq(auditLogs.action, action)));
  const offered = async () => (await getTenantErasureQueue().getJob(jobId()))?.data as { requestId?: string } | undefined;
  /** Runs the real worker until the job of the organization has ended. */
  async function workOff() {
    worker ??= createTenantErasureWorker();
    return vi.waitFor(async () => {
      const job = await getTenantErasureQueue().getJob(jobId());
      expect(await job?.getState()).toMatch(/completed|failed/);
      return job!;
    }, { timeout: 60_000, interval: 100 });
  }

  async function placeLegalHold(): Promise<void> {
    const site = await createSite({ orgId: world.orgId });
    const [device] = await getTestDb().insert(devices).values({
      orgId: world.orgId, siteId: site.id, agentId: `hold-${randomUUID().slice(0, 8)}`, hostname: 'hold', osType: 'windows',
      osVersion: '11', architecture: 'x86_64', agentVersion: 'test', status: 'online',
    }).returning({ id: devices.id });
    const [config] = await getTestDb().insert(backupConfigs).values({
      orgId: world.orgId, name: 'Destination', type: 'file', provider: 'local', providerConfig: { path: '/hold' },
    }).returning({ id: backupConfigs.id });
    const [job] = await getTestDb().insert(backupJobs).values({
      orgId: world.orgId, configId: config!.id, deviceId: device!.id, status: 'completed',
    }).returning({ id: backupJobs.id });
    await getTestDb().insert(backupSnapshots).values({
      orgId: world.orgId, jobId: job!.id, deviceId: device!.id, configId: config!.id, snapshotId: randomUUID(), legalHold: true,
    });
  }

  dbCase('a refusal that could not be recorded is final: the erasure does not run once its reason is gone', async () => {
    const { request: confirmed } = await confirm();
    await placeLegalHold();
    await failWritesOn('org_job_requests', { ops: 'UPDATE', when: 'NEW.closed_at IS NOT NULL' });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await enqueueTenantErasure({ orgId: world.orgId, requestId: confirmed.id, source: 'platform_admin' });
    expect((await workOff()).returnvalue).toMatchObject({ skipped: true, reason: 'LEGAL_HOLD_ACTIVE' });
    expect((await request(confirmed.id)).closedAt).toBeNull();
    await clearStatementFaults();

    // The hold is released, and the request is silent for longer than a run ever is.
    await getTestDb().update(backupSnapshots).set({ legalHold: false }).where(eq(backupSnapshots.orgId, world.orgId));
    await adjust(confirmed.id, sql`created_at = now() - interval '3 hours', claimed_at = now() - interval '2 hours', alive_at = now() - interval '2 hours'`);
    await sweepOffboardingTenants();
    // Also a job that names it again, whoever queued that.
    await enqueueTenantErasure({ orgId: world.orgId, requestId: confirmed.id, source: 'platform_admin' });
    await workOff();
    errors.mockRestore();

    expect(await organization()).toMatchObject({ status: 'active' });
    expect(await audits('tenant.erasure.started')).toHaveLength(0);
    expect(await request(confirmed.id)).toMatchObject({ outcome: 'failed', outcomeReason: 'lapsed_incomplete', confirmation: null });
    expect(await audits('tenant.erasure.lapsed')).toHaveLength(1);
  }, TIMEOUT);

  describe('when its job is delivered twice', () => {
    dbCase('only one of two runs of the same job gets the request, at once or one after the other', async () => {
      const { request: confirmed } = await confirm();
      const both = await Promise.all([claim(confirmed.id), claim(confirmed.id)]);
      expect(both.filter(({ ok }) => ok)).toHaveLength(1);
      expect(both.filter(({ ok }) => !ok)).toEqual([{ ok: false, reason: 'already_begun' }]);
      expect(await claim(confirmed.id)).toEqual({ ok: false, reason: 'already_begun' });
      await adjust(confirmed.id, sql`created_at = now() - interval '3 hours', claimed_at = now() - interval '2 hours', alive_at = now() - interval '2 hours'`);
      expect(await claim(confirmed.id)).toEqual({ ok: false, reason: 'already_begun' });
    }, TIMEOUT);

    dbCase('two requests for one organization do not run at the same time', async () => {
      const { request: confirmed } = await confirm();
      const system = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: world.orgId, basis: 'archive_purge' });
      const both = await Promise.all([claim(confirmed.id, 'a'), claim(system.id, 'b')]);
      expect(both.filter(({ ok }) => ok)).toHaveLength(1);
      // The other one keeps its turn.
      const other = await request(both[0]!.ok ? system.id : confirmed.id);
      expect(other).toMatchObject({ claimedAt: null, closedAt: null });
    }, TIMEOUT);

    dbCase('the second run deletes nothing, ends quietly, and leaves the request to the first', async () => {
      const { request: confirmed } = await confirm();
      expect((await claim(confirmed.id)).ok).toBe(true);
      await enqueueTenantErasure({ orgId: world.orgId, requestId: confirmed.id, source: 'platform_admin' });
      expect((await workOff()).returnvalue).toEqual({ skipped: true, reason: 'already_begun' });
      expect(await organization()).toMatchObject({ status: 'active' });
      expect((await request(confirmed.id)).closedAt).toBeNull();
      expect(await audits('tenant.erasure.refused_no_request')).toHaveLength(0);
    }, TIMEOUT);
  });

  describe('when its worker died', () => {
    dbCase('it is closed and reported after 30 minutes of silence, and a new confirmation finishes it', async () => {
      const { request: confirmed } = await confirm();
      await claim(confirmed.id);
      const site = await createSite({ orgId: world.orgId });
      await adjust(confirmed.id, sql`alive_at = now() - interval '29 minutes'`);
      await sweepOffboardingTenants();
      expect((await request(confirmed.id)).closedAt).toBeNull();

      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await adjust(confirmed.id, sql`alive_at = now() - interval '31 minutes'`);
      await sweepOffboardingTenants();
      await sweepOffboardingTenants();
      const said = errors.mock.calls.flat().join(' ');
      errors.mockRestore();
      expect(await request(confirmed.id)).toMatchObject({ outcome: 'failed', outcomeReason: 'lapsed_incomplete' });
      expect(said).toMatch(/may be partly erased. Confirm it again to finish it/);
      expect(await audits('tenant.erasure.lapsed')).toHaveLength(1);
      expect(await offered()).toBeUndefined();

      const { request: again } = await confirm();
      await enqueueTenantErasure({ orgId: world.orgId, requestId: again.id, source: 'platform_admin' });
      await workOff();
      expect(await request(again.id)).toMatchObject({ outcome: 'completed' });
      expect(await organization()).toBeUndefined();
      expect(await getTestDb().select().from(sites).where(eq(sites.id, site.id))).toEqual([]);
    }, TIMEOUT);

    dbCase('a purge of the system goes on by itself, and the wait for the dead run costs none of its attempts', async () => {
      await getTestDb().update(organizations).set({ status: 'purging', updatedAt: sql`now() - interval '1 hour'` }).where(eq(organizations.id, world.orgId));
      const dead = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: world.orgId, basis: 'archive_purge' });
      expect((await claim(dead.id)).ok).toBe(true);
      for (let pass = 0; pass <= ARCHIVE_PURGING_RECOVERY_MAX_ATTEMPTS + 1; pass += 1) await sweepOffboardingTenants();
      expect((await organization())!.settings ?? {}).not.toHaveProperty(ARCHIVE_PURGING_RECOVERY_ATTEMPTS_KEY);

      await adjust(dead.id, sql`alive_at = now() - interval '31 minutes'`);
      expect(await sweepOffboardingTenants()).toMatchObject({ purgingRecoveryReenqueued: 1, purgingRecoveryExhausted: 0 });
      await workOff();
      expect(await organization()).toBeUndefined();
    }, TIMEOUT);
  });

  describe('confirmed in the version before this one, which did not record that it was accepted', () => {
    /** As v0.134.0 writes it: without the partner of the organization. */
    const earlier = async () => {
      const row = await createOrgJobRequest({
        kind: 'tenant_erasure', subjectOrgId: world.orgId, requestedBy: world.adminId, basis: 'platform_admin', confirmation: 'admin@example.test',
      });
      await adjust(row.id, sql`created_at = now() - interval '5 minutes'`);
      return row;
    };

    dbCase('is closed and shown, not started', async () => {
      const row = await earlier();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await sweepOffboardingTenants();
      await sweepOffboardingTenants();
      const said = errors.mock.calls.flat().join(' ');
      errors.mockRestore();
      expect(await offered()).toBeUndefined();
      expect(await request(row.id)).toMatchObject({ outcome: 'refused', outcomeReason: 'confirm_again', confirmation: null });
      expect(said).toMatch(/nothing was deleted. Confirm it again if it is still wanted/);
      expect(await audits('tenant.erasure.lapsed')).toMatchObject([{ result: 'failure', details: { requestId: row.id, note: 'needs a new confirmation' } }]);
    }, TIMEOUT);

    dbCase('does not run from a job that is still in the queue', async () => {
      const row = await earlier();
      await enqueueTenantErasure({ orgId: world.orgId, requestId: row.id, source: 'platform_admin' });
      await workOff();
      expect(await organization()).toMatchObject({ status: 'active' });
      expect((await request(row.id)).outcome).not.toBe('completed');
    }, TIMEOUT);
  });

  dbCase('a merge that ends between the first look at the organization and the confirmation refuses the confirmation', async () => {
    const seen = await withSystemDbAccessContext(() => knownMergeIds(world.orgId));
    await getTestDb().insert(orgMergeEvents).values({
      partnerId: world.partnerId, loserOrgId: randomUUID(), loserOrgName: 'Merged in', survivorOrgId: world.orgId, summary: {},
    });
    await expect(confirm(seen)).rejects.toBeInstanceOf(OrganizationBusyError);
    // The person looks again, and confirms what is there now.
    await expect(confirm()).resolves.toMatchObject({ existing: false });
  }, TIMEOUT);

  describe('withdrawn', () => {
    const withdraw = () => withdrawConfirmedErasure(world.orgId, { actorId: world.adminId, why: 'withdrawn_by_admin' });

    dbCase.each([
      ['is being purged', { status: 'purging' }, true],
      ['was merged away', { status: 'merging', deletedAt: new Date() }, true],
      ['was merged away and whose evidence hold was released since', { status: 'merging', deletedAt: new Date(), settings: { [EVIDENCE_HOLD_SCOPED_ERASURE_KEY]: 'x' } }, true],
      ['is being merged away', { status: 'merging' }, false],
      ['is archived and not purged yet', { status: 'archived' }, false],
    ] as const)('says whether the system erases an organization that %s, before that has a request of its own', async (_name, state, bySystem) => {
      const { request: confirmed } = await confirm();
      await getTestDb().update(organizations).set(state).where(eq(organizations.id, world.orgId));
      expect(await withdraw()).toMatchObject({ withdrawn: [{ id: confirmed.id }], bySystem });
    }, TIMEOUT);

    /** The organization was merged into another one of its partner. */
    async function mergedAway(state: { deletedAt?: Date; settings?: Record<string, unknown> } = {}) {
      const survivor = await createOrganization({ partnerId: world.partnerId, status: 'active' });
      const [event] = await getTestDb().insert(orgMergeEvents).values({
        partnerId: world.partnerId, loserOrgId: world.orgId, loserOrgName: 'Merged away', survivorOrgId: survivor.id, summary: {},
      }).returning({ id: orgMergeEvents.id });
      await getTestDb().update(organizations).set({ status: 'merging', ...state }).where(eq(organizations.id, world.orgId));
      return { survivorId: survivor.id, eventId: event!.id };
    }

    dbCase('says that the system erases an organization whose merge ended without marking it as deleted', async () => {
      await confirm();
      await mergedAway();
      expect(await withdraw()).toMatchObject({ bySystem: true });
    }, TIMEOUT);

    dbCase('says that nothing more is erased of an organization that only holds evidence', async () => {
      await confirm();
      const { survivorId, eventId } = await mergedAway({ deletedAt: new Date(), settings: { [EVIDENCE_HOLD_SCOPED_ERASURE_KEY]: 'x' } });
      await getTestDb().execute(sql`INSERT INTO org_evidence_holds (loser_org_id, partner_id, survivor_org_id, merge_event_id, reason)
        VALUES (${world.orgId}, ${world.partnerId}, ${survivorId}, ${eventId}, 'pam_evidence')`);
      expect(await withdraw()).toMatchObject({ bySystem: false });
    }, TIMEOUT);

    dbCase('two connections: waits for a purge that is about to be committed, and then reports it', async () => {
      await getTestDb().update(organizations).set({ status: 'archived' }).where(eq(organizations.id, world.orgId));
      await confirm();
      let withdrawing!: ReturnType<typeof withdraw>;
      await getTestDb().transaction(async (tx) => {
        await tx.update(organizations).set({ status: 'purging' }).where(eq(organizations.id, world.orgId));
        withdrawing = withdraw();
        await vi.waitFor(async () => {
          const [row] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%from "organizations"%for share%'`);
          expect(row!.n).toBe(1);
        }, { timeout: 20_000, interval: 50 });
      });
      expect(await withdrawing).toMatchObject({ bySystem: true });
    }, TIMEOUT);
  });
});
