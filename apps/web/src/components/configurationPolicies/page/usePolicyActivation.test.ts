import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const applyAssignments = vi.fn();
const changePolicyStatus = vi.fn();
vi.mock('../appliesTo/appliesToApi', () => ({ applyAssignments: (...args: unknown[]) => applyAssignments(...args) }));
vi.mock('./policyStatusApi', () => ({ changePolicyStatus: (...args: unknown[]) => changePolicyStatus(...args) }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../software/allowlistReach', () => ({
  readPolicySoftwareLink: vi.fn(async () => 'sw-1'),
  readAddedImpact: vi.fn(),
  readDirectImpact: vi.fn(),
}));

import { usePolicyActivation } from './usePolicyActivation';
import type { EnsurePolicyResult } from '../featureTabs/policyCreateContext';

const payload = { add: [], update: [], remove: [] } as never;

const run = (confirmAllowlist: () => Promise<boolean>) =>
  renderHook(() =>
    usePolicyActivation({
      ensurePolicy: async () => ({ ok: true, id: 'pol-1', created: false }),
      onActivated: vi.fn(),
      onAppliedOnly: vi.fn(),
      onLeftInactive: vi.fn(),
      confirmAllowlist,
    }),
  ).result.current;

describe('usePolicyActivation: default-deny allowlist (#3381)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('writes nothing when the question is cancelled', async () => {
    await expect(run(async () => false).onActivate(payload)).resolves.toBe('');
    expect(applyAssignments).not.toHaveBeenCalled();
    expect(changePolicyStatus).not.toHaveBeenCalled();
  });

  it('applies and activates once confirmed', async () => {
    await expect(run(async () => true).onActivate(payload)).resolves.toBeNull();
    expect(applyAssignments).toHaveBeenCalledTimes(1);
    expect(changePolicyStatus).toHaveBeenCalledWith('pol-1', 'active', 'inactive');
  });
});

describe('usePolicyActivation: a create without an answer', () => {
  beforeEach(() => vi.clearAllMocks());
  const withSettle = (settle: () => Promise<EnsurePolicyResult>) => {
    const onLeftInactive = vi.fn();
    const { result } = renderHook(() =>
      usePolicyActivation({
        ensurePolicy: async () => ({ ok: false, message: 'not known', settle }),
        onActivated: vi.fn(),
        onAppliedOnly: vi.fn(),
        onLeftInactive,
        confirmAllowlist: async () => true,
      }),
    );
    return { api: result.current, onLeftInactive };
  };

  it('goes on with the policy that the check finds', async () => {
    const { api } = withSettle(async () => ({ ok: true, id: 'pol-9', created: true }));
    await expect(api.onActivate(payload)).resolves.toBeNull();
    expect(changePolicyStatus).toHaveBeenCalledWith('pol-9', 'active', 'inactive');
  });

  it("says that it is not known when the check fails, for Activate and for Don't apply yet", async () => {
    const { api, onLeftInactive } = withSettle(async () => { throw new TypeError('Failed to fetch'); });
    await expect(api.onActivate(payload)).resolves.toBe('not known');
    await expect(api.onDontApply()).resolves.toBe('not known');
    expect(applyAssignments).not.toHaveBeenCalled();
    expect(onLeftInactive).not.toHaveBeenCalled();
  });
});
