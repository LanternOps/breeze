import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import { keepRemovingState } from './removal/keepRemovingResult';
import { competitorLabel, reachNote, wouldNotApplyMessage } from './softwarePolicyCompetitors';
import { namedDefaultLists, softwarePolicyDisplayName } from './softwarePolicyName';
import { noteDefaultListWrite } from './titles/defaultListNotes';
import { wouldArmAllowlist, wouldArmBlocklist } from './titles/listAnswers.fixture';
import { listRefusalMessage } from './titles/listQuestions';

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

  // #15430 W5
  it('also of the lists that an answer about keep removing names', () => {
    expect(namedDefaultLists()).toEqual({ count: 1, lists: '"Standard-Sperrliste"' });
    expect(namedDefaultLists([])).toEqual({ count: 1, lists: '"Standard-Sperrliste"' });
    expect(namedDefaultLists(['Default Allowlist', 'Default Blocklist'])).toEqual({ count: 2, lists: '"Standard-Zulassungsliste", "Standard-Sperrliste"' });
    expect(keepRemovingState({ keepRemoving: true, keepRemovingLists: ['Default Allowlist'] } as never)).toBe('Weiter entfernen: an · "Standard-Zulassungsliste"');
  });

  it('also of the policy that decides devices in place of the list of an Approve', () => {
    expect(reachNote({ decidedElsewhere: 2, by: [{ name: 'Default Blocklist', deviceCount: 2 }] } as never)).toContain('"Standard-Sperrliste" (2)');
  });

  it('a refusal about the Default Allowlist keeps the words of the server; no other names a wrong list', () => {
    const say = (body: unknown) => listRefusalMessage('KEEP_REMOVING_WOULD_ARM_LIST', body, null);
    expect(say(wouldArmAllowlist)).toBe(`${wouldArmAllowlist.error} (Example Miner)`);
    expect(say(wouldArmBlocklist)).toMatch(/^Auf "Standard-Sperrliste" ist die Durchsetzung deaktiviert.*\(Paused App\)$/);
    for (const body of [undefined, {}, { error: 'x' }]) {
      expect(say(body)).toMatch(/^Auf der Standard-Softwareliste der Organisation/);
    }
  });
});
