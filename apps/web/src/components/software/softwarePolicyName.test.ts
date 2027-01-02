import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import { competitorLabel, wouldNotApplyMessage } from './softwarePolicyCompetitors';
import { softwarePolicyDisplayName } from './softwarePolicyName';
import { noteDefaultListWrite } from './titles/defaultListNotes';

const winner = { policyId: 'p', name: 'Default Blocklist', mode: 'blocklist', partnerWide: false, configPolicyId: 'c', configPolicyName: null, deviceCount: 1 };

describe('the names of the default lists (F19)', () => {
  beforeEach(async () => {
    showToast.mockReset();
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('reads in the language of the page, and any other name stays as it was given', () => {
    expect(softwarePolicyDisplayName('Default Allowlist')).toBe('Standard-Zulassungsliste');
    expect(softwarePolicyDisplayName('Default Blocklist')).toBe('Standard-Sperrliste');
    expect(softwarePolicyDisplayName('Default Blocklist EU')).toBe('Default Blocklist EU');
  });

  it('also where another policy wins, in a refusal and in the notes after a write', () => {
    expect(competitorLabel(winner)).toBe('"Standard-Sperrliste"');
    const refusal = wouldNotApplyMessage({ policyName: 'Default Allowlist', sameMode: true, winners: [winner] });
    expect(refusal).toContain('Standard-Zulassungsliste');
    expect(refusal).not.toMatch(/Default (Allow|Block)list/);
    noteDefaultListWrite('Default Blocklist', { defaultConfigPolicyLink: { linked: false } });
    expect(showToast.mock.calls[0]![0].message).toContain('Standard-Sperrliste');
  });
});
