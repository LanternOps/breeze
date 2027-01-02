// An erasure that a platform admin confirmed runs although its job was lost
// before it began, runs once, and never late: after 24 hours, or when the organization is no
// longer the one that was confirmed, it is refused and reported. The real
// sweep, queue and worker on real Postgres and Redis.
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { auditLogs, organizations, orgMergeEvents, users } from '../../db/schema';
import { orgJobRequests } from '../../db/schema/orgJobRequests';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createTenantErasureWorker, getTenantErasureQueue } from '../../jobs/tenantErasure';
import {
  adminErasureRefusal, claimOrgJobRequest, createConfirmedErasureRequest, createOrgJobRequest, knownMergeIds, OrganizationBusyError,
} from '../../services/orgJobRequests';
import * as orgMerge from '../../services/orgMerge';
import { sweepOffboardingTenants } from '../../services/tenantOffboarding';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const dbCase = it.runIf(!!process.env.DATABASE_URL);
const TIMEOUT = 90_000;

describe('an erasure that a platform admin confirmed', () => {
  let world: { partnerId: string; orgId: string; adminId: string };
  let worker: ReturnType<typeof createTenantErasureWorker> | null = null;
  const startWorker = () => { worker = createTenantErasureWorker(); };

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
    await worker?.close();
    worker = null;
  });

  const jobId = () => `tenant-erasure-${world.orgId}`;
  /** The request as the admin route writes it, its times moved by `adjust`. The job is not queued: it was lost. */
  async function confirmed(adjust = sql`created_at = now() - interval '5 minutes'`, over: Partial<Parameters<typeof createOrgJobRequest>[0]> = {}): Promise<string> {
    const request = await createOrgJobRequest({
      kind: 'tenant_erasure', subjectOrgId: world.orgId, subjectPartnerId: world.partnerId, requestedBy: world.adminId, basis: 'platform_admin',
      confirmation: 'admin@example.test', ...over,
    });
    await withSystemDbAccessContext(() => db.execute(sql`UPDATE org_job_requests SET ${adjust} WHERE id = ${request.id}::uuid`));
    return request.id;
  }
  const request = async (id: string) => (await withSystemDbAccessContext(() => db.select().from(orgJobRequests).where(eq(orgJobRequests.id, id))))[0]!;
  const orgExists = async () => (await getTestDb().select({ id: organizations.id }).from(organizations).where(eq(organizations.id, world.orgId))).length > 0;
  const offered = async () => (await getTenantErasureQueue().getJob(jobId()))?.data as { requestId?: string } | undefined;
  const audits = async (action: string) => (await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, world.orgId))).filter((row) => row.action === action);
  const ended = (id: string) => vi.waitFor(async () => {
    const row = await request(id);
    expect(row.closedAt).not.toBeNull();
    return row;
  }, { timeout: 60_000, interval: 250 });

  dbCase('is offered again when its job was lost, and erases the organization once', async () => {
    const id = await confirmed();
    await sweepOffboardingTenants();
    expect(await offered()).toMatchObject({ orgId: world.orgId, requestId: id });
    startWorker();
    expect(await ended(id)).toMatchObject({ outcome: 'completed', confirmation: null });
    expect(await orgExists()).toBe(false);

    await worker!.close(); // waits for the end of the job
    await sweepOffboardingTenants();
    expect(await (await getTenantErasureQueue().getJob(jobId()))?.getState()).toBe('completed');
    expect(await audits('tenant.erasure.completed')).toHaveLength(1);
  }, TIMEOUT);

  dbCase.each([
    ['confirmed more than 24 hours ago is not carried out', sql`created_at = now() - interval '25 hours', expires_at = now() - interval '1 hour'`, 'refused', 'lapsed_not_started'],
    ['that a worker of the version before this one started seven hours ago and never ended is not taken up again', sql`created_at = now() - interval '8 hours', claimed_at = now() - interval '7 hours', claimed_by_job = 'tenant-erasure-x'`, 'failed', 'lapsed_incomplete'],
  ] as const)('%s, and is reported once', async (_name, adjust, outcome, outcomeReason) => {
    const id = await confirmed(adjust);
    await sweepOffboardingTenants();
    await sweepOffboardingTenants();
    expect(await offered()).toBeUndefined();
    expect(await request(id)).toMatchObject({ outcome, outcomeReason, confirmation: null });
    expect(await orgExists()).toBe(true);
    expect(await audits('tenant.erasure.lapsed')).toHaveLength(1);
  }, TIMEOUT);

  dbCase('is not offered in the first minutes, nor for another kind of request', async () => {
    await confirmed(sql`created_at = now()`);
    const fiveMinutesAgo = sql`created_at = now() - interval '5 minutes'`;
    await confirmed(fiveMinutesAgo, { kind: 'org_merge', basis: 'org_merge', survivorOrgId: randomUUID() });
    await confirmed(fiveMinutesAgo, { basis: 'archive_purge' });
    await sweepOffboardingTenants();
    expect(await offered()).toBeUndefined();
  }, TIMEOUT);

  dbCase('confirmed twice runs once', async () => {
    const first = await confirmed(sql`created_at = now() - interval '6 minutes'`);
    const second = await confirmed();
    await sweepOffboardingTenants();
    startWorker();
    expect(await ended(first)).toMatchObject({ outcome: 'completed' });
    await worker!.close();
    await sweepOffboardingTenants();
    startWorker();
    expect(await ended(second)).toMatchObject({ outcome: 'refused', outcomeReason: 'organization_gone' });
    expect(await audits('tenant.erasure.completed')).toHaveLength(1);
    expect(await audits('tenant.erasure.refused_changed')).toHaveLength(0);
  }, TIMEOUT);

  dbCase('is offered again although a lapsed one of another organization could not be closed', async () => {
    const other = await createOrganization({ partnerId: world.partnerId, status: 'active' });
    const lapsed = await confirmed(sql`created_at = now() - interval '30 hours', expires_at = now() - interval '6 hours'`, { subjectOrgId: other.id });
    const id = await confirmed();
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failWritesOn('org_job_requests', { ops: 'UPDATE', when: `OLD.id = '${lapsed}'` });
    try {
      await sweepOffboardingTenants();
      expect(reported).toHaveBeenCalledWith(expect.stringContaining('could not close the lapsed requests'), expect.anything());
    } finally {
      await clearStatementFaults();
      reported.mockRestore();
    }
    expect(await offered()).toMatchObject({ orgId: world.orgId, requestId: id });
    expect(await request(lapsed)).toMatchObject({ closedAt: null });
    await sweepOffboardingTenants();
    expect(await request(lapsed)).toMatchObject({ outcome: 'refused' });
  });

  describe('and a merge into the same organization', () => {
    beforeEach(() => { vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0'); });
    afterEach(() => { vi.unstubAllEnvs(); });
    const confirm = async () => (await createConfirmedErasureRequest({
      subjectOrgId: world.orgId, subjectPartnerId: world.partnerId, requestedBy: world.adminId, confirmation: 'admin@example.test',
      mergesSeen: await withSystemDbAccessContext(() => knownMergeIds(world.orgId)),
    }, () => [])).request;
    const claim = (requestId: string) => claimOrgJobRequest({ requestId, kind: 'tenant_erasure', subjectOrgId: world.orgId, jobId: jobId() });
    const merge = (loserOrgId: string) => orgMerge.executeOrgMerge({
      loserOrgId, survivorOrgId: world.orgId, partnerId: world.partnerId, performedBy: world.adminId,
    });
    /** Holds the row of the organization until `release` is called. */
    async function holdRow(strength: 'share' | 'no key update') {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let held!: () => void;
      const isHeld = new Promise<void>((resolve) => { held = resolve; });
      const done = getTestDb().transaction(async (tx) => {
        await tx.select().from(organizations).where(eq(organizations.id, world.orgId)).for(strength);
        held();
        await released;
      });
      await isHeld;
      return async () => { release(); await done; };
    }

    dbCase('cannot be confirmed while the merge is about to end', async () => {
      const release = await holdRow('no key update');
      const answer = await confirm().catch((error: unknown) => error);
      await release();
      expect(answer).toBeInstanceOf(OrganizationBusyError);
      await expect(confirm()).resolves.toMatchObject({ subjectOrgId: world.orgId });
    }, TIMEOUT);

    dbCase('is refused when the merge began before the confirmation and ended after it', async () => {
      const loser = await createOrganization({ partnerId: world.partnerId, status: 'active' });
      const release = await holdRow('share');
      const merging = merge(loser.id);
      await vi.waitFor(async () => {
        const [waiting] = await getTestDb().execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FROM organizations%FOR NO KEY UPDATE%'`);
        expect(waiting!.n).toBe(1);
      }, { timeout: 30_000, interval: 100 });
      const request = await confirm();
      await release();
      await merging;
      const claimed = await claim(request.id);
      expect(claimed.ok).toBe(true);
      expect(await adminErasureRefusal(request.id, jobId())).toBe('organization_changed');
    }, TIMEOUT);

    dbCase('refuses the merge once the erasure has begun', async () => {
      const loser = await createOrganization({ partnerId: world.partnerId, status: 'active' });
      const request = await confirm();
      await claim(request.id);
      const fence = vi.spyOn(orgMerge, 'fenceLoser');
      await expect(merge(loser.id)).rejects.toThrow('is being erased');
      expect(fence).not.toHaveBeenCalled(); // nothing was cut off for a merge that cannot succeed
      fence.mockRestore();
      expect(await adminErasureRefusal(request.id, jobId())).toBeNull();
      const [kept] = await getTestDb().select().from(organizations).where(eq(organizations.id, loser.id));
      expect(kept).toMatchObject({ status: 'active', deletedAt: null });
    }, TIMEOUT);
  });

  type Change = () => Promise<unknown>;
  const changes: Array<[string, string, Change]> = [
    ['another organization was merged into it since', 'organization_changed', () => getTestDb().insert(orgMergeEvents).values({
      partnerId: world.partnerId, loserOrgId: randomUUID(), loserOrgName: 'Merged in', survivorOrgId: world.orgId, summary: {},
    })],
    ['it was merged into another organization since', 'organization_changed', async () => {
      const survivor = await createOrganization({ partnerId: world.partnerId, status: 'active' });
      await getTestDb().insert(orgMergeEvents).values({
        partnerId: world.partnerId, loserOrgId: world.orgId, loserOrgName: 'Merged away', survivorOrgId: survivor.id, summary: {},
      });
    }],
    ['it belongs to another partner now', 'organization_changed', async () => {
      const other = await createPartner({ status: 'active' });
      await withSystemDbAccessContext(() => db.execute(sql`UPDATE org_job_requests SET subject_partner_id = ${other.id}::uuid WHERE subject_org_id = ${world.orgId}::uuid`));
    }],
    ['its confirmation was taken away', 'request_not_open', () => withSystemDbAccessContext(() => db.execute(sql`UPDATE org_job_requests SET confirmation = NULL WHERE subject_org_id = ${world.orgId}::uuid`))],
    ['the admin lost that role', 'status_guard', () => getTestDb().update(users).set({ isPlatformAdmin: false }).where(eq(users.id, world.adminId))],
    ['the account of the admin was disabled', 'status_guard', () => getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, world.adminId))],
  ];
  dbCase.each(changes)('is refused when %s', async (_name, outcomeReason, change) => {
    const id = await confirmed();
    await change();
    await sweepOffboardingTenants();
    startWorker();
    expect(await ended(id)).toMatchObject({ outcome: 'refused', outcomeReason });
    expect(await orgExists()).toBe(true);
  }, TIMEOUT);
});
