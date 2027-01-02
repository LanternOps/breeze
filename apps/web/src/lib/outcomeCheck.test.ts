import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readUntilAnswered } from './outcomeCheck';
import { runLogoutHooks } from '../stores/logoutHooks';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

// #14905: the server can still be at work when the connection breaks.
it('what is not there at once is looked for a second time, a moment later', async () => {
  const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('not yet').mockResolvedValue('there');
  const answer = vi.fn();
  void readUntilAnswered(read, () => {}, (value) => value === 'there').answer.then(answer);
  await vi.advanceTimersByTimeAsync(0);
  expect(answer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(answer).toHaveBeenCalledWith({ value: 'there' });
});

it('two looks are enough to say that it is not there', async () => {
  const read = vi.fn(async () => 'not yet');
  const answer = vi.fn();
  void readUntilAnswered(read, () => {}, () => false).answer.then(answer);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(answer).toHaveBeenCalledWith({ value: 'not yet' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('ends at sign-out without an answer: the next person hears nothing of it', async () => {
  const read = vi.fn(async (): Promise<string> => { throw new TypeError('Failed to fetch'); });
  const answer = vi.fn();
  void readUntilAnswered(read, () => {}).answer.then(answer);
  await vi.advanceTimersByTimeAsync(0);
  runLogoutHooks();
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  expect(answer).not.toHaveBeenCalled();
});
