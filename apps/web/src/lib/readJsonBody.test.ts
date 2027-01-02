import { describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from './i18n';
import { readJsonBody } from './readJsonBody';
import { friendlyFetchError } from './utils';
import { loadErrorFromThrown } from '../components/shared/states/loadError';

const INVALID = 'Received an invalid response from the server.';

describe('readJsonBody', () => {
  it('gives the parsed body', async () => {
    await expect(readJsonBody(new Response('{"data":[]}'))).resolves.toEqual({ data: [] });
  });

  it.each(['<!doctype html><html></html>', '', '{"data":[', 'null'])('throws for a body of %j', async (text) => {
    await expect(readJsonBody(new Response(text))).rejects.toThrow(INVALID);
  });

  it('is a failure that can be tried again, in words for a person', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = await readJsonBody(new Response('<!doctype html>')).catch((err: unknown) => err);
    expect(loadErrorFromThrown(error)).toEqual({ kind: 'error', retryable: true });
    expect(friendlyFetchError(error)).toBe(INVALID);
  });

  it('says it in the language of the moment in which it is drawn', async () => {
    const error = await readJsonBody(new Response('<!doctype html>')).catch((err: unknown) => err);
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(friendlyFetchError(error)).toBe('Vom Server wurde eine ungültige Antwort erhalten.');
    await i18n.changeLanguage('en');
  });

  it.each(['AbortError', 'TimeoutError'])('leaves an %s as it is', async (name) => {
    const cause = new DOMException('stopped', name);
    await expect(readJsonBody({ json: () => Promise.reject(cause) } as unknown as Response)).rejects.toBe(cause);
  });
});
