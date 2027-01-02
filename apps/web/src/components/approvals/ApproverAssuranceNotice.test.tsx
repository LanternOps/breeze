import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getPolicyMock, listDevicesMock, orgState } = vi.hoisted(() => ({
  getPolicyMock: vi.fn(),
  listDevicesMock: vi.fn(),
  orgState: { currentOrgId: 'org-1' as string | null },
}));

vi.mock('../../stores/authenticatorPolicy', () => ({
  getAuthenticatorPolicyState: getPolicyMock,
}));
vi.mock('../../stores/authenticator', () => ({
  listApproverDevices: listDevicesMock,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: () => orgState,
}));
const grants = vi.hoisted(() => ({ current: new Set(['organizations:read']) }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => grants.current.has(`${r}:${a}`) }),
}));
const session = vi.hoisted(() => ({ current: { status: 'resolved', claims: { scope: 'partner' } } as unknown }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => session.current }));

import { ApproverAssuranceNotice } from './ApproverAssuranceNotice';

function state(defaultNotice: 'upcoming' | 'active' | null) {
  return {
    policy: { floorOverrides: {}, requireEnrollment: defaultNotice ? null : false, enforceFrom: null },
    effective: {
      source: defaultNotice ? 'platform_default' : 'explicit',
      mode: defaultNotice === 'active' ? 'enforcing' : defaultNotice ? 'grace' : 'off',
      requireEnrollment: Boolean(defaultNotice),
      enforceFrom: defaultNotice ? '2026-11-05T00:00:00.000Z' : null,
      enforcedTiers: defaultNotice ? ['high', 'critical'] : ['low', 'medium', 'high', 'critical'],
      defaultNotice,
    },
    platformDefault: { enforceFrom: '2026-11-05T00:00:00.000Z', enforcedTiers: ['high', 'critical'] },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  listDevicesMock.mockResolvedValue([]);
  grants.current = new Set(['organizations:read']);
  orgState.currentOrgId = 'org-1';
  session.current = { status: 'resolved', claims: { scope: 'partner' } };
});

describe('ApproverAssuranceNotice', () => {
  it('hides once the viewer has an approver device', async () => {
    getPolicyMock.mockResolvedValue(state('active'));
    listDevicesMock.mockResolvedValue([{ id: 'd1' }]);
    render(<ApproverAssuranceNotice />);
    const { container } = render(<ApproverAssuranceNotice />);
    const seen: boolean[] = [];
    new MutationObserver(() => seen.push(Boolean(container.querySelector('[data-testid="approver-assurance-default-notice"]')))).observe(container, { childList: true, subtree: true });
    await waitFor(() => expect(listDevicesMock).toHaveBeenCalled());
    await act(async () => {});
    expect(seen).not.toContain(true);
    expect(screen.queryByTestId('approver-assurance-default-notice')).toBeNull();
  });

  it('keeps the notice when the device lookup fails', async () => {
    getPolicyMock.mockResolvedValue(state('active'));
    listDevicesMock.mockRejectedValue(new Error('boom'));
    render(<ApproverAssuranceNotice />);
    expect(await screen.findByTestId('approver-assurance-default-notice')).toBeTruthy();
  });

  it('before the platform date: says when default enforcement starts and links to the setting and device registration', async () => {
    getPolicyMock.mockResolvedValue(state('upcoming'));
    render(<ApproverAssuranceNotice />);
    const notice = await screen.findByTestId('approver-assurance-default-notice');
    expect(notice.getAttribute('data-state')).toBe('upcoming');
    expect(notice.textContent).toMatch(/2026/);
    expect(notice.textContent).toMatch(/approver device/i);
    expect(screen.getByTestId('approver-assurance-settings-link').getAttribute('href')).toBe('/settings/partner#approval-security');
    expect(screen.getByTestId('approver-assurance-register-link').getAttribute('href')).toBe('/settings/profile');
  });

  it('after the platform date: explains why an approval asks for a device', async () => {
    getPolicyMock.mockResolvedValue(state('active'));
    render(<ApproverAssuranceNotice />);
    const notice = await screen.findByTestId('approver-assurance-default-notice');
    expect(notice.getAttribute('data-state')).toBe('active');
    const upcoming = await (async () => {
      getPolicyMock.mockResolvedValue(state('upcoming'));
      const { container } = render(<ApproverAssuranceNotice />);
      await waitFor(() => expect(container.querySelector('[data-state="upcoming"]')).not.toBeNull());
      return container.querySelector('[data-state="upcoming"]')!.textContent;
    })();
    expect(notice.textContent).not.toBe(upcoming);
  });

  it('renders nothing for a partner with an explicit choice', async () => {
    getPolicyMock.mockResolvedValue(state(null));
    const { container } = render(<ApproverAssuranceNotice />);
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when the viewer cannot read the policy', async () => {
    getPolicyMock.mockRejectedValue(new Error('403'));
    const { container } = render(<ApproverAssuranceNotice />);
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });

  const settingsLink = async () => {
    getPolicyMock.mockResolvedValue(state('upcoming'));
    render(<ApproverAssuranceNotice />);
    await screen.findByTestId('approver-assurance-default-notice');
    return screen.queryByTestId('approver-assurance-settings-link')?.getAttribute('href') ?? null;
  };

  it('links the rule in Partner settings with all organizations selected too', async () => {
    orgState.currentOrgId = null;
    expect(await settingsLink()).toBe('/settings/partner#approval-security');
  });

  it('sends a user of an organization to no settings: neither page opens for them', async () => {
    session.current = { status: 'resolved', claims: { scope: 'organization' } };
    grants.current = new Set(['organizations:read', 'organizations:write']);
    expect(await settingsLink()).toBeNull();
    expect(screen.getByTestId('approver-assurance-register-link')).toHaveAttribute('href', '/settings/profile');
  });

  it('has no link without organizations:read, which Partner settings ask for', async () => {
    grants.current = new Set();
    expect(await settingsLink()).toBeNull();
  });

  it('has no link while it is not known what the person can open', async () => {
    session.current = { status: 'unresolved' };
    expect(await settingsLink()).toBeNull();
  });
});
