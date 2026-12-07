import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getRedis } from '../redis';
import { clearAssistPresence, readAssistPresence, setAssistPresence } from './presence';

vi.mock('../redis', () => ({ getRedis: vi.fn() }));

const ticket = 'ticket-a';
const key = 'assist:presence:ticket-a';
const entries = new Map<string, { value: string; expires: number }>();
const redis = {
  get: vi.fn(async (key: string) => {
    const entry = entries.get(key);
    return entry && entry.expires > Date.now() ? entry.value : null;
  }),
  eval: vi.fn(async (_script: string, _keys: number, key: string, userId: string,
    mode?: 'join' | 'renew', value?: string, seconds?: number): Promise<string[] | number> => {
    const raw = await redis.get(key);
    let holder: { userId: string; name: string } | null = null;
    if (raw) {
      try { holder = JSON.parse(raw); } catch { /* An unreadable entry is available to claim. */ }
    }
    if (!mode) return holder?.userId === userId ? Number(entries.delete(key)) : 0;
    if (mode === 'renew' && holder && holder.userId !== userId) return ['taken', holder.name];
    const renew = mode === 'renew' && holder;
    entries.set(key, { value: renew ? raw! : value!, expires: Date.now() + seconds! * 1000 });
    if (renew) return ['renewed', renew.name];
    return holder && holder.userId !== userId ? ['takeover', holder.name] : ['joined'];
  }),
};

beforeEach(() => {
  vi.useFakeTimers();
  entries.clear();
  vi.clearAllMocks();
  vi.mocked(getRedis).mockReturnValue(redis as unknown as ReturnType<typeof getRedis>);
});

afterEach(() => { vi.useRealTimers(); });

it('presence expires by itself after 45 seconds', async () => {
  const joined = await setAssistPresence(ticket, 'tech-a', 'Tess', 'join');
  expect(joined).toEqual({ live: { name: 'Tess' }, previous: null, expiresInMs: 45000 });
  expect(entries.get(key)!.expires - Date.now()).toBe(45000);
  expect(redis.eval).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(44_999);
  await expect(readAssistPresence(ticket)).resolves.toEqual({ name: 'Tess' });
  vi.advanceTimersByTime(1);
  await expect(readAssistPresence(ticket)).resolves.toBeNull();
});

it('a heartbeat renews the full presence lifetime for its ticket', async () => {
  await setAssistPresence(ticket, 'tech-a', 'Tess', 'join');
  vi.advanceTimersByTime(20_000);
  const renewed = await setAssistPresence(ticket, 'tech-a', 'Updated name', 'renew');
  expect(renewed).toEqual({ live: { name: 'Tess' }, previous: null, expiresInMs: 45000 });
  vi.advanceTimersByTime(25_000);
  await expect(readAssistPresence(ticket)).resolves.toEqual({ name: 'Tess' });
  await expect(readAssistPresence('ticket-b')).resolves.toBeNull();
  vi.advanceTimersByTime(20_000);
  await expect(readAssistPresence(ticket)).resolves.toBeNull();
});

it('the newest technician holds presence until they leave', async () => {
  await setAssistPresence(ticket, 'tech-a', 'Tess', 'join');
  const takeover = await setAssistPresence(ticket, 'tech-b', 'Lee', 'join');
  expect(takeover).toEqual({ live: { name: 'Lee' }, previous: { name: 'Tess' }, expiresInMs: 45000 });
  const snapshot = { ...entries.get(key)! };
  vi.advanceTimersByTime(20_000);
  expect(await setAssistPresence(ticket, 'tech-a', 'Tess', 'renew')).toEqual({
    code: 'presence_taken', live: { name: 'Lee' },
  });
  expect(entries.get(key)).toEqual(snapshot);
  await clearAssistPresence(ticket, 'tech-a');
  await expect(readAssistPresence(ticket)).resolves.toEqual({ name: 'Lee' });
  await clearAssistPresence(ticket, 'tech-b');
  await clearAssistPresence(ticket, 'tech-b');
  await expect(readAssistPresence(ticket)).resolves.toBeNull();
});

it('renew claims an empty ticket and a join over self reports no previous technician', async () => {
  const expected = { live: { name: 'Tess' }, previous: null, expiresInMs: 45000 };
  expect(await setAssistPresence(ticket, 'tech-a', 'Tess', 'renew')).toEqual(expected);
  expect(await setAssistPresence(ticket, 'tech-a', 'Tess', 'join')).toEqual(expected);
  expect(await readAssistPresence(ticket)).toEqual(expected.live);
});

it('keeps an unnamed holder identifiable through renewals and takeover', async () => {
  const live = { name: '' };
  const joined = { live, previous: null, expiresInMs: 45000 };
  expect(await setAssistPresence(ticket, 'tech-a', '', 'join')).toEqual(joined);
  expect(JSON.parse((await redis.get(key))!)).toEqual({ userId: 'tech-a', name: '' });
  expect(await setAssistPresence(ticket, 'tech-a', '', 'renew')).toEqual(joined);
  expect(await setAssistPresence(ticket, 'tech-b', 'Lee', 'renew')).toEqual({ code: 'presence_taken', live });
  expect(await setAssistPresence(ticket, 'tech-b', 'Lee', 'join')).toEqual({
    live: { name: 'Lee' }, previous: live, expiresInMs: 45000,
  });
});

it.each(['join', 'renew'] as const)('%s replaces a malformed entry as an empty ticket', async mode => {
  entries.set(key, { value: '{', expires: Date.now() + 1000 });
  expect(await setAssistPresence(ticket, 'tech-a', 'Tess', mode)).toEqual({
    live: { name: 'Tess' }, previous: null, expiresInMs: 45000,
  });
  expect(await readAssistPresence(ticket)).toEqual({ name: 'Tess' });
});

it.each([
  'broken JSON', 'null', '[]', '{}', '{"name":"Tess"}', '{"userId":1,"name":"Tess"}',
  '{"userId":"","name":"Tess"}', '{"userId":"tech-a","name":42}', '{"userId":"tech-a","name":" "}',
  JSON.stringify({ userId: 'tech-a', name: 'a'.repeat(121) }),
  JSON.stringify({ userId: 'tech-a', name: 'Tess\u0002' }),
  JSON.stringify({ userId: 'tech-a', name: 'Tess\u202e' }),
])('a malformed stored value reads as null (case %#)', async raw => {
  redis.get.mockResolvedValueOnce(raw);
  await expect(readAssistPresence(ticket)).resolves.toBeNull();
});

it.each(['client absent', 'client initialization fails', 'command fails'])(
  'an unavailable store reports an unavailable join, an empty thread presence and a completed leave (%s)', async state => {
    if (state === 'client absent') vi.mocked(getRedis).mockReturnValue(null);
    if (state === 'client initialization fails') vi.mocked(getRedis).mockImplementation(() => { throw new Error('offline'); });
    if (state === 'command fails') {
      redis.eval.mockRejectedValueOnce(new Error('offline'));
      redis.get.mockRejectedValueOnce(new Error('offline'));
      redis.eval.mockRejectedValueOnce(new Error('offline'));
    }
    await expect(setAssistPresence(ticket, 'tech-a', 'Tess', 'join')).resolves.toBeNull();
    await expect(readAssistPresence(ticket)).resolves.toBeNull();
    await expect(clearAssistPresence(ticket, 'tech-a')).resolves.toBeUndefined();
  },
);
