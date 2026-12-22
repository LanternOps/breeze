/**
 * Request records for organization erasure and merge jobs, on real Postgres.
 *
 * A queued erasure or merge job names a request row; the worker claims that
 * row before any destructive step. These scenarios prove the claim contract
 * against the real table, its row-level security and concurrent claimers:
 *   - two workers racing for one row: exactly one wins
 *   - a retry of the same job re-uses its own claim; no other job can
 *   - a job naming no row, an expired row, a row for another organization
 *     (or another merge pair / partner) cannot claim
 *   - a claim lapses: a claimed row past the claim window is not claimable,
 *     not even by the job id that claimed it
 *   - a closed request (completed, refused or failed) cannot be claimed
 *     again, not even by its own job, and keeps no confirmation text
 *   - a tenant-scoped (non-system) session can neither read nor write rows
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { getAppDb } from './setup';
import { db, withSystemDbAccessContext } from '../../db';
import {
  claimOrgJobRequest,
  closeOrgJobRequest,
  createOrgJobRequest,
  ensureSystemErasureRequest,
} from '../../services/orgJobRequests';
import { sweepOffboardingTenants } from '../../services/tenantOffboarding';

const runDb = it.runIf(!!process.env.DATABASE_URL);

describe('org job request claims (real Postgres)', () => {
  runDb('two workers racing for one row: exactly one claim succeeds', async () => {
    const orgId = randomUUID();
    const request = await createOrgJobRequest({
      kind: 'tenant_erasure',
      subjectOrgId: orgId,
      requestedBy: randomUUID(),
      basis: 'platform_admin',
      confirmation: 'admin@example.test',
    });

    const attempts = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: `job-${i}` })),
    );

    expect(attempts.filter((a) => a.ok)).toHaveLength(1);
    expect(attempts.filter((a) => !a.ok)).toHaveLength(5);
  });

  runDb('a retry of the same job re-uses its claim; another job cannot', async () => {
    const orgId = randomUUID();
    const request = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });

    const first = await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-a' });
    const retry = await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-a' });
    const other = await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-b' });

    expect(first.ok).toBe(true);
    expect(retry.ok).toBe(true);
    expect(other.ok).toBe(false);
  });

  runDb('a claimed row past its expiry cannot be claimed again by the same job id', async () => {
    const orgId = randomUUID();
    const jobId = `tenant-erasure-${orgId}`;
    const request = await createOrgJobRequest({
      kind: 'tenant_erasure',
      subjectOrgId: orgId,
      requestedBy: randomUUID(),
      basis: 'platform_admin',
      confirmation: 'admin@example.test',
    });
    expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId })).ok).toBe(true);
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE org_job_requests
         SET created_at = now() - interval '41 days',
             expires_at = now() - interval '39 days',
             claimed_at = now() - interval '40 days'
       WHERE id = ${request.id}::uuid`));

    const again = await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId });
    expect(again.ok).toBe(false);
  });

  runDb('the same job id re-claims inside the claim window and is refused after it, while the request is unexpired', async () => {
    async function claimedSince(hoursAgo: number) {
      const orgId = randomUUID();
      const jobId = `tenant-erasure-${orgId}`;
      const request = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });
      expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId })).ok).toBe(true);
      // Only the claim time moves; the request itself stays well inside its expiry.
      await withSystemDbAccessContext(() => db.execute(sql`
        UPDATE org_job_requests
           SET created_at = now() - make_interval(hours => ${hoursAgo + 1}),
               expires_at = now() + interval '12 hours',
               claimed_at = now() - make_interval(hours => ${hoursAgo})
         WHERE id = ${request.id}::uuid`));
      return claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId });
    }

    expect((await claimedSince(1)).ok).toBe(true);
    expect((await claimedSince(5)).ok).toBe(true);
    expect((await claimedSince(7)).ok).toBe(false);
  });

  runDb('the offboarding sweep clears the typed confirmation of a row that lapsed without closing, and keeps live ones', async () => {
    async function adminRow(adjust: (id: string) => ReturnType<typeof sql>, claim = false) {
      const orgId = randomUUID();
      const request = await createOrgJobRequest({
        kind: 'tenant_erasure',
        subjectOrgId: orgId,
        requestedBy: randomUUID(),
        basis: 'platform_admin',
        confirmation: 'admin@example.test',
      });
      if (claim) {
        expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: `job-${orgId}` })).ok).toBe(true);
      }
      await withSystemDbAccessContext(() => db.execute(adjust(request.id)));
      return request.id;
    }
    const expiredUnclaimed = await adminRow((id) => sql`
      UPDATE org_job_requests SET created_at = now() - interval '2 days', expires_at = now() - interval '1 minute'
       WHERE id = ${id}::uuid`);
    const liveUnclaimed = await adminRow((id) => sql`SELECT ${id}::uuid`);
    const claimPastWindow = await adminRow((id) => sql`
      UPDATE org_job_requests SET created_at = now() - interval '8 hours', claimed_at = now() - interval '7 hours'
       WHERE id = ${id}::uuid`, true);
    const claimInWindow = await adminRow((id) => sql`SELECT ${id}::uuid`, true);

    await sweepOffboardingTenants();

    const rows = await withSystemDbAccessContext(() => db.execute(sql`
      SELECT id::text AS id, confirmation, closed_at IS NULL AS open
        FROM org_job_requests
       WHERE id IN (${expiredUnclaimed}::uuid, ${liveUnclaimed}::uuid, ${claimPastWindow}::uuid, ${claimInWindow}::uuid)`)) as unknown as Array<{ id: string; confirmation: string | null; open: boolean }>;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(expiredUnclaimed)).toEqual({ id: expiredUnclaimed, confirmation: null, open: true });
    expect(byId.get(claimPastWindow)).toEqual({ id: claimPastWindow, confirmation: null, open: true });
    expect(byId.get(liveUnclaimed)?.confirmation).toBe('admin@example.test');
    expect(byId.get(claimInWindow)?.confirmation).toBe('admin@example.test');
  });

  runDb('a job naming no row cannot claim', async () => {
    const result = await claimOrgJobRequest({
      requestId: randomUUID(),
      kind: 'tenant_erasure',
      subjectOrgId: randomUUID(),
      jobId: 'job-none',
    });
    expect(result).toEqual({ ok: false, reason: 'not_claimable' });
  });

  runDb('an expired row cannot be claimed', async () => {
    const orgId = randomUUID();
    const request = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE org_job_requests
         SET created_at = now() - interval '2 days', expires_at = now() - interval '1 minute'
       WHERE id = ${request.id}::uuid`));

    const result = await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-x' });
    expect(result.ok).toBe(false);
  });

  runDb('a row for another organization, kind, pair or partner cannot be claimed', async () => {
    const orgId = randomUUID();
    const erasure = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });

    expect((await claimOrgJobRequest({ requestId: erasure.id, kind: 'tenant_erasure', subjectOrgId: randomUUID(), jobId: 'j' })).ok).toBe(false);
    expect((await claimOrgJobRequest({ requestId: erasure.id, kind: 'org_merge', subjectOrgId: orgId, jobId: 'j' })).ok).toBe(false);

    const loser = randomUUID();
    const survivor = randomUUID();
    const partner = randomUUID();
    const merge = await createOrgJobRequest({
      kind: 'org_merge',
      subjectOrgId: loser,
      survivorOrgId: survivor,
      subjectPartnerId: partner,
      requestedBy: randomUUID(),
      basis: 'org_merge',
      confirmation: 'Loser Org',
    });
    const base = { requestId: merge.id, kind: 'org_merge' as const, subjectOrgId: loser, jobId: 'm' };
    expect((await claimOrgJobRequest({ ...base, survivorOrgId: randomUUID(), subjectPartnerId: partner })).ok).toBe(false);
    expect((await claimOrgJobRequest({ ...base, survivorOrgId: survivor, subjectPartnerId: randomUUID() })).ok).toBe(false);
    const good = await claimOrgJobRequest({ ...base, survivorOrgId: survivor, subjectPartnerId: partner });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.request.survivorOrgId).toBe(survivor);
  });

  runDb('a completed request cannot be claimed again, not even by its own job', async () => {
    const orgId = randomUUID();
    const request = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });
    expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-c' })).ok).toBe(true);
    await closeOrgJobRequest(request.id, 'job-c', 'completed');
    expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-c' })).ok).toBe(false);
  });

  runDb('a refused or failed request is closed with its outcome, cannot be claimed again, and keeps no confirmation text', async () => {
    for (const outcome of ['refused', 'failed'] as const) {
      const orgId = randomUUID();
      const jobId = `tenant-erasure-${orgId}`;
      const request = await createOrgJobRequest({
        kind: 'tenant_erasure',
        subjectOrgId: orgId,
        requestedBy: randomUUID(),
        basis: 'platform_admin',
        confirmation: 'admin@example.test',
      });
      expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId })).ok).toBe(true);
      await closeOrgJobRequest(request.id, jobId, outcome, 'legal_hold');

      expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId })).ok).toBe(false);
      const rows = await withSystemDbAccessContext(() => db.execute(sql`
        SELECT outcome, outcome_reason, closed_at IS NOT NULL AS closed, confirmation
          FROM org_job_requests WHERE id = ${request.id}::uuid`));
      expect(Array.from(rows as unknown as unknown[])[0]).toEqual({
        outcome,
        outcome_reason: 'legal_hold',
        closed: true,
        confirmation: null,
      });
    }
  });

  runDb('only the job holding the claim can close a request', async () => {
    const orgId = randomUUID();
    const request = await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });
    expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-own' })).ok).toBe(true);
    await closeOrgJobRequest(request.id, 'job-other', 'refused', 'status_guard');
    expect((await claimOrgJobRequest({ requestId: request.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-own' })).ok).toBe(true);
  });

  runDb('a merge request must name a requester, a survivor and a partner', async () => {
    await expect(createOrgJobRequest({ kind: 'org_merge', subjectOrgId: randomUUID(), basis: 'org_merge' }))
      .rejects.toThrow();
  });

  runDb('the system sweeper re-uses one unclaimed request per organization and basis', async () => {
    const orgId = randomUUID();
    const a = await ensureSystemErasureRequest(orgId, 'archive_purge');
    const b = await ensureSystemErasureRequest(orgId, 'archive_purge');
    expect(b.id).toBe(a.id);

    await claimOrgJobRequest({ requestId: a.id, kind: 'tenant_erasure', subjectOrgId: orgId, jobId: 'job-s' });
    const c = await ensureSystemErasureRequest(orgId, 'archive_purge');
    expect(c.id).not.toBe(a.id);
  });

  runDb('a session without system scope can neither read nor write request rows', async () => {
    const orgId = randomUUID();
    await createOrgJobRequest({ kind: 'tenant_erasure', subjectOrgId: orgId, basis: 'archive_purge' });

    const app = getAppDb();
    const visible = await app.execute(sql`SELECT id FROM org_job_requests WHERE subject_org_id = ${orgId}::uuid`);
    expect(Array.from(visible as unknown as unknown[])).toHaveLength(0);

    const err = await app.execute(sql`
      INSERT INTO org_job_requests (kind, subject_org_id, basis, expires_at)
      VALUES ('tenant_erasure', ${orgId}::uuid, 'archive_purge', now() + interval '1 hour')`)
      .then(() => null, (e: unknown) => e as { cause?: { code?: string } });
    expect(err?.cause?.code).toBe('42501');
  });
});
