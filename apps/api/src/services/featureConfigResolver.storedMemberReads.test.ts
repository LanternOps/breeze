import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Features that restrict or protect read a group's STORED members, unjudged
 * (#13824, contract C5), and they read them through the shared member reader
 * (`executionGroupMembers.ts`), not with their own `device_group_memberships`
 * query: the patch winner batch, an assignment's device fan-out, and the
 * vulnerability-correlation sweep.
 */

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
}));

vi.mock('./executionGroupMembers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./executionGroupMembers')>()),
  storedGroupIdsForDevices: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, []]))),
  storedDeviceIdsForGroups: vi.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, []]))),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, configPolicyEffectiveFeatureLinks, devices } from '../db/schema';
import { storedDeviceIdsForGroups, storedGroupIdsForDevices } from './executionGroupMembers';
import {
  resolveAllVulnerabilityEnabledDevices,
  resolveAssignmentDeviceIdsForProtection,
  resolvePatchPolicyWinnersForDevices,
} from './featureConfigResolver';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const SITE_1 = '33333333-3333-4333-8333-333333333331';
const DEVICE_1 = 'd1111111-1111-4111-8111-111111111111';
const DEVICE_2 = 'd2222222-2222-4222-8222-222222222222';
const GROUP_1 = 'a1111111-1111-4111-8111-111111111111';
const POLICY = 'c1111111-1111-4111-8111-111111111111';

const dialect = new PgDialect();
type Rows = (table: unknown, columns: Record<string, unknown>, params: unknown[]) => unknown[];
let rowsFor: Rows;

beforeEach(() => {
  vi.clearAllMocks();
  rowsFor = () => [];
  vi.mocked(db.select).mockImplementation(((columns: Record<string, unknown> = {}) => {
    let table: unknown;
    let params: unknown[] = [];
    const chain: any = {};
    const result = () => Promise.resolve(rowsFor(table, columns, params));
    chain.from = vi.fn((t: unknown) => { table = t; return chain; });
    for (const method of ['innerJoin', 'leftJoin', 'orderBy', 'groupBy', '$dynamic']) chain[method] = vi.fn(() => chain);
    chain.where = vi.fn((condition: SQL) => {
      params = condition ? dialect.sqlToQuery(condition).params : [];
      return chain;
    });
    chain.limit = vi.fn(() => result());
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      result().then(onFulfilled, onRejected);
    return chain;
  }) as any);
});

describe('resolvePatchPolicyWinnersForDevices', () => {
  it('reads the chunk\'s stored groups through the shared reader and lets a group assignment win for its members only', async () => {
    vi.mocked(storedGroupIdsForDevices).mockResolvedValue(new Map([[DEVICE_1, [GROUP_1]], [DEVICE_2, []]]));
    rowsFor = (table, columns) => {
      if (table === devices) {
        return [DEVICE_1, DEVICE_2].map((id) => ({
          id, orgId: ORG_A, siteId: SITE_1, deviceRole: 'workstation', osType: 'windows',
          orgPartnerId: PARTNER, orgType: 'customer',
        }));
      }
      if (table === configPolicyAssignments && 'patchSettingsId' in columns) {
        return [{
          assignmentId: 'as-1', level: 'device_group', targetId: GROUP_1, priority: 0,
          roleFilter: null, osFilter: null, assignmentCreatedAt: new Date('2026-01-01T00:00:00Z'),
          policyId: POLICY, policyName: 'Patch', policyOrgId: ORG_A, policyPartnerId: null, parentPolicyId: null,
          linkId: 'link-1', featurePolicyId: 'fp-1', inlineSettings: null,
          patchSettingsId: 'ps-1', exclusiveWindowsUpdate: false,
        }];
      }
      return [];
    };

    const winners = await resolvePatchPolicyWinnersForDevices([DEVICE_1, DEVICE_2]);

    expect(storedGroupIdsForDevices).toHaveBeenCalledWith([DEVICE_1, DEVICE_2]);
    expect(winners.get(DEVICE_1)).toEqual({ configPolicyId: POLICY, featurePolicyId: 'fp-1', assignmentLevel: 'device_group' });
    expect(winners.get(DEVICE_2)).toBeNull();
  });
});

describe('resolveAssignmentDeviceIdsForProtection', () => {
  it('expands a device_group assignment to the group\'s stored members from the shared reader', async () => {
    vi.mocked(storedDeviceIdsForGroups).mockResolvedValue(new Map([[GROUP_1, [DEVICE_1, DEVICE_2]]]));

    expect(await resolveAssignmentDeviceIdsForProtection('device_group', GROUP_1)).toEqual([DEVICE_1, DEVICE_2]);
    expect(storedDeviceIdsForGroups).toHaveBeenCalledWith([GROUP_1]);
  });

  it('an empty group expands to no devices', async () => {
    vi.mocked(storedDeviceIdsForGroups).mockResolvedValue(new Map([[GROUP_1, []]]));
    expect(await resolveAssignmentDeviceIdsForProtection('device_group', GROUP_1)).toEqual([]);
    expect(storedDeviceIdsForGroups).toHaveBeenCalledWith([GROUP_1]);
  });
});

describe('resolveAllVulnerabilityEnabledDevices', () => {
  it('takes a device_group assignment\'s candidates from the shared reader', async () => {
    vi.mocked(storedDeviceIdsForGroups).mockResolvedValue(new Map([[GROUP_1, [DEVICE_1, DEVICE_2]]]));
    rowsFor = (table, columns, params) => {
      if (table === configPolicyEffectiveFeatureLinks) return [{ configPolicyId: POLICY }];
      if (table === configPolicyAssignments && 'inlineSettings' in columns) {
        return [{
          assignmentId: 'as-1', level: 'device_group', targetId: GROUP_1, priority: 0,
          roleFilter: null, osFilter: null, assignmentCreatedAt: new Date('2026-01-01T00:00:00Z'),
          policyId: POLICY, policyName: 'Vulnerability', policyOrgId: ORG_A, policyPartnerId: null, parentPolicyId: null,
          linkId: 'link-1', featureType: 'vulnerability', featurePolicyId: null, inlineSettings: { enabled: true },
          sourcePolicyId: null, linkUpdatedAt: new Date('2026-01-01T00:00:00Z'),
        }];
      }
      if (table === configPolicyAssignments) return [{ level: 'device_group', targetId: GROUP_1 }];
      if (table === devices && 'deviceRole' in columns) {
        return [DEVICE_1, DEVICE_2].map((deviceId) => ({
          deviceId, orgId: ORG_A, siteId: SITE_1, deviceRole: 'workstation', osType: 'windows',
          orgPartnerId: PARTNER, orgType: 'customer', groupIds: [GROUP_1], admittedGroupIds: [],
        }));
      }
      if (table === devices) {
        return params.flat().filter((id) => id === DEVICE_1 || id === DEVICE_2).map((id) => ({ id, orgId: ORG_A }));
      }
      return [];
    };

    const byOrg = await resolveAllVulnerabilityEnabledDevices();

    expect(storedDeviceIdsForGroups).toHaveBeenCalledWith([GROUP_1]);
    expect(byOrg).toEqual(new Map([[ORG_A, [DEVICE_1, DEVICE_2]]]));
  });
});
