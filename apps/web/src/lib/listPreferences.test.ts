import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListPreferences } from '@breeze/shared';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../components/shared/Toast', () => ({ showToast }));

import { saveListPreferences } from './listPreferences';
import { ActionError } from './runAction';

const prefs: ListPreferences = {
  v: 1,
  columns: [{ id: 'name', visible: true }],
  pageSize: 50,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('saveListPreferences', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    showToast.mockReset();
  });

  it('PATCHes the encoded list id with the body and returns the stored entry', async () => {
    const stored = { ...prefs, pageSize: 100 as const };
    fetchWithAuth.mockResolvedValue(json(200, { data: stored }));
    const out = await saveListPreferences('devices.main', prefs);
    expect(out).toEqual(stored);
    const [url, init] = fetchWithAuth.mock.calls[0]!;
    expect(url).toBe('/users/me/preferences/lists/devices.main');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(init.body)).toEqual(prefs);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns the sent prefs when the answer is not a valid entry', async () => {
    fetchWithAuth.mockResolvedValue(json(200, { data: { nope: true } }));
    await expect(saveListPreferences('devices', prefs)).resolves.toEqual(prefs);
  });

  it('toasts and throws ActionError on failure', async () => {
    fetchWithAuth.mockResolvedValue(json(400, { error: 'x', code: 'PREFERENCES_TOO_LARGE' }));
    await expect(saveListPreferences('devices', prefs)).rejects.toBeInstanceOf(ActionError);
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('quiet failure throws without a toast', async () => {
    fetchWithAuth.mockResolvedValue(json(500, { error: 'boom' }));
    await expect(saveListPreferences('devices', prefs, { quiet: true })).rejects.toBeInstanceOf(ActionError);
    expect(showToast).not.toHaveBeenCalled();
  });
});
