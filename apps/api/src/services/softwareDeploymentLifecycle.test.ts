import { SOFTWARE_INSTALL_SERVER_TIMEOUT_MS } from '@breeze/shared';
import { describe, expect, it } from 'vitest';
import { earliestSafeStart, POLICY_WINDOW_WAIT_MS } from './softwareDeploymentLifecycle';

const HANDED_OVER = new Date('2027-01-10T01:00:00.000Z');
const TWICE_LATER = new Date(HANDED_OVER.getTime() + 2 * SOFTWARE_INSTALL_SERVER_TIMEOUT_MS);
const WAIT_BEGAN = new Date('2027-01-12T00:00:00.000Z');
const row = { deviceCommandId: 'command', windowWaitUntil: new Date(WAIT_BEGAN.getTime() + POLICY_WINDOW_WAIT_MS) };
const command = (set: Partial<Parameters<typeof earliestSafeStart>[1] & object>) =>
  ({ status: 'failed', executedAt: HANDED_OVER, deliverBy: null, result: null, ...set });
const timeout = (reason?: string) => ({ status: 'timeout', timedOutBy: 'server', ...(reason ? { reason } : {}) });

describe('earliestSafeStart', () => {
  it('the two times of the contract', () => {
    expect(POLICY_WINDOW_WAIT_MS).toBe(35 * 24 * 60 * 60 * 1000);
    expect(TWICE_LATER.toISOString()).toBe('2027-01-10T03:30:00.000Z');
  });

  it.each([
    ['the row never had a command', { ...row, deviceCommandId: null }, null],
    ['never handed over until its deadline', row, command({ executedAt: null, result: timeout('not_delivered_before_deadline') })],
    ['given back and closed after that', row, command({ executedAt: null, result: timeout('cancelled_after_sending') })],
    ['cancelled before it was handed over', row, command({ status: 'cancelled', executedAt: null, result: { status: 'cancelled' } })],
    ['answered with a success', row, command({ status: 'completed', result: { status: 'completed', exitCode: 0 } })],
    ['answered with a failure', row, command({ result: { status: 'failed', exitCode: 1603 } })],
    ['answered with an exit code alone', row, command({ result: { status: 'completed', exitCode: 3 } })],
    ['answered, but the answer could not be stored', row, command({ result: { status: 'result_processing_failed', processingFailedAt: 'x' } })],
  ])('at once: %s', (_name, of, last) => {
    expect(earliestSafeStart(of, last)).toBeNull();
  });

  it.each([
    ['it is still with the device', command({ status: 'sent' })],
    ['a person marked it as failed', command({ result: timeout('operator_marked_failed') })],
    ['the server gave up waiting', command({ result: timeout() })],
    ['cancelled while it was with the device', command({ status: 'cancelled', result: { status: 'cancelled' } })],
    ['closed when its push failed after a retry', command({ result: timeout('attempt_ended') })],
    ['failed with nothing that says who failed it', command({ result: null })],
  ])('twice the install timeout after the handover: %s', (_name, last) => {
    expect(earliestSafeStart(row, last)).toEqual(TWICE_LATER);
  });

  it('a command that can still be handed over counts from its deadline', () => {
    expect(earliestSafeStart(row, command({ status: 'pending', executedAt: null, deliverBy: HANDED_OVER }))).toEqual(TWICE_LATER);
  });

  it('without a time to count from, it counts from the begin of the wait', () => {
    const want = new Date(WAIT_BEGAN.getTime() + 2 * SOFTWARE_INSTALL_SERVER_TIMEOUT_MS);
    expect(earliestSafeStart(row, null)).toEqual(want);
    expect(earliestSafeStart(row, command({ status: 'sent', executedAt: null }))).toEqual(want);
    expect(earliestSafeStart(row, command({ status: 'pending', executedAt: null }))).toEqual(want);
  });
});
