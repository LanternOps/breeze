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
