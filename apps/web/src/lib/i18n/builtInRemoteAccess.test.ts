import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from './index';

// Connect Desktop hands the session to the Breeze Viewer app; nothing opens in the browser.
describe('what the built-in remote access provider says', () => {
  it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'] as const)('%s names the app and the button', async (locale) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale);
    const text = t('settings:partnerRemoteAccess.builtInDescription');
    expect(text).toContain('Breeze Viewer');
    expect(text).toContain(t('remote:connectDesktopButton.connectDesktop'));
    expect(text).not.toMatch(/browser|navegador|navigateur|taray/i);
  });
});
