import { afterEach, describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { toRecordDevice } from './deviceRecordRead';

describe('toRecordDevice: a device whose names the server does not send', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });
  const names = () => {
    const { hostname, orgName, siteName } = toRecordDevice({ id: 'd1' });
    return [hostname, orgName, siteName];
  };

  it('says unknown in English', () => expect(names()).toEqual(['Unknown', 'Unknown Org', 'Unknown Site']));

  it('says unknown in another language', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    expect(names()).not.toContain('Unknown Site');
    expect(names()).toEqual([i18n.t('common:states.unknown'), i18n.t('devices:devicesPage.unknownOrg'), i18n.t('devices:devicesPage.unknownSite')]);
  });
});

describe('the time zone of a device record', () => {
  it.each([
    ['America/Denver', 'America/Denver'],
    // What a site has that never chose a zone.
    ['UTC', undefined],
    ['Mars/Olympus', undefined],
    [undefined, undefined],
  ])('reads %s as %s', (sent, zone) => {
    expect(toRecordDevice({ id: 'd1', siteTimezone: sent }).siteTimezone).toBe(zone);
  });
});
