import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';

// #12522: the Peripheral Control card lists what the linked policy enforces,
// not only its name.

const m = vi.hoisted(() => ({ policy: {} as Record<string, unknown> | null }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' as const }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
 
  fetchWithAuth: vi.fn(async (url: string) => {
    if (url.startsWith('/peripherals/policies/')) {
      return m.policy
        ? { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: m.policy }) }
        : { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        deviceId: 'dev-1',
        features: {
          peripheral_control: {
            featureType: 'peripheral_control',
            featurePolicyId: 'pp-1',
            sourceLevel: 'organization',
            sourceTargetId: 'org-1',
            sourcePolicyId: 'pol-org',
            sourcePolicyName: 'Org peripherals',
            sourcePriority: 0,
            inlineSettings: null,
          },
        },
        inheritanceChain: [],
      }),
    };
  }),
}));

const POLICY = { name: 'Scan all USB', deviceClass: 'all_usb', action: 'read_only', isActive: true, exceptions: [] };

describe('DeviceEffectiveConfigTab peripheral control rules (#12522)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the device class, action and number of exceptions of the linked policy', async () => {
    m.policy = { ...POLICY, exceptions: [{ vendor: 'a' }, { vendor: 'b' }] };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const rules = await screen.findByTestId('effective-config-peripheral-rules');
    expect(rules).toHaveTextContent('Device Class: All USB');
    expect(rules).toHaveTextContent('Action: Read Only');
    expect(rules).toHaveTextContent('Exceptions: 2');
    expect(within(rules).queryByText('Enabled')).toBeNull();
  });

  it('says when the linked policy is switched off', async () => {
    m.policy = { ...POLICY, isActive: false };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-peripheral-rules')).toHaveTextContent('Enabled: no');
  });

  it('lists no rules when the policy cannot be read', async () => {
    m.policy = null;
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    await screen.findByTestId('effective-config-linked-peripheral_control');
    expect(screen.queryByTestId('effective-config-peripheral-rules')).toBeNull();
  });
});
