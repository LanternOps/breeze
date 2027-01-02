import { SENDING_DOMAIN_STATUSES, SENDING_DOMAIN_STATUS_REASONS, SUPPORTED_LOCALES } from '@breeze/shared';
import { describe, expect, it } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { ADMIN_REASON, codeLabel, domainStateLabel, ipSourceLabel, suspendLeftoversText, trustReasonText } from './serverCodeLabels';

const t = i18n.getFixedT('en', 'admin');
const has = (key: string) => i18n.exists(`admin:admin.sendingDomainsAdmin.${key}`);

describe('the words for what the server sends as a code', () => {
  it('there are some for every status of a sending domain and every reason', () => {
    expect(SENDING_DOMAIN_STATUSES.filter((code) => !has(`statuses.${code}`))).toEqual([]);
    expect(SENDING_DOMAIN_STATUS_REASONS.filter((code) => !has(`statusReasons.${code}`))).toEqual([]);
  });

  it('a domain says its state, and why when there is a reason', () => {
    expect(domainStateLabel(t, 'at_risk')).toBe('at risk');
    expect(domainStateLabel(t, 'suspended', 'platform_suspended')).toBe('suspended (by an administrator)');
  });

  it.each(['brand_new', 'a:b', 'a.b'])('"%s", which is not known, is shown as it is', (code) => {
    expect(codeLabel(t, 'trustState', code)).toBe(code);
    expect(domainStateLabel(t, code, code)).toBe(`${code} (${code})`);
    expect(trustReasonText(t, `auto:${code}`)).toBe(`auto:${code}`);
    expect(trustReasonText(t, `admin:${code}`)).toBe(`admin:${code}`);
  });

  it('a reason that a person typed is not taken for a code', () => {
    expect(trustReasonText(t, 'card_testing')).toBe('card_testing');
    expect(trustReasonText(t, 'auto:card_testing')).toBe('Automatic: card testing suspected');
  });

  it.each(SUPPORTED_LOCALES)('what an administrator did has words in %s, and not those of a code', async (locale) => {
    await loadLocale(locale);
    const words = Object.values(ADMIN_REASON).map((code) => trustReasonText(i18n.getFixedT(locale, 'admin'), code));
    expect(words.filter((text) => text.includes(':') || text.includes('_'))).toEqual([]);
    const english = Object.values(ADMIN_REASON).map((code) => trustReasonText(t, code));
    if (locale !== 'en') expect(words.filter((text) => english.includes(text))).toEqual([]);
  });

  it.each([
    [null, 'hosting', 'no source recorded'], ['offline', 'unknown', 'offline: nothing found'], ['offline', 'hosting', 'offline baseline'],
    ['offline-partial', 'unknown', 'offline: Tor list only'], ['none', 'unknown', 'private address, not checked'], ['ipinfo', 'hosting', 'ipinfo'],
  ])('the source %s of the class %s reads "%s"', (source, ipClass, words) => {
    expect(ipSourceLabel(t, ipClass, source)).toBe(words);
  });

  it('what a suspension could not end is one message, and there is none when nothing is left', () => {
    expect(suspendLeftoversText(t, 'Acme MSP', { remoteSessionTeardownFailures: 0 })).toBeNull();
    expect(suspendLeftoversText(t, 'Acme MSP', null)).toBeNull();
    expect(suspendLeftoversText(t, 'Acme MSP', { billingCancelFailed: true, remoteSessionTeardownFailures: 1 }))
      .toBe('Acme MSP is suspended, but not everything was ended. Its subscription could not be canceled and may still be charged. Cancel it in Stripe. The remote sessions of 1 user could not be ended. End them by hand.');
  });
});
