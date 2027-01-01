import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./serverFeatures', () => ({ serverFeatureReady: vi.fn() }));

import { serverFeatureReady } from './serverFeatures';
import { listAnswersNotReady, listAnswersNotReadyUnderLock, LOCKED_CHECK_LIMIT_MS } from './softwareListAnswersReady';

const ready = vi.mocked(serverFeatureReady);
const REASONS = ['old_process', 'no_process', 'no_worker', 'unreadable', 'too_soon'] as const;

describe('listAnswersNotReady', () => {
  beforeEach(() => { ready.mockReset(); });
  afterEach(() => { vi.useRealTimers(); });

  it('goes on when every running server knows the lists', async () => {
    ready.mockResolvedValue({ ok: true });
    expect([await listAnswersNotReady(), await listAnswersNotReadyUnderLock()]).toEqual([null, null]);
    expect(ready).toHaveBeenCalledWith('software_list_answers');
  });

  it.each(REASONS)('%s: both checks refuse, and the text names no machine and no reason', async (reason) => {
    ready.mockResolvedValue({ ok: false, reason });
    const refusal = {
      status: 409,
      body: { error: 'Some servers are still being updated. Try again in a few minutes.', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' },
    };
    expect(await listAnswersNotReady()).toEqual(refusal);
    expect(await listAnswersNotReadyUnderLock()).toEqual(refusal);
  });

  it('under a lock no answer within a second is a refusal; the check before the lock waits on', async () => {
    vi.useFakeTimers();
    ready.mockReturnValue(new Promise(() => {}));
    const [settled, waiting] = [vi.fn(), vi.fn()];
    void listAnswersNotReadyUnderLock().then(settled);
    void listAnswersNotReady().then(waiting);
    await vi.advanceTimersByTimeAsync(LOCKED_CHECK_LIMIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 409 }));
    expect(waiting).not.toHaveBeenCalled();
  });
});
