import { render, screen } from '@testing-library/react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

import DeviceList from './DeviceList';
import { type Device } from './deviceTypes';
import { DEFAULT_VISIBLE_COLUMNS, writeColumnVisibility } from './columnVisibility';

// #7214 (paper cut #23): the agent-health badges (Update stuck, Assist not
// installed, update withheld) previously lived only in the Agent Version /
// Helper Version columns, which are hidden by default — most users never see
// them. They now also render as compact badges in the default-visible
// Status column, matching the existing agent-silent pattern.

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null; allOrgs: boolean }) => unknown) =>
    selector({ currentOrgId: null, allOrgs: true }),
}));
vi.mock('../remote/ConnectDesktopButton', () => ({ default: () => null }));
vi.mock('@/lib/formatTime', () => ({ formatLastSeen: () => 'just now' }));
// DeviceList gates write actions on usePermissions (#7342); grant-all here —
// permission behaviour is covered in DeviceList.permissions.test.tsx.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));

function device(id: string, hostname: string, overrides: Partial<Device> = {}): Device {
  return {
    id,
    deviceClass: 'agent',
    hostname,
    os: 'linux',
    osVersion: '22.04',
    status: 'online',
    cpuPercent: 1,
    ramPercent: 1,
    lastSeen: new Date().toISOString(),
    orgId: 'org-1',
    orgName: 'Acme',
    siteId: 'site-1',
    siteName: 'HQ',
    agentVersion: '0.110.0',
    tags: [],
    ...overrides,
  };
}

// Default columns only — Agent Version / Helper Version stay hidden.
beforeEach(() => writeColumnVisibility([...DEFAULT_VISIBLE_COLUMNS]));
afterEach(() => window.localStorage.clear());

describe('DeviceList — Status column agent-health badges (#7214)', () => {
  it('flags a stuck agent update in the default-visible Status column', () => {
    const dev = device('44444444-4444-4444-4444-444444444444', 'stuck-update', {
      updateAttemptTargetVersion: '0.120.0',
      updateAttemptStartedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
      updateAttemptLastAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.getByTestId(`device-${dev.id}-status-update-stuck`)).toBeTruthy();
  });

  it('flags an update-withheld device in the default-visible Status column', () => {
    const dev = device('55555555-5555-5555-5555-555555555555', 'withheld', {
      updateOfferWithheldReason: 'edition_gate',
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.getByTestId(`device-${dev.id}-status-update-withheld`)).toBeTruthy();
  });

  it.each([
    ['os_below_minimum', 'macOS version is below the minimum', 'edition'],
    ['os_version_unknown', 'macOS version could not be determined', 'edition'],
    ['edition_unconfirmed', 'served edition', 'macOS'],
  ])('withheld tooltip for %s uses the matching copy', (reason, included, excluded) => {
    const dev = device('55555555-5555-5555-5555-555555555556', 'withheld-reason', {
      updateOfferWithheldReason: reason,
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    const title = screen.getByTestId(`device-${dev.id}-status-update-withheld`).getAttribute('title') ?? '';
    expect(title).toContain(included);
    expect(title).not.toContain(excluded);
  });

  it('flags an Assist-not-installed device in the default-visible Status column', () => {
    const dev = device('66666666-6666-6666-6666-666666666666', 'no-assist', {
      helperInstallIssue: 'awaiting_server_offer',
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.getByTestId(`device-${dev.id}-status-helper-install-issue`)).toBeTruthy();
  });

  it('shows no health badges for a healthy device', () => {
    const dev = device('77777777-7777-7777-7777-777777777777', 'healthy');
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.queryByTestId(`device-${dev.id}-status-update-stuck`)).toBeNull();
    expect(screen.queryByTestId(`device-${dev.id}-status-update-withheld`)).toBeNull();
    expect(screen.queryByTestId(`device-${dev.id}-status-helper-install-issue`)).toBeNull();
  });
});

// #8407: a row shows the primary status plus at most ONE secondary pill,
// chosen by severity; the rest fold into a "+N" chip whose popover keeps every
// per-condition testid in the DOM.
describe('DeviceList — at most one secondary status pill (#8407)', () => {
  const stuck = {
    updateAttemptTargetVersion: '0.120.0',
    updateAttemptStartedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    updateAttemptLastAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  };

  it('shows only the most severe pill inline and folds the rest into +N', () => {
    const dev = device('88888888-8888-8888-8888-888888888888', 'multi', {
      ...stuck,
      updateOfferWithheldReason: 'edition_gate',
      helperInstallIssue: 'awaiting_server_offer',
      possibleReplacementOfDeviceId: '99999999-9999-9999-9999-999999999999',
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    const overflow = screen.getByTestId(`device-${dev.id}-status-overflow`);
    expect(overflow.textContent).toContain('+3');
    const stuckEl = screen.getByTestId(`device-${dev.id}-status-update-stuck`);
    expect(overflow.contains(stuckEl)).toBe(false);
    for (const id of ['possible-duplicate-badge', 'status-helper-install-issue', 'status-update-withheld']) {
      expect(overflow.contains(screen.getByTestId(`device-${dev.id}-${id}`))).toBe(true);
    }
  });

  const conditions: Array<[string, string, Partial<Device>]> = [
    ['stuck', 'status-update-stuck', stuck],
    ['agent-silent', 'agent-silent-badge', { mainAgentSilentSince: new Date(Date.now() - 3_600_000).toISOString() }],
    ['duplicate', 'possible-duplicate-badge', { possibleReplacementOfDeviceId: '99999999-9999-9999-9999-999999999999' }],
    ['helper', 'status-helper-install-issue', { helperInstallIssue: 'awaiting_server_offer' }],
    ['withheld', 'status-update-withheld', { updateOfferWithheldReason: 'edition_gate' }],
  ];

  it.each(conditions.slice(0, -1).map((c, i) => [c, conditions[i + 1]] as const))(
    'severity order: %s beats the next condition',
    (higher, lower) => {
      const dev = device('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'order', { ...higher[2], ...lower[2] });
      render(<DeviceList devices={[dev]} pageSize={50} />);
      const overflow = screen.getByTestId(`device-${dev.id}-status-overflow`);
      expect(overflow.textContent?.startsWith('+1')).toBe(true);
      expect(overflow.contains(screen.getByTestId(`device-${dev.id}-${higher[1]}`))).toBe(false);
      expect(overflow.contains(screen.getByTestId(`device-${dev.id}-${lower[1]}`))).toBe(true);
    },
  );

  it('keeps the pending-reboot dot alongside the chip', () => {
    const dev = device('cccccccc-cccc-cccc-cccc-cccccccccccc', 'reboot', {
      ...stuck,
      updateOfferWithheldReason: 'edition_gate',
      pendingReboot: true,
    });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.getByTestId(`device-${dev.id}-pending-reboot-badge`)).toBeTruthy();
    expect(screen.getByTestId(`device-${dev.id}-status-overflow`)).toBeTruthy();
  });

  it('renders no +N chip for a single secondary condition', () => {
    const dev = device('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'single', { ...stuck });
    render(<DeviceList devices={[dev]} pageSize={50} />);
    expect(screen.getByTestId(`device-${dev.id}-status-update-stuck`)).toBeTruthy();
    expect(screen.queryByTestId(`device-${dev.id}-status-overflow`)).toBeNull();
  });
});
