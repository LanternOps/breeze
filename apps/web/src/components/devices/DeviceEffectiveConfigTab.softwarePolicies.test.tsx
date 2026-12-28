import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { fetchWithAuth } from '../../stores/auth';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';

const { response } = vi.hoisted(() => {
  const allowlist = {
    featureType: 'software_policy', featurePolicyId: 'software-allow',
    featurePolicyName: 'Required applications', inlineSettings: null,
    sourceLevel: 'partner', sourceTargetId: 'partner-1', sourcePolicyId: 'config-allow',
    sourcePolicyName: 'Install Standard Software', sourcePriority: 0,
  };
  return { response: {
    deviceId: 'device-1',
    features: { software_policy: allowlist },
    inheritanceChain: [
      { level: 'partner', targetId: 'partner-1', policyId: 'config-allow', policyName: 'Install Standard Software', priority: 0, featureTypes: ['software_policy'] },
      { level: 'organization', targetId: 'org-1', policyId: 'config-block', policyName: 'Default Blocklist', priority: 0, featureTypes: ['software_policy'] },
    ],
    softwarePolicies: [allowlist, {
      ...allowlist, featurePolicyId: 'software-block', featurePolicyName: 'Prohibited applications',
      sourceLevel: 'organization', sourceTargetId: 'org-1', sourcePolicyId: 'config-block',
      sourcePolicyName: 'Default Blocklist',
    }],
  } };
});
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, json: async () => response })),
  useAuthStore: () => null,
}));

describe('DeviceEffectiveConfigTab additive software policies', () => {
  it.each([true, false])('distinguishes repeated references from overrides (additive %s)', async (enabled) => {
    vi.mocked(fetchWithAuth).mockResolvedValueOnce(Response.json({
      ...response,
      additiveSoftwarePoliciesEnabled: enabled,
      softwarePolicies: [response.features.software_policy],
    }));
    render(<DeviceEffectiveConfigTab deviceId="device-1" />);
    expect(await screen.findByRole('heading', { name: 'Required applications' })).toBeInTheDocument();
    expect(screen.getAllByTestId('chain-feature-contributed')).toHaveLength(enabled ? 2 : 1);
    expect(screen.queryAllByTestId('chain-row-lost-reason')).toHaveLength(enabled ? 0 : 1);
  });

  it('names every applying software policy and its configuration source', async () => {
    render(<DeviceEffectiveConfigTab deviceId="device-1" />);
    expect(await screen.findByRole('heading', { name: 'Required applications' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Prohibited applications' })).toBeInTheDocument();
    expect(screen.getAllByText('Install Standard Software')).toHaveLength(2);
    expect(screen.getAllByText('Default Blocklist')).toHaveLength(2);
    expect(screen.getAllByTestId('chain-feature-contributed')).toHaveLength(2);
    expect(screen.queryByTestId('chain-row-lost-reason')).not.toBeInTheDocument();
  });
});
