import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { execute: vi.fn(), select: vi.fn() },
  assertOutsideHeldDbContext: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));
vi.mock('./patchJobFinalizer', () => ({ finalizePatchJobDevice: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { RESULT_PROCESSING_FAILED_MESSAGE } from './commandResultProcessingFailure';
import { db, withSystemDbAccessContext } from '../db';
import { finalizePatchJobDevice } from './patchJobFinalizer';
import { closeSettledPatchInstalls, terminalOfSettledCommand } from './patchSettledInstalls';
import { captureException } from './sentry';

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

describe('closeSettledPatchInstalls: what a failure does to the pass (#15406)', () => {
  const candidates = ['a', 'b', 'c', 'd'].map((id) => ({ jobId: `job-${id}`, deviceId: id, commandId: `cmd-${id}`, since: '2026-01-01' }));
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(withSystemDbAccessContext).mockImplementation((fn) => fn());
    vi.mocked(db.execute).mockResolvedValue(candidates as never);
    const read: Record<string, unknown> = {};
    for (const step of ['from', 'where', 'for']) read[step] = () => read;
    read.limit = async () => [{ status: 'completed', result: null, payload: {}, completedAt: new Date(0) }];
    vi.mocked(db.select).mockReturnValue(read as never);
    vi.mocked(finalizePatchJobDevice).mockResolvedValue({ applied: true });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('goes on after devices that fail, and reports them once with their count', async () => {
    vi.mocked(finalizePatchJobDevice).mockRejectedValueOnce(new Error('first')).mockRejectedValueOnce(new Error('second'));
    expect(await closeSettledPatchInstalls()).toBe(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![1]).toMatchObject({ failed: 2, closed: 2, first: { deviceId: 'a' } });
    expect(captureException).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('2 patch job device(s)'), cause: expect.objectContaining({ message: 'first' }) }),
    );
  });

  it('stops when no transaction can be opened, and still reports the devices that failed before', async () => {
    vi.mocked(finalizePatchJobDevice).mockRejectedValueOnce(new Error('first'));
    vi.mocked(withSystemDbAccessContext)
      .mockImplementationOnce((fn) => fn()) // the read
      .mockImplementationOnce((fn) => fn()) // device a
      .mockRejectedValueOnce(new Error('no connection'));
    await expect(closeSettledPatchInstalls()).rejects.toThrow('no connection');
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(3);
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('stops at the batch size', async () => {
    expect(await closeSettledPatchInstalls({ limit: 3 })).toBe(3);
    expect(finalizePatchJobDevice).toHaveBeenCalledTimes(3);
  });
});
