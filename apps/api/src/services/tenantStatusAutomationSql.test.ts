/**
 * Compiled-SQL contract for the fleet-wide-sweep org-status predicate
 * (org-lifecycle Wave 4, final review fix C-A.2).
 *
 * Compiled, not shape-asserted: a sweep unit test that seeds rows straight past
 * the WHERE clause cannot tell a present predicate from an absent one, and an
 * `and()` that quietly received `undefined` selects the whole table.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => null) }));

import { db } from '../db';
import { invoices, contracts, snmpDevices, orgStatusEnum, partnerStatusEnum } from '../db/schema';
import * as tenantStatus from './tenantStatus';
import {
  AUTOMATION_ELIGIBLE_ORG_STATUSES,
  buildAutomationEligibleOrgPredicate,
} from './tenantStatus';

const dialect = new PgDialect();

describe('buildAutomationEligibleOrgPredicate (compiled SQL)', () => {
  it('excludes EXACTLY the three lifecycle-frozen statuses', () => {
    // The complement is the contract: adding a status to the enum must be a
    // deliberate decision, and archived/purging/merging must never be in.
    expect([...AUTOMATION_ELIGIBLE_ORG_STATUSES].sort()).toEqual(
      ['active', 'churned', 'offboarding', 'suspended', 'trial'],
    );
    expect(AUTOMATION_ELIGIBLE_ORG_STATUSES).not.toContain('archived');
    expect(AUTOMATION_ELIGIBLE_ORG_STATUSES).not.toContain('purging');
    expect(AUTOMATION_ELIGIBLE_ORG_STATUSES).not.toContain('merging');
  });

  it('compiles to an EXISTS correlated on the caller org column, with bound statuses', () => {
    const query = dialect.sqlToQuery(buildAutomationEligibleOrgPredicate(invoices.orgId));

    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain('"organizations" AS automation_eligible_org');
    expect(query.sql).toContain('automation_eligible_org.id = "invoices"."org_id"');
    expect(query.sql).toContain('automation_eligible_org.status::text IN');
    // Statuses are BOUND parameters, never interpolated text.
    expect(query.params).toEqual([...AUTOMATION_ELIGIBLE_ORG_STATUSES]);
    expect(query.sql).not.toContain("'archived'");
  });

  it('correlates on whichever org column it is handed (contracts, not just invoices)', () => {
    const query = dialect.sqlToQuery(buildAutomationEligibleOrgPredicate(contracts.orgId));
    expect(query.sql).toContain('automation_eligible_org.id = "contracts"."org_id"');
  });
});

describe('buildAgentTenantActivePredicate (compiled SQL)', () => {
  // The scheduled discovery, SNMP and monitor workers use it: only a tenant
  // getAgentTenantState answers 'active' for gets new scheduled work. A
  // draining (offboarding) tenant's agents may not open a socket, and an
  // offboarding tenant gets no new scheduled scans.
  const build = (tenantStatus as Record<string, unknown>).buildAgentTenantActivePredicate as
    ((column: unknown) => Parameters<PgDialect['sqlToQuery']>[0]) | undefined;
  const orgStatuses = (tenantStatus as Record<string, unknown>).AGENT_ACTIVE_ORG_STATUSES as
    readonly string[] | undefined;
  const partnerStatuses = (tenantStatus as Record<string, unknown>).AGENT_ACTIVE_PARTNER_STATUSES as
    readonly string[] | undefined;

  it('is exported for the schedulers', () => {
    expect(typeof build).toBe('function');
  });

  it('requires an active org under an active partner, correlated on the caller org column', () => {
    const query = dialect.sqlToQuery(build!(snmpDevices.orgId));
    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain('agent_active_org.id = "snmp_devices"."org_id"');
    expect(query.sql).toContain('agent_active_org.deleted_at IS NULL');
    expect(query.sql).toContain('agent_active_partner.deleted_at IS NULL');
    expect(query.sql).toContain('agent_active_org.status::text IN');
    expect(query.sql).toContain('agent_active_partner.status::text IN');
    expect(query.params).toEqual(['active', 'trial', 'active']);
  });

  // The SQL rule and getAgentTenantState's 'active' answer are two copies of
  // one rule: run every org x partner status through both.
  function queueJoinedSelect(row: Record<string, unknown>) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue([row]) })),
        })),
      })),
    } as never);
  }

  const cases = orgStatusEnum.enumValues.flatMap((orgStatus) =>
    partnerStatusEnum.enumValues.map((partnerStatus) => [orgStatus, partnerStatus] as const),
  );

  it.each(cases)('org %s under partner %s: scheduled iff getAgentTenantState is active', async (orgStatus, partnerStatus) => {
    queueJoinedSelect({ orgStatus, partnerStatus, partnerDeletedAt: null });
    const jsActive = (await tenantStatus.getAgentTenantState('org-1')) === 'active';
    const sqlAdmits = (orgStatuses ?? []).includes(orgStatus) && (partnerStatuses ?? []).includes(partnerStatus);
    expect(sqlAdmits).toBe(jsActive);
  });
});
