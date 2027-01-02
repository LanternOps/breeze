/**
 * #13827 (feature #13824, A1a): runs of a partner-owned configuration policy
 * (`configuration_policies.org_id IS NULL`) are readable by that partner's
 * operators through the SELECT-only policy
 * `automation_runs_partner_policy_select`. The policy grants SELECT only: the
 * per-command write policies on `automation_runs` are unchanged, so a partner
 * reader cannot update or delete these rows.
 *
 * Runs against a real database as `breeze_app` (forced RLS); case (0) proves
 * the connection does not bypass RLS before any visibility assertion counts.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import './setup';
import { getTestDb } from './setup';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { partners, organizations } from '../../db/schema';
import { configurationPolicies } from '../../db/schema/configurationPolicies';
import { automationRuns } from '../../db/schema/automations';

let partnerId: string;
let otherPartnerId: string;
let orgId: string;
let otherOrgId: string;
let partnerPolicyRunId: string;

function partnerContext(id: string, orgIds: string[]): DbAccessContext {
  return {
    scope: 'partner',
    orgId: null,
    accessibleOrgIds: orgIds,
    accessiblePartnerIds: [id],
    userId: null,
    currentPartnerId: id,
  };
}

function orgContext(id: string, partner: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId: id,
    accessibleOrgIds: [id],
    accessiblePartnerIds: null,
    userId: null,
    currentPartnerId: partner,
  };
}

async function visibleRunIds(context: DbAccessContext): Promise<string[]> {
  const rows = await withDbAccessContext(context, () =>
    db.select({ id: automationRuns.id }).from(automationRuns).where(eq(automationRuns.id, partnerPolicyRunId)),
  );
  return rows.map((row) => row.id);
}

beforeEach(async () => {
  const tdb = getTestDb();
  const sfx = `${Date.now()}-${Math.floor(performance.now())}`;

  // automation_runs has no FK to configuration_policies, so the organizations
  // TRUNCATE CASCADE in setup.ts does not clear it.
  await tdb.delete(automationRuns);

  const [p] = await tdb
    .insert(partners)
    .values({ name: 'Run Partner', slug: `run-partner-${sfx}`, type: 'msp', plan: 'pro', status: 'active' })
    .returning({ id: partners.id });
  partnerId = p!.id;
  const [op] = await tdb
    .insert(partners)
    .values({ name: 'Other Run Partner', slug: `run-partner-other-${sfx}`, type: 'msp', plan: 'pro', status: 'active' })
    .returning({ id: partners.id });
  otherPartnerId = op!.id;

  const [o] = await tdb
    .insert(organizations)
    .values({ currencyCode: 'USD', partnerId, name: 'Run Org', slug: `run-org-${sfx}` })
    .returning({ id: organizations.id });
  orgId = o!.id;
  const [oo] = await tdb
    .insert(organizations)
    .values({ currencyCode: 'USD', partnerId: otherPartnerId, name: 'Other Run Org', slug: `run-org-other-${sfx}` })
    .returning({ id: organizations.id });
  otherOrgId = oo!.id;

  const [policy] = await tdb
    .insert(configurationPolicies)
    .values({ orgId: null, partnerId, name: 'Partner-wide automation policy' })
    .returning({ id: configurationPolicies.id });

  const [run] = await tdb
    .insert(automationRuns)
    .values({
      automationId: null,
      configPolicyId: policy!.id,
      configItemName: 'Nightly cleanup',
      triggeredBy: 'schedule:2027-02-17T06:15',
      status: 'skipped',
      skipReason: 'no_target_devices',
      completedAt: new Date(),
    })
    .returning({ id: automationRuns.id });
  partnerPolicyRunId = run!.id;
});

describe('automation_runs_partner_policy_select', () => {
  it('(0) app context runs as breeze_app with RLS enforced', async () => {
    const rows = await withDbAccessContext(partnerContext(partnerId, [orgId]), () =>
      db.execute(sql`SELECT current_user AS who, rolbypassrls FROM pg_roles WHERE rolname = current_user`),
    );
    const row = (rows as unknown as Array<{ who: string; rolbypassrls: boolean }>)[0];
    expect(row?.who).toBe('breeze_app');
    expect(row?.rolbypassrls).toBe(false);
  });

  it('a partner user reads runs of a partner-owned policy', async () => {
    expect(await visibleRunIds(partnerContext(partnerId, [orgId]))).toEqual([partnerPolicyRunId]);
  });

  it('an org user of that partner does not', async () => {
    expect(await visibleRunIds(orgContext(orgId, partnerId))).toEqual([]);
  });

  it('a user of another partner does not (0 rows)', async () => {
    expect(await visibleRunIds(partnerContext(otherPartnerId, [otherOrgId]))).toEqual([]);
  });

  it('the SELECT policy grants no UPDATE or DELETE', async () => {
    const context = partnerContext(partnerId, [orgId]);
    const updated = await withDbAccessContext(context, () =>
      db.update(automationRuns)
        .set({ status: 'failed', skipReason: null })
        .where(eq(automationRuns.id, partnerPolicyRunId))
        .returning({ id: automationRuns.id }),
    );
    expect(updated).toEqual([]);
    const deleted = await withDbAccessContext(context, () =>
      db.delete(automationRuns)
        .where(eq(automationRuns.id, partnerPolicyRunId))
        .returning({ id: automationRuns.id }),
    );
    expect(deleted).toEqual([]);

    const [stored] = await getTestDb()
      .select({ status: automationRuns.status, skipReason: automationRuns.skipReason })
      .from(automationRuns)
      .where(eq(automationRuns.id, partnerPolicyRunId));
    expect(stored).toEqual({ status: 'skipped', skipReason: 'no_target_devices' });
  });
});
