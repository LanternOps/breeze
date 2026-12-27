import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {}, withDbTransaction: vi.fn() }));
vi.mock('./patchJobFinalizer', () => ({ finalizePatchJobDevice: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { RESULT_PROCESSING_FAILED_MESSAGE } from './commandResultProcessingFailure';
import { terminalOfSettledCommand } from './patchSettledInstalls';

const answer = (status: 'completed' | 'failed', rest: Record<string, unknown> = {}) => ({
  kind: 'result',
  commandResult: { status, exitCode: null, stdout: null, stderr: null, error: null, ...rest },
});

describe('terminalOfSettledCommand (#15406)', () => {
  it.each([
    ['an answered install', 'completed', { status: 'completed', exitCode: 0, stdout: '{}' }, answer('completed', { exitCode: 0, stdout: '{}' })],
    ['a failed install', 'failed', { status: 'failed', exitCode: 1, error: 'boom' }, answer('failed', { exitCode: 1, error: 'boom' })],
    ['a final command without a result', 'completed', null, answer('completed')],
    ['a result the agent called completed and the server failed to record', 'failed',
      { status: 'result_processing_failed', agentStatus: 'completed', stdout: '{}' }, answer('completed', { stdout: '{}' })],
    ['a result the agent called failed and the server failed to record', 'failed',
      { status: 'result_processing_failed', agentStatus: 'failed', stderr: 'disk full', error: RESULT_PROCESSING_FAILED_MESSAGE },
      answer('failed', { stderr: 'disk full' })],
    ['the same with the error the agent gave', 'failed',
      { status: 'result_processing_failed', agentStatus: 'failed', error: 'boom' }, answer('failed', { error: 'boom' })],
    ['a run past its execution budget', 'failed', { status: 'timeout', clock: 'execution', error: 'late' }, { kind: 'timeout', message: 'late' }],
    ['a delivery deadline', 'failed', { status: 'timeout', clock: 'delivery', error: 'gone' }, { kind: 'expired', message: 'gone' }],
    ['a command the agent never received', 'failed', { status: 'not_received', error: 'lost' }, { kind: 'expired', message: 'lost' }],
    ['a cancel with its reason', 'cancelled', { status: 'cancelled', reason: 'ring disabled' }, { kind: 'cancelled', reason: 'ring disabled' }],
    ['a cancel without one', 'cancelled', null, { kind: 'cancelled', reason: 'cancelled' }],
  ])('%s', (_name, status, result, terminal) => {
    expect(terminalOfSettledCommand({ status, result })).toEqual(terminal);
  });
});
