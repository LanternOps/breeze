import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The per-device alert evaluation re-checks the same eligibility the minute
 * sweep selects on (live org, not Quick Support, not the holding org, device
 * not ephemeral), so a queued `evaluate-device` job for a device that no
 * longer qualifies evaluates nothing.
 */
const { dbMock, rows, calls } = vi.hoisted(() => {
  const rows: unknown[] = [];
  const calls = { innerJoin: [] as unknown[], where: [] as unknown[] };
  const dbMock = {
    select: vi.fn(() => ({
      from: () => ({
        innerJoin: (table: unknown, on: unknown) => {
          calls.innerJoin.push({ table, on });
          return {
            where: (cond: unknown) => {
              calls.where.push(cond);
              return { limit: () => Promise.resolve(rows) };
            },
          };
        },
      }),
    })),
  };
  return { dbMock, rows, calls };
});

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
}));
vi.mock('../db', () => ({ db: dbMock }));
vi.mock('../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.orgId', isEphemeral: 'devices.isEphemeral' },
  organizations: { id: 'organizations.id', status: 'organizations.status', type: 'organizations.type' },
}));

import { isDeviceEligibleForAlertEvaluation } from './alertSweepEligibility';

function setRow(row: { isEphemeral: boolean; orgStatus: string; orgType: string } | null) {
  rows.length = 0;
  if (row) rows.push(row);
}

beforeEach(() => {
  rows.length = 0;
  calls.innerJoin.length = 0;
  calls.where.length = 0;
  vi.clearAllMocks();
});

describe('isDeviceEligibleForAlertEvaluation', () => {
  it('admits a non-ephemeral device in an active customer org', async () => {
    setRow({ isEphemeral: false, orgStatus: 'active', orgType: 'customer' });
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(true);
    expect(calls.where).toEqual([{ op: 'eq', col: 'devices.id', val: 'device-1' }]);
    expect(calls.innerJoin).toEqual([{
      table: expect.objectContaining({ id: 'organizations.id' }),
      on: { op: 'eq', col: 'organizations.id', val: 'devices.orgId' },
    }]);
  });

  it.each(['suspended', 'trial', 'churned', 'offboarding', 'merging', 'archived', 'purging'])('refuses a device whose org is %s', async (orgStatus) => {
    setRow({ isEphemeral: false, orgStatus, orgType: 'customer' });
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(false);
  });

  it('refuses a device in a Quick Support org', async () => {
    setRow({ isEphemeral: false, orgStatus: 'active', orgType: 'quick_support' });
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(false);
  });

  it('refuses a device parked in the holding org', async () => {
    setRow({ isEphemeral: false, orgStatus: 'active', orgType: 'unassigned_pool' });
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(false);
  });

  it('refuses an ephemeral device even in an active org', async () => {
    setRow({ isEphemeral: true, orgStatus: 'active', orgType: 'customer' });
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(false);
  });

  it('refuses a device that no longer exists', async () => {
    setRow(null);
    await expect(isDeviceEligibleForAlertEvaluation('device-1')).resolves.toBe(false);
  });
});
