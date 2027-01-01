// apps/web/src/lib/scopeConfirmMessage.test.ts
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { scopeConfirmMessage } from './scopeConfirmMessage';

describe('scopeConfirmMessage', () => {
  it('names a single org and device count', () => {
    expect(scopeConfirmMessage({ action: 'Install 12 patches', deviceCount: 142, orgNames: ['Acme Corp'] }))
      .toBe('Install 12 patches on 142 devices in Acme Corp?');
  });
  it('warns when the action spans multiple organizations', () => {
    expect(scopeConfirmMessage({ action: 'Scan for patches', deviceCount: 300, orgNames: ['Acme Corp', 'Globex', 'Initech'] }))
      .toBe('Scan for patches on 300 devices across 3 organizations (Acme Corp, Globex, Initech)?');
  });
});

describe('scopeConfirmMessage in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const action = () => i18n.t('devices:devicesPage.confirmRunAction', { script: 'Inventur' });

  it('asks in that language, for one device, for several and for several organizations', () => {
    expect(scopeConfirmMessage({ action: action(), deviceCount: 1, orgNames: ['Acme Corp'] }))
      .toBe('Inventur ausführen auf 1 Gerät in Acme Corp?');
    expect(scopeConfirmMessage({ action: action(), deviceCount: 3, orgNames: [] }))
      .toBe('Inventur ausführen auf 3 Geräten in der ausgewählten Organisation?');
    expect(scopeConfirmMessage({ action: action(), deviceCount: 3, orgNames: ['Acme Corp', 'R&D <x>'] }))
      .toBe('Inventur ausführen auf 3 Geräten in 2 Organisationen (Acme Corp, R&D <x>)?');
  });
});
