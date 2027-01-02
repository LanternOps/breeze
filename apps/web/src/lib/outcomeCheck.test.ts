import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assertRead, notBefore, ReadRefusedError, readUntilAnswered, type CheckState } from './outcomeCheck';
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

const failing = () => vi.fn<() => Promise<string>>().mockRejectedValue(new TypeError('Failed to fetch'));
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

it('a check that fails is repeated every 15 seconds, and a repeat that nobody asked for is not shown', async () => {
  const read = failing();
  const states: CheckState[] = [];
  const check = readUntilAnswered(read, (state) => states.push(state));
  await wait(0);
  expect(read).toHaveBeenCalledTimes(1);
  await wait(45_500);
  expect(read).toHaveBeenCalledTimes(4);
  window.dispatchEvent(new Event('online'));
  await wait(0);
  expect(read).toHaveBeenCalledTimes(5);
  // The three of the clock are not told at all, the one of "online" is no news.
  expect(states).toEqual(['checking', 'unread', 'unread']);
  check.retry();
  await wait(0);
  expect(states).toEqual(['checking', 'unread', 'unread', 'retrying', 'unread']);
  check.stop();
  await wait(60_000);
  expect(read).toHaveBeenCalledTimes(6);
});

it('is not repeated by the clock while the window is in the background', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const read = failing();
  const check = readUntilAnswered(read, () => {});
  await wait(31_000);
  expect(read).toHaveBeenCalledTimes(1);
  visible.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await wait(0);
  expect(read).toHaveBeenCalledTimes(2);
  check.stop();
  visible.mockRestore();
});

it('a Retry during a quiet repeat shows that it is at work, and starts no second read', async () => {
  const read = failing();
  const states: CheckState[] = [];
  const check = readUntilAnswered(read, (state) => states.push(state));
  await wait(0);
  read.mockReturnValue(new Promise(() => {}));
  await wait(15_000);
  check.retry();
  expect(states.at(-1)).toBe('retrying');
  expect(read).toHaveBeenCalledTimes(2);
  check.stop();
});

it('a read long after the press is late enough: it needs no second look', async () => {
  const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('503')).mockResolvedValue('not yet');
  const answer = vi.fn();
  void readUntilAnswered(read, () => {}, () => false).answer.then(answer);
  await wait(15_000);
  expect(answer).toHaveBeenCalledWith({ value: 'not yet' });
  expect(read).toHaveBeenCalledTimes(2);
});

it('after a check that has just failed it waits before the first read', async () => {
  const read = vi.fn(async () => 'there');
  const states: CheckState[] = [];
  const check = readUntilAnswered(read, (state) => states.push(state), undefined, { afterFailure: true });
  await wait(0);
  expect(read).not.toHaveBeenCalled();
  expect(states).toEqual(['unread']);
  check.retry();
  await expect(check.answer).resolves.toEqual({ value: 'there' });
});

it.each([[403, true], [404, true], [401, false], [408, false], [425, false], [429, false], [503, false]])('a read that answers %i is refused: %s', (status, refused) => {
  const read = () => assertRead(new Response('{}', { status }));
  expect(read).toThrow();
  try { read(); } catch (err) { expect(err instanceof ReadRefusedError).toBe(refused); }
});

it('one slack for every clock: 30 seconds before the press, by the clock of the server', () => {
  const now = Date.parse('2026-10-21T08:00:00Z');
  vi.setSystemTime(now + 7_200_000); // this computer is two hours fast
  const res = new Response('', { headers: { Date: new Date(now).toUTCString() } });
  const at = (ms: number) => new Date(now + ms).toISOString();
  expect(notBefore(at(-29_000), now + 7_200_000, res)).toBe(true);
  expect(notBefore(at(-31_000), now + 7_200_000, res)).toBe(false);
  expect(notBefore(null, now, res)).toBe(false);
});
