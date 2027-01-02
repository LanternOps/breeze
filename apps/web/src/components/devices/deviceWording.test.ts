import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '../../lib/i18n';
import '../../__tests__/allEnglish';
import { SUPPORTED_LOCALES } from '@breeze/shared';

type Tree = { [key: string]: string | Tree };

function texts(tree: Tree, path = ''): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string' ? [[path + key, value] as [string, string]] : texts(value, `${path}${key}.`));
}

describe('the words of the device pages', () => {
  it.each([...SUPPORTED_LOCALES])('%s: one name for one action, in the menu and in the window it opens', async (locale) => {
    await loadLocale(locale);
    const t = i18n.getFixedT(locale, 'devices');
    expect(t('changeSiteModal.changeSite')).toBe(t('deviceListV2.actions.moveSite'));
    expect(t('maintenanceModeDialog.title')).toBe(t('deviceListV2.actions.maintenanceOn'));
    expect(t('deviceActions.confirm.shutdown.confirm')).toBe(t('deviceListV2.actions.shutdown'));
    expect(t('devicesPage.actions.shutdown')).toBe(t('deviceListV2.actions.shutdown'));
  });

  it.each([...SUPPORTED_LOCALES])('%s: a number has a real plural, never "device(s)"', async (locale) => {
    await loadLocale(locale);
    const all = texts(i18n.getResourceBundle(locale, 'devices') as Tree);
    // "http(s)" is no plural; {{unknown}} is the text of the fleet page.
    const bracketed = all.filter(([key, text]) => key !== 'fleetPosture.zeroCaveat' && /\p{L}(\((?:s|es|e|en)\)|\/i(?!\p{L}))/u.test(text.replace('http(s)', '')));
    expect(bracketed).toEqual([]);
  });

  it('counts one and many', async () => {
    await loadLocale('en');
    const t = i18n.getFixedT('en', 'devices');
    expect(t('deviceGroupsPage.reportsUsingGroup', { count: 1 })).toBe('1 report uses this group:');
    expect(t('deviceVulnerabilitiesTab.cveCount', { count: 1 })).toBe('1 CVE');
    expect(t('devicesPage.confirmBulkCommand.title', { action: 'Reboot', count: 4 })).toBe('Reboot 4 devices?');
  });
});
