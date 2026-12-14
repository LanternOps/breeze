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
