import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), updateUser: vi.fn() }));
vi.mock('../stores/auth', () => ({
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: {
    getState: () => ({ user: { preferences: { theme: 'dark', navPins: ['/scripts'] } }, updateUser: h.updateUser }),
  },
}));

import { saveUserPreferences } from './userPreferences';

const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body, clone() { return this; } }) as unknown as Response;

beforeEach(() => { vi.clearAllMocks(); });

describe('saveUserPreferences', () => {
  // The server merges. Sending the cached rest back would undo what another
  // browser saved since this one signed in.
  it('sends only what changed', async () => {
    h.fetchWithAuth.mockResolvedValue(answer({ preferences: { theme: 'light', navPins: ['/patches'] } }));
    await saveUserPreferences({ theme: 'light' });
    const [url, init] = h.fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/users/me');
    expect(JSON.parse(init.body)).toEqual({ preferences: { theme: 'light' } });
  });

  it('takes over what the server answers, including newer values from elsewhere', async () => {
    h.fetchWithAuth.mockResolvedValue(answer({ preferences: { theme: 'light', navPins: ['/patches'] } }));
    await saveUserPreferences({ theme: 'light' });
    expect(h.updateUser).toHaveBeenCalledWith({ preferences: { theme: 'light', navPins: ['/patches'] } });
  });

  it('merges by itself when the answer carries no preferences', async () => {
    h.fetchWithAuth.mockResolvedValue(answer({}));
    await expect(saveUserPreferences({ theme: 'light' })).resolves.toEqual({ theme: 'light', navPins: ['/scripts'] });
  });
});
