import { useState } from 'react';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import MFASettings from './MFASettings';

const box = (n: number) => screen.getByRole('textbox', { name: `Digit ${n} of 6` });
const typed = () => screen.getAllByRole('textbox', { name: /^Digit/ }).map((el) => (el as HTMLInputElement).value).join('');
const group = () => screen.getByRole('group', { name: 'Verification code' });

/** As ProfilePage: a refusal is an `errorMessage`, and the handler answers false. */
function Page(props: Partial<React.ComponentProps<typeof MFASettings>>) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const refuse = async () => {
    setLoading(true);
    setError(undefined);
    await Promise.resolve();
    setError('Invalid MFA code');
    setLoading(false);
    return false as const;
  };
  return <MFASettings hasPassword loading={loading} errorMessage={error} onEnable={refuse} onDisable={refuse} onRequestSetup={() => true} {...props} />;
}

const expectRefused = () => {
  expect(screen.getAllByRole('alert').map((el) => el.textContent)).toContain('Invalid MFA code');
  expect(group()).toHaveAccessibleDescription(/Invalid MFA code/);
  expect(box(1)).toHaveFocus();
  expect(typed()).toBe('');
};

describe('MFASettings: the boxes for the code by keyboard', () => {
  it('switching on: named boxes, a wrong code is said, and the next one starts in the first box', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(screen.getByTestId('mfa-setup-start'));
    await user.tab();
    await user.keyboard('Secret1x{Enter}');
    await user.tab();
    expect(box(1)).toHaveFocus();
    await user.paste('123456');
    await user.tab();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Verify and enable' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expectRefused();
    await user.keyboard('65');
    expect(box(1)).toHaveValue('6');
    expect(box(2)).toHaveValue('5');
  });

  it('switching off: the same', async () => {
    const user = userEvent.setup();
    render(<Page enabled mfaMethod="totp" totpEnrolled />);
    await user.click(screen.getByRole('button', { name: 'Disable' }));
    await user.tab();
    await user.keyboard('123456');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    screen.getByRole('button', { name: 'Disable MFA' }).focus();
    await user.keyboard('{Enter}');
    expectRefused();
  });

  it('confirming a phone number: the same, and the number has a name', async () => {
    const user = userEvent.setup();
    render(
      <Page
        smsAllowed
        onVerifyPhone={async () => ({ success: true })}
        onConfirmPhone={async () => ({ success: false, error: 'Invalid MFA code' })}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Verify phone' }));
    await user.type(screen.getByLabelText('Phone number'), '+15005550100');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    expect(box(1)).toHaveFocus();
    await user.keyboard('123456');
    screen.getByRole('button', { name: 'Verify phone' }).focus();
    await act(async () => { await user.keyboard('{Enter}'); });
    expectRefused();
  });

  it.each(['129870', '123456'])('takes %s after 123456 was refused', async (next) => {
    const user = userEvent.setup();
    const onConfirmPhone = vi.fn(async (_phone: string, _code: string, _password: string) => ({ success: false, error: 'Invalid MFA code' }));
    render(<Page smsAllowed onVerifyPhone={async () => ({ success: true })} onConfirmPhone={onConfirmPhone} />);
    await user.click(screen.getByRole('button', { name: 'Verify phone' }));
    await user.type(screen.getByLabelText('Phone number'), '+15005550100');
    await user.type(screen.getByLabelText('Current password'), 'Secret1x');
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    await user.keyboard('123456');
    await user.click(screen.getByRole('button', { name: 'Verify phone' }));
    await user.keyboard(next);
    await user.click(screen.getByRole('button', { name: 'Verify phone' }));
    expect(onConfirmPhone.mock.calls.map((call) => call[1])).toEqual(['123456', next]);
  });

  it('switching off by text message: a code that is sent again empties the boxes, a failure does not', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => true);
    render(<Page enabled mfaMethod="sms" onSendRecoveryStepUpCode={send} />);
    await user.click(screen.getByRole('button', { name: 'Disable' }));
    await user.click(box(1));
    await user.keyboard('123456');
    send.mockResolvedValueOnce(false);
    await user.click(screen.getByTestId('mfa-disable-send-sms'));
    expect(typed()).toBe('123456');
    await user.click(screen.getByTestId('mfa-disable-send-sms'));
    expect(typed()).toBe('');
  });
});
