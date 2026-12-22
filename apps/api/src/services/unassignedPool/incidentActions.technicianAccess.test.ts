import { beforeEach, describe, expect, it, vi } from 'vitest';

const { calls, state } = vi.hoisted(() => ({
  calls: [] as string[],
  state: { row: { enabled: false } as { enabled: boolean } | undefined, updates: [] as unknown[] },
}));

const tx = {
  select: () => ({
    from: () => ({ where: () => ({ limit: () => ({ for: async (mode: string) => { calls.push(`partnerRow:${mode}`); return state.row ? [state.row] : []; } }) }) }),
  }),
  update: () => ({ set: (values: unknown) => ({ where: async () => { calls.push('update'); state.updates.push(values); } }) }),
};
vi.mock('../../db', () => ({
  db: { transaction: async (cb: (t: unknown) => unknown) => cb(tx) },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('./holdingAreaLock', () => ({ lockPartnerHoldingArea: vi.fn(async () => { calls.push('holdingAreaLock'); }) }));
vi.mock('../stepUpActorAssurance', () => ({ lockActorAssurance: vi.fn(async () => { calls.push('actorLock'); return true; }) }));
vi.mock('./assignParkedDeviceSteps', () => ({ lockLiveUserSession: vi.fn(async () => { calls.push('sessionLock'); return true; }) }));
vi.mock('../mfaStepUpGrant', () => ({ consumeStepUpGrant: vi.fn(async () => { calls.push('consume'); return true; }) }));
vi.mock('./parkedExpiry', () => ({ expireParkedDevice: vi.fn() }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import { setHoldingAreaTechnicianAccess } from './incidentActions';
import { consumeStepUpGrant } from '../mfaStepUpGrant';

const stepUp = {
  grantId: 'g1',
  binding: { userId: 'u1', operation: 'holding_area_technician_access_enable', authEpoch: 1, mfaEpoch: 1, sid: 's1', resourceDigest: 'sha256:x' } as any,
  auth: { user: { id: 'u1' } } as any,
};

describe('setHoldingAreaTechnicianAccess (#8318 §9.1)', () => {
  beforeEach(() => {
    calls.length = 0;
    state.row = { enabled: false };
    state.updates.length = 0;
    vi.mocked(consumeStepUpGrant).mockImplementation(async () => { calls.push('consume'); return true; });
  });

  it('takes the holding-area lock before the partners row, then consumes the grant, then writes', async () => {
    expect(await setHoldingAreaTechnicianAccess({ partnerId: 'p1', enabled: true, stepUp })).toEqual({ previous: false, enabled: true });
    expect(calls).toEqual(['holdingAreaLock', 'partnerRow:update', 'actorLock', 'sessionLock', 'consume', 'update']);
    expect(state.updates[0]).toMatchObject({ holdingAreaTechnicianAccess: true });
  });

  it('a refused grant writes nothing', async () => {
    vi.mocked(consumeStepUpGrant).mockResolvedValueOnce(false);
    expect(await setHoldingAreaTechnicianAccess({ partnerId: 'p1', enabled: true, stepUp })).toBe('STEP_UP_REQUIRED');
    expect(calls).not.toContain('update');
  });

  it('turning it off spends no grant', async () => {
    state.row = { enabled: true };
    expect(await setHoldingAreaTechnicianAccess({ partnerId: 'p1', enabled: false, stepUp: null })).toEqual({ previous: true, enabled: false });
    expect(calls).toEqual(['holdingAreaLock', 'partnerRow:update', 'update']);
  });

  it('an unknown partner is null', async () => {
    state.row = undefined;
    expect(await setHoldingAreaTechnicianAccess({ partnerId: 'p1', enabled: false, stepUp: null })).toBeNull();
  });
});
