import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { MfaMethod } from '../../stores/auth';
import MFAVerifyForm from './MFAVerifyForm';

const box = (n: number) => screen.getByRole('textbox', { name: `Digit ${n} of 6` });
const boxes = () => screen.getAllByRole('textbox', { name: /^Digit/ }) as HTMLInputElement[];
const typed = () => boxes().map((el) => el.value).join('');

/** The state that LoginPage holds around the form. */
function Page({ check, send, start = 'totp', methods = ['totp', 'sms', 'passkey', 'recovery'], passkey }: {
  check?: (code: string) => Promise<string | undefined>;
  send?: () => Promise<boolean>;
  passkey?: () => Promise<string | undefined>;
  start?: MfaMethod;
  methods?: MfaMethod[];
}) {
  const [method, setMethod] = useState(start);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [smsSending, setSmsSending] = useState(false);
  const [smsSent, setSmsSent] = useState(false);
  const run = async (ask: () => Promise<string | undefined>) => {
    setLoading(true);
    setError(undefined);
    setError(await ask());
    setLoading(false);
  };
  return (
    <MFAVerifyForm
      mfaMethod={method}
      methods={methods}
      loading={loading}
      errorMessage={error}
      onMethodChange={(next) => { setMethod(next); setError(undefined); if (next !== 'sms') setSmsSent(false); }}
      onSubmit={(code) => run(() => check!(code))}
      onPasskeyVerify={() => run(() => passkey!())}
      onSendSmsCode={async () => {
        setSmsSending(true);
        const ok = await send!();
        if (ok) setSmsSent(true);
        setSmsSending(false);
        return ok;
      }}
      smsSending={smsSending}
      smsSent={smsSent}
      phoneLast4="0100"
    />
  );
}

const later = <T,>() => {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { answer = resolve; });
  return { promise, answer: (value: T) => act(async () => answer(value)) };
};

describe('MFAVerifyForm by keyboard', () => {
  it('names the group and each box, with what to enter', () => {
    render(<Page />);
    expect(screen.getByRole('group', { name: 'Verification code' })).toHaveAccessibleDescription(/authenticator app/);
    expect(boxes()).toHaveLength(6);
    expect(box(1)).toHaveFocus();
  });

  it('keeps the boxes readable and the focus while the code is checked, and takes nothing meanwhile', async () => {
    const user = userEvent.setup();
    const answer = later<string | undefined>();
    const check = vi.fn(() => answer.promise);
    render(<Page check={check} />);
    await user.keyboard('123456{Enter}');
    expect(box(6)).toHaveFocus();
    expect(box(6)).toHaveAttribute('readonly');
    await user.keyboard('{Backspace}9{Enter}');
    await user.click(box(1));
    await user.paste('999999');
    expect(typed()).toBe('123456');
    expect(check).toHaveBeenCalledTimes(1);
    await answer.answer(undefined);
  });

  it('says a wrong code once, tied to the group, and starts again in the first box', async () => {
    const user = userEvent.setup();
    render(<Page check={async () => 'Invalid MFA code'} />);
    // Before the text: a region that arrives with its text is not read everywhere.
    const region = screen.getByRole('alert');
    expect(region).toBeEmptyDOMElement();
    await user.keyboard('123456{Enter}');
    expect(region).toHaveTextContent('Invalid MFA code');
    expect(screen.getByRole('group', { name: 'Verification code' })).toHaveAccessibleDescription(/Invalid MFA code/);
    expect(box(1)).toHaveFocus();
    await user.keyboard('654321');
    expect(typed()).toBe('654321');
  });

  it.each(['129870', '123456'])('takes %s after 123456 was refused: the boxes are empty, and every key moves on', async (next) => {
    const user = userEvent.setup();
    const check = vi.fn(async (_code: string) => 'Invalid MFA code');
    render(<Page check={check} />);
    await user.keyboard('123456{Enter}');
    expect(typed()).toBe('');
    expect(box(1)).toHaveFocus();
    expect(screen.getByTestId('mfa-submit')).toBeDisabled();
    await user.keyboard(`${next}{Enter}`);
    expect(check.mock.calls).toEqual([['123456'], [next]]);
  });

  it('moves on when a box already holds the digit that is typed', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.keyboard('123456');
    await user.click(box(1));
    await user.keyboard('129870');
    expect(typed()).toBe('129870');
    await user.click(box(1));
    await user.keyboard('1');
    expect(box(2)).toHaveFocus();
  });

  it('empties the boxes when a code was sent again, and keeps what was typed while it was sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const answers = [later<boolean>(), later<boolean>()];
      const send = vi.fn(async () => true);
      render(<Page start="sms" send={send} />);
      await screen.findByRole('group', { name: 'Verification code' });
      const resend = async (n: number) => {
        // One second at a time: each render starts the next one.
        for (let i = 0; i < 61; i++) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        send.mockImplementationOnce(() => answers[n].promise);
        await user.click(screen.getByRole('button', { name: 'Resend code' }));
      };
      await user.keyboard('123456');
      await resend(0);
      await answers[0].answer(false);
      expect(typed()).toBe('123456');
      await user.click(screen.getByRole('button', { name: 'Resend code' }));
      await act(async () => {});
      expect(typed()).toBe('');
      expect(box(1)).toHaveFocus();
      await resend(1);
      await user.click(box(1));
      await user.keyboard('98');
      await answers[1].answer(true);
      expect(typed()).toBe('98');
      expect(box(3)).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts again in the first box when Verify was pressed by keyboard', async () => {
    const user = userEvent.setup();
    render(<Page methods={['totp']} check={async () => 'Invalid MFA code'} />);
    await user.keyboard('123456');
    await user.tab();
    expect(screen.getByTestId('mfa-submit')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(box(1)).toHaveFocus();
  });

  it('takes a pasted code', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.paste('12 34-56');
    expect(typed()).toBe('123456');
    expect(box(6)).toHaveFocus();
  });

  it('takes a code that a password manager puts in the first box, or in box after box', () => {
    const { unmount } = render(<Page />);
    expect(box(1)).toHaveAttribute('autocomplete', 'one-time-code');
    fireEvent.change(box(1), { target: { value: '123456' } });
    expect(typed()).toBe('123456');
    unmount();
    render(<Page />);
    boxes().forEach((el, index) => fireEvent.change(el, { target: { value: String(index + 1) } }));
    expect(typed()).toBe('123456');
  });

  it('sends no text message while the person looks through the choices, and keeps them in the list', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => true);
    render(<Page send={send} passkey={async () => undefined} />);
    const list = () => screen.getByTestId('mfa-method-select');
    await user.tab({ shift: true });
    expect(list()).toHaveFocus();
    // jsdom does not move a select with the arrow keys; each step is this change.
    for (const method of ['sms', 'passkey', 'recovery', 'passkey', 'sms', 'totp', 'sms']) {
      fireEvent.change(list(), { target: { value: method } });
      await act(async () => {});
      expect(list()).toHaveValue(method);
      expect(list()).toHaveFocus();
    }
    expect(send).not.toHaveBeenCalled();

    await user.tab();
    expect(screen.getByRole('button', { name: 'Send code' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    expect(box(1)).toHaveFocus();
  });

  it('still sends the message once by itself when text message is the way the account signs in', async () => {
    const send = vi.fn(async () => true);
    render(<Page start="sms" send={send} />);
    await screen.findByRole('group', { name: 'Verification code' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(box(1)).toHaveFocus();
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'totp' } });
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'sms' } });
    await act(async () => {});
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not try again by itself when that message could not be sent: "Send code" does', async () => {
    const user = userEvent.setup();
    let asked = 0;
    // An end, so that a form that goes on asking fails here and does not hang.
    const send = vi.fn(async () => { asked += 1; return asked > 5; });
    render(<Page start="sms" send={send} />);
    for (let i = 0; i < 10; i++) await act(async () => {});
    expect(send).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    expect(send).toHaveBeenCalledTimes(2);
    send.mockResolvedValueOnce(true);
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    expect(send).toHaveBeenCalledTimes(3);
    expect(box(1)).toHaveFocus();
  });

  it('leaves the person who went on while the message was being sent', async () => {
    const answer = later<boolean>();
    render(<Page start="sms" send={() => answer.promise} />);
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    await answer.answer(true);
    expect(boxes()).toHaveLength(6);
    expect(other).toHaveFocus();
    other.remove();
  });

  it('can ask for a message again after looking at another way, and goes into the boxes after each', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => true);
    render(<Page start="sms" send={send} />);
    await screen.findByRole('group', { name: 'Verification code' });
    await user.keyboard('12');
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'totp' } });
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'sms' } });
    await user.click(screen.getByRole('button', { name: 'Send code' }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(box(1)).toHaveFocus();
    // It waits, and says so without losing the focus.
    const again = screen.getByRole('button', { name: /^Resend code/ });
    expect(again).toHaveAttribute('aria-disabled', 'true');
    again.focus();
    await user.keyboard('{Enter}');
    expect(send).toHaveBeenCalledTimes(2);
    expect(again).toHaveFocus();
  });

  it('keeps the focus on Send code while it sends, sends once, and keeps it after a failure', async () => {
    const user = userEvent.setup();
    const answer = later<boolean>();
    const send = vi.fn(() => answer.promise);
    render(<Page send={send} />);
    fireEvent.change(screen.getByTestId('mfa-method-select'), { target: { value: 'sms' } });
    screen.getByRole('button', { name: 'Send code' }).focus();
    await user.keyboard('{Enter}{Enter}');
    expect(send).toHaveBeenCalledTimes(1);
    await answer.answer(false);
    expect(screen.getByRole('button', { name: 'Send code' })).toHaveFocus();
  });

  it('reads the step when it starts without a box, and keeps the focus on the passkey button after a refusal', async () => {
    const user = userEvent.setup();
    render(<Page start="passkey" methods={['passkey']} passkey={async () => 'Passkey refused'} />);
    expect(screen.getByRole('heading', { name: 'Use your passkey' })).toHaveFocus();
    await user.tab();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('Passkey refused');
    expect(screen.getByTestId('mfa-passkey-submit')).toHaveFocus();
  });

  it('keeps the recovery code and the focus after a refusal, and says why', async () => {
    const user = userEvent.setup();
    render(<Page start="recovery" check={async () => 'Invalid recovery code'} />);
    const field = screen.getByLabelText('Recovery code');
    await user.click(field);
    await user.keyboard('abcd-1234{Enter}');
    expect(field).toHaveFocus();
    expect(field).toHaveAccessibleDescription(/Invalid recovery code/);
  });
});
