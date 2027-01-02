import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getPolicyMock, putPolicyMock, runActionMock } = vi.hoisted(() => ({
  getPolicyMock: vi.fn(),
  putPolicyMock: vi.fn(),
  runActionMock: vi.fn(),
}));

vi.mock('../../stores/authenticatorPolicy', () => ({
  getAuthenticatorPolicyState: getPolicyMock,
  putAuthenticatorPolicy: putPolicyMock,
}));
vi.mock('../../lib/runAction', () => ({
  runAction: runActionMock,
  ActionError: class ActionError extends Error {},
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const user = vi.hoisted(() => ({ current: {} as { permissions?: { resource: string; action: string }[]; canManagePartnerWide?: boolean } }));
vi.mock('@/stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: user.current }), { getState: () => ({ user: user.current }) }),
}));

import PartnerApprovalSecurityCard from './PartnerApprovalSecurityCard';
import { UnsavedFormsContext } from './unsavedForms';

const scrollMock = vi.hoisted(() => vi.fn());
vi.mock('../../lib/scrollWithin', () => ({ scrollWithinNearest: scrollMock }));

const PLATFORM_DEFAULT = { enforceFrom: '2026-11-05T00:00:00.000Z', enforcedTiers: ['high', 'critical'] };

function inheritingState(defaultNotice: 'upcoming' | 'active' = 'upcoming') {
  return {
    policy: { floorOverrides: {}, requireEnrollment: null, enforceFrom: null },
    effective: {
      source: 'platform_default',
      mode: defaultNotice === 'active' ? 'enforcing' : 'grace',
      requireEnrollment: true,
      enforceFrom: '2026-11-05T00:00:00.000Z',
      enforcedTiers: ['high', 'critical'],
      defaultNotice,
    },
    platformDefault: PLATFORM_DEFAULT,
  };
}

function explicitState(requireEnrollment: boolean, enforceFrom: string | null = null) {
  return {
    policy: { floorOverrides: {}, requireEnrollment, enforceFrom },
    effective: {
      source: 'explicit',
      mode: requireEnrollment ? 'enforcing' : 'off',
      requireEnrollment,
      enforceFrom,
      enforcedTiers: ['low', 'medium', 'high', 'critical'],
      defaultNotice: null,
    },
    platformDefault: PLATFORM_DEFAULT,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  user.current = { permissions: [{ resource: 'users', action: 'read' }, { resource: 'users', action: 'write' }], canManagePartnerWide: true };
  window.location.hash = '';
  getPolicyMock.mockResolvedValue(inheritingState());
  runActionMock.mockImplementation(async (opts: { request: () => Promise<unknown> }) => opts.request());
  putPolicyMock.mockResolvedValue({ ok: true });
});

describe('PartnerApprovalSecurityCard', () => {
  it('the message after saving says that every organization follows the rule', async () => {
    render(<PartnerApprovalSecurityCard />);
    fireEvent.click(await screen.findByTestId('save-approval-security'));
    await waitFor(() => expect(runActionMock).toHaveBeenCalled());
    expect(runActionMock.mock.calls[0]![0].successMessage).toMatch(/every organization under your partner account/i);
  });

  it('tells the page about unsaved edits, and of none after a value is put back or saved', async () => {
    const onDirty = vi.fn();
    render(
      <UnsavedFormsContext.Provider value={(_id, dirty) => onDirty(dirty)}>
        <PartnerApprovalSecurityCard />
      </UnsavedFormsContext.Provider>,
    );
    fireEvent.change(await screen.findByTestId('level-low'), { target: { value: '2' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '1' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);
    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '2' } });
    getPolicyMock.mockResolvedValue({ ...inheritingState(), policy: { floorOverrides: { low: 2 }, requireEnrollment: null, enforceFrom: null } });
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
  });

  it('a read from an earlier save never replaces the form of a later one', async () => {
    render(<PartnerApprovalSecurityCard />);
    await screen.findByTestId('level-low');
    let first: (state: unknown) => void = () => {};
    getPolicyMock.mockReturnValueOnce(new Promise((resolve) => { first = resolve; }));
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('save-approval-security')).toBeEnabled());
    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '2' } });
    let failSecond: (error: Error) => void = () => {};
    putPolicyMock.mockReturnValueOnce(new Promise((_, reject) => { failSecond = reject; }));
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await act(async () => { first(inheritingState()); });
    await act(async () => { failSecond(new Error('refused')); });
    expect(screen.getByTestId('level-low')).toHaveValue('2');
  });

  it('keeps what was chosen while the saved policy is read again', async () => {
    render(<PartnerApprovalSecurityCard />);
    await screen.findByTestId('level-low');
    let answer: (state: unknown) => void = () => {};
    getPolicyMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '2' } });
    await act(async () => { answer(inheritingState()); });
    expect(screen.getByTestId('level-low')).toHaveValue('2');
  });

  it('loads the policy and renders a per-tier control for all four tiers', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => expect(screen.getByTestId('partner-approval-security-card')).toBeTruthy());
    for (const tier of ['low', 'medium', 'high', 'critical']) {
      expect(screen.getByTestId(`level-${tier}`)).toBeTruthy();
    }
  });

  it('does not offer assurance levels below the Breeze floor (raise-only)', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('level-critical'));
    // critical floor is L4 → the only option offered is 4
    const criticalSelect = screen.getByTestId('level-critical') as HTMLSelectElement;
    const options = Array.from(criticalSelect.options).map((o) => o.value);
    expect(options).toEqual(['4']);
    // high floor is L3 → options are 3 and 4 only
    const highSelect = screen.getByTestId('level-high') as HTMLSelectElement;
    expect(Array.from(highSelect.options).map((o) => o.value)).toEqual(['3', '4']);
  });

  it('disables levels no approver device can reach for a tier', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('level-high'));
    const enabled = (tier: string) =>
      Array.from((screen.getByTestId(`level-${tier}`) as HTMLSelectElement).options)
        .filter((o) => !o.disabled)
        .map((o) => o.value);
    expect(enabled('low')).toEqual(['1', '2']);
    expect(enabled('medium')).toEqual(['2']);
    expect(enabled('high')).toEqual(['3']);
    expect(enabled('critical')).toEqual(['4']);
    expect(screen.getByTestId('floor-unreachable-hint')).toBeTruthy();
  });

  it('with no explicit choice: shows "Platform default" selected and the inherited value with its source', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('enforcement-choice'));
    expect((screen.getByTestId('enforcement-choice') as HTMLSelectElement).value).toBe('inherit');
    const inherited = screen.getByTestId('enforcement-inherited');
    expect(inherited.textContent).toMatch(/platform default/i);
    expect(inherited.textContent).toMatch(/high/i);
    expect(inherited.textContent).toMatch(/2026/);
    // The grace-date input only applies to an explicit Required choice.
    expect(screen.queryByTestId('enforce-from')).toBeNull();
  });

  it('with no explicit choice before the date: shows the upcoming default-enforcement notice', async () => {
    render(<PartnerApprovalSecurityCard />);
    const notice = await screen.findByTestId('approver-assurance-default-notice');
    expect(notice.getAttribute('data-state')).toBe('upcoming');
    expect(notice.textContent).toMatch(/2026/);
    expect(notice.textContent).toMatch(/approver device/i);
  });

  it('with no explicit choice after the date: the notice explains why approvals ask for a device', async () => {
    getPolicyMock.mockResolvedValue(inheritingState('active'));
    render(<PartnerApprovalSecurityCard />);
    const notice = await screen.findByTestId('approver-assurance-default-notice');
    expect(notice.getAttribute('data-state')).toBe('active');
  });

  it('with an explicit "not required" choice: selected as such, no default notice', async () => {
    getPolicyMock.mockResolvedValue(explicitState(false));
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('enforcement-choice'));
    expect((screen.getByTestId('enforcement-choice') as HTMLSelectElement).value).toBe('not_required');
    expect(screen.queryByTestId('approver-assurance-default-notice')).toBeNull();
    expect(screen.queryByTestId('enforcement-inherited')).toBeNull();
  });

  it('saves Required with the edited floor and grace date', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('save-approval-security'));

    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '2' } });
    fireEvent.change(screen.getByTestId('enforcement-choice'), { target: { value: 'required' } });
    fireEvent.change(screen.getByTestId('enforce-from'), { target: { value: '2026-12-01' } });
    fireEvent.click(screen.getByTestId('save-approval-security'));

    await waitFor(() => expect(putPolicyMock).toHaveBeenCalled());
    const saved = putPolicyMock.mock.calls[0][0];
    expect(saved.floorOverrides.low).toBe(2);
    expect(saved.requireEnrollment).toBe(true);
    expect(saved.enforceFrom).toMatch(/^2026-12-01/);
  });

  it('saving without touching the enforcement choice keeps it blank (inherit), not "not required"', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('save-approval-security'));
    fireEvent.change(screen.getByTestId('level-low'), { target: { value: '2' } });
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(putPolicyMock).toHaveBeenCalled());
    expect(putPolicyMock.mock.calls[0][0]).toMatchObject({ requireEnrollment: null, enforceFrom: null });
  });

  it('saves an explicit "not required" choice as false and reloads the effective state', async () => {
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('save-approval-security'));
    fireEvent.change(screen.getByTestId('enforcement-choice'), { target: { value: 'not_required' } });
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(putPolicyMock).toHaveBeenCalled());
    expect(putPolicyMock.mock.calls[0][0]).toMatchObject({ requireEnrollment: false, enforceFrom: null });
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalledTimes(2));
  });

  it('switching back to Platform default saves a blank choice', async () => {
    getPolicyMock.mockResolvedValue(explicitState(true, '2026-10-01T00:00:00.000Z'));
    render(<PartnerApprovalSecurityCard />);
    await waitFor(() => screen.getByTestId('enforcement-choice'));
    fireEvent.change(screen.getByTestId('enforcement-choice'), { target: { value: 'inherit' } });
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(putPolicyMock).toHaveBeenCalled());
    expect(putPolicyMock.mock.calls[0][0]).toMatchObject({ requireEnrollment: null, enforceFrom: null });
  });

  it('a failed read offers Retry, and Retry brings the rule', async () => {
    getPolicyMock.mockRejectedValueOnce(new Error('boom'));
    render(<PartnerApprovalSecurityCard />);
    expect(await screen.findByTestId('partner-approval-security-error')).toHaveTextContent('Failed to load approval-security policy.');
    expect(screen.queryByTestId('save-approval-security')).toBeNull();
    fireEvent.click(screen.getByTestId('partner-approval-security-error-retry'));
    expect(await screen.findByTestId('level-low')).toHaveValue('1');
    expect(screen.queryByTestId('partner-approval-security-error')).toBeNull();
  });

  it('an answer without a rule counts as not read', async () => {
    getPolicyMock.mockResolvedValue({ data: [] });
    render(<PartnerApprovalSecurityCard />);
    expect(await screen.findByTestId('partner-approval-security-error')).toBeTruthy();
  });

  it.each([
    ['without users:write', { permissions: [{ resource: 'users', action: 'read' }], canManagePartnerWide: true }],
    ['who does not manage every organization', { permissions: [{ resource: '*', action: '*' }], canManagePartnerWide: false }],
  ])('a person %s sees the rule but cannot change it', async (_who, who) => {
    user.current = who;
    render(<PartnerApprovalSecurityCard />);
    expect(await screen.findByTestId('level-low')).toBeDisabled();
    expect(screen.getByTestId('enforcement-choice')).toBeDisabled();
    expect(screen.getByTestId('save-approval-security')).toBeDisabled();
    expect(screen.getByTestId('settings-read-only')).toBeTruthy();
  });

  it('does not ask for the rule for a person who may not read it, and says so', async () => {
    user.current = { permissions: [{ resource: 'organizations', action: 'read' }], canManagePartnerWide: true };
    render(<PartnerApprovalSecurityCard />);
    expect(await screen.findByTestId('partner-approval-security-denied')).toBeTruthy();
    expect(getPolicyMock).not.toHaveBeenCalled();
  });

  it('drops the notice of the platform default once another rule is saved, also when the read after it fails', async () => {
    render(<PartnerApprovalSecurityCard />);
    await screen.findByTestId('approver-assurance-default-notice');
    getPolicyMock.mockRejectedValue(new Error('down'));
    fireEvent.change(screen.getByTestId('enforcement-choice'), { target: { value: 'not_required' } });
    fireEvent.click(screen.getByTestId('save-approval-security'));
    await waitFor(() => expect(getPolicyMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('approver-assurance-default-notice')).toBeNull());
    expect(screen.getByTestId('enforcement-choice')).toHaveValue('not_required');
  });

  it('comes into view when the address names it, and only then', async () => {
    scrollMock.mockImplementation(() => { expect(screen.getByTestId('level-low')).toBeInTheDocument(); return true; });
    const { unmount } = render(<PartnerApprovalSecurityCard />);
    await screen.findByTestId('level-low');
    expect(scrollMock).not.toHaveBeenCalled();
    unmount();
    window.location.hash = '#approval-security';
    render(<PartnerApprovalSecurityCard />);
    await screen.findByTestId('level-low');
    expect(scrollMock).toHaveBeenCalledTimes(1);
    expect(scrollMock).toHaveBeenCalledWith(screen.getByTestId('partner-approval-security-card'), { block: 'start' });
  });
});
