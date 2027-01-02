import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPolicyMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/authenticatorPolicy', () => ({ getAuthenticatorPolicyState: getPolicyMock }));
const user = vi.hoisted(() => ({ current: {} as { permissions?: { resource: string; action: string }[] } }));
const tokens = vi.hoisted(() => ({ current: null as { accessToken: string } | null }));
vi.mock('@/stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: user.current, tokens: tokens.current }), { getState: () => ({ user: user.current, tokens: tokens.current }) }),
}));

import { OrgApprovalSecurityTab } from './OrgApprovalSecurityTab';
import { tabFromHash } from './partnerSettings/tabRegistry';

const inForce = (effective: Record<string, unknown>, floorOverrides: Record<string, number> = {}) => ({
  policy: { floorOverrides, requireEnrollment: null, enforceFrom: null },
  effective: { source: 'explicit', mode: 'enforcing', requireEnrollment: true, enforceFrom: null, enforcedTiers: [], defaultNotice: null, ...effective },
  platformDefault: { enforceFrom: '2026-11-05T00:00:00.000Z', enforcedTiers: ['high', 'critical'] },
});

beforeEach(() => {
  getPolicyMock.mockReset().mockResolvedValue(inForce({}));
  user.current = { permissions: [{ resource: 'users', action: 'read' }] };
  tokens.current = null;
});

describe('Approval security in an organization', () => {
  it('shows the level in force for each risk, with nothing to change', async () => {
    getPolicyMock.mockResolvedValue(inForce({}, { low: 2 }));
    render(<OrgApprovalSecurityTab />);
    const level = async (tier: string) => (await screen.findByTestId(`approval-security-level-${tier}`)).textContent;
    expect(await level('low')).toContain('L2');
    expect(await level('medium')).toContain('L2');
    expect(await level('critical')).toContain('L4');
    const tab = screen.getByTestId('approval-security-tab');
    for (const role of ['combobox', 'textbox', 'button', 'checkbox']) expect(within(tab).queryByRole(role)).toBeNull();
  });

  it.each([
    ['the platform default with its date', { source: 'platform_default', enforceFrom: '2026-11-05T00:00:00.000Z' }, /Platform default: .* from November 5, 2026/],
    ['a rule of the partner', {}, /^Required for every risk tier\.$/],
    ['a rule of the partner that starts later', { enforceFrom: '2027-03-01T00:00:00.000Z', mode: 'grace' }, /^Required for every risk tier from March 1, 2027\.$/],
    ['no rule', { requireEnrollment: false, mode: 'off' }, /^Not required\. Approvals below the floor are allowed/],
  ])('says whether an approver device is required: %s', async (_what, effective, text) => {
    getPolicyMock.mockResolvedValue(inForce(effective));
    render(<OrgApprovalSecurityTab />);
    expect((await screen.findByTestId('approval-security-device')).textContent).toMatch(text);
  });

  it('says whose rule it is, and links the editor for somebody who can open it', async () => {
    const { rerender } = render(<OrgApprovalSecurityTab />);
    expect(await screen.findByTestId('approval-security-scope-note')).toHaveTextContent(/for every organization.*only in Partner settings/);
    expect(screen.queryByRole('link')).toBeNull();
    rerender(<OrgApprovalSecurityTab canOpenPartnerSettings />);
    const link = screen.getByRole('link', { name: 'Open approval security in Partner settings' });
    expect(link).toHaveAttribute('href', '/settings/partner#approval-security');
    expect(tabFromHash(new URL((link as HTMLAnchorElement).href).hash)).toBe('security');
  });

  it('a failed read offers Retry, and Retry brings the value', async () => {
    getPolicyMock.mockRejectedValueOnce(new Error('boom'));
    render(<OrgApprovalSecurityTab />);
    fireEvent.click(await screen.findByTestId('approval-security-error-retry'));
    expect(await screen.findByTestId('approval-security-device')).toBeTruthy();
  });

  it('says so to a person who may not read the rule, without asking for it', async () => {
    user.current = { permissions: [{ resource: 'organizations', action: 'read' }] };
    render(<OrgApprovalSecurityTab />);
    expect(await screen.findByTestId('approval-security-denied')).toBeTruthy();
    expect(getPolicyMock).not.toHaveBeenCalled();
  });

  it('does not show the platform default as the rule to an administrator without a partner', async () => {
    tokens.current = { accessToken: `x.${btoa(JSON.stringify({ scope: 'system', partnerId: null, orgId: null }))}.x` };
    getPolicyMock.mockResolvedValue(inForce({ source: 'platform_default' }));
    render(<OrgApprovalSecurityTab canOpenPartnerSettings />);
    expect(await screen.findByTestId('approval-security-no-partner')).toHaveTextContent(/belongs to no partner/);
    // Nor what the card says about the person's own partner.
    expect(screen.queryByTestId('approval-security-scope-note')).toBeNull();
    expect(screen.queryByTestId('approval-security-partner-link')).toBeNull();
    expect(getPolicyMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('approval-security-device')).toBeNull();
  });
});
