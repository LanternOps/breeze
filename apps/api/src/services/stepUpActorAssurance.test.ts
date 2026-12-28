import { describe, expect, it, vi } from 'vitest';
import { actorAssuranceHolds, lockActorAssurance } from './stepUpActorAssurance';
import type { AuthContext } from '../middleware/auth';

// Builds a tx whose select chain resolves to `rows` and records whether
// `.for('share')` was requested — the lock is the point of this helper.
function txResolving(rows: unknown[]) {
  const forMock = vi.fn(async () => rows);
  const limit = vi.fn(() => ({ for: forMock }));
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { tx: { select } as never, forMock };
}

const binding = { userId: 'user-1', operation: 'device_move_org' as const, authEpoch: 3, mfaEpoch: 2, sid: 'sid-1', resourceDigest: '' };
const auth = { user: { id: 'user-1' }, token: { aep: 3, mep: 2 } } as unknown as AuthContext;

describe('lockActorAssurance', () => {
  it('takes a FOR SHARE lock on the actor row', async () => {
    const { tx, forMock } = txResolving([{ status: 'active', authEpoch: 3, mfaEpoch: 2 }]);
    expect(await lockActorAssurance(tx, auth, binding)).toBe(true);
    expect(forMock).toHaveBeenCalledWith('share');
  });

  it('is false when the live epochs differ from the grant binding (factor reset after mint)', async () => {
    const { tx } = txResolving([{ status: 'active', authEpoch: 3, mfaEpoch: 3 }]);
    expect(await lockActorAssurance(tx, auth, binding)).toBe(false);
  });

  it('is false when the TOKEN epochs differ from the live row (stale session)', async () => {
    const { tx } = txResolving([{ status: 'active', authEpoch: 3, mfaEpoch: 2 }]);
    const staleAuth = { user: { id: 'user-1' }, token: { aep: 2, mep: 2 } } as unknown as AuthContext;
    expect(await lockActorAssurance(tx, staleAuth, binding)).toBe(false);
  });

  it('is false when only the TOKEN mfa epoch is stale (mep checked independently of aep)', async () => {
    const { tx } = txResolving([{ status: 'active', authEpoch: 3, mfaEpoch: 2 }]);
    const staleMfaAuth = { user: { id: 'user-1' }, token: { aep: 3, mep: 1 } } as unknown as AuthContext;
    expect(await lockActorAssurance(tx, staleMfaAuth, binding)).toBe(false);
  });

  it('is false for a non-active actor', async () => {
    const { tx } = txResolving([{ status: 'disabled', authEpoch: 3, mfaEpoch: 2 }]);
    expect(await lockActorAssurance(tx, auth, binding)).toBe(false);
  });

  it('is false when the actor row is missing', async () => {
    const { tx } = txResolving([]);
    expect(await lockActorAssurance(tx, auth, binding)).toBe(false);
  });
});

describe('actorAssuranceHolds (#12683 D6 step 2)', () => {
  const row = { status: 'active', authEpoch: 3, mfaEpoch: 2 };
  it('holds for an active actor whose live and token epochs equal the binding', () => {
    expect(actorAssuranceHolds(row, auth, binding)).toBe(true);
  });
  it.each([
    ['a missing row', undefined],
    ['an inactive actor', { ...row, status: 'disabled' }],
    ['a live auth epoch past the binding', { ...row, authEpoch: 4 }],
    ['a live mfa epoch past the binding', { ...row, mfaEpoch: 3 }],
  ])('fails for %s', (_label, actor) => {
    expect(actorAssuranceHolds(actor, auth, binding)).toBe(false);
  });
  it('fails for a stale token', () => {
    expect(actorAssuranceHolds(row, { token: { aep: 2, mep: 2 } } as unknown as AuthContext, binding)).toBe(false);
  });
});
