import { expect, it, vi } from 'vitest';
import { getRedis } from '../redis';
import { clearAssistPresence, readAssistPresence, readAssistPresenceHolder, setAssistPresence } from './presence';

vi.mock('../redis', () => ({ getRedis: vi.fn() }));

const ticket = 'ticket-a';

it.each(['client absent', 'client initialization fails', 'command fails'])(
  'an unavailable store reports an unavailable join, an empty thread presence and a completed leave (%s)', async state => {
    const offline = new Error('offline');
    if (state === 'client absent') vi.mocked(getRedis).mockReturnValue(null);
    if (state === 'client initialization fails') vi.mocked(getRedis).mockImplementation(() => { throw offline; });
    if (state === 'command fails') {
      const redis = { eval: vi.fn().mockRejectedValue(offline), get: vi.fn().mockRejectedValue(offline) };
      vi.mocked(getRedis).mockReturnValue(redis as unknown as ReturnType<typeof getRedis>);
    }
    await expect(setAssistPresence(ticket, 'tech-a', 'Tess', {
      mode: 'join', client: 'web', takeover: false, switchTicket: false,
    })).resolves.toBeNull();
    await expect(setAssistPresence(ticket, 'tech-a', 'Tess', { mode: 'renew', claimId: null })).resolves.toBeNull();
    await expect(readAssistPresence(ticket)).resolves.toBeNull();
    await expect(readAssistPresenceHolder(ticket)).resolves.toBeNull();
    await expect(clearAssistPresence(ticket, 'tech-a', null)).resolves.toBeUndefined();
  },
);

it('reports a store failure on the holder read to the caller and nothing else (#13986)', async () => {
  const offline = new Error('offline');
  const onStoreError = vi.fn();
  vi.mocked(getRedis).mockReturnValue({ get: vi.fn().mockRejectedValue(offline) } as unknown as ReturnType<typeof getRedis>);
  await expect(readAssistPresenceHolder(ticket, onStoreError)).resolves.toBeNull();
  expect(onStoreError).toHaveBeenCalledTimes(1);
  expect(onStoreError).toHaveBeenCalledWith(offline);

  onStoreError.mockClear();
  vi.mocked(getRedis).mockImplementation(() => { throw offline; });
  await expect(readAssistPresenceHolder(ticket, onStoreError)).resolves.toBeNull();
  expect(onStoreError).toHaveBeenCalledTimes(1);

  onStoreError.mockClear();
  vi.mocked(getRedis).mockReset().mockReturnValue(null);
  await expect(readAssistPresenceHolder(ticket, onStoreError)).resolves.toBeNull();
  for (const raw of ['not json', JSON.stringify({ name: 'Sam' })]) {
    vi.mocked(getRedis).mockReturnValue({ get: vi.fn().mockResolvedValue(raw) } as unknown as ReturnType<typeof getRedis>);
    await expect(readAssistPresenceHolder(ticket, onStoreError)).resolves.toBeNull();
  }
  expect(onStoreError).not.toHaveBeenCalled();
});

it('a failed holder read stays null without a callback or with a throwing one, and an empty stored name is kept (#13986)', async () => {
  const offline = new Error('offline');
  vi.mocked(getRedis).mockReset().mockReturnValue({ get: vi.fn().mockRejectedValue(offline) } as unknown as ReturnType<typeof getRedis>);
  await expect(readAssistPresenceHolder(ticket)).resolves.toBeNull();
  await expect(readAssistPresenceHolder(ticket, () => { throw new Error('reporter'); })).resolves.toBeNull();

  vi.mocked(getRedis).mockReturnValue({
    get: vi.fn().mockResolvedValue(JSON.stringify({ userId: 'tech-a', name: '' })),
  } as unknown as ReturnType<typeof getRedis>);
  await expect(readAssistPresenceHolder(ticket)).resolves.toEqual({ userId: 'tech-a', name: '' });
});
