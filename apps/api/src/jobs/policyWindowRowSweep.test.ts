import { describe, expect, it } from 'vitest';
import { AGENT_INSTALLED_AGAIN } from '../services/softwareDeploymentWaiting';
import {
  ANSWER_NOT_PROCESSED, CANCELLED_TOO_LATE, DEVICE_DID_NOT_ANSWER, OUTCOME_UNKNOWN, endOfRow, type SweptRow,
} from './policyWindowRowSweep';

const row = (command: SweptRow['command'], more: Partial<SweptRow> = {}): SweptRow =>
  ({ waiting: false, cancelRequested: false, earlierSuccess: false, silent: false, notSentAgain: false, command, ...more });
const closed = (result: unknown, { status = 'failed', handedOver = false } = {}) => ({ status, result, handedOver });
const givenUp = (more: Record<string, unknown>) => ({ status: 'timeout', timedOutBy: 'server', error: 'text', ...more });
const NEVER_TAKEN = givenUp({ clock: 'delivery', reason: 'not_delivered_before_deadline' });

describe('endOfRow', () => {
  it.each([
    ['waits', row(null, { waiting: true, silent: true })],
    ['queued', row(closed(null, { status: 'pending' }), { silent: true })],
    ['handed over, in time', row(closed(null, { status: 'sent', handedOver: true }))],
    ['no command, in time', row(null)],
    ['ended with nothing stored, in time', row(closed(null, { status: 'completed', handedOver: true }))],
    ['not processed, in time', row(closed({ status: 'result_processing_failed' }, { handedOver: true }), { silent: true })],
  ])('leaves a row whose clock still runs: %s', (_name, swept) => {
    expect(endOfRow(swept)).toEqual({ kind: 'leave' });
  });

  it.each([
    ['handed over and silent', row(closed(null, { status: 'sent', handedOver: true }), { silent: true }), DEVICE_DID_NOT_ANSWER],
    ['the same after a cancel', row(closed(null, { status: 'sent', handedOver: true }), { silent: true, cancelRequested: true }), CANCELLED_TOO_LATE],
    ['ended with nothing stored', row(closed(null, { status: 'completed', handedOver: true }), { silent: true }), DEVICE_DID_NOT_ANSWER],
    ['nothing stored, and no handover known', row(closed(null), { silent: true, cancelRequested: true }), OUTCOME_UNKNOWN],
    ['no command', row(null, { silent: true }), OUTCOME_UNKNOWN],
    ['not processed', row(closed({ status: 'result_processing_failed' }), { notSentAgain: true }), ANSWER_NOT_PROCESSED],
    ['refused', row(closed(givenUp({ clock: 'delivery', reason: 'delivery_refused', error: 'no licence' }))), 'no licence'],
    ['a new install of the agent', row(closed({ status: 'cancelled', reason: 'superseded_by_reattach' }, { status: 'cancelled' })), AGENT_INSTALLED_AGAIN],
  ])('fails: %s', (_name, swept, message) => {
    expect(endOfRow(swept)).toEqual({ kind: 'fail', message });
  });

  it('gives a row back to waiting only when its command cannot have reached the device', () => {
    expect(endOfRow(row(closed(NEVER_TAKEN)))).toEqual({ kind: 'return' });
    expect(endOfRow(row(closed(givenUp({ clock: 'delivery', reason: 'delivery_deferred' }))))).toEqual({ kind: 'return' });
    for (const command of [
      closed(NEVER_TAKEN, { handedOver: true }),
      closed({ ...NEVER_TAKEN, sentOnce: true }),
      closed({ ...NEVER_TAKEN, reason: 'a_later_reason' }),
      closed({ ...NEVER_TAKEN, clock: undefined }),
      // The same words, but not from the server.
      closed({ ...NEVER_TAKEN, timedOutBy: undefined }),
      closed(null, { handedOver: true }), closed(null), closed('text'), closed([]), closed({}),
      closed(NEVER_TAKEN, { status: 'a_later_state' }),
    ]) {
      expect(endOfRow(row(command)).kind, JSON.stringify(command)).not.toBe('return');
    }
  });

  it('takes the answer of the device as it is stored', () => {
    for (const [status, stored] of [['completed', 'completed'], ['failed', 'failed']] as const) {
      expect(endOfRow(row(closed({ status: stored }, { status, handedOver: true })))).toEqual({ kind: 'answer' });
    }
  });

  it('gives a row back when the device says that its window had passed, and only then', () => {
    const passed = { status: 'failed', errorCode: 'window_passed' };
    expect(endOfRow(row(closed(passed, { handedOver: true })))).toEqual({ kind: 'return' });
    for (const command of [
      closed({ ...passed, errorCode: 'another' }, { handedOver: true }),
      closed({ status: 'failed', error: 'window_passed' }, { handedOver: true }),
      closed({ ...passed, status: 'completed' }, { status: 'completed', handedOver: true }),
    ]) expect(endOfRow(row(command))).toEqual({ kind: 'answer' });
  });

  it('takes the success of an earlier attempt, also while it waits', () => {
    expect(endOfRow(row(null, { earlierSuccess: true }))).toEqual({ kind: 'answer' });
    expect(endOfRow(row(null, { earlierSuccess: true, waiting: true }))).toEqual({ kind: 'answer' });
  });

  it('does not read a message', () => {
    expect(endOfRow(row(closed({ ...NEVER_TAKEN, error: 'Command was not delivered: refused, cancelled' })))).toEqual({ kind: 'return' });
  });
});
