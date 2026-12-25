import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';

// A remote-access or containment policy assigned through a group that matches
// on details the device reports applies only as a restriction. The tab shows
// who restricts, through which group, and what the device actually gets.

const m = vi.hoisted(() => ({ body: {} as unknown }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' as const }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => m.body })),
}));

const WINNER = {
  featureType: 'containment',
  featurePolicyId: null,
  sourceLevel: 'organization',
  sourceTargetId: 'org-1',
  sourcePolicyId: 'pol-org',
  sourcePolicyName: 'Org Containment Policy',
  sourcePriority: 0,
  inlineSettings: {
    version: 1,
    extraAllow: [
      { host: 'a.example.com', proto: 'tcp', ports: [443], label: 'A' },
      { host: 'b.example.com', proto: 'tcp', ports: [443], label: 'B' },
    ],
  },
};
const CHAIN = [
  { level: 'organization', targetId: 'org-1', policyId: 'pol-org', policyName: 'Org Containment Policy', priority: 0, featureTypes: ['containment'] },
];
const RESTRICTION = {
  sourcePolicyId: 'pol-kiosk',
  sourcePolicyName: 'Kiosk lock-down',
  sourceLevel: 'device_group',
  sourceTargetId: 'grp-1',
  sourceTargetName: 'Kiosks',
};

describe('DeviceEffectiveConfigTab restrictions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('names the policy and group restricting remote access and shows what the device gets', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: {},
      inheritanceChain: [],
      restrictions: {
        remote_access: {
          ...RESTRICTION,
          featureType: 'remote_access',
          appliedSettings: {
            webrtcDesktop: false, vncRelay: true, remoteTools: false, enableProxy: false,
            clipboardHostToViewer: false, clipboardViewerToHost: true,
            sessionPromptMode: 'consent', consentUnavailableBehavior: 'block',
          },
        },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    expect(notice).toHaveTextContent('Remote Access');
    expect(notice).toHaveTextContent('Kiosk lock-down');
    expect(notice).toHaveTextContent('Kiosks');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-webrtcDesktop')).toHaveTextContent('Remote desktop: Off');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-vncRelay')).toHaveTextContent('VNC relay: On');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-sessionPromptMode')).toHaveTextContent('Ask for consent');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-consentUnavailableBehavior')).toHaveTextContent('Block the session');
  });

  it('lists every setting the device gets from a remote-access restriction', async () => {
    m.body = {
      deviceId: 'dev-1', features: {}, inheritanceChain: [],
      restrictions: {
        remote_access: {
          ...RESTRICTION,
          featureType: 'remote_access',
          appliedSettings: {
            webrtcDesktop: true, vncRelay: true, remoteTools: true, enableProxy: true,
            clipboardHostToViewer: true, clipboardViewerToHost: true, audioHostToViewer: false,
            autoEnableProxy: false, defaultAllowedPorts: [3389, 22], maxConcurrentTunnels: 2,
            idleTimeoutMinutes: 15, maxSessionDurationHours: 4,
            sessionPromptMode: 'notify', consentUnavailableBehavior: 'block',
            notifyOnSessionEnd: true, showActiveIndicator: false, technicianIdentityLevel: 'generic', allowUserEndSession: true,
          },
        },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    const line = (key: string) => within(notice).getByTestId(`effective-config-restriction-remote_access-${key}`);
    expect(line('autoEnableProxy')).toHaveTextContent('Off');
    expect(line('audioHostToViewer')).toHaveTextContent('Sound from the device: Off');
    expect(line('defaultAllowedPorts')).toHaveTextContent('3389, 22');
    expect(line('maxConcurrentTunnels')).toHaveTextContent('2');
    expect(line('idleTimeoutMinutes')).toHaveTextContent('15');
    expect(line('maxSessionDurationHours')).toHaveTextContent('4');
    expect(line('notifyOnSessionEnd')).toHaveTextContent('On');
    expect(line('showActiveIndicator')).toHaveTextContent('Off');
    expect(line('technicianIdentityLevel')).toHaveTextContent('Generic');
    expect(line('allowUserEndSession')).toHaveTextContent('On');
  });

  it('says no ports and no idle limit in words', async () => {
    m.body = {
      deviceId: 'dev-1', features: {}, inheritanceChain: [],
      restrictions: {
        remote_access: { ...RESTRICTION, featureType: 'remote_access', appliedSettings: { defaultAllowedPorts: [], idleTimeoutMinutes: 0 } },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-defaultAllowedPorts')).toHaveTextContent('None');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-idleTimeoutMinutes')).toHaveTextContent('Never');
  });

  it('says when the restricting remote-access settings could not be read, and that everything is off', async () => {
    m.body = {
      deviceId: 'dev-1', features: {}, inheritanceChain: [],
      restrictions: {
        remote_access: {
          ...RESTRICTION,
          featureType: 'remote_access',
          appliedSettings: { webrtcDesktop: false, vncRelay: false, remoteTools: false, restrictionUnreadable: true },
        },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    expect(within(notice).getByTestId('effective-config-restriction-remote_access-unreadable')).toHaveTextContent(/could not be read.*every remote capability is off/);
  });

  it('says when the prompt settings could not be read', async () => {
    m.body = {
      deviceId: 'dev-1', features: {}, inheritanceChain: [],
      restrictions: { remote_access: { ...RESTRICTION, featureType: 'remote_access', appliedSettings: { webrtcDesktop: true, promptSettingsUnreadable: true } } },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-remote_access');
    expect(notice).toHaveTextContent('could not be read');
  });

  it('shows the containment destinations the device gets, not the winner alone', async () => {
    m.body = {
      deviceId: 'dev-1',
      features: { containment: WINNER },
      inheritanceChain: CHAIN,
      restrictions: {
        containment: {
          ...RESTRICTION,
          featureType: 'containment',
          appliedSettings: {
            version: 1, extraAllow: [{ host: 'a.example.com', proto: 'tcp', ports: [443], label: 'A' }],
            defaultTtlHours: 72, deadManMinutes: 0, remoteRelay: true, requireSignedReleaseToken: true,
          },
        },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const card = await screen.findByTestId('effective-config-containment-card');
    expect(within(card).getByTestId('effective-config-containment-row-0')).toHaveTextContent('a.example.com');
    expect(within(card).queryByTestId('effective-config-containment-row-1')).toBeNull();
    const notice = within(card).getByTestId('effective-config-restriction-containment');
    expect(notice).toHaveTextContent('Kiosk lock-down');
    expect(notice).toHaveTextContent('Kiosks');
    expect(within(notice).getByTestId('effective-config-restriction-containment-requireSignedReleaseToken')).toHaveTextContent('On');
    expect(within(notice).getByTestId('effective-config-restriction-containment-deadManMinutes')).toHaveTextContent('Off');
  });

  it('shows the dead-man window a containment restriction leaves', async () => {
    m.body = {
      deviceId: 'dev-1', features: { containment: WINNER }, inheritanceChain: CHAIN,
      restrictions: {
        containment: {
          ...RESTRICTION, featureType: 'containment',
          appliedSettings: { version: 1, extraAllow: [], defaultTtlHours: 72, deadManMinutes: 120, remoteRelay: true, requireSignedReleaseToken: false },
        },
      },
    };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const notice = await screen.findByTestId('effective-config-restriction-containment');
    expect(within(notice).getByTestId('effective-config-restriction-containment-deadManMinutes')).toHaveTextContent('120');
  });

  it('shows no restriction notice when nothing restricts', async () => {
    m.body = { deviceId: 'dev-1', features: { containment: WINNER }, inheritanceChain: CHAIN };
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    await screen.findByTestId('effective-config-containment-card');
    expect(screen.queryByTestId(/effective-config-restriction-/)).toBeNull();
    expect(screen.getByTestId('effective-config-containment-row-1')).toHaveTextContent('b.example.com');
  });
});
