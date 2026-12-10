/**
 * A partner cut to an org's audit retention waits out a grace period before
 * the prune worker applies it. Only a real Postgres can show the rows survive:
 * the worker computes its cutoff in SQL from the stored policy.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { auditLogs } from '../../db/schema';
import { getTestDb } from './setup';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { pruneExpiredAuditLogs } from '../../jobs/auditRetention';
import { orgRoutes } from '../../routes/orgs';
import { auditLogRoutes } from '../../routes/auditLogs';
import { createAccessToken } from '../../services/jwt';
import {
  AUDIT_RETENTION_REDUCTION_GRACE_DAYS,
  upsertOrgAuditRetentionPolicy,
} from '../../services/auditRetentionPolicyService';
import { notifyAuditRetentionReduction } from '../../services/auditRetentionNotice';

vi.mock('../../services/auditRetentionNotice', () => ({
  notifyAuditRetentionReduction: vi.fn(async () => undefined),
}));
const notice = vi.mocked(notifyAuditRetentionReduction);

const graceMs = AUDIT_RETENTION_REDUCTION_GRACE_DAYS * 24 * 60 * 60 * 1000;
const expectEffectiveInAboutGrace = (effectiveAt: Date | null) => {
  const effectiveIn = new Date(effectiveAt!).getTime() - Date.now();
  expect(effectiveIn).toBeGreaterThan(graceMs - 60_000);
  expect(effectiveIn).toBeLessThanOrEqual(graceMs + 60_000);
};

type PolicyRow = {
  retention_days: number;
  pending_retention_days: number | null;
  pending_effective_at: Date | null;
};

describe('audit retention reduction grace period', () => {
  let orgId: string;

  beforeEach(async () => {
    notice.mockClear();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    orgId = org.id;
    await getTestDb().execute(sql`
      INSERT INTO audit_retention_policies (org_id, retention_days)
      VALUES (${orgId}, 365)
      ON CONFLICT (org_id) DO UPDATE SET retention_days = EXCLUDED.retention_days
    `);
    await getTestDb().execute(sql`
      INSERT INTO audit_logs (org_id, actor_type, actor_id, action, resource_type, result, timestamp)
      VALUES (${orgId}, 'system', gen_random_uuid(), 'three.days.old', 'test', 'success', now() - interval '3 days')
    `);
  });

  const auditRowCount = async () => {
    const rows = (await getTestDb().execute(
      sql`SELECT count(*)::int AS n FROM audit_logs WHERE org_id = ${orgId}`,
    )) as unknown as Array<{ n: number }>;
    return rows[0]?.n;
  };

  const policyRow = async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT retention_days, pending_retention_days, pending_effective_at
      FROM audit_retention_policies WHERE org_id = ${orgId}
    `)) as unknown as PolicyRow[];
    return rows[0]!;
  };

  it('a one-day cut still keeps rows during the grace period', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 1, { delayReduction: true }),
    );

    const stats = await pruneExpiredAuditLogs();
    expect(stats.errors).toBe(0);
    expect(await auditRowCount()).toBe(1);

    const policy = await policyRow();
    expect(policy.retention_days).toBe(365);
    expect(policy.pending_retention_days).toBe(1);
    expectEffectiveInAboutGrace(policy.pending_effective_at);
  });

  it('applies the cut once the grace period has passed', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 1, { delayReduction: true }),
    );
    await getTestDb().execute(sql`
      UPDATE audit_retention_policies
      SET pending_effective_at = now() - interval '1 minute'
      WHERE org_id = ${orgId}
    `);

    const stats = await pruneExpiredAuditLogs();
    expect(stats.errors).toBe(0);
    expect(await auditRowCount()).toBe(0);

    const policy = await policyRow();
    expect(policy.retention_days).toBe(1);
    expect(policy.pending_retention_days).toBeNull();
    expect(policy.pending_effective_at).toBeNull();
  });

  it('a lengthening applies at once and cancels a pending cut', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 1, { delayReduction: true }),
    );
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 400, { delayReduction: true }),
    );

    const policy = await policyRow();
    expect(policy.retention_days).toBe(400);
    expect(policy.pending_retention_days).toBeNull();
    expect(policy.pending_effective_at).toBeNull();
  });

  it('re-saving the same pending cut keeps its original effective date', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 30, { delayReduction: true }),
    );
    await getTestDb().execute(sql`
      UPDATE audit_retention_policies
      SET pending_effective_at = now() + interval '2 days'
      WHERE org_id = ${orgId}
    `);
    const before = await policyRow();

    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 30, { delayReduction: true }),
    );

    const after = await policyRow();
    expect(after.pending_retention_days).toBe(30);
    expect(new Date(after.pending_effective_at!).getTime()).toBe(new Date(before.pending_effective_at!).getTime());
  });

  it('a cut without the delay (organization-scope caller) still applies at once', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 90, { enforceOrgFloor: true }),
    );

    const policy = await policyRow();
    expect(policy.retention_days).toBe(90);
    expect(policy.pending_retention_days).toBeNull();
  });

  it('a second, different cut restarts the clock and the first value is never applied', async () => {
    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 1, { delayReduction: true }),
    );
    // The first cut is already due when the second one is saved.
    await getTestDb().execute(sql`
      UPDATE audit_retention_policies
      SET pending_effective_at = now() - interval '1 minute'
      WHERE org_id = ${orgId}
    `);

    await withSystemDbAccessContext(() =>
      upsertOrgAuditRetentionPolicy(orgId, 60, { delayReduction: true }),
    );

    const saved = await policyRow();
    expect(saved.retention_days).toBe(365);
    expect(saved.pending_retention_days).toBe(60);
    expectEffectiveInAboutGrace(saved.pending_effective_at);

    const stats = await pruneExpiredAuditLogs();
    expect(stats.errors).toBe(0);
    expect(await auditRowCount()).toBe(1);
    const afterPrune = await policyRow();
    expect(afterPrune.retention_days).toBe(365);
    expect(afterPrune.pending_retention_days).toBe(60);
  });

  describe('an organization with no policy row yet', () => {
    beforeEach(async () => {
      await getTestDb().execute(sql`DELETE FROM audit_retention_policies WHERE org_id = ${orgId}`);
      notice.mockClear();
    });

    it('a first save of the longest window stores it directly, with nothing pending and no notice', async () => {
      await withSystemDbAccessContext(() =>
        upsertOrgAuditRetentionPolicy(orgId, 3650, { delayReduction: true }),
      );

      const policy = await policyRow();
      expect(policy.retention_days).toBe(3650);
      expect(policy.pending_retention_days).toBeNull();
      expect(policy.pending_effective_at).toBeNull();

      await new Promise((resolve) => setImmediate(resolve));
      const stats = await pruneExpiredAuditLogs();
      expect(stats.errors).toBe(0);
      expect(notice).not.toHaveBeenCalled();
    });

    it('a first shorter save keeps the longest window meanwhile and the requested one pending', async () => {
      await withSystemDbAccessContext(() =>
        upsertOrgAuditRetentionPolicy(orgId, 30, { delayReduction: true }),
      );

      const policy = await policyRow();
      expect(policy.retention_days).toBe(3650);
      expect(policy.pending_retention_days).toBe(30);
      expectEffectiveInAboutGrace(policy.pending_effective_at);

      await new Promise((resolve) => setImmediate(resolve));
      expect(notice).toHaveBeenCalledTimes(1);
      expect(notice).toHaveBeenCalledWith(expect.objectContaining({
        stage: 'scheduled', orgId, previousRetentionDays: 3650, retentionDays: 30,
      }));
    });
  });
});

describe('a partner shortening is recorded at partner level', () => {
  const app = new Hono().route('/orgs', orgRoutes).route('/audit-logs', auditLogRoutes);
  const ACTION = 'organization.audit_retention.update';

  async function partnerClient(partnerId: string) {
    const user = await createUser({ partnerId, orgId: null, email: `retention-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'partner', partnerId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, partnerId, role.id, 'all');
    const token = await createAccessToken({
      sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId,
      scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    return (method: string, path: string, body?: unknown) => app.request(path, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  const partnerLevelRows = (orgId: string) => getTestDb().select().from(auditLogs).where(and(
    eq(auditLogs.action, ACTION), isNull(auditLogs.orgId), eq(auditLogs.resourceId, orgId),
  ));

  it('lands with the partner, is readable by that partner only, and outlives the shorter window', async () => {
    const partner = await createPartner();
    const otherPartner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    await getTestDb().execute(sql`
      INSERT INTO audit_logs (org_id, actor_type, actor_id, action, resource_type, result, timestamp)
      VALUES (${org.id}, 'system', gen_random_uuid(), 'three.days.old', 'test', 'success', now() - interval '3 days')
    `);
    // An older partner-level record of the same org, to show the org's window never reaches it.
    const seeded = (await getTestDb().execute(sql`
      INSERT INTO audit_logs (org_id, partner_id, actor_type, actor_id, action, resource_type, resource_id, result, timestamp)
      VALUES (NULL, ${partner.id}, 'user', gen_random_uuid(), ${ACTION}, 'organization', ${org.id}, 'success', now() - interval '3 days')
      RETURNING id
    `)) as unknown as Array<{ id: string }>;
    const asPartner = await partnerClient(partner.id);
    const asOtherPartner = await partnerClient(otherPartner.id);

    const res = await asPartner('PUT', `/orgs/organizations/${org.id}/audit-retention`, { retentionDays: 1 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { pendingRetentionDays: number } }).data.pendingRetentionDays).toBe(1);

    let written: (typeof auditLogs.$inferSelect) | undefined;
    for (let i = 0; i < 100 && !written; i++) {
      written = (await partnerLevelRows(org.id)).find((row) => row.id !== seeded[0]!.id);
      if (!written) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(written, 'the partner-level record never landed').toBeDefined();
    expect(written!.partnerId).toBe(partner.id);
    expect((written!.details as { retentionDays?: number }).retentionDays).toBe(1);

    expect((await asPartner('GET', `/audit-logs/logs/${written!.id}`)).status).toBe(200);
    expect((await asOtherPartner('GET', `/audit-logs/logs/${written!.id}`)).status).toBe(404);

    // Let the grace period pass and prune on the one-day window.
    await getTestDb().execute(sql`
      UPDATE audit_retention_policies SET pending_effective_at = now() - interval '1 minute'
      WHERE org_id = ${org.id}
    `);
    const stats = await pruneExpiredAuditLogs();
    expect(stats.errors).toBe(0);

    const orgOld = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM audit_logs WHERE org_id = ${org.id} AND action = 'three.days.old'
    `)) as unknown as Array<{ n: number }>;
    expect(orgOld[0]?.n).toBe(0);
    const partnerLevel = await partnerLevelRows(org.id);
    expect(partnerLevel.map((row) => row.id).sort()).toEqual([seeded[0]!.id, written!.id].sort());
  });
});
