import { SENDING_DOMAIN_STATUSES, SENDING_DOMAIN_STATUS_REASONS } from '@breeze/shared';
import { describe, expect, it } from 'vitest';
import { i18n } from '@/lib/i18n';
import { codeLabel, domainStateLabel, trustReasonText } from './serverCodeLabels';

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
  });

  it('a reason that a person typed is not taken for a code', () => {
    expect(trustReasonText(t, 'card_testing')).toBe('card_testing');
    expect(trustReasonText(t, 'auto:card_testing')).toBe('Automatic: card testing suspected');
  });
});
