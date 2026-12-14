import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

const run = vi.hoisted(() => ({ failure: null as unknown }));

vi.mock('../db', () => ({
  db: {},
  withDbTransactionIfHeld: async () => { throw run.failure; },
}));
vi.mock('../jobs/partnerGroupEvaluationJobs', () => ({ requestPartnerGroupEvaluationAfterCommit: vi.fn() }));
vi.mock('../jobs/peripheralJobs', () => ({ schedulePeripheralPolicyDevice: vi.fn() }));

import { applyOrgGroupUpdate, type OrgDeviceGroupRow, type OrgGroupUpdatePlan } from './deviceGroupSave';

const GROUP = {
  id: '22222222-2222-4222-8222-222222222222', orgId: '11111111-1111-4111-8111-111111111111', partnerId: null,
  siteId: null, name: 'Group', type: 'dynamic', filterConditions: null, filterFieldsUsed: [],
} as unknown as OrgDeviceGroupRow;

const PLAN: OrgGroupUpdatePlan = {
  updates: { name: 'Renamed' }, siteChanged: false, filterChanged: false, typeBecameDynamic: false,
  typeBecameStatic: false, ruleLess: false, referencing: [],
};

/** The shape a failed query takes: the driver error is the cause. */
function queryFailure(code: string): Error {
  return new Error('Failed query', { cause: Object.assign(new Error('lock race'), { code }) });
}

describe('a group save that loses a lock race', () => {
  beforeEach(() => { run.failure = null; });

  it.each(['40P01', '40001'])('answers 409 with the retry code for SQLSTATE %s', async (code) => {
    run.failure = queryFailure(code);
    const saved = await applyOrgGroupUpdate(GROUP, PLAN);
    expect(saved).toEqual({
      ok: false,
      refusal: { status: 409, body: { error: expect.stringMatching(/nothing was saved/i), code: ERROR_CODES.GROUP_SAVE_RETRY } },
    });
  });

  it('answers the retry code when the race happens while a referencing group is evaluated', async () => {
    // A referencing group's evaluation failure carries the driver error as its cause.
    run.failure = new Error('referencing group could not be evaluated', { cause: queryFailure('40P01') });
    const saved = await applyOrgGroupUpdate(GROUP, PLAN);
    expect(saved.ok).toBe(false);
    expect(!saved.ok && saved.refusal.body.code).toBe(ERROR_CODES.GROUP_SAVE_RETRY);
  });

  it('still throws any other database failure', async () => {
    run.failure = queryFailure('23505');
    await expect(applyOrgGroupUpdate(GROUP, PLAN)).rejects.toThrow('Failed query');
  });
});
