import '@/lib/i18n';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, startAuthentication, showToast, navigateTo, session, methods } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  startAuthentication: vi.fn(),
  showToast: vi.fn(),
  navigateTo: vi.fn(),
  session: { updateUser: vi.fn(), sessionGeneration: 0, user: { id: 'u1' } as { id: string } | null },
  methods: vi.fn(),
}));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  createPasskeyCredential: vi.fn(),
  getPasskeyCredential: vi.fn(),
  apiGetMfaEnrollmentOptions: methods,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: typeof session) => unknown) => selector(session), { getState: () => session }),
}));
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication }));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', async (original) => ({ ...(await original<object>()), navigateTo }));
vi.mock('./ApproverDevicesSection', () => ({ default: () => null }));
vi.mock('./TicketPushoverSettings', () => ({ default: () => null }));
vi.mock('./EmailNotificationSettings', () => ({ default: () => null }));
vi.mock('./ConnectSsoCard', () => ({ default: () => null }));

import ProfilePage from './ProfilePage';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { asksBeforeLeaving } from './unsavedFormsFixture';

const OLD = 'casey@example.com';
const NEW = 'casey.new@example.com';
const PASSWORD = 'Current-pass-1';
const REQUESTED_AT = '2026-12-01T10:00:00.000Z';
const TAKES_EFFECT = `The change takes effect when the link is opened and confirmed there. That signs you out everywhere. Until then, sign in with ${OLD}.`;
const SENT = `A link was sent to ${NEW}. ${TAKES_EFFECT}`;
const OPEN = `The change to ${NEW} is not finished. ${TAKES_EFFECT} If no mail arrived, send a new link.`;
const AGAIN = 'The confirmation of your second factor was refused or has expired. Confirm again.';
const CASEY = { id: 'u1', name: 'Casey', email: OLD, hasPassword: true, mfaEnabled: false };
const TOTP = { ...CASEY, mfaEnabled: true, mfaMethod: 'totp' as const, totpEnrolled: true };
const SMS = { ...CASEY, mfaEnabled: true, mfaMethod: 'sms' as const, totpEnrolled: false };
const PASSKEY = { ...CASEY, mfaEnabled: true, mfaMethod: 'passkey' as const, totpEnrolled: false };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const accepted = (verificationSent = true) => json({
  id: 'u1', name: 'Casey', email: OLD, pendingEmail: NEW, pendingEmailRequestedAt: REQUESTED_AT, verificationSent,
});

let patchAnswers: Array<() => Response | Promise<Response>>;
let stepUpAnswers: Array<() => Response>;
let passkeys: unknown[];
let me: () => Response;

const callsTo = (path: string, method = 'GET') => fetchWithAuth.mock.calls
  .filter(([url, init]) => url === path && ((init as RequestInit | undefined)?.method ?? 'GET') === method);
const patches = () => callsTo('/users/me', 'PATCH').map(([, init]) => JSON.parse(String(init.body)));
const mints = () => callsTo('/auth/mfa/step-up', 'POST').map(([, init]) => JSON.parse(String(init.body)));

beforeEach(() => {
  vi.clearAllMocks();
  session.sessionGeneration = 0;
  session.user = { id: 'u1' };
  methods.mockResolvedValue({ success: false });
  patchAnswers = [];
  stepUpAnswers = [];
  passkeys = [];
  me = () => json(CASEY);
  startAuthentication.mockResolvedValue({ id: 'assertion' });
  let grants = 0;
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/users/me' && init?.method === 'PATCH') return (patchAnswers.shift() ?? accepted)();
    if (url === '/users/me') return me();
    if (url === '/auth/passkeys') return json({ passkeys });
    if (url === '/auth/mfa/step-up/options') return json({ options: { challenge: 'c' } });
    if (url === '/auth/mfa/step-up') return stepUpAnswers.shift()?.() ?? json({ stepUpGrantId: `grant-${++grants}` });
    return json({});
  });
});

type Account = Parameters<typeof ProfilePage>[0]['initialUser'];
const dialog = () => screen.getByRole('dialog', { name: 'Change email address' });
const field = (label: string) => within(dialog()).getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const send = () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Send link' }));

async function openForm(user: Account = CASEY) {
  render(<ProfilePage initialUser={user} />);
  await waitFor(() => expect(callsTo('/auth/passkeys')).toHaveLength(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Change email address' }));
  await screen.findByRole('dialog', { name: 'Change email address' });
}

async function sendChange(user: Account = CASEY) {
  await openForm(user);
  type('New email address', NEW);
  if (user?.hasPassword !== false) type('Current password', PASSWORD);
}

describe('the way of a change', () => {
  it('sends the new address with the password, closes, and says which address signs in until the link is opened', async () => {
    await sendChange();
    expect(within(dialog()).queryByLabelText('Authenticator code')).toBeNull();
    expect(field('New email address').autocomplete).toBe('email');
    expect(field('Current password').autocomplete).toBe('current-password');
    expect(field('Current password').type).toBe('password');
    send();

    expect(await screen.findByText(SENT)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches()).toEqual([{ email: NEW, currentPassword: PASSWORD }]);
    expect(mints()).toEqual([]);
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(OLD);
  });

  it('Enter in the form sends the change only, not the profile around it', async () => {
    await sendChange();
    fireEvent.submit(field('New email address').form!);
    await screen.findByText(SENT);
    expect(patches()).toEqual([{ email: NEW, currentPassword: PASSWORD }]);
  });

  it('shows the open change after a reload, and "Send a new link" opens the form with that address', async () => {
    await openPending();
    expect(screen.getByText(OPEN)).toBeTruthy();
    expect(screen.queryByText(SENT)).toBeNull();
    expect(screen.getByText(`Requested ${formatDateTime(REQUESTED_AT)}`)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Send a new link' }));
    await screen.findByRole('dialog');
    expect(field('New email address').value).toBe(NEW);
    type('Current password', PASSWORD);
    send();
    await screen.findByText(SENT);
    expect(patches()).toEqual([{ email: NEW, currentPassword: PASSWORD }]);
  });

  async function openPending() {
    render(<ProfilePage initialUser={{ ...CASEY, pendingEmail: NEW, pendingEmailRequestedAt: REQUESTED_AT }} />);
    await screen.findByRole('button', { name: 'Send a new link' });
  }

  it('says that no mail went out and who has to set it up, and does not claim that one is on its way', async () => {
    patchAnswers = [() => accepted(false)];
    await sendChange();
    send();
    expect(await screen.findByText(
      `The mail with the link to ${NEW} could not be sent. Check the address. If it is right, an administrator has to set up mail. ${TAKES_EFFECT}`,
    )).toBeTruthy();
    expect(screen.queryByText(SENT)).toBeNull();
    expect(screen.queryByText(OPEN)).toBeNull();
    expect(screen.getByRole('button', { name: 'Send a new link' })).toBeTruthy();
  });

  it('keeps the open change on the page when the name is saved', async () => {
    await openPending();
    patchAnswers = [() => json({ id: 'u1', name: 'Casey B', email: OLD, verificationSent: false })];
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Casey B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Profile updated successfully')).toBeTruthy();
    expect(screen.getByText(OPEN)).toBeTruthy();
  });
});

it('says that there is nothing to change when the account has that address by now', async () => {
  patchAnswers = [() => json({ id: 'u1', name: 'Casey', email: NEW, verificationSent: false })];
  await sendChange();
  send();
  expect(await within(dialog()).findByText('This is already your email address. There is nothing to change.')).toBeTruthy();
  expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(NEW);
});

describe('where the focus is', () => {
  const change = () => screen.getByRole('button', { name: 'Change email address' });
  const newLink = () => screen.getByRole('button', { name: 'Send a new link' });
  const leave = {
    Escape: () => fireEvent.keyDown(field('New email address'), { key: 'Escape' }),
    Cancel: () => fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' })),
  };

  /** As a browser does: a pressed button has the focus. */
  async function press(button: () => HTMLElement) {
    button().focus();
    fireEvent.click(button());
    await waitFor(() => expect(document.activeElement).toBe(field('New email address')));
  }

  it.each([
    ['Change', 'Escape', change], ['Change', 'Cancel', change],
    ['Send a new link', 'Escape', newLink], ['Send a new link', 'Cancel', newLink],
  ] as const)('"%s" gives it to the new address, and has it back after %s', async (_name, way, button) => {
    render(<ProfilePage initialUser={{ ...CASEY, pendingEmail: NEW, pendingEmailRequestedAt: REQUESTED_AT }} />);
    await press(button);
    leave[way]();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it.each([['Change', change], ['Send a new link', newLink]] as const)('"%s" has it back after a sent change', async (_name, button) => {
    render(<ProfilePage initialUser={{ ...CASEY, pendingEmail: NEW, pendingEmailRequestedAt: REQUESTED_AT }} />);
    await press(button);
    type('New email address', NEW);
    type('Current password', PASSWORD);
    send();
    await screen.findByText(SENT);
    expect(document.activeElement).toBe(button());
  });

  it('"Change" has it back after typed text was discarded', async () => {
    render(<ProfilePage initialUser={CASEY} />);
    await press(change);
    type('New email address', NEW);
    leave.Escape();
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(document.activeElement).toBe(change()));
  });
});

describe('somebody else signs in while the form is open', () => {
  const someoneElse = () => { session.user = { id: 'u2' }; session.sessionGeneration += 1; };
  const formIsGone = async () => {
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(new RegExp(NEW))).toBeNull();
    expect((screen.getByLabelText('Email') as HTMLInputElement).value).toBe(OLD);
    expect(navigateTo).not.toHaveBeenCalled();
  };

  it('during the confirmation of the factor: the change is not sent, and the form closes', async () => {
    stepUpAnswers = [() => { someoneElse(); return json({ stepUpGrantId: 'grant-x' }); }];
    await sendChange(TOTP);
    type('Authenticator code', '123456');
    send();
    await formIsGone();
    expect(patches()).toEqual([]);
  });

  it('before anything was sent: neither a code nor a change goes out', async () => {
    await sendChange(TOTP);
    type('Authenticator code', '123456');
    someoneElse();
    send();
    await formIsGone();
    expect(mints()).toEqual([]);
    expect(patches()).toEqual([]);
  });

  it('before a text message was asked for: none goes out', async () => {
    await sendChange(SMS);
    someoneElse();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send code' }));
    await formIsGone();
    expect(callsTo('/auth/mfa/step-up/sms/send', 'POST')).toEqual([]);
  });

  it.each([
    ['an accepted change', () => accepted()],
    ['a refused one', () => json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401)],
  ])('while the change is on its way: the answer of %s is not taken in', async (_name, answer) => {
    patchAnswers = [() => { someoneElse(); return answer(); }];
    await sendChange();
    send();
    await formIsGone();
    expect(patches()).toHaveLength(1);
  });

  it('while the access token is renewed: the change is not sent a second time', async () => {
    patchAnswers = [() => json({ error: 'Invalid or expired token' }, 401)];
    me = () => { someoneElse(); return json(CASEY); };
    await sendChange();
    send();
    await formIsGone();
    expect(patches()).toHaveLength(1);
  });

  it('while the account is read again: what it proves itself with is not taken in', async () => {
    patchAnswers = [() => json({ error: 'existing_factor_step_up_required' }, 403)];
    me = () => { someoneElse(); return json({ ...TOTP, id: 'u2' }); };
    await sendChange();
    send();
    await formIsGone();
    fireEvent.click(screen.getByRole('button', { name: 'Change email address' }));
    await screen.findByRole('dialog');
    expect(within(dialog()).queryByLabelText('Authenticator code')).toBeNull();
  });
});

describe('text messages that the organization does not allow', () => {
  const NOT_ALLOWED = 'Your organization no longer allows SMS codes, so none can be sent to confirm the change. Ask an administrator to reset your two-factor sign-in. Then set up another second factor here.';
  const allowed = (sms: boolean) => methods.mockResolvedValue({
    success: true, options: { allowedMethods: { totp: true, sms, passkey: true }, phoneConfigured: true },
  });

  it('as the only factor: says what to do, and neither a code nor the change can be sent', async () => {
    allowed(false);
    await sendChange(SMS);
    expect(await within(dialog()).findByText(NOT_ALLOWED)).toBeTruthy();
    expect(within(dialog()).queryByRole('button', { name: 'Send code' })).toBeNull();
    expect(within(dialog()).queryByLabelText('Verification code')).toBeNull();
    expect(within(dialog()).queryByLabelText('Authenticator code')).toBeNull();
    expect((within(dialog()).getByRole('button', { name: 'Send link' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(field('New email address').form!);
    expect(patches()).toEqual([]);
    expect(field('New email address').value).toBe(NEW);
  });

  it('beside a passkey: only the passkey is offered', async () => {
    allowed(false);
    passkeys = [{ id: 'pk', name: 'Key' }];
    await openForm(SMS);
    await waitFor(() => expect(within(dialog()).queryByRole('button', { name: 'Use a text message instead' })).toBeNull());
    expect(within(dialog()).getByText('You will confirm with your passkey when you send the link.')).toBeTruthy();
    expect(within(dialog()).queryByText(NOT_ALLOWED)).toBeNull();
  });

  it('allowed, or not known: the text message is offered', async () => {
    allowed(true);
    passkeys = [{ id: 'pk', name: 'Key' }];
    await openForm(SMS);
    expect(await within(dialog()).findByRole('button', { name: 'Use a text message instead' })).toBeTruthy();
  });
});

describe('what the form answers itself', () => {
  it.each([
    ['not an address', 'Enter a valid email address.'],
    [` ${OLD.toUpperCase()} `, 'This is already your email address. There is nothing to change.'],
  ])('%s', async (address, words) => {
    await openForm();
    // jsdom cleans a type=email value as a browser does.
    type('New email address', address);
    type('Current password', PASSWORD);
    send();
    expect(await within(dialog()).findByText(words)).toBeTruthy();
    expect(field('Current password').value).toBe(PASSWORD);
    expect(patches()).toEqual([]);
  });

  it('asks for the password and the code before it sends', async () => {
    await openForm(TOTP);
    type('New email address', NEW);
    send();
    expect(await within(dialog()).findByText('Enter your current password.')).toBeTruthy();
    type('Current password', PASSWORD);
    type('Authenticator code', '123');
    send();
    expect(await within(dialog()).findByText('Enter the 6-digit code.')).toBeTruthy();
    expect(mints()).toEqual([]);
    expect(patches()).toEqual([]);
  });

  it('asks before typed text is lost, on Cancel and on leaving the page', async () => {
    await openForm();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Change email address' }));
    await screen.findByRole('dialog');
    type('New email address', NEW);
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.keyDown(field('New email address'), { key: 'Escape' });
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('the second factor', () => {
  it('authenticator app: the code buys the grant that the change carries', async () => {
    await sendChange(TOTP);
    expect(field('Authenticator code').autocomplete).toBe('one-time-code');
    type('Authenticator code', '123 456');
    send();
    await screen.findByText(SENT);
    expect(mints()).toEqual([{ method: 'totp', code: '123456', operation: 'add_factor' }]);
    expect(patches()).toEqual([{ email: NEW, currentPassword: PASSWORD, stepUpGrantId: 'grant-1' }]);
  });

  it('passkey: confirms when the link is sent, with the authenticator app as the other way', async () => {
    passkeys = [{ id: 'pk', name: 'Key' }];
    await sendChange({ ...PASSKEY, totpEnrolled: true });
    expect(within(dialog()).getByText('You will confirm with your passkey when you send the link.')).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Use authenticator app instead' }));
    expect(field('Authenticator code')).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Use your passkey instead' }));
    send();
    await screen.findByText(SENT);
    expect(mints()).toEqual([{ method: 'passkey', credential: { id: 'assertion' }, operation: 'add_factor' }]);
    expect(patches()[0].stepUpGrantId).toBe('grant-1');
  });

  it('text message: sends the code first, then uses it', async () => {
    await sendChange(SMS);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Send code' }));
    expect(await within(dialog()).findByText('Verification code sent')).toBeTruthy();
    expect(callsTo('/auth/mfa/step-up/sms/send', 'POST')).toHaveLength(1);
    expect(field('Verification code').autocomplete).toBe('one-time-code');
    type('Verification code', '654321');
    send();
    await screen.findByText(SENT);
    expect(mints()).toEqual([{ method: 'sms', code: '654321', operation: 'add_factor' }]);
  });

  it('an account without a password proves itself with its factor only', async () => {
    await sendChange({ ...TOTP, hasPassword: false });
    expect(within(dialog()).queryByLabelText('Current password')).toBeNull();
    type('Authenticator code', '123456');
    send();
    await screen.findByText(SENT);
    expect(patches()).toEqual([{ email: NEW, stepUpGrantId: 'grant-1' }]);
  });

  it('a refused code keeps the address, empties password and code, and sends no change', async () => {
    stepUpAnswers = [() => json({ error: 'Invalid credentials', code: 'mfa_proof_invalid' }, 400)];
    await sendChange(TOTP);
    type('Authenticator code', '111111');
    send();
    expect(await within(dialog()).findByText(/That code wasn't accepted/)).toBeTruthy();
    expect(field('New email address').value).toBe(NEW);
    expect(field('Current password').value).toBe('');
    expect(field('Authenticator code').value).toBe('');
    expect(patches()).toEqual([]);
  });

  it('a cancelled passkey keeps everything that was typed', async () => {
    passkeys = [{ id: 'pk', name: 'Key' }];
    startAuthentication.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
    await sendChange(PASSKEY);
    send();
    expect(await within(dialog()).findByText('Passkey confirmation was canceled or timed out.')).toBeTruthy();
    expect(field('Current password').value).toBe(PASSWORD);
    expect(patches()).toEqual([]);
  });

  it('after a wrong password the confirmed factor is still good and is not asked for again', async () => {
    patchAnswers = [() => json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401)];
    await sendChange(TOTP);
    type('Authenticator code', '123456');
    send();
    expect(await within(dialog()).findByText('The current password is wrong. Enter it again.')).toBeTruthy();
    expect(within(dialog()).getByText('Your second factor is confirmed.')).toBeTruthy();
    expect(within(dialog()).queryByLabelText('Authenticator code')).toBeNull();
    type('Current password', 'Right-pass-2');
    send();
    await screen.findByText(SENT);
    expect(mints()).toHaveLength(1);
    expect(patches().map((p) => p.stepUpGrantId)).toEqual(['grant-1', 'grant-1']);
  });

  it.each([
    ['the server no longer takes the grant', () => json({ error: 'existing_factor_step_up_required', stepUpUrl: '/auth/mfa/step-up' }, 403), AGAIN],
    ['the server used the grant up', () => json({ error: 'x', stepUpGrantConsumed: true }, 409), 'Your email address could not be changed. Try again.'],
    ['the server broke off', () => json({ error: 'Internal Server Error' }, 500), 'Your email address could not be changed. Try again.'],
  ])('asks for the factor again after %s', async (_name, answer, words) => {
    patchAnswers = [answer];
    await sendChange(TOTP);
    type('Authenticator code', '123456');
    send();
    expect(await within(dialog()).findByText(words)).toBeTruthy();
    expect(field('New email address').value).toBe(NEW);
    type('Current password', PASSWORD);
    type('Authenticator code', '222222');
    send();
    await screen.findByText(SENT);
    expect(patches()[1].stepUpGrantId).toBe('grant-2');
  });

  it.each([
    ['an authenticator app', TOTP, 'Authenticator code', { method: 'totp', code: '123456', operation: 'add_factor' }],
    ['a phone', SMS, 'Verification code', { method: 'sms', code: '123456', operation: 'add_factor' }],
  ])('asks for %s that the page did not know of, and goes through with it', async (_name, now, label, proof) => {
    patchAnswers = [() => json({ error: 'existing_factor_step_up_required' }, 403)];
    me = () => json(now);
    await sendChange();
    send();
    expect(await within(dialog()).findByText(AGAIN)).toBeTruthy();
    type('Current password', PASSWORD);
    type(label, '123456');
    send();
    await screen.findByText(SENT);
    expect(mints()).toEqual([proof]);
  });

  it('asks for a password that the page did not know of', async () => {
    patchAnswers = [() => json({ error: 'Current password is required to change your email address.' }, 400)];
    me = () => json(TOTP);
    await sendChange({ ...TOTP, hasPassword: false });
    type('Authenticator code', '123456');
    send();
    expect(await within(dialog()).findByText('Enter your current password.')).toBeTruthy();
    type('Current password', PASSWORD);
    send();
    await screen.findByText(SENT);
    expect(patches()[1]).toEqual({ email: NEW, currentPassword: PASSWORD, stepUpGrantId: 'grant-1' });
  });

  it('does not send a confirmation that is older than the server keeps it, and asks for the factor again', async () => {
    patchAnswers = [() => json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401)];
    await sendChange(TOTP);
    type('Authenticator code', '123456');
    send();
    await within(dialog()).findByText('Your second factor is confirmed.');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000);
    type('Current password', PASSWORD);
    send();
    expect(await within(dialog()).findByText(AGAIN)).toBeTruthy();
    expect(patches()).toHaveLength(1);
    expect(field('Current password').value).toBe(PASSWORD);
    vi.mocked(Date.now).mockRestore?.();
  });

  it('does not offer the form to an account that has neither password nor factor, and says why', async () => {
    render(<ProfilePage initialUser={{ ...CASEY, hasPassword: false }} />);
    expect(await screen.findByText(/This account has no password and no second factor/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change email address' })).toBeNull();
  });
});

describe('every refusal has its own words, and keeps the address', () => {
  it.each([
    ['wrong password', () => json({ error: 'Invalid credentials', message: 'Invalid credentials', code: 'invalid_credentials' }, 401), 'The current password is wrong. Enter it again.'],
    ['too many tries, with the wait', () => json({ error: 'Too many attempts', retryAfter: 241 }, 429), 'Too many tries. Try again in 5 min.'],
    ['too many tries, without a wait', () => json({ error: 'Too many attempts' }, 429), 'Too many attempts. Please try again in a few minutes.'],
    ['single sign-on', () => json({ error: 'Email changes for this organization are managed through your SSO provider.' }, 403), 'Your organization manages email addresses through its single sign-on provider. Ask an administrator to change yours there.'],
    ['an account that cannot', () => json({ error: 'This account cannot change its email address here.' }, 403), /This account has no password and no second factor/],
    ['an address that the server refuses', () => json({ error: 'Invalid', details: { formErrors: [], fieldErrors: { email: ['Invalid email'] } } }, 400), 'Enter a valid email address.'],
    ['no connection', () => Promise.reject(new TypeError('Failed to fetch')), 'The server could not be reached. Check your connection and try again.'],
    ['anything else', () => json({ error: 'Service temporarily unavailable' }, 503), 'Your email address could not be changed. Try again.'],
  ] as Array<[string, () => Response | Promise<Response>, string | RegExp]>)('%s', async (_name, answer, words) => {
    patchAnswers = [answer];
    await sendChange();
    send();
    expect(within(await within(dialog()).findByRole('alert')).getByText(words)).toBeTruthy();
    expect(field('New email address').value).toBe(NEW);
    expect(field('Current password').value).toBe('');
    expect(patches()).toHaveLength(1);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(JSON.stringify(showToast.mock.calls)).not.toContain(PASSWORD);
    expect(window.location.href).not.toContain(PASSWORD);
  });

  it('second factor to be set up first: with the link that the server names', async () => {
    patchAnswers = [() => json({ error: 'mfa_enrollment_required', enrollUrl: '/auth/mfa/setup' }, 403)];
    await sendChange();
    send();
    expect(await within(dialog()).findByText('Set up your second factor first. After that you can change your email address.')).toBeTruthy();
    expect(within(dialog()).getByRole('link', { name: 'Set up second factor' }).getAttribute('href')).toBe('/auth/mfa/setup');
  });

  it('a wrong password goes to the server once: it is neither replayed nor read as the end of the session', async () => {
    patchAnswers = [() => json({ error: 'Invalid credentials', code: 'invalid_credentials' }, 401)];
    await sendChange();
    send();
    await within(dialog()).findByRole('alert');
    expect(callsTo('/users/me', 'PATCH')[0][1].skipUnauthorizedRetry).toBe(true);
    expect(callsTo('/users/me')).toHaveLength(0);
  });

  it('an access token that ran out is renewed and the change sent again', async () => {
    patchAnswers = [() => json({ error: 'Invalid or expired token' }, 401)];
    await sendChange();
    send();
    await screen.findByText(SENT);
    expect(callsTo('/users/me')).toHaveLength(1);
    expect(patches()).toHaveLength(2);
  });

  it.each([
    ['is no JSON', () => new Response('<html>Unauthorized</html>', { status: 401 })],
    ['breaks off', () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError('network')) }), { status: 401 })],
    ['is empty', () => new Response(null, { status: 401 })],
  ])('a 401 whose body %s is not sent a second time, and does not end the session', async (_name, answer) => {
    patchAnswers = [answer];
    await sendChange();
    send();
    expect(await within(dialog()).findByText('That did not work. As far as we know, nothing has changed. Try again.')).toBeTruthy();
    expect(patches()).toHaveLength(1);
    expect(callsTo('/users/me')).toHaveLength(0);
    expect(navigateTo).not.toHaveBeenCalled();
    expect(field('New email address').value).toBe(NEW);
    expect(field('Current password').value).toBe('');
  });

  it.each([
    ['', () => {}],
    [', also when the renewal has signed the person out already', () => { session.user = null; session.sessionGeneration += 1; }],
  ])('a session that is over goes to sign-in%s', async (_name, signOut) => {
    patchAnswers = [() => json({ error: 'Invalid or expired token' }, 401)];
    me = () => { signOut(); return json({ error: 'Invalid or expired token' }, 401); };
    await sendChange();
    send();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(patches()).toHaveLength(1);
  });

  it('tells the two refusals apart that carry no code by the words that the route really sends', () => {
    const route = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../api/src/routes/users.ts'), 'utf8');
    expect(route).toContain("'Email changes for this organization are managed through your SSO provider.'");
    expect(route).toContain("'This account cannot change its email address here.'");
  });
});
