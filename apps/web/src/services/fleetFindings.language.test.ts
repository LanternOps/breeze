import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '@/components/shared/Toast';
import { fetchWithAuth } from '@/stores/auth';
import { getFinding, getRun, listFindings, patchFinding, remediateFinding } from './fleetFindings';

const answer = (status: number, body: unknown = {}) =>
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const toasts = () => vi.mocked(showToast).mock.calls.map(([toast]) => toast);
const remediate = () => remediateFinding('f1', { actionKind: 'command', commandType: 'reboot', parameters: {} });

describe('fleet findings in another language', () => {
  // The language changes after the module was loaded, as on a page that is already drawn.
  beforeEach(async () => {
    vi.clearAllMocks();
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each([
    ['the list', () => listFindings(), 'Flotten-Befunde konnten nicht geladen werden'],
    ['one finding', () => getFinding('f1'), 'Befund konnte nicht geladen werden'],
    ['a run', () => getRun('r1'), 'Behebungslauf konnte nicht geladen werden'],
  ])('%s that cannot be read', async (_name, read, text) => {
    answer(500);
    await expect(read()).rejects.toThrow(text);
    answer(500, { error: 'Sentence of the server' });
    await expect(read()).rejects.toThrow('Sentence of the server');
  });

  it.each([
    ['acknowledge', 'Befund bestätigt', 'Der Befund konnte nicht bestätigt werden'],
    ['dismiss', 'Befund verworfen', 'Der Befund konnte nicht verworfen werden'],
    ['reopen', 'Befund wieder geöffnet', 'Der Befund konnte nicht wieder geöffnet werden'],
  ] as const)('%s: done and failed', async (action, done, failed) => {
    answer(200, { id: 'f1' });
    await patchFinding('f1', action);
    answer(500);
    await expect(patchFinding('f1', action)).rejects.toThrow(failed);
    expect(toasts()).toEqual([
      expect.objectContaining({ type: 'success', message: done }),
      expect.objectContaining({ type: 'error', message: failed }),
    ]);
  });

  it('a remediation that cannot start, and one that needs a second factor', async () => {
    answer(500);
    await expect(remediate()).rejects.toThrow('Behebung konnte nicht gestartet werden');
    answer(403, { error: 'MFA required', code: 'MFA_REQUIRED' });
    await expect(remediate()).rejects.toThrow('Die Behebung erfordert Multi-Faktor-Authentifizierung.');
  });
});
