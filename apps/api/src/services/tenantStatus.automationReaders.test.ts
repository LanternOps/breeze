import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, rowsQueue, withSystemMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  rowsQueue: [] as unknown[][],
  withSystemMock: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../db', () => ({
  db: { select: selectMock },
  getCurrentDbAccessContext: vi.fn(() => null),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: withSystemMock,
}));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => null) }));

import {
  readAgentTenantStatesForDevices,
  readAgentTenantStatesForOrgs,
  readPartnersAcceptingWork,
} from './tenantStatus';

/** db.select() chain resolving to the next queued rows, whatever joins it uses. */
function chain() {
  const c: Record<string, unknown> = {};
  const step = () => c;
  c.from = step;
  c.leftJoin = step;
  c.innerJoin = step;
  c.where = () => Promise.resolve(rowsQueue.shift() ?? []);
  return c;
}

beforeEach(() => {
  selectMock.mockReset();
  selectMock.mockImplementation(chain);
  rowsQueue.length = 0;
  withSystemMock.mockClear();
});

describe('readAgentTenantStatesForOrgs', () => {
  it('answers every organization asked for, from one system-scoped read, by the agent tenant rule', async () => {
    rowsQueue.push([
      { orgId: 'org-active', orgStatus: 'active', partnerStatus: 'active', partnerDeletedAt: null },
      { orgId: 'org-trial', orgStatus: 'trial', partnerStatus: 'active', partnerDeletedAt: null },
      { orgId: 'org-suspended', orgStatus: 'suspended', partnerStatus: 'active', partnerDeletedAt: null },
      { orgId: 'org-offboarding', orgStatus: 'offboarding', partnerStatus: 'active', partnerDeletedAt: null },
      { orgId: 'org-partner-pending', orgStatus: 'active', partnerStatus: 'pending', partnerDeletedAt: null },
      { orgId: 'org-partner-deleted', orgStatus: 'active', partnerStatus: 'active', partnerDeletedAt: new Date() },
      { orgId: 'org-no-partner', orgStatus: 'active', partnerStatus: null, partnerDeletedAt: null },
    ]);

    const states = await readAgentTenantStatesForOrgs([
      'org-active', 'org-trial', 'org-suspended', 'org-offboarding',
      'org-partner-pending', 'org-partner-deleted', 'org-no-partner', 'org-missing-or-deleted', 'org-active',
    ]);

    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(withSystemMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(states)).toEqual({
      'org-active': 'active',
      'org-trial': 'active',
      'org-suspended': null,
      'org-offboarding': 'draining',
      'org-partner-pending': null,
      'org-partner-deleted': null,
      'org-no-partner': null,
      // No row: the organization does not exist or is soft-deleted (the WHERE clause).
      'org-missing-or-deleted': null,
    });
  });

  it('makes no read for an empty list', async () => {
    expect((await readAgentTenantStatesForOrgs([])).size).toBe(0);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('propagates a read error rather than answering', async () => {
    selectMock.mockImplementation(() => { throw new Error('db down'); });
    await expect(readAgentTenantStatesForOrgs(['org-1'])).rejects.toThrow('db down');
  });
});

describe('readPartnersAcceptingWork', () => {
  it('accepts only an active partner that is not deleted, by the same rule', async () => {
    rowsQueue.push([
      { partnerId: 'p-active', partnerStatus: 'active', partnerDeletedAt: null },
      { partnerId: 'p-pending', partnerStatus: 'pending', partnerDeletedAt: null },
      { partnerId: 'p-suspended', partnerStatus: 'suspended', partnerDeletedAt: null },
      { partnerId: 'p-churned', partnerStatus: 'churned', partnerDeletedAt: null },
      { partnerId: 'p-offboarding', partnerStatus: 'offboarding', partnerDeletedAt: null },
      { partnerId: 'p-deleted', partnerStatus: 'active', partnerDeletedAt: new Date() },
    ]);

    const accepts = await readPartnersAcceptingWork([
      'p-active', 'p-pending', 'p-suspended', 'p-churned', 'p-offboarding', 'p-deleted', 'p-missing',
    ]);

    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(accepts)).toEqual({
      'p-active': true,
      'p-pending': false,
      'p-suspended': false,
      'p-churned': false,
      'p-offboarding': false,
      'p-deleted': false,
      'p-missing': false,
    });
  });

  it('propagates a read error rather than answering', async () => {
    selectMock.mockImplementation(() => { throw new Error('db down'); });
    await expect(readPartnersAcceptingWork(['p-1'])).rejects.toThrow('db down');
  });
});

describe('readAgentTenantStatesForDevices', () => {
  it('answers each device found by its organization\'s state and leaves out a device with no row', async () => {
    rowsQueue.push([
      { deviceId: 'dev-a', orgId: 'org-a', orgStatus: 'active', partnerStatus: 'active', partnerDeletedAt: null },
      { deviceId: 'dev-b', orgId: 'org-b', orgStatus: 'churned', partnerStatus: 'active', partnerDeletedAt: null },
      // Organization soft-deleted: the organization join finds no row.
      { deviceId: 'dev-c', orgId: 'org-c', orgStatus: null, partnerStatus: null, partnerDeletedAt: null },
    ]);

    const states = await readAgentTenantStatesForDevices(['dev-a', 'dev-b', 'dev-c', 'dev-gone']);

    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(states)).toEqual({ 'dev-a': 'active', 'dev-b': null, 'dev-c': null });
    expect(states.has('dev-gone')).toBe(false);
  });

  it('makes no read for an empty list', async () => {
    expect((await readAgentTenantStatesForDevices([])).size).toBe(0);
    expect(selectMock).not.toHaveBeenCalled();
  });
});
