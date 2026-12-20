import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { createOrganization, createPartner } from './db-utils';

/**
 * software_removal_runs / software_removal_run_targets (#8959 W3a): shape-1
 * tenancy as breeze_app, and the composite (run_id, org_id) FK that pins a
 * target to its run's organization.
 */

const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: unknown };
  return e.code ?? (e.cause ? pgCode(e.cause) : undefined);
};

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

async function seedTwoOrgs() {
  return withSystemDbAccessContext(async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    return { orgAId: orgA.id, orgBId: orgB.id };
  });
}

async function insertRun(orgId: string): Promise<string> {
  const rows = await db.execute(sql`
    INSERT INTO software_removal_runs (org_id, software_name, vendor, status)
    VALUES (${orgId}::uuid, 'Example App', 'Example Vendor', 'running')
    RETURNING id`);
  return String((rows as unknown as Array<{ id: string }>)[0]!.id);
}

describe('software removal run tables: tenancy', () => {
  it('a cross-org read returns no rows', async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runId = await withSystemDbAccessContext(async () => {
      const id = await insertRun(orgAId);
      await db.execute(sql`
        INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status, skip_reason)
        VALUES (${id}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'skipped', 'protected')`);
      return id;
    });

    const runsB = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`SELECT id FROM software_removal_runs WHERE id = ${runId}::uuid`));
    const targetsB = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`SELECT run_id FROM software_removal_run_targets WHERE run_id = ${runId}::uuid`));
    expect(runsB).toHaveLength(0);
    expect(targetsB).toHaveLength(0);

    const runsA = await withDbAccessContext(orgContext(orgAId), () =>
      db.execute(sql`SELECT id FROM software_removal_runs WHERE id = ${runId}::uuid`));
    const targetsA = await withDbAccessContext(orgContext(orgAId), () =>
      db.execute(sql`SELECT run_id FROM software_removal_run_targets WHERE run_id = ${runId}::uuid`));
    expect(runsA).toHaveLength(1);
    expect(targetsA).toHaveLength(1);
  });

  it("a forged insert into another org's run fails with 42501", async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runError = await withDbAccessContext(orgContext(orgBId), () => insertRun(orgAId))
      .catch((e: unknown) => e);
    expect(pgCode(runError)).toBe('42501');

    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    const targetError = await withDbAccessContext(orgContext(orgBId), () =>
      db.execute(sql`
        INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status)
        VALUES (${runId}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'queued')`))
      .catch((e: unknown) => e);
    expect(pgCode(targetError)).toBe('42501');
  });

  it("a target whose org_id differs from its run's fails with 23503", async () => {
    const { orgAId, orgBId } = await seedTwoOrgs();
    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    // The catch sits outside the context: a failed statement is rethrown when
    // the transaction that ran it ends.
    const error = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status)
      VALUES (${runId}::uuid, ${orgBId}::uuid, gen_random_uuid(), 'queued')`))
      .catch((e: unknown) => e);
    expect(pgCode(error)).toBe('23503');
  });

  it('rejects an unknown status and an unknown skip reason (23514)', async () => {
    const { orgAId } = await seedTwoOrgs();
    const badRun = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_runs (org_id, software_name, status)
      VALUES (${orgAId}::uuid, 'Example App', 'queued')`)).catch((e: unknown) => e);
    expect(pgCode(badRun)).toBe('23514');

    const runId = await withSystemDbAccessContext(() => insertRun(orgAId));
    const badTarget = await withSystemDbAccessContext(() => db.execute(sql`
      INSERT INTO software_removal_run_targets (run_id, org_id, target_device_uuid, status, skip_reason)
      VALUES (${runId}::uuid, ${orgAId}::uuid, gen_random_uuid(), 'skipped', 'because')`))
      .catch((e: unknown) => e);
    expect(pgCode(badTarget)).toBe('23514');
  });
});
