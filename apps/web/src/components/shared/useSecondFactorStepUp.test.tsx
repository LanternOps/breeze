import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ActionError } from '../../lib/runAction';
import {
  useSecondFactorStepUp,
  suppressSecondFactorStepUpToast,
  type SecondFactorOutcome,
  type SecondFactorSubmit,
} from './useSecondFactorStepUp';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

const h = vi.hoisted(() => ({ fetch: vi.fn(), mint: vi.fn(), sendSms: vi.fn(), toast: vi.fn(), restore: vi.fn(), options: vi.fn() }));
vi.mock('./Toast', () => ({ showToast: h.toast }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: h.fetch,
  restoreAccessTokenFromCookie: h.restore,
  apiGetMfaEnrollmentOptions: h.options,
}));
vi.mock('../../lib/mfaStepUp', () => ({ mintStepUpGrant: h.mint, sendStepUpSmsCode: h.sendSms }));

const resource = { deviceId: '10000000-0000-4000-8000-000000000001', keyId: '10000000-0000-4000-8000-000000000002' };
const stepUpError = (operation = 'recovery_key_reveal') => new ActionError('Confirm', 403, 'MFA_STEP_UP_REQUIRED',
  { error: 'Confirm', code: 'MFA_STEP_UP_REQUIRED', stepUp: { operation, resource } });
const enrollError = () => new ActionError('Set one up', 403, 'MFA_FACTOR_ENROLLMENT_REQUIRED',
  { error: 'Set one up', code: 'MFA_FACTOR_ENROLLMENT_REQUIRED', stepUp: { operation: 'recovery_key_reveal', resource } });

let outcome: Promise<SecondFactorOutcome<string>> | undefined;
function Harness({ submit }: { submit: SecondFactorSubmit<string> }) {
  const stepUp = useSecondFactorStepUp();
  const [, force] = useState(0);
  return <div>
    <button data-testid="go" onClick={() => { outcome = stepUp.run(submit); outcome.catch(() => undefined); force(n => n + 1); }}>go</button>
    <button data-testid="host-cancel" onClick={() => stepUp.cancel()}>host cancel</button>
    {stepUp.prompt}
  </div>;
}
function factors(mfaMethod: string | null, passkeys: unknown[] = [], totpEnrolled?: boolean) {
  h.fetch.mockImplementation(async (url: string) => url === '/users/me'
    ? Response.json({ mfaEnabled: !!mfaMethod, mfaMethod, totpEnrolled }) : Response.json(passkeys));
}
/** The tenant's allowed methods for this user (GET /auth/mfa/enrollment-options). */
function policy(allowed: Partial<{ totp: boolean; sms: boolean; passkey: boolean }> = {}, phoneConfigured = true) {
  h.options.mockResolvedValue({
    success: true,
    options: { allowedMethods: { totp: true, sms: true, passkey: true, ...allowed }, phoneConfigured },
  });
}

beforeEach(() => {
  outcome = undefined;
  factors('totp');
  policy();
  h.mint.mockResolvedValue('grant-1');
  h.sendSms.mockResolvedValue(undefined);
  h.restore.mockResolvedValue(true);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('suppresses the toast only for its own step-up answers', () => {
  expect(suppressSecondFactorStepUpToast(403, 'MFA_STEP_UP_REQUIRED')).toBe(true);
  expect(suppressSecondFactorStepUpToast(403, 'MFA_FACTOR_ENROLLMENT_REQUIRED')).toBe(true);
  expect(suppressSecondFactorStepUpToast(403, 'TWO_FACTOR_DISABLED')).toBe(false);
  expect(suppressSecondFactorStepUpToast(403, 'STEP_UP_REQUIRED')).toBe(false);
  expect(suppressSecondFactorStepUpToast(400, 'MFA_STEP_UP_REQUIRED')).toBe(false);
});

it('Enter in the code field submits, and a wrong code is said in words', async () => {
  h.mint.mockRejectedValueOnce(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'done'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  const code = await screen.findByTestId('second-factor-stepup-code');
  fireEvent.change(code, { target: { value: '12345' } });
  fireEvent.keyDown(code, { key: 'Enter' });
  expect(h.mint).not.toHaveBeenCalled();
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.keyDown(code, { key: 'Enter' });
  expect(await screen.findByText(/^This code is wrong\./)).toBeInTheDocument();
  expect(h.mint).toHaveBeenCalledTimes(1);
});

describe('the code field while the server checks the code', () => {
  const ask = async () => {
    const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'done'; });
    render(<Harness submit={submit} />);
    fireEvent.click(screen.getByTestId('go'));
    const code = await screen.findByTestId<HTMLInputElement>('second-factor-stepup-code');
    fireEvent.change(code, { target: { value: '123456' } });
    return { code, submit };
  };
  const heldMint = () => {
    let refuse!: () => void;
    h.mint.mockImplementationOnce(() => new Promise((_, reject) => {
      refuse = () => reject(Object.assign(new Error('Invalid credentials'), { responseCode: 'mfa_proof_invalid' }));
    }));
    return () => act(async () => refuse());
  };

  it('stays a field that holds the focus, and is empty for the next code after a wrong one', async () => {
    const refuse = heldMint();
    const { code, submit } = await ask();
    code.focus();
    fireEvent.keyDown(code, { key: 'Enter' });
    expect(code).toBeEnabled();
    expect(code).toHaveAttribute('readonly');
    await refuse();
    expect(screen.getByText(/^This code is wrong\./)).toBeInTheDocument();
    expect(code).toHaveFocus();
    expect(code).not.toHaveAttribute('readonly');
    expect(code).toHaveValue('');

    fireEvent.change(code, { target: { value: '654321' } });
    fireEvent.keyDown(code, { key: 'Enter' });
    await waitFor(() => expect(submit).toHaveBeenLastCalledWith('grant-1'));
    expect(h.mint).toHaveBeenLastCalledWith(expect.objectContaining({ reauth: { method: 'totp', code: '654321' } }));
  });

  it('Enter held down sends the code once, also over the answer', async () => {
    const refuse = heldMint();
    const { code } = await ask();
    for (const repeat of [false, true, true]) fireEvent.keyDown(code, { key: 'Enter', repeat });
    expect(h.mint).toHaveBeenCalledTimes(1);
    await refuse();
    for (const repeat of [true, true]) fireEvent.keyDown(code, { key: 'Enter', repeat });
    expect(h.mint).toHaveBeenCalledTimes(1);
  });

  it('takes the focus after a wrong code that the button sent', async () => {
    const refuse = heldMint();
    const { code } = await ask();
    const button = screen.getByTestId('second-factor-stepup-confirm');
    button.focus();
    fireEvent.click(button);
    await refuse();
    expect(code).toHaveFocus();
  });

  it('is empty too when the code was right and the server asks once more', async () => {
    render(<Harness submit={async () => { throw stepUpError(); }} />);
    fireEvent.click(screen.getByTestId('go'));
    const code = await screen.findByTestId('second-factor-stepup-code');
    fireEvent.change(code, { target: { value: '123456' } });
    fireEvent.keyDown(code, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    await waitFor(() => expect(code).toHaveValue(''));
  });
});

it('succeeds on the first submit when no step-up is asked for', async () => {
  const submit = vi.fn(async () => 'done');
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'done' });
  expect(submit).toHaveBeenCalledWith(undefined);
  expect(screen.queryByTestId('second-factor-stepup')).toBeNull();
});

it('confirms with an authenticator code: mints for exactly the action and resource the server named, then resubmits', async () => {
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  expect(await screen.findByTestId('second-factor-stepup')).toHaveTextContent('Revealing this recovery key needs a fresh second-factor check.');
  expect(screen.getByTestId('second-factor-stepup-confirm')).toBeDisabled();
  fireEvent.change(screen.getByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.mint).toHaveBeenCalledWith({ operation: 'recovery_key_reveal', resource, reauth: { method: 'totp', code: '123456' } });
  expect(submit).toHaveBeenLastCalledWith('grant-1');
  await waitFor(() => expect(screen.queryByTestId('second-factor-stepup')).toBeNull());
});

it('brings the prompt into view and focus when it opens, and not again when the method changes', async () => {
  factors('totp', [{ id: 'pk' }]);
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  const prompt = await screen.findByTestId('second-factor-stepup');
  expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  expect(scrollWithinNearest.mock.calls[0][0]).toBe(prompt);
  expect(scrollWithinNearest).toHaveBeenCalledWith(prompt, { block: 'center' });
  expect(prompt).toHaveFocus();

  fireEvent.click(screen.getByTestId('second-factor-stepup-other-methods'));
  fireEvent.click(screen.getByTestId('second-factor-stepup-method-code'));
  await screen.findByTestId('second-factor-stepup-code');
  expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
});

it('confirms with a passkey when the account has one', async () => {
  factors('totp', [{ id: 'pk' }]);
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError('recovery_credential_mint'); return 'minted'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  expect(await screen.findByTestId('second-factor-stepup')).toHaveTextContent('Creating this recovery credential needs a fresh second-factor check.');
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'minted' });
  expect(h.mint).toHaveBeenCalledWith(expect.objectContaining({ operation: 'recovery_credential_mint', reauth: { method: 'passkey' } }));
});

it('confirms with a text-message code when that is the only factor: sends the code first', async () => {
  factors('sms');
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await screen.findByTestId('second-factor-stepup');
  expect(screen.queryByTestId('second-factor-stepup-code')).toBeNull();
  fireEvent.click(screen.getByTestId('second-factor-stepup-send-sms'));
  await waitFor(() => expect(h.sendSms).toHaveBeenCalledTimes(1));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '654321' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.mint).toHaveBeenCalledWith({ operation: 'recovery_key_reveal', resource, reauth: { method: 'sms', code: '654321' } });
});

it('keeps the prompt open with an error when the grant is refused, and Cancel resolves unconfirmed', async () => {
  const submit = vi.fn(async () => { throw stepUpError(); });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Verification was not accepted. Try again.');
  fireEvent.click(screen.getByTestId('second-factor-stepup-cancel'));
  await expect(outcome).resolves.toEqual({ confirmed: false });
});

it('shows a mint failure without resubmitting', async () => {
  h.mint.mockRejectedValue(new Error('Invalid credentials'));
  const submit = vi.fn(async () => { throw stepUpError(); });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Verification was not accepted. Try again.');
  expect(submit).toHaveBeenCalledTimes(1);
});

it('passes another failure of the resubmit to the caller and offers the same grant on the next run', async () => {
  const other = new ActionError('Confirm the restore', 403, 'STEP_UP_REQUIRED', { code: 'STEP_UP_REQUIRED' });
  let calls = 0;
  const submit = vi.fn(async (grant?: string) => {
    calls += 1;
    if (!grant) throw stepUpError('recovery_credential_mint');
    if (calls === 2) throw other;
    return 'minted';
  });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).rejects.toBe(other);
  await waitFor(() => expect(screen.queryByTestId('second-factor-stepup')).toBeNull());

  fireEvent.click(screen.getByTestId('go'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'minted' });
  expect(submit).toHaveBeenLastCalledWith('grant-1');
  expect(h.mint).toHaveBeenCalledTimes(1);
});

it('rethrows a failure that is not its step-up answer', async () => {
  const other = new ActionError('Nope', 404, undefined, { error: 'Nope' });
  render(<Harness submit={async () => { throw other; }} />);
  fireEvent.click(screen.getByTestId('go'));
  await expect(outcome).rejects.toBe(other);
});

it('sends a user with no factor to set one up, and Retry refreshes the session and resubmits', async () => {
  let attempts = 0;
  const submit = vi.fn(async () => { attempts += 1; if (attempts === 1) throw enrollError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  const link = await screen.findByTestId('second-factor-stepup-enroll');
  expect(link).toHaveAttribute('href', '/settings/profile');
  fireEvent.click(screen.getByTestId('second-factor-stepup-retry'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.restore).toHaveBeenCalled();
});

it('shows a failure to send a text-message code', async () => {
  factors('sms');
  h.sendSms.mockRejectedValue(new Error('Too many SMS requests.'));
  render(<Harness submit={async () => { throw stepUpError(); }} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.click(await screen.findByTestId('second-factor-stepup-send-sms'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not send a code. Try again in a few minutes.');
  expect(screen.queryByTestId('second-factor-stepup-code')).toBeNull();
});

it('says so when Retry still finds no factor', async () => {
  const submit = vi.fn(async () => { throw enrollError(); });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.click(await screen.findByTestId('second-factor-stepup-retry'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Your account still has no second factor.');
});

it('Retry with no usable factor looks for factors again once one is set up, and confirms with it', async () => {
  factors(null);
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await screen.findByTestId('second-factor-stepup-retry');
  expect(screen.queryByTestId('second-factor-stepup-code')).toBeNull();
  // The user sets up an authenticator app in another tab, then presses Retry.
  factors('totp');
  fireEvent.click(screen.getByTestId('second-factor-stepup-retry'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(submit).toHaveBeenLastCalledWith('grant-1');
});

it('the host can close an open prompt: the caller settles unconfirmed and the prompt goes away', async () => {
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await screen.findByTestId('second-factor-stepup-code');
  fireEvent.click(screen.getByTestId('host-cancel'));
  await expect(outcome).resolves.toEqual({ confirmed: false });
  await waitFor(() => expect(screen.queryByTestId('second-factor-stepup')).toBeNull());
  expect(submit).toHaveBeenCalledTimes(1);
});

it('closing from the host while a resubmit is in flight hides the prompt and lets that resubmit settle the caller', async () => {
  let release: (() => void) | undefined;
  const submit = vi.fn(async (grant?: string) => {
    if (!grant) throw stepUpError();
    await new Promise<void>((resolve) => { release = resolve; });
    return 'revealed';
  });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await waitFor(() => expect(release).toBeDefined());
  fireEvent.click(screen.getByTestId('host-cancel'));
  await waitFor(() => expect(screen.queryByTestId('second-factor-stepup')).toBeNull());
  release!();
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
});

it('toasts and resolves unconfirmed when factor discovery fails', async () => {
  h.fetch.mockResolvedValue(new Response('nope', { status: 500 }));
  render(<Harness submit={async () => { throw stepUpError(); }} />);
  fireEvent.click(screen.getByTestId('go'));
  await expect(outcome).resolves.toEqual({ confirmed: false });
  expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Could not start verification. Try again.' }));
});

it('offers only the methods the tenant allows: a passkey holder whose tenant does not allow passkeys confirms with a code', async () => {
  factors('passkey', [{ id: 'pk' }], true);
  policy({ passkey: false });
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  // One usable method: nothing to switch to.
  expect(screen.queryByTestId('second-factor-stepup-other-methods')).toBeNull();
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.mint).toHaveBeenCalledWith({ operation: 'recovery_key_reveal', resource, reauth: { method: 'totp', code: '123456' } });
});

it('lets a passkey holder use another method, offered in the order passkey, authenticator code, text message', async () => {
  factors('sms', [{ id: 'pk' }], true);
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await screen.findByTestId('second-factor-stepup');
  expect(screen.getByTestId('second-factor-stepup')).toHaveTextContent('You will be asked to use your passkey.');
  expect(screen.queryByTestId('second-factor-stepup-code')).toBeNull();
  fireEvent.click(screen.getByTestId('second-factor-stepup-other-methods'));
  const choices = screen.getAllByTestId(/^second-factor-stepup-method-/).map((el) => el.getAttribute('data-testid'));
  expect(choices).toEqual(['second-factor-stepup-method-code', 'second-factor-stepup-method-sms']);
  expect(screen.getByTestId('second-factor-stepup-method-code')).toHaveTextContent('Use an authenticator app code');
  expect(screen.getByTestId('second-factor-stepup-method-sms')).toHaveTextContent('Use a text-message code');
  fireEvent.click(screen.getByTestId('second-factor-stepup-method-code'));
  expect(screen.queryByTestId(/^second-factor-stepup-method-/)).toBeNull();
  fireEvent.change(screen.getByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.mint).toHaveBeenCalledWith({ operation: 'recovery_key_reveal', resource, reauth: { method: 'totp', code: '123456' } });
});

it('can switch back to the passkey from another method', async () => {
  factors('totp', [{ id: 'pk' }], true);
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.click(await screen.findByTestId('second-factor-stepup-other-methods'));
  fireEvent.click(screen.getByTestId('second-factor-stepup-method-code'));
  fireEvent.click(screen.getByTestId('second-factor-stepup-other-methods'));
  expect(screen.getByTestId('second-factor-stepup-method-passkey')).toHaveTextContent('Use your passkey');
  fireEvent.click(screen.getByTestId('second-factor-stepup-method-passkey'));
  expect(screen.queryByTestId('second-factor-stepup-code')).toBeNull();
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(outcome).resolves.toEqual({ confirmed: true, value: 'revealed' });
  expect(h.mint).toHaveBeenCalledWith(expect.objectContaining({ reauth: { method: 'passkey' } }));
});

it('offers no text-message code when the account has no verified phone or the tenant does not allow it', async () => {
  factors('sms');
  policy({}, false);
  render(<Harness submit={async () => { throw stepUpError(); }} />);
  fireEvent.click(screen.getByTestId('go'));
  expect(await screen.findByTestId('second-factor-stepup')).toHaveTextContent('Your account has no second factor this prompt can use.');
  expect(screen.queryByTestId('second-factor-stepup-send-sms')).toBeNull();
  cleanup();

  policy({ sms: false });
  render(<Harness submit={async () => { throw stepUpError(); }} />);
  fireEvent.click(screen.getByTestId('go'));
  expect(await screen.findByTestId('second-factor-stepup')).toHaveTextContent('Your account has no second factor this prompt can use.');
  expect(screen.queryByTestId('second-factor-stepup-send-sms')).toBeNull();
});

it('toasts and resolves unconfirmed when the allowed methods cannot be read', async () => {
  h.options.mockResolvedValue({ success: false, error: 'Network error' });
  render(<Harness submit={async () => { throw stepUpError(); }} />);
  fireEvent.click(screen.getByTestId('go'));
  await expect(outcome).resolves.toEqual({ confirmed: false });
  expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Could not start verification. Try again.' }));
});

it('a second request while the prompt is open settles the first unconfirmed and the prompt serves the second', async () => {
  const submit = vi.fn(async (grant?: string) => { if (!grant) throw stepUpError(); return 'revealed'; });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await screen.findByTestId('second-factor-stepup-code');
  const first = outcome!;
  fireEvent.click(screen.getByTestId('go'));
  await expect(first).resolves.toEqual({ confirmed: false });
  const second = outcome!;
  expect(second).not.toBe(first);
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await expect(second).resolves.toEqual({ confirmed: true, value: 'revealed' });
});

it('a prompt replaced while its resubmit is in flight settles from that resubmit and leaves the new prompt open', async () => {
  let releaseFirst: (() => void) | undefined;
  let calls = 0;
  const submit = vi.fn(async () => {
    calls += 1;
    // The first resubmit (call 2) is held, then refused again; every other call is refused at once.
    if (calls === 2) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    throw stepUpError();
  });
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  fireEvent.change(await screen.findByTestId('second-factor-stepup-code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByTestId('second-factor-stepup-confirm'));
  await waitFor(() => expect(releaseFirst).toBeDefined());
  const first = outcome!;
  fireEvent.click(screen.getByTestId('go'));
  await waitFor(() => expect(outcome).not.toBe(first));
  releaseFirst!();
  await expect(first).resolves.toEqual({ confirmed: false });
  expect(screen.getByTestId('second-factor-stepup')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a host close while the first submit is still running settles the caller unconfirmed and opens no prompt later', async () => {
  let failSubmit!: (error: unknown) => void;
  const submit = vi.fn((grant?: string) => (grant
    ? Promise.resolve('revealed')
    : new Promise<string>((_resolve, reject) => { failSubmit = reject; })));
  render(<Harness submit={submit} />);
  fireEvent.click(screen.getByTestId('go'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));

  // The view closes (or moves to another item) before the server answers.
  fireEvent.click(screen.getByTestId('host-cancel'));
  failSubmit(stepUpError());

  await expect(outcome).resolves.toEqual({ confirmed: false });
  expect(screen.queryByTestId('second-factor-stepup')).toBeNull();
});

it('leaves the focus with a person who has gone on to another control while the code was checked', async () => {
  let refuse!: (e: Error) => void;
  h.mint.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  render(<Harness submit={async (grant) => { if (!grant) throw stepUpError(); return 'done'; }} />);
  fireEvent.click(screen.getByTestId('go'));
  const code = await screen.findByTestId('second-factor-stepup-code');
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.keyDown(code, { key: 'Enter' });
  act(() => screen.getByTestId('host-cancel').focus());
  await act(async () => refuse(new Error('no')));
  expect(code).toHaveValue('');
  expect(screen.getByTestId('host-cancel')).toHaveFocus();
});
