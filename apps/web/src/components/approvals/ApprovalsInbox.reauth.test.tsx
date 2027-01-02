import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { ActionError } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';

/**
 * #13133: a critical (L4) approve needs a fresh account re-authentication on
 * top of the approver-device proof — the account password or a code from the
 * approver's authenticator app. Before this, no inbox control collected it,
 * so every critical approve came back 401 `reauth_required` and read as a
 * failed scan the approver could only retry into the same refusal.
 */

const intentApprovalsMock = vi.hoisted(() => ({ decide: vi.fn() }));
const authState = vi.hoisted(() => ({
  user: null as null | { mfaEnabled: boolean; mfaMethod: string | null; totpEnrolled?: boolean; hasPassword?: boolean },
}));
const refreshProfileMock = vi.hoisted(() => vi.fn(async () => undefined));
const navigateToMock = vi.hoisted(() => vi.fn());
const authenticatorMock = vi.hoisted(() => ({
  getApprovalAssertion: vi.fn(),
  getBatchApprovalAssertion: vi.fn(),
  listApproverDevices: vi.fn(),
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (state: typeof authState) => unknown) => select(authState), {
    getState: () => authState,
  }),
  fetchAndApplyPreferences: refreshProfileMock,
}));
vi.mock('@monaco-editor/react', () => ({ default: ({ value }: { value: string }) => <pre>{value}</pre>, loader: { config: vi.fn() } }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../stores/authenticator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/authenticator')>()),
  ...authenticatorMock,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: false, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/lib/intentApprovals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/intentApprovals')>();
  return {
    ...actual,
    decideIntentApproval: (...args: unknown[]) => intentApprovalsMock.decide(...args),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const pendingApproval = {
  id: 'approval-1',
  requestingClientLabel: 'Helpdesk Copilot',
  requestingMachineLabel: 'TECH-LAPTOP',
  actionLabel: 'Restart accounting server',
  actionToolName: 'restart_device',
  actionArguments: {},
  riskTier: 'high',
  riskSummary: 'Interrupts active sessions',
  customerTenant: null,
  status: 'pending',
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  executionId: null,
  intentId: 'intent-1',
  approvalScope: 'four_eyes',
  isRecursive: false,
  createdAt: '2026-08-23T12:00:00.000Z',
  origin: 'human',
  agentName: null,
  orgId: 'org-1',
  orgName: 'Acme Dental',
  action: null,
  targetDevice: null,
};

const agentCard = (id: string) => ({
  ...pendingApproval,
  id,
  intentId: `intent-${id}`,
  origin: 'ai_agent',
  agentName: 'Patch Sweep',
  approvalScope: 'supervised',
  actionToolName: 'manage_patches',
  action: 'install',
  actionArguments: { action: 'install' },
  targetDevice: { id: `device-${id}`, hostname: `HOST-${id}` },
});
const GROUP_KEY = 'org-1--manage_patches--install';

const MFA_REQUIRED = () =>
  new ActionError('MFA required', 403, 'MFA_REQUIRED', { error: 'MFA required', code: 'MFA_REQUIRED' });
const CODE_REFUSED = () =>
  new ActionError('Invalid credentials', 401, 'invalid_credentials', {
    error: 'Invalid credentials',
    message: 'Invalid credentials',
    code: 'invalid_credentials',
  });

const criticalCard = { ...pendingApproval, riskTier: 'critical' };
const REAUTH_REQUIRED = () => new ActionError('reauth_required', 401, undefined, { error: 'reauth_required' });
const PASSWORD_REFUSED = () =>
  new ActionError('Invalid credentials', 401, 'invalid_credentials', {
    error: 'Invalid credentials',
    message: 'Invalid credentials',
    code: 'invalid_credentials',
  });

function sendSecretThenReject(err: unknown) {
  intentApprovalsMock.decide.mockImplementationOnce(async (...args: unknown[]) => {
    (args[4] as { onCodeSent?: () => void } | undefined)?.onCodeSent?.();
    throw err;
  });
}

const lastOpts = () =>
  intentApprovalsMock.decide.mock.calls.at(-1)?.[4] as Record<string, unknown> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  refreshProfileMock.mockReset();
  refreshProfileMock.mockResolvedValue(undefined);
  authState.user = { mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true, hasPassword: true };
  intentApprovalsMock.decide.mockResolvedValue('decided');
  authenticatorMock.listApproverDevices.mockResolvedValue([{ id: 'device-1', kind: 'webauthn_platform' }]);
  authenticatorMock.getApprovalAssertion.mockResolvedValue({ type: 'webauthn_platform', credentialId: 'c' });
  authenticatorMock.getBatchApprovalAssertion.mockResolvedValue({ type: 'webauthn_platform', credentialId: 'c' });
  fetchMock.mockResolvedValue(response({ approvals: [criticalCard], nextCursor: null }));
});

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox — critical re-auth (#13133)', () => {
  it('a critical four-eyes card asks for the password up front and sends it with the approve', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    const field = screen.getByTestId('approval-reauth-password-approval-1');
    expect(field).toHaveAttribute('type', 'password');
    expect(field).toHaveAttribute('autocomplete', 'current-password');
    expect(screen.getByTestId('approval-approve-approval-1')).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(field, { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));

    await waitFor(() => expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(1));
    expect(intentApprovalsMock.decide).toHaveBeenLastCalledWith(
      'approval-1',
      'approve',
      undefined,
      'four_eyes',
      expect.objectContaining({ reauthPassword: 'hunter2' }),
    );
    expect(lastOpts()?.mfaCode).toBeUndefined();
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('switching to the authenticator code sends it as the code (it also re-authenticates)', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    fireEvent.click(screen.getByTestId('approval-reauth-switch-approval-1'));
    const code = screen.getByTestId('approval-reauth-code-approval-1');
    expect(code).toHaveAttribute('autocomplete', 'one-time-code');

    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));

    await waitFor(() => expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(1));
    expect(lastOpts()).toEqual(expect.objectContaining({ mfaCode: '123456' }));
    expect(lastOpts()?.reauthPassword).toBeUndefined();
  });

  it('a non-critical card shows no re-auth field', async () => {
    fetchMock.mockResolvedValue(response({ approvals: [pendingApproval], nextCursor: null }));
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    expect(screen.queryByTestId('approval-reauth-field-approval-1')).toBeNull();
  });

  it('a reauth_required refusal opens the field with copy that asks for it, not a failed-scan "try again"', async () => {
    // A supervised critical card goes without the field first (the server
    // only demands re-auth once a proof is involved).
    fetchMock.mockResolvedValue(
      response({ approvals: [{ ...criticalCard, approvalScope: 'supervised' }], nextCursor: null }),
    );
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    expect(screen.queryByTestId('approval-reauth-field-approval-1')).toBeNull();
    intentApprovalsMock.decide.mockRejectedValueOnce(REAUTH_REQUIRED());
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));

    const error = await screen.findByTestId('approval-error-approval-1');
    expect(error).toHaveTextContent(/critical request/i);
    expect(error).not.toHaveTextContent(/canceled or failed/i);
    const field = await screen.findByTestId('approval-reauth-password-approval-1');
    expect(navigateToMock).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    await waitFor(() => expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(2));
    expect(lastOpts()).toEqual(expect.objectContaining({ reauthPassword: 'hunter2' }));
  });

  it('passes its own reauth_required copy so the toast does not send the approver elsewhere', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    await waitFor(() => expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(1));
    expect(lastOpts()?.reauthRequiredMessage).toMatch(/critical request.*password or a code/i);
  });

  it('a refused password says so, and the password is not kept for the retry', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    sendSecretThenReject(PASSWORD_REFUSED());
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));

    const error = await screen.findByTestId('approval-error-approval-1');
    expect(error).toHaveTextContent(/password was not accepted/i);
    expect(error).not.toHaveTextContent(/each code works once/i);
    expect(screen.getByTestId('approval-reauth-password-approval-1')).toHaveValue('');
  });

  it('a cancelled scan (nothing sent) keeps the typed password for the retry', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    intentApprovalsMock.decide.mockResolvedValueOnce('needs_device');
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    await screen.findByTestId('approval-error-approval-1');
    expect(screen.getByTestId('approval-reauth-password-approval-1')).toHaveValue('pw');
  });

  it('a passwordless (SSO) account with an authenticator app is offered the code only', async () => {
    authState.user = { mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true, hasPassword: false };
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    expect(screen.getByTestId('approval-reauth-code-approval-1')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-reauth-switch-approval-1')).toBeNull();
    expect(screen.queryByTestId('approval-reauth-password-approval-1')).toBeNull();
  });

  it('a passwordless account with no authenticator app is told how to get one, and nothing is sent', async () => {
    authState.user = { mfaEnabled: false, mfaMethod: null, totpEnrolled: false, hasPassword: false };
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    expect(screen.queryByTestId('approval-reauth-field-approval-1')).toBeNull();
    const notice = screen.getByTestId('approval-reauth-unavailable-approval-1');
    expect(notice).toHaveTextContent(/authenticator app/i);
    expect(notice.querySelector('a')).toHaveAttribute('href', '/settings/profile');
    expect(screen.getByTestId('approval-approve-approval-1')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    expect(intentApprovalsMock.decide).not.toHaveBeenCalled();
  });

  it('a deny never asks for or carries the re-auth', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    fireEvent.click(screen.getByTestId('approval-deny-approval-1'));
    fireEvent.click(await screen.findByTestId('approval-deny-confirm-approval-1'));
    await waitFor(() => expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(1));
    expect(intentApprovalsMock.decide.mock.calls[0][1]).toBe('deny');
    expect(intentApprovalsMock.decide.mock.calls[0][4]).toBeUndefined();
  });

  it('switching modes clears what was typed, so a password never shows in the code field', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByTestId('approval-reauth-switch-approval-1'));
    expect(screen.getByTestId('approval-reauth-code-approval-1')).toHaveValue('');
    fireEvent.change(screen.getByTestId('approval-reauth-code-approval-1'), { target: { value: '123456' } });
    fireEvent.click(screen.getByTestId('approval-reauth-switch-approval-1'));
    expect(screen.getByTestId('approval-reauth-password-approval-1')).toHaveValue('');
  });

  it.each([
    [
      'throttled',
      new ActionError('Too many attempts', 429, undefined, {
        error: 'Too many attempts', message: 'Too many attempts', retryAfter: 120,
      }),
      /too many password attempts/i,
    ],
    [
      'unavailable',
      new ActionError('Unavailable', 503, undefined, { error: 'Unavailable', message: 'Unavailable' }),
      /password can't be checked/i,
    ],
  ])('a %s password check has its own copy and clears the field', async (_label, err, copy) => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    sendSecretThenReject(err);
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    expect(await screen.findByTestId('approval-error-approval-1')).toHaveTextContent(copy);
    expect(screen.getByTestId('approval-reauth-password-approval-1')).toHaveValue('');
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a decide-core 503 with a machine token', new ActionError('x', 503, undefined, { error: 'audit_unavailable' })],
    ['a global rate-limit 429', new ActionError('x', 429, undefined, { error: 'Too many requests' })],
  ])('%s after a password is not blamed on the password', async (_label, err) => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    sendSecretThenReject(err);
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    const error = await screen.findByTestId('approval-error-approval-1');
    expect(error).not.toHaveTextContent(/password/i);
    expect(navigateToMock).not.toHaveBeenCalled();
  });

  it('a second reauth_required after a password keeps asking for the re-auth', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    sendSecretThenReject(REAUTH_REQUIRED());
    fireEvent.change(screen.getByTestId('approval-reauth-password-approval-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('approval-approve-approval-1'));
    expect(await screen.findByTestId('approval-error-approval-1')).toHaveTextContent(/critical request/i);
    expect(screen.getByTestId('approval-reauth-password-approval-1')).toBeInTheDocument();
  });
});

describe('ApprovalsInbox — Enter in the field (WA5)', () => {
  const password = () => screen.findByTestId('approval-reauth-password-approval-1');
  const enter = (field: HTMLElement, more: object = {}) => fireEvent.keyDown(field, { key: 'Enter', ...more });

  it('sends the approve once, also when it is pressed again while that is on its way', async () => {
    intentApprovalsMock.decide.mockReturnValue(new Promise(() => {}));
    render(<ApprovalsInbox />);
    const field = await password();
    fireEvent.change(field, { target: { value: 'hunter2' } });
    enter(field);
    enter(field);
    expect(intentApprovalsMock.decide).toHaveBeenCalledTimes(1);
    expect(intentApprovalsMock.decide).toHaveBeenLastCalledWith('approval-1', 'approve', undefined, 'four_eyes', expect.objectContaining({ reauthPassword: 'hunter2' }));
  });

  it('sends nothing from an empty field, with another key, while it is held down, or from the button beside it', async () => {
    render(<ApprovalsInbox />);
    const field = await password();
    enter(field);
    fireEvent.change(field, { target: { value: 'hunter2' } });
    fireEvent.keyDown(field, { key: 'a' });
    enter(field, { repeat: true });
    // The Enter that confirms a text being composed.
    enter(field, { isComposing: true });
    enter(field, { keyCode: 229 });
    enter(screen.getByTestId('approval-reauth-switch-approval-1'));
    expect(intentApprovalsMock.decide).not.toHaveBeenCalled();
  });

  it('sends nothing while the script proposal is open: its window asks for the ticks', async () => {
    fetchMock.mockResolvedValue(response({ approvals: [{ ...criticalCard, actionToolName: 'run_script', actionArguments: { proposalId: 'p1' } }], nextCursor: null }));
    render(<ApprovalsInbox />);
    const field = await password();
    fireEvent.click(screen.getByTestId('approval-script-review-toggle-approval-1'));
    fireEvent.change(field, { target: { value: 'hunter2' } });
    enter(field);
    expect(intentApprovalsMock.decide).not.toHaveBeenCalled();
  });
});

const PROPOSAL = {
  proposal: {
    id: 'p1', status: 'reviewed', language: 'powershell', content: 'Restart-Service spooler', contentDigest: 'a'.repeat(64),
    goal: 'Restart the print spooler', expectedEffect: 'Spooler returns', rollbackNote: null, verification: { kind: 'service_running', name: 'spooler' },
    runAs: 'system', timeoutSeconds: 300, targetDeviceIds: ['d1'], basicHits: [], strictHits: [], touchClasses: ['services'], riskTier: 'critical',
    revision: 1, acknowledgedPatterns: [], intentId: 'intent-1', createdAt: '2026-08-23T12:00:00.000Z', expiresAt: '2099-08-23T12:00:00.000Z', promotedScriptId: null,
  },
  review: null,
  devices: [{ id: 'd1', hostname: 'HOST-1', osType: 'windows', status: 'online' }],
  executions: [], verification: { outcome: 'pending', verifiedAt: null, attempts: 0, detail: null },
  viewer: { canDecide: true, canAcknowledge: true, canPromote: false },
};

describe('ApprovalsInbox — a person without an approver device (WA5)', () => {
  const missing = () => screen.queryByTestId('approval-device-missing-approval-1');
  const field = () => screen.queryByTestId('approval-reauth-field-approval-1');

  it.each([
    ['none at all', []],
    ['only a phone', [{ id: 'phone-1', kind: 'mobile_hw_key' }]],
  ])('%s: is told to register one in place of being asked for the password', async (_name, devices) => {
    authenticatorMock.listApproverDevices.mockResolvedValue(devices);
    render(<ApprovalsInbox />);
    const notice = await screen.findByTestId('approval-device-missing-approval-1');
    expect(notice).toHaveTextContent('Register an approver device in your profile');
    expect(notice.querySelector('a')).toHaveAttribute('href', '/settings/profile');
    expect(field()).toBeNull();
    const approve = screen.getByTestId('approval-approve-approval-1');
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(approve).toHaveAccessibleDescription(/Register an approver device/);
    expect(screen.getByTestId('approval-deny-approval-1')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('is told the same by the Approve of the open script proposal, and nothing is sent', async () => {
    authenticatorMock.listApproverDevices.mockResolvedValue([]);
    fetchMock.mockImplementation(async (url) => (String(url).includes('script-proposals')
      ? response(PROPOSAL)
      : response({ approvals: [{ ...criticalCard, actionToolName: 'run_script', actionArguments: { proposalId: 'p1' } }], nextCursor: null })));
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-device-missing-approval-1');
    fireEvent.click(screen.getByTestId('approval-script-review-toggle-approval-1'));
    fireEvent.click(await screen.findByTestId('script-proposal-approve-button'));
    expect(await screen.findByTestId('approval-error-approval-1')).toHaveTextContent('Register an approver device');
    // Said once: as the error, no longer as the note.
    expect(missing()).toBeNull();
    expect(intentApprovalsMock.decide).not.toHaveBeenCalled();
  });

  it('is not asked for the password before it is known', async () => {
    let answer!: (devices: unknown[]) => void;
    authenticatorMock.listApproverDevices.mockReturnValue(new Promise((r) => { answer = r; }));
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-row-approval-1');
    expect(field()).toBeNull();
    expect(missing()).toBeNull();
    await act(async () => answer([{ id: 'device-1', kind: 'webauthn_platform' }]));
    expect(field()).toBeInTheDocument();
    expect(missing()).toBeNull();
  });

  it('who registered one in another tab gets the field on coming back', async () => {
    authenticatorMock.listApproverDevices.mockResolvedValue([]);
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-device-missing-approval-1');
    authenticatorMock.listApproverDevices.mockResolvedValue([{ id: 'device-1', kind: 'webauthn_platform' }]);
    fireEvent.focus(window);
    expect(await screen.findByTestId('approval-reauth-field-approval-1')).toBeInTheDocument();
    expect(missing()).toBeNull();
  });

  it('a list of devices that could not be read keeps the field', async () => {
    authenticatorMock.listApproverDevices.mockRejectedValue(new Error('offline'));
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-reauth-field-approval-1')).toBeInTheDocument();
    expect(missing()).toBeNull();
  });
});
