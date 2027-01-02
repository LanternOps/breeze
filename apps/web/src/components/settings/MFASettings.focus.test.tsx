import { useState, type ComponentProps } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import MFASettings from './MFASettings';

type Props = Partial<ComponentProps<typeof MFASettings>>;

const expectHeading = (name: string) => expect(screen.getByRole('heading', { name })).toHaveFocus();
const STATUS = 'Multi-factor authentication';
const press = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  screen.getByRole('button', { name }).focus();
  await user.keyboard('{Enter}');
};
const later = <T,>() => {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { answer = resolve; });
  return { promise, answer: (value: T) => act(async () => answer(value)) };
};

/** As ProfilePage: the account changes with the answer, and `loading` is true until then. */
function Page({ work, ...props }: Props & { work?: Promise<unknown> }) {
  const [account, setAccount] = useState<Props>({});
  const [loading, setLoading] = useState(false);
  const run = (after: Props) => async () => {
    setLoading(true);
    await work;
    setAccount(after);
    setLoading(false);
    return true;
  };
  return (
    <MFASettings
      hasPassword
      loading={loading}
      onRequestSetup={run({ totpSecret: 'ABCD' })}
      onEnable={run({ enabled: true, mfaMethod: 'totp', recoveryCodes: ['aaaa-1111'] })}
      onDisable={run({ enabled: false, mfaMethod: null })}
      onRemoveTotp={run({ totpEnrolled: false })}
      onGenerateRecoveryCodes={run({ recoveryCodes: ['bbbb-2222'] })}
      onVerifyPhone={async () => ({ success: true })}
      onConfirmPhone={async () => ({ success: true })}
      onEnableSmsMfa={async () => { await work; return { success: true, recoveryCodes: ['cccc-3333'] }; }}
      {...props}
      {...account}
    />
  );
}

const totp: Props = { enabled: true, mfaMethod: 'totp', totpEnrolled: true };
const backup: Props = { enabled: true, mfaMethod: 'passkey', totpEnrolled: true, passkeyCount: 1 };

describe('MFASettings: where the focus is after a step', () => {
  it('takes no focus when the page opens', () => {
    render(<Page {...totp} />);
    expect(document.body).toHaveFocus();
  });

  it.each<[string, Props, string, string, string]>([
    ['the password before the set-up', {}, 'mfa-setup-start', 'Confirm your password', 'Cancel'],
    ['switching off', totp, 'Disable', 'Disable MFA', 'Cancel'],
    ['removing the app', backup, 'mfa-totp-backup-remove-start', 'Remove authenticator app', 'Cancel'],
    ['new recovery codes', totp, 'mfa-recovery-regenerate-start', 'Generate new recovery codes', 'Back'],
    ['a phone number', { smsAllowed: true }, 'Verify phone', 'Verify your phone number', 'Cancel'],
    ['text messages', { smsAllowed: true, phoneVerified: true }, 'sms', 'Enable SMS MFA', 'Cancel'],
  ])('%s: the heading of the view, and of the overview after Cancel', async (_what, props, open, heading, back) => {
    const user = userEvent.setup();
    render(<Page {...props} />);
    const button = open === 'sms'
      ? screen.getAllByRole('button', { name: 'Enable' })[1]
      : screen.queryByTestId(open) ?? screen.getByRole('button', { name: open });
    button.focus();
    await user.keyboard('{Enter}');
    expectHeading(heading);
    await press(user, back);
    expectHeading(STATUS);
  });

  it('switching on: the set-up, then the recovery codes, then the overview', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await press(user, 'Enable');
    await user.tab();
    expect(screen.getByLabelText('Current password')).toHaveFocus();
    await user.keyboard('Secret1x{Enter}');
    expectHeading('Set up authenticator');
    await user.click(screen.getByRole('textbox', { name: 'Digit 1 of 6' }));
    await user.keyboard('123456');
    await press(user, 'Verify and enable');
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expectHeading('Save your recovery codes');
    await press(user, 'Done');
    expectHeading(STATUS);
  });

  it('switched off', async () => {
    const user = userEvent.setup();
    render(<Page {...totp} />);
    await press(user, 'Disable');
    await user.click(screen.getByRole('textbox', { name: 'Digit 1 of 6' }));
    await user.keyboard('123456');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await press(user, 'Disable MFA');
    expectHeading(STATUS);
  });

  it('app removed', async () => {
    const user = userEvent.setup();
    render(<Page {...backup} />);
    await user.click(screen.getByTestId('mfa-totp-backup-remove-start'));
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await press(user, 'Remove authenticator app');
    expectHeading(STATUS);
  });

  it('new recovery codes, and after Done', async () => {
    const user = userEvent.setup();
    render(<Page {...totp} />);
    await user.click(screen.getByTestId('mfa-recovery-regenerate-start'));
    await user.type(screen.getByLabelText('Current MFA code'), '123456');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    screen.getByTestId('mfa-recovery-regenerate').focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByTestId('confirm-regenerate-recovery-codes'));
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    expectHeading('Save your recovery codes');
    await press(user, 'Done');
    expectHeading(STATUS);
  });

  it('phone confirmed; the boxes take the focus when they come', async () => {
    const user = userEvent.setup();
    render(<Page smsAllowed />);
    await press(user, 'Verify phone');
    await user.type(screen.getByLabelText('Phone number'), '+15005550100');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await press(user, 'Send code');
    expect(screen.getByRole('textbox', { name: 'Digit 1 of 6' })).toHaveFocus();
    await user.keyboard('123456');
    await press(user, 'Verify phone');
    expectHeading(STATUS);
  });

  it('leaves the person who went on to another part of the page', async () => {
    const user = userEvent.setup();
    const answer = later<void>();
    render(<><Page {...backup} work={answer.promise} /><input aria-label="Elsewhere" /></>);
    await user.click(screen.getByTestId('mfa-totp-backup-remove-start'));
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await press(user, 'Remove authenticator app');
    await user.click(screen.getByLabelText('Elsewhere'));
    await answer.answer();
    expect(screen.getByRole('heading', { name: STATUS })).toBeInTheDocument();
    expect(screen.getByLabelText('Elsewhere')).toHaveFocus();
  });
});

describe('MFASettings: what waits keeps the focus and does nothing', () => {
  it('the password field sends once and stays where it is', async () => {
    const user = userEvent.setup();
    const answer = later<boolean>();
    const onRequestSetup = vi.fn(() => answer.promise);
    render(<MFASettings hasPassword onRequestSetup={onRequestSetup} />);
    await press(user, 'Enable');
    const field = screen.getByLabelText('Current password');
    await user.type(field, 'Secret1x');
    await user.keyboard('{Enter}{Enter}');
    expect(field).toHaveFocus();
    expect(field).toBeEnabled();
    expect(field).toHaveAttribute('readonly');
    expect(onRequestSetup).toHaveBeenCalledTimes(1);
    await answer.answer(false);
    expect(field).toHaveFocus();
  });

  it('switching on text messages: sends once, and the button keeps the focus', async () => {
    const user = userEvent.setup();
    const answer = later<{ success: boolean; error?: string }>();
    const onEnableSmsMfa = vi.fn(() => answer.promise);
    render(<MFASettings hasPassword smsAllowed phoneVerified onEnableSmsMfa={onEnableSmsMfa} loading={false} />);
    await user.click(screen.getAllByRole('button', { name: 'Enable' })[1]);
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    const button = screen.getByRole('button', { name: 'Enable SMS MFA' });
    button.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(onEnableSmsMfa).toHaveBeenCalledTimes(1);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    await answer.answer({ success: false, error: 'Refused' });
    expect(button).toHaveFocus();
    expect(button).not.toHaveAttribute('aria-disabled');
  });

  const noop = { onDisable: vi.fn(), onRemoveTotp: vi.fn(), onGenerateRecoveryCodes: vi.fn(), onSendRecoveryStepUpCode: vi.fn(), onSsoReauth: vi.fn(), onSsoReauthManage: vi.fn() };
  it.each<[string, Props, string[]]>([
    ['the overview', backup, ['mfa-totp-backup-remove-start']],
    ['the overview without MFA', {}, ['mfa-setup-start']],
    ['the overview with a passkey only', { ...backup, totpEnrolled: false }, ['mfa-totp-backup-start']],
    ['switching off by text message', { enabled: true, mfaMethod: 'sms', ssoResumeView: 'disable' }, ['mfa-disable-send-sms']],
    ['recovery codes by text message', { enabled: true, mfaMethod: 'sms', ssoResumeView: 'recovery' }, ['mfa-recovery-send-sms']],
    ['recovery codes with a backup', { ...backup, ssoResumeView: 'recovery' }, ['mfa-recovery-use-totp']],
    ['removing the app', { ...backup, ssoResumeView: 'remove-totp' }, ['mfa-totp-remove-use-code']],
    ['removing the app without a password', { ...backup, hasPassword: false, ssoReauthGrantAvailable: false, ssoResumeView: 'remove-totp' }, ['mfa-totp-remove-sso-reauth']],
    ['set-up without a grant', { hasPassword: false, ssoReauthGrantAvailable: false, ssoSetupReady: true }, ['mfa-sso-reauth-retry']],
  ])('%s', async (_what, props, ids) => {
    const user = userEvent.setup();
    Object.values(noop).forEach((fn) => fn.mockClear());
    render(<MFASettings hasPassword {...noop} {...props} loading />);
    for (const id of ids) {
      const button = screen.getByTestId(id);
      const before = screen.getByRole('heading', { level: 2 }).textContent;
      expect(button).toBeEnabled();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await user.click(button);
      expect(button).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(before!);
    }
    Object.values(noop).forEach((fn) => expect(fn).not.toHaveBeenCalled());
  });
});

describe('MFASettings: a refusal that empties a field puts the focus into it', () => {
  const refuse = async () => false as const;

  it.each<[string, Props, string]>([
    ['with a code of the app', totp, 'mfa-recovery-factor-code'],
    ['with a passkey', { ...backup, totpEnrolled: false }, 'mfa-recovery-password'],
    ['with a code and without a password', { ...totp, hasPassword: false }, 'mfa-recovery-factor-code'],
  ])('new recovery codes %s', async (_what, props, id) => {
    const user = userEvent.setup();
    render(<Page {...props} onGenerateRecoveryCodes={refuse} />);
    await user.click(screen.getByTestId('mfa-recovery-regenerate-start'));
    const code = document.getElementById('mfa-recovery-factor-code');
    const password = document.getElementById('mfa-recovery-password');
    if (code) await user.type(code, '123456');
    if (password) await user.type(password, 'Secret1x');
    await user.click(screen.getByTestId('mfa-recovery-regenerate'));
    await user.click(screen.getByTestId('confirm-regenerate-recovery-codes'));
    await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
    const field = document.getElementById(id);
    expect(field).toHaveValue('');
    expect(field).toHaveFocus();
  });

  it('removing the app with a code', async () => {
    const user = userEvent.setup();
    render(<Page {...backup} onRemoveTotp={refuse} />);
    await user.click(screen.getByTestId('mfa-totp-backup-remove-start'));
    await user.click(screen.getByTestId('mfa-totp-remove-use-code'));
    await user.type(screen.getByTestId('mfa-totp-remove-code'), '123456');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await user.click(screen.getByTestId('mfa-totp-remove-submit'));
    expect(screen.getByTestId('mfa-totp-remove-code')).toHaveValue('');
    expect(screen.getByTestId('mfa-totp-remove-code')).toHaveFocus();
  });

  it('removing the app with the passkey empties nothing, and the button keeps the focus', async () => {
    const user = userEvent.setup();
    render(<Page {...backup} onRemoveTotp={refuse} />);
    await user.click(screen.getByTestId('mfa-totp-backup-remove-start'));
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await user.click(screen.getByTestId('mfa-totp-remove-submit'));
    expect(screen.getByTestId('mfa-totp-remove-submit')).toHaveFocus();
  });

  it('leaves the person who went on meanwhile', async () => {
    const user = userEvent.setup();
    const answer = later<false>();
    render(<><Page {...backup} onRemoveTotp={() => answer.promise} /><input aria-label="Elsewhere" /></>);
    await user.click(screen.getByTestId('mfa-totp-backup-remove-start'));
    await user.click(screen.getByTestId('mfa-totp-remove-use-code'));
    await user.type(screen.getByTestId('mfa-totp-remove-code'), '123456');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await user.click(screen.getByTestId('mfa-totp-remove-submit'));
    await user.click(screen.getByLabelText('Elsewhere'));
    await answer.answer(false);
    expect(screen.getByTestId('mfa-totp-remove-code')).toHaveValue('');
    expect(screen.getByLabelText('Elsewhere')).toHaveFocus();
  });
});
