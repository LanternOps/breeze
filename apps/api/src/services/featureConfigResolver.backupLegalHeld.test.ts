import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * resolveBackupLegalHeldDeviceIds (the snapshot list's per-page
 * configuration-policy legal-hold lookup) reads only the backup assignments
 * that could hold a device on the page: the hold is set in the stored backup
 * settings, and the assignment targets one of the page's devices, their
 * groups, their sites, their orgs or their partner. It does not load every
 * backup assignment in the org and the partner and filter them in memory.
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
  storedGroupIdsForDevices: vi.fn(),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, devices, organizations } from '../db/schema';
import { storedGroupIdsForDevices } from './executionGroupMembers';
import { resolveBackupLegalHeldDeviceIds } from './featureConfigResolver';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const SITE_1 = '33333333-3333-4333-8333-333333333331';
const SITE_2 = '33333333-3333-4333-8333-333333333332';
const DEVICE_1 = 'd1111111-1111-4111-8111-111111111111';
const DEVICE_2 = 'd2222222-2222-4222-8222-222222222222';
const DEVICE_3 = 'd3333333-3333-4333-8333-333333333333';
const GROUP_1 = 'a1111111-1111-4111-8111-111111111111';

const dialect = new PgDialect();
let candidateWhere: SQL | undefined;
let candidateRows: unknown[];

function tableRows(table: unknown): unknown[] {
  if (table === devices) {
    return [
      { id: DEVICE_1, orgId: ORG_A, siteId: SITE_1, deviceRole: 'server', osType: 'windows' },
      { id: DEVICE_2, orgId: ORG_A, siteId: SITE_2, deviceRole: 'workstation', osType: 'windows' },
      { id: DEVICE_3, orgId: ORG_A, siteId: SITE_2, deviceRole: 'workstation', osType: 'macos' },
    ];
  }
  if (table === organizations) return [{ id: ORG_A, partnerId: PARTNER, type: 'customer' }];
  if (table === configPolicyAssignments) return candidateRows;
  return [];
}

beforeEach(() => {
  candidateWhere = undefined;
  candidateRows = [];
  // The page's stored groups come from the shared member reader, unjudged.
  vi.mocked(storedGroupIdsForDevices).mockReset();
  vi.mocked(storedGroupIdsForDevices).mockResolvedValue(new Map([[DEVICE_1, []], [DEVICE_2, [GROUP_1]], [DEVICE_3, []]]));
  vi.mocked(db.select).mockImplementation((() => {
    let table: unknown;
    const chain: any = {};
    chain.from = vi.fn((t: unknown) => { table = t; return chain; });
    chain.innerJoin = vi.fn(() => chain);
    chain.where = vi.fn((condition: SQL) => {
      if (table === configPolicyAssignments) candidateWhere = condition;
      return chain;
    });
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(tableRows(table)).then(onFulfilled, onRejected);
    return chain;
  }) as any);
});

const held = { legalHold: true };
const candidate = (level: string, targetId: string, extra: Record<string, unknown> = {}) => ({
  retention: held, policyOrgId: ORG_A, policyPartnerId: null,
  assignmentLevel: level, assignmentTargetId: targetId, roleFilter: null, osFilter: null, ...extra,
});

describe('resolveBackupLegalHeldDeviceIds', () => {
  it('filters the assignment read to held settings and the page\'s targets in SQL', async () => {
    await resolveBackupLegalHeldDeviceIds([DEVICE_1, DEVICE_2, DEVICE_3]);
    expect(candidateWhere, 'the assignment read has no WHERE: every backup assignment is loaded').toBeDefined();
    const query = dialect.sqlToQuery(candidateWhere!);
    expect(query.sql).toMatch(/"retention" -> 'legalHold' = 'true'::jsonb/);
    expect(query.sql).toMatch(/"config_policy_assignments"\."target_id" in/);
    for (const id of [DEVICE_1, DEVICE_2, DEVICE_3, GROUP_1, SITE_1, SITE_2, ORG_A, PARTNER]) {
      expect(query.params).toContain(id);
    }
  });

  it('reads the page\'s stored groups through the shared member reader', async () => {
    candidateRows = [candidate('device_group', GROUP_1)];
    expect([...await resolveBackupLegalHeldDeviceIds([DEVICE_1, DEVICE_2, DEVICE_3])]).toEqual([DEVICE_2]);
    expect(storedGroupIdsForDevices).toHaveBeenCalledWith([DEVICE_1, DEVICE_2, DEVICE_3]);
  });

  it('still applies each assignment to the devices it reaches, with its role and OS filters', async () => {
    candidateRows = [
      candidate('device', DEVICE_1),
      candidate('device_group', GROUP_1),
      candidate('site', SITE_2, { osFilter: ['linux'] }),
    ];
    expect([...await resolveBackupLegalHeldDeviceIds([DEVICE_1, DEVICE_2, DEVICE_3])].sort())
      .toEqual([DEVICE_1, DEVICE_2]);

    candidateRows = [candidate('partner', PARTNER, { policyOrgId: null, policyPartnerId: PARTNER, roleFilter: ['workstation'] })];
    expect([...await resolveBackupLegalHeldDeviceIds([DEVICE_1, DEVICE_2, DEVICE_3])].sort())
      .toEqual([DEVICE_2, DEVICE_3]);
  });
});
