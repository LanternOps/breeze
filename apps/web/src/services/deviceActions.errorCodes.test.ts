import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '@/stores/auth';
import { i18n } from '@/lib/i18n';
import german from '@/locales/de-DE/errors.json';
import { sendBulkCommand, sendDeviceCommand } from './deviceActions';

const CODES = ['BITLOCKER_CHOICE_MISPLACED', 'BITLOCKER_SUSPEND_DELAY', 'BITLOCKER_CHOICE_NOT_APPLICABLE'] as const;

const refuse = (body: unknown) =>
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify(body), { status: 400 }));

/** A refused restart in the language of the user: the code has a translation, the server's text is English. */
describe('a refused device command', () => {
  beforeEach(async () => {
    i18n.addResourceBundle('de-DE', 'errors', german, true, true);
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it.each(CODES)('says %s in the language of the user', async (code) => {
    refuse({ error: 'English text of the server', code });
    await expect(sendDeviceCommand('d1', 'reboot')).rejects.toThrow(german[code]);
    refuse({ error: 'English text of the server', code });
    await expect(sendBulkCommand(['d1'], 'reboot')).rejects.toThrow(german[code]);
  });

  it('keeps the text of the server for a code without a translation', async () => {
    refuse({ error: 'Something new', code: 'NOT_KNOWN_HERE' });
    await expect(sendDeviceCommand('d1', 'reboot')).rejects.toThrow('Something new');
  });
});
