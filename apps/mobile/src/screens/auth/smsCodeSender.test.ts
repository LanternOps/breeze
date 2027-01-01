import { describe, expect, it, vi } from 'vitest';
import {
  createSmsCodeSender,
  initialSmsCodeState,
  RESEND_WAIT_SECONDS,
  resendLabel,
  resendWaitSeconds,
  smsSubtitle,
  type SmsCodeState,
} from './smsCodeSender';

function setup() {
  const answers: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  const send = vi.fn((_tempToken: string) => new Promise<void>((resolve, reject) => { answers.push({ resolve, reject }); }));
  const clock = { now: 1_000_000 };
  const states: SmsCodeState[] = [];
  const onExpired = vi.fn();
  const sender = createSmsCodeSender({
    send,
    now: () => clock.now,
    onState: (s) => states.push(s),
    isExpired: (e) => (e as { expired?: boolean }).expired === true,
    onExpired,
  });
  const last = () => states.at(-1) ?? initialSmsCodeState;
  return { sender, send, answers, clock, last, onExpired };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const serverError = { message: 'Failed to send SMS code', statusCode: 500 };

describe('one automatic text message for each challenge', () => {
  it('a failed send is not repeated by itself', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].reject(serverError);
    await flush();
    t.sender.sendFirst('a');
    t.sender.sendFirst('a');
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.last()).toMatchObject({ phase: 'failed', error: 'Failed to send SMS code' });
  });

  it('a new challenge gets its own, without waiting', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.sender.sendFirst('b');
    expect(t.send.mock.calls).toEqual([['a'], ['b']]);
  });

  it('a late answer for the old challenge does not touch the new one', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.sender.sendFirst('b');
    t.answers[1].resolve();
    await flush();
    t.answers[0].reject(serverError);
    await flush();
    expect(t.last()).toMatchObject({ phase: 'sent', error: null });
  });
});

describe('Resend', () => {
  it('a second tap sends nothing', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].resolve();
    await flush();
    t.clock.now += RESEND_WAIT_SECONDS * 1000;
    t.sender.resend('a');
    t.sender.resend('a');
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it('waits after a send the server answered, also a failed one', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].reject(serverError);
    await flush();
    t.sender.resend('a');
    expect(t.send).toHaveBeenCalledTimes(1);
    t.clock.now += RESEND_WAIT_SECONDS * 1000;
    t.sender.resend('a');
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it('is open at once when the request never got an answer', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].reject(new TypeError('Network request failed'));
    await flush();
    expect(resendWaitSeconds(t.last(), t.clock.now)).toBe(0);
    t.sender.resend('a');
    expect(t.send).toHaveBeenCalledTimes(2);
  });

  it('waits after a timeout: that message may still be on its way', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].reject(Object.assign(new Error('Request timed out after 15000ms'), { name: 'FetchTimeoutError' }));
    await flush();
    t.sender.resend('a');
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.last().error).toBe('The server did not answer in time. The code may still arrive.');
    expect(smsSubtitle(t.last(), null)).toBe("We don't know yet whether a code was sent to your phone.");
  });

  it('counts real time, so a stay in the background is not added', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].resolve();
    await flush();
    expect(resendLabel(t.last(), t.clock.now)).toBe('Resend code in 30s');
    expect(resendLabel(t.last(), t.clock.now + 12_500)).toBe('Resend code in 18s');
    expect(resendLabel(t.last(), t.clock.now + 60_000)).toBe('Resend code');
  });
});

it('an expired sign-in is handed on, not shown as a failed message', async () => {
  const t = setup();
  t.sender.sendFirst('a');
  t.answers[0].reject({ expired: true, message: 'Invalid or expired MFA session' });
  await flush();
  expect(t.onExpired).toHaveBeenCalledExactlyOnceWith('a');
  // Not left in `sending`, which would close Resend for good.
  expect(t.last()).toMatchObject({ phase: 'failed', error: null });
});

describe('smsSubtitle', () => {
  it('says "We sent" only after it was sent', async () => {
    const t = setup();
    expect(smsSubtitle(initialSmsCodeState, '1234')).not.toMatch(/We sent/);
    t.sender.sendFirst('a');
    expect(smsSubtitle(t.last(), '1234')).toBe('Sending a 6-digit code to the phone ending in 1234…');
    t.answers[0].reject(serverError);
    await flush();
    expect(smsSubtitle(t.last(), '1234')).toBe("We couldn't send a code to the phone ending in 1234.");
    t.clock.now += 30_000;
    t.sender.resend('a');
    t.answers[1].resolve();
    await flush();
    expect(smsSubtitle(t.last(), '1234')).toBe('We sent a 6-digit code to the phone ending in 1234.');
    expect(smsSubtitle(t.last(), null)).toBe('We sent a 6-digit code to your phone.');
  });

  it('keeps saying so when a later Resend fails: the first code is still good', async () => {
    const t = setup();
    t.sender.sendFirst('a');
    t.answers[0].resolve();
    await flush();
    t.clock.now += 30_000;
    t.sender.resend('a');
    t.answers[1].reject(serverError);
    await flush();
    expect(smsSubtitle(t.last(), null)).toMatch(/^We sent/);
    expect(t.last().error).toBe('Failed to send SMS code');
  });
});
