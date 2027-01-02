import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';

/**
 * #13279: a critical (L4) approve needs a fresh account re-authentication (the
 * account password or an authenticator code) on top of the approver-device
 * proof. The run card's inline step approvals had no field for it, so a
 * critical step could only be approved from the Approvals page. Each step now
 * asks for it in place once the server says it is needed.
 */

const fetchWithAuth = vi.hoisted(() => vi.fn());
const decideIntentApproval = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({
  user: null as null | { mfaEnabled: boolean; mfaMethod: string | null; totpEnrolled?: boolean; hasPassword?: boolean },
}));

vi.mock('@/stores/auth', () => ({
  fetchWithAuth,
  useAuthStore: Object.assign((select: (state: typeof authState) => unknown) => select(authState), {
    getState: () => authState,
  }),
  fetchAndApplyPreferences: vi.fn(async () => undefined),
}));
vi.mock('@/lib/intentApprovals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/intentApprovals')>()),
  decideIntentApproval,
}));
vi.mock('@/components/shared/Toast', () => ({ showToast }));

import AiRunCard from './AiRunCard';
import { ActionError } from '@/lib/runAction';

const RUN = '11111111-1111-4111-8111-111111111111';

const intent = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  status: 'pending_approval',
  actionName: `tool_${id}`,
  approvalScope: 'four_eyes',
  decidedVia: null,
  actionLabel: `Label ${id}`,
  approvalRequestId: `req-${id}`,
  ...over,
});
const awaiting = (intents: unknown[]) => ({
  ok: true,
  json: async () => ({
    data: { id: RUN, status: 'awaiting_approval', summary: null, computeCents: 0, costCents: 0, artifacts: [], intents },
  }),
});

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

async function renderCard() {
  render(<AiRunCard runId={RUN} initialStatus="running" run={undefined} />);
  await screen.findByTestId('ai-run-card-step-approve-a');
}
async function openReauthField() {
  decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
  fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
  await screen.findByTestId('approval-reauth-field-a');
}

beforeEach(() => {
  vi.clearAllMocks();
  decideIntentApproval.mockReset();
  decideIntentApproval.mockResolvedValue('decided');
  fetchWithAuth.mockResolvedValue(awaiting([intent('a'), intent('b')]));
  authState.user = { mfaEnabled: true, mfaMethod: 'totp', totpEnrolled: true, hasPassword: true };
});

describe('AiRunCard — critical re-auth on a step approval (#13279)', () => {
  it('a non-critical approve shows no field and sends no password or code', async () => {
    await renderCard();
    expect(screen.queryByTestId('approval-reauth-field-a')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(1));
    expect(decideIntentApproval).toHaveBeenLastCalledWith('req-a', 'approve', undefined, 'four_eyes', expect.any(Object));
    expect(lastOpts()?.reauthPassword).toBeUndefined();
    expect(lastOpts()?.mfaCode).toBeUndefined();
    expect(lastOpts()?.reauthRequiredMessage).toMatch(/critical request.*password or a code/i);
    expect(screen.queryByTestId('approval-reauth-field-a')).toBeNull();
  });

  it('reauth_required puts the person into the field it asks for, and says why', async () => {
    await renderCard();
    screen.getByTestId('ai-run-card-step-approve-a').focus();
    await openReauthField();
    const field = screen.getByTestId('approval-reauth-password-a');
    await waitFor(() => expect(field).toHaveFocus());
    expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/critical request/i);
    // The read behind the answer takes nothing away from the field.
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBeGreaterThan(1));
    expect(field).toHaveFocus();
  });

  it('Safari gives the pressed button no focus: the field is reached from what stands around it', async () => {
    await renderCard();
    const around = screen.getByTestId('ai-run-card').parentElement!;
    around.tabIndex = -1;
    around.focus();
    await openReauthField();
    await waitFor(() => expect(screen.getByTestId('approval-reauth-password-a')).toHaveFocus());
  });

  it('a late reauth_required leaves a person who went on where they are', async () => {
    await renderCard();
    let refuse!: (err: unknown) => void;
    decideIntentApproval.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    const approve = screen.getByTestId('ai-run-card-step-approve-a');
    approve.focus();
    fireEvent.click(approve);
    const other = screen.getByTestId('ai-run-card-step-deny-b');
    other.focus();
    await act(async () => refuse(REAUTH_REQUIRED()));
    expect(await screen.findByTestId('approval-reauth-field-a')).toBeInTheDocument();
    expect(other).toHaveFocus();
  });

  it('reauth_required asks for the password on that step only; the retry sends it and succeeds', async () => {
    await renderCard();
    await openReauthField();
    expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/critical request/i);
    expect(screen.queryByTestId('approval-reauth-field-b')).toBeNull();
    expect(screen.getByTestId('ai-run-card-step-approve-a')).toBeEnabled();
    expect(screen.getByTestId('ai-run-card-step-approve-a')).toHaveAttribute('aria-disabled', 'true');
    expectReady(screen.getByTestId('ai-run-card-step-approve-b'));

    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'hunter2' } });
    // The next poll no longer lists step a.
    fetchWithAuth.mockResolvedValue(awaiting([intent('b'), intent('a', { status: 'approved' })]));
    sendThenResolve('decided');
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));

    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(2));
    expect(decideIntentApproval).toHaveBeenLastCalledWith(
      'req-a',
      'approve',
      undefined,
      'four_eyes',
      expect.objectContaining({ reauthPassword: 'hunter2' }),
    );
    expect(lastOpts()?.mfaCode).toBeUndefined();
    await waitFor(() => expect(screen.queryByTestId('ai-run-card-step-approve-a')).toBeNull());
    expect(screen.queryByTestId('approval-reauth-field-a')).toBeNull();
  });

  it.each(['approve', 'deny'])('"%s" keeps the focus while its answer is on its way, and a second Enter sends nothing', async (decision) => {
    await renderCard();
    const answer = held<string>();
    decideIntentApproval.mockReturnValue(answer.promise);
    const user = userEvent.setup();
    const button = screen.getByTestId(`ai-run-card-step-${decision}-a`);
    button.focus();
    await user.keyboard('{Enter}');
    expectWaiting(button);
    expect(screen.getByTestId(`ai-run-card-step-${decision === 'deny' ? 'approve' : 'deny'}-a`)).toHaveAttribute('aria-disabled', 'true');
    expectReady(screen.getByTestId('ai-run-card-step-approve-b'));
    await user.keyboard('{Enter}');
    expect(decideIntentApproval).toHaveBeenCalledTimes(1);

    await act(async () => answer.answer('needs_device'));
    expectReady(button);
    expect(button).toHaveFocus();
    const again = createEvent.keyDown(button, { key: 'Enter', repeat: true });
    fireEvent(button, again);
    expect(again.defaultPrevented).toBe(true);
  });

  it('a decided step takes its buttons with it: the focus goes to the card, not to Approve of the next step', async () => {
    await renderCard();
    const button = screen.getByTestId('ai-run-card-step-approve-a');
    button.focus();
    fetchWithAuth.mockResolvedValue(awaiting([intent('b'), intent('a', { status: 'approved' })]));
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('ai-run-card')).toHaveFocus());
    expect(screen.getByRole('group', { name: 'Analysis run' })).toHaveFocus();
  });

  it('leaves the focus where the person went while the step was decided', async () => {
    await renderCard();
    const button = screen.getByTestId('ai-run-card-step-approve-a');
    button.focus();
    fetchWithAuth.mockResolvedValue(awaiting([intent('b'), intent('a', { status: 'approved' })]));
    fireEvent.click(button);
    const other = screen.getByTestId('ai-run-card-step-deny-b');
    act(() => other.focus());
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(other).toHaveFocus();
  });

  it('an Approve that is pressed without the password says why and goes back to the field', async () => {
    await renderCard();
    screen.getByTestId('ai-run-card-step-approve-a').focus();
    await openReauthField();
    const approve = screen.getByTestId('ai-run-card-step-approve-a');
    approve.focus();
    expectWaiting(approve);
    await userEvent.setup().keyboard('{Enter}');
    expect(decideIntentApproval).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/critical request/i);
    expect(screen.getByTestId('approval-reauth-password-a')).toHaveFocus();
  });

  it('switching to the authenticator code sends it as the code, and it is cleared once sent', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.click(screen.getByTestId('approval-reauth-switch-a'));
    fireEvent.change(screen.getByTestId('approval-reauth-code-a'), { target: { value: '123456' } });
    sendThenResolve('decided');
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(2));
    expect(lastOpts()).toEqual(expect.objectContaining({ mfaCode: '123456' }));
    expect(lastOpts()?.reauthPassword).toBeUndefined();
    // Still listed (the poll has not caught up): the field holds nothing.
    await waitFor(() => expect(screen.queryByTestId('approval-reauth-field-a')).toBeNull());
  });

  it('a wrong password says so and is cleared', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'wrong' } });
    sendThenReject(CREDENTIALS_REFUSED());
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/password was not accepted/i),
    );
    expect(screen.getByTestId('approval-reauth-password-a')).toHaveValue('');
  });

  it('a wrong code says so and is cleared', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.click(screen.getByTestId('approval-reauth-switch-a'));
    fireEvent.change(screen.getByTestId('approval-reauth-code-a'), { target: { value: '000000' } });
    sendThenReject(CREDENTIALS_REFUSED());
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/code was not accepted/i),
    );
    expect(screen.getByTestId('approval-reauth-code-a')).toHaveValue('');
  });

  it('too many password attempts shows the lockout copy', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'pw' } });
    sendThenReject(PASSWORD_THROTTLED());
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/too many password attempts/i),
    );
  });

  it('an expired request shows the expiry copy and clears the password', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'pw' } });
    sendThenReject(new ActionError('expired', 410, undefined, { error: 'expired' }));
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/expired before it could be decided/i),
    );
    expect(screen.queryByTestId('approval-reauth-password-a')?.getAttribute('value') ?? '').toBe('');
  });

  it('a refused proof after the password was sent says so on the step, and the password is gone', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'pw' } });
    sendThenReject(new ActionError('assertion_failed', 401, undefined, { error: 'assertion_failed' }));
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await waitFor(() =>
      expect(screen.getByTestId('ai-run-card-step-error-a')).toHaveTextContent(/failed to submit/i),
    );
    expect(screen.getByTestId('approval-reauth-password-a')).toHaveValue('');
  });

  it('typing a new password clears the last refusal', async () => {
    await renderCard();
    await openReauthField();
    expect(screen.getByTestId('ai-run-card-step-error-a')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'p' } });
    expect(screen.queryByTestId('ai-run-card-step-error-a')).toBeNull();
  });

  it('deny never carries the typed password', async () => {
    await renderCard();
    await openReauthField();
    fireEvent.change(screen.getByTestId('approval-reauth-password-a'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('ai-run-card-step-deny-a'));
    await waitFor(() => expect(decideIntentApproval).toHaveBeenCalledTimes(2));
    expect(decideIntentApproval).toHaveBeenLastCalledWith('req-a', 'deny', undefined, 'four_eyes');
  });
});

describe('AiRunCard — an account with nothing to confirm with', () => {
  it('says only how to get a factor, not to confirm with a password', async () => {
    authState.user = { mfaEnabled: false, mfaMethod: null, totpEnrolled: false, hasPassword: false };
    await renderCard();
    decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    // The one sentence that is left is read out.
    const notice = await screen.findByTestId('approval-reauth-unavailable-a');
    expect(notice.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByTestId('ai-run-card-step-error-a')).toBeNull();
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    expect(screen.queryByTestId('ai-run-card-step-error-a')).toBeNull();
    expect(decideIntentApproval).toHaveBeenCalledTimes(1);
  });

  it('still says why a refusal of that step failed', async () => {
    authState.user = { mfaEnabled: false, mfaMethod: null, totpEnrolled: false, hasPassword: false };
    await renderCard();
    decideIntentApproval.mockRejectedValueOnce(REAUTH_REQUIRED());
    fireEvent.click(screen.getByTestId('ai-run-card-step-approve-a'));
    await screen.findByTestId('approval-reauth-unavailable-a');
    decideIntentApproval.mockRejectedValueOnce(new ActionError('gone', 410, undefined, { error: 'expired' }));
    fireEvent.click(screen.getByTestId('ai-run-card-step-deny-a'));
    expect(await screen.findByTestId('ai-run-card-step-error-a')).toBeInTheDocument();
  });
});
