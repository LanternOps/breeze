import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #13279: a critical (L4) approve needs a fresh account re-authentication (the
 * account password or an authenticator code) on top of the approver-device
 * proof. The approvals inbox collected it (#13133); the chat approval card did
 * not, so a critical self-approve from chat could only be finished on another
 * page. The card now asks for it in place once the server says it is needed.
 */

const decideIntentApproval = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({
  user: null as null | { mfaEnabled: boolean; mfaMethod: string | null; totpEnrolled?: boolean; hasPassword?: boolean },
}));
const refreshProfile = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('@/lib/intentApprovals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/intentApprovals')>();
  return { ...actual, decideIntentApproval: (...args: unknown[]) => decideIntentApproval(...args) };
});
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (state: typeof authState) => unknown) => select(authState), {
    getState: () => authState,
  }),
  fetchAndApplyPreferences: refreshProfile,
}));

import AiApprovalDialog from './AiApprovalDialog';
import { CeremonyError } from '@/lib/intentApprovals';
import { ActionError } from '@/lib/runAction';

const REAUTH_REQUIRED = () => new ActionError('reauth_required', 401, undefined, { error: 'reauth_required' });
const CREDENTIALS_REFUSED = () =>
  new ActionError('Invalid credentials', 401, 'invalid_credentials', {
    error: 'Invalid credentials',
    message: 'Invalid credentials',
    code: 'invalid_credentials',
  });
const PASSWORD_THROTTLED = () =>
  new ActionError('Too many attempts', 429, undefined, {
    error: 'Too many attempts',
    message: 'Too many attempts',
    retryAfter: 300,
  });
const CODE_THROTTLED = () =>
  new ActionError('Too many codes', 429, 'mfa_check_throttled', { error: 'Too many codes', code: 'mfa_check_throttled' });

/** A decide that sends its POST (so the secret was spent) and is then refused. */
function sendThenReject(err: unknown) {
  decideIntentApproval.mockImplementationOnce(async (...args: unknown[]) => {
    (args[4] as { onCodeSent?: () => void } | undefined)?.onCodeSent?.();
    throw err;
  });
}
function sendThenResolve(outcome: string) {
  decideIntentApproval.mockImplementationOnce(async (...args: unknown[]) => {
    (args[4] as { onCodeSent?: () => void } | undefined)?.onCodeSent?.();
    return outcome;
  });
}
const lastOpts = () => decideIntentApproval.mock.calls.at(-1)?.[4] as Record<string, unknown> | undefined;

const props = {
  toolName: 'execute_command',
  description: 'Execute a command on host-1',
  input: { deviceId: 'device-1' },
  onApprove: vi.fn(),
  onReject: vi.fn(),
  intentBacked: true,
  selfApprovalRequestId: 'ap-1',
  approvalScope: 'four_eyes' as const,
};

/** Approve once without the field and get `reauth_required`: the field opens. */
async function openReauthField() {
  decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
  fireEvent.click(screen.getByTestId('ai-approval-approve'));
  await screen.findByTestId('approval-reauth-field-ap-1');
}

beforeEach(() => {
  vi.clearAllMocks();
  decideIntentApproval.mockReset();
  decideIntentApproval.mockResolvedValue('decided');
  authState.user = { mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true, hasPassword: true };
});

describe('AiApprovalDialog — critical re-auth (#13279)', () => {
  it('a non-critical approve shows no field and sends no password or code', async () => {
    const onIntentDecided = vi.fn();
    render(<AiApprovalDialog {...props} onIntentDecided={onIntentDecided} />);
    expect(screen.queryByTestId('approval-reauth-field-ap-1')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledTimes(1);
    expect(lastOpts()?.reauthPassword).toBeUndefined();
    expect(lastOpts()?.mfaCode).toBeUndefined();
    expect(screen.queryByTestId('approval-reauth-field-ap-1')).toBeNull();
  });

  it('reauth_required asks for the password in place; the retry sends it and succeeds', async () => {
    const onIntentDecided = vi.fn();
    render(<AiApprovalDialog {...props} onIntentDecided={onIntentDecided} />);
    await openReauthField();

    const error = screen.getByTestId('ai-approval-error');
    expect(error).toHaveTextContent(/critical request/i);
    expect(error).not.toHaveTextContent(/approvals page/i);
    const field = screen.getByTestId('approval-reauth-password-ap-1');
    expect(field).toHaveAttribute('type', 'password');
    // Nothing typed yet: Approve waits for it.
    expect(screen.getByTestId('ai-approval-approve')).toBeDisabled();

    fireEvent.change(field, { target: { value: ' hunter2 ' } });
    sendThenResolve('decided');
    fireEvent.click(screen.getByTestId('ai-approval-approve'));

    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(decideIntentApproval).toHaveBeenCalledTimes(2);
    expect(decideIntentApproval).toHaveBeenLastCalledWith(
      'ap-1',
      'approve',
      undefined,
      'four_eyes',
      expect.objectContaining({ reauthPassword: ' hunter2 ' }),
    );
    expect(lastOpts()?.mfaCode).toBeUndefined();
    // The card settles; the secret is gone with the field.
    expect(screen.queryByTestId('approval-reauth-field-ap-1')).toBeNull();
  });

  it('passes copy for reauth_required that asks for the re-auth, not one that sends the approver away', async () => {
    render(<AiApprovalDialog {...props} />);
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(1));
    expect(lastOpts()?.reauthRequiredMessage).toMatch(/critical request.*password or a code/i);
    expect(lastOpts()?.reauthRequiredMessage).not.toMatch(/approvals page/i);
  });

  it('switching to the authenticator code sends it as the code', async () => {
    const onIntentDecided = vi.fn();
    render(<AiApprovalDialog {...props} onIntentDecided={onIntentDecided} />);
    await openReauthField();
    fireEvent.click(screen.getByTestId('approval-reauth-switch-ap-1'));
    fireEvent.change(screen.getByTestId('approval-reauth-code-ap-1'), { target: { value: ' 123456 ' } });
    sendThenResolve('decided');
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(onIntentDecided).toHaveBeenCalled());
    expect(lastOpts()).toEqual(expect.objectContaining({ mfaCode: '123456' }));
    expect(lastOpts()?.reauthPassword).toBeUndefined();
  });

  it('a wrong password says so and is cleared, not kept for the retry', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-ap-1'), { target: { value: 'wrong' } });
    sendThenReject(CREDENTIALS_REFUSED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));

    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/password was not accepted/i));
    expect(screen.getByTestId('ai-approval-error')).not.toHaveTextContent(/each code works once/i);
    expect(screen.getByTestId('approval-reauth-password-ap-1')).toHaveValue('');
    expect(screen.getByTestId('ai-approval-approve')).toBeDisabled();
  });

  it('a wrong code says so and is cleared', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.click(screen.getByTestId('approval-reauth-switch-ap-1'));
    fireEvent.change(screen.getByTestId('approval-reauth-code-ap-1'), { target: { value: '000000' } });
    sendThenReject(CREDENTIALS_REFUSED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));

    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/code was not accepted/i));
    expect(screen.getByTestId('approval-reauth-code-ap-1')).toHaveValue('');
  });

  it('too many password attempts shows the lockout copy', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-ap-1'), { target: { value: 'pw' } });
    sendThenReject(PASSWORD_THROTTLED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/too many password attempts/i));
    expect(screen.getByTestId('approval-reauth-password-ap-1')).toHaveValue('');
  });

  it('too many codes shows the code throttle copy', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.click(screen.getByTestId('approval-reauth-switch-ap-1'));
    fireEvent.change(screen.getByTestId('approval-reauth-code-ap-1'), { target: { value: '123456' } });
    sendThenReject(CODE_THROTTLED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/too many codes were tried/i));
  });

  it('an expired request after the password was sent shows the expiry copy and clears it', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-ap-1'), { target: { value: 'pw' } });
    sendThenReject(new ActionError('expired', 410, undefined, { error: 'expired' }));
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/expired before it could be decided/i));
    expect(screen.queryByTestId('approval-reauth-field-ap-1')).toBeNull();
  });

  it('a cancelled passkey scan (nothing sent) keeps the typed password for the retry', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-ap-1'), { target: { value: 'pw' } });
    decideIntentApproval.mockRejectedValueOnce(
      new CeremonyError(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' })),
    );
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await waitFor(() => expect(screen.getByTestId('ai-approval-error')).toHaveTextContent(/verification/i));
    expect(screen.getByTestId('approval-reauth-password-ap-1')).toHaveValue('pw');
  });

  it('deny never carries the typed password', async () => {
    render(<AiApprovalDialog {...props} />);
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-ap-1'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('ai-approval-deny'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(2));
    expect(decideIntentApproval).toHaveBeenLastCalledWith('ap-1', 'deny', undefined, 'four_eyes');
  });

  it('an account with neither a password nor an authenticator app is told how to get one', async () => {
    authState.user = { mfaEnabled: false, mfaMethod: null, totpEnrolled: false, hasPassword: false };
    render(<AiApprovalDialog {...props} />);
    decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    await screen.findByTestId('approval-reauth-unavailable-ap-1');
    expect(screen.queryByTestId('approval-reauth-field-ap-1')).toBeNull();
    expect(screen.getByTestId('ai-approval-approve')).toBeDisabled();
  });

  describe('where the focus goes', () => {
    /** Presses Approve; the answer comes when the test says so. */
    function pressApprove() {
      let refuse: (err: unknown) => void = () => {};
      decideIntentApproval.mockImplementationOnce((...args: unknown[]) => {
        (args[4] as { onCodeSent?: () => void } | undefined)?.onCodeSent?.();
        return new Promise((_resolve, reject) => { refuse = reject; });
      });
      const approve = screen.getByTestId('ai-approval-approve');
      approve.focus();
      fireEvent.click(approve);
      return (err: unknown) => act(async () => { refuse(err); });
    }
    const field = () => screen.getByTestId('approval-reauth-password-ap-1');

    it('into the field once the password is asked for', async () => {
      render(<AiApprovalDialog {...props} />);
      await pressApprove()(REAUTH_REQUIRED());
      expect(field()).toHaveFocus();
    });

    it('back into the field after a password that was not accepted', async () => {
      render(<AiApprovalDialog {...props} />);
      await pressApprove()(REAUTH_REQUIRED());
      fireEvent.change(field(), { target: { value: 'wrong' } });
      await pressApprove()(CREDENTIALS_REFUSED());
      expect(field()).toHaveFocus();
    });

    it('nowhere when the person went on meanwhile', async () => {
      render(<><AiApprovalDialog {...props} /><textarea data-testid="composer" /></>);
      const refuse = pressApprove();
      act(() => screen.getByTestId('composer').focus());
      await refuse(REAUTH_REQUIRED());
      expect(field()).toBeInTheDocument();
      expect(screen.getByTestId('composer')).toHaveFocus();
    });

    it('nowhere after an error that asks for nothing', async () => {
      render(<AiApprovalDialog {...props} />);
      await pressApprove()(new ActionError('boom', 500));
      expect(screen.getByTestId('ai-approval-approve')).toHaveFocus();
    });
  });
});

describe('AiApprovalDialog — an account with nothing to confirm with', () => {
  beforeEach(() => { authState.user = { mfaEnabled: false, mfaMethod: null, totpEnrolled: false, hasPassword: false }; });

  it('says only how to get a factor, not to confirm with a password', async () => {
    render(<AiApprovalDialog {...props} />);
    decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
    fireEvent.click(screen.getByTestId('ai-approval-approve'));
    const notice = await screen.findByTestId('approval-reauth-unavailable-ap-1');
    expect(notice.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByTestId('ai-approval-error')).toBeNull();
  });
});
