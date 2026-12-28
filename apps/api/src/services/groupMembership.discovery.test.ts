/**
 * Per-device discovery (#13184 C6): `evaluateDeviceGroupMemberships` selects
 * the groups to evaluate in SQL, from the stored field list, instead of
 * loading every dynamic group of the org and walking each rule.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), matches: vi.fn(), extract: vi.fn(), afterCommit: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: mocks.select, insert: vi.fn(), delete: vi.fn(), update: vi.fn(), execute: vi.fn() },
  runAfterDbContextCommit: mocks.afterCommit,
}));
vi.mock('./filterEngine', () => ({ deviceMatchesFilter: mocks.matches, evaluateFilter: vi.fn(), extractFieldsFromFilter: mocks.extract }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn() }));
vi.mock('./deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('./deviceGroupOwnership')>(),
  acquirePartnerGroupRowLocks: vi.fn(), acquireGroupOrgMembershipLocks: vi.fn(),
}));

import { evaluateDeviceGroupMemberships } from './groupMembership';

const ORG = '00000000-0000-4000-8000-000000000001';
const PARTNER = '00000000-0000-4000-8000-000000000003';
const device = { id: '00000000-0000-4000-8000-000000000002', orgId: ORG, siteId: null, partnerId: PARTNER, orgType: 'customer' };

/** The device read, then the candidate query; returns the candidate query's WHERE. */
function discovery(deviceRow: unknown, candidates: unknown[]) {
  const deviceFrom = { where: () => ({ limit: () => Promise.resolve([deviceRow]) }), innerJoin: () => deviceFrom };
  mocks.select.mockReturnValueOnce({ from: () => deviceFrom });
  const where = vi.fn().mockReturnValue({ orderBy: () => Promise.resolve(candidates) });
  mocks.select.mockReturnValueOnce({ from: () => ({ where }) });
  return () => new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.matches.mockResolvedValue(false);
});

describe('per-device candidate selection in SQL (C6)', () => {
  it('all: every dynamic group with a rule, no field predicate', async () => {
    const query = discovery(device, []);
    await evaluateDeviceGroupMemberships(device.id, { all: true });
    expect(query().sql).not.toContain('&&');
    expect(query().sql).not.toContain('cardinality');
  });

  it('a site change: every dynamic group with a rule, no field predicate', async () => {
    const query = discovery(device, []);
    await evaluateDeviceGroupMemberships(device.id, { changedFields: ['siteId', 'hostname'] });
    expect(query().sql).not.toContain('&&');
  });

  it('other changes: groups whose stored field list overlaps them, or is empty', async () => {
    const query = discovery(device, []);
    await evaluateDeviceGroupMemberships(device.id, { changedFields: ['status'] });
    const { sql, params } = query();
    expect(sql).toMatch(/"device_groups"\."filter_fields_used" && \$\d+/);
    expect(sql).toMatch(/cardinality\(coalesce\("device_groups"\."filter_fields_used", '\{\}'::text\[\]\)\) = 0/);
    expect(params).toContain('{"status"}');
    expect(sql).toContain('"device_groups"."type" = ');
    expect(sql).toMatch(/"device_groups"\."filter_conditions" is not null/i);
  });

  it('no candidate: no rule is read and no filter query runs', async () => {
    discovery(device, []);
    const summary = await evaluateDeviceGroupMemberships(device.id, { changedFields: ['hostname'] });
    expect(summary).toEqual({ evaluatedGroups: 0, added: 0, removed: 0 });
    expect(mocks.extract).not.toHaveBeenCalled();
    expect(mocks.matches).not.toHaveBeenCalled();
  });

  it('no changed field: nothing is read', async () => {
    await evaluateDeviceGroupMemberships(device.id, { changedFields: [] });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  // Moved from events/deviceEvents.test.ts (getGroupsFilteringOnFields, removed).
  it('includes the partner-owned groups of the device\'s partner for an eligible org', async () => {
    const query = discovery(device, []);
    await evaluateDeviceGroupMemberships(device.id, { changedFields: ['hostname'] });
    const { sql, params } = query();
    expect(sql).toContain('"device_groups"."org_id" is null');
    expect(sql).toContain('"device_groups"."partner_id" =');
    expect(params).toContain(PARTNER);
  });

  it('does not include a partner branch for a Quick Support or holding org device', async () => {
    for (const orgType of ['quick_support', 'unassigned_pool']) {
      const query = discovery({ ...device, orgType }, []);
      await evaluateDeviceGroupMemberships(device.id, { changedFields: ['hostname'] });
      expect(query().sql).not.toContain('"device_groups"."partner_id"');
    }
  });
});
