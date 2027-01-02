import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));
vi.mock('../components/shared/Toast', () => ({ showToast }));

import { i18n, loadLocale } from '@/lib/i18n';
import { HttpError } from './httpError';
import { createCannedResponse, deleteCannedResponse, listCannedResponses, updateCannedResponse } from './ticketResponseTemplatesApi';

const res = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

describe('canned response messages', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(() => i18n.changeLanguage('en'));

  it.each([
    ['created', () => createCannedResponse({ name: 'a', body: 'b' }), 'Vorgefertigte Antwort erstellt', 'Vorgefertigte Antwort konnte nicht erstellt werden'],
    ['saved', () => updateCannedResponse('t-1', { name: 'a' }), 'Vorgefertigte Antwort gespeichert', 'Vorgefertigte Antwort konnte nicht gespeichert werden'],
    ['deleted', () => deleteCannedResponse('t-1'), 'Vorgefertigte Antwort gelöscht', 'Vorgefertigte Antwort konnte nicht gelöscht werden'],
  ])('says in the language of the reader that one was %s, or that it failed', async (_what, call, done, failed) => {
    fetchWithAuth.mockResolvedValue(res({ data: { id: 't-1' } }));
    await call();
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'success', message: done }));
    fetchWithAuth.mockResolvedValue(res({}, 500));
    await expect(call()).rejects.toThrow();
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', message: failed }));
  });
});

describe('the list of canned responses', () => {
  it.each([403, 500])('an answer of %i is thrown with its status', async (status) => {
    fetchWithAuth.mockResolvedValue(res({}, status));
    const error = await listCannedResponses().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toHaveProperty('status', status);
  });

  it('an answer without a list is an empty one', async () => {
    fetchWithAuth.mockResolvedValue(res({}));
    expect(await listCannedResponses()).toEqual([]);
  });
});
