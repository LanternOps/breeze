import { describe, expect, it } from 'vitest';
import {
  carriedRuleListsRefusal, carriedSoftwareListRefusal, disarmsRemoval, emptyAllowlistRefusal, policyUninstallsByItself, protectedAutoRemoveRefusal, rulesArmedForRemoval, willBeArmedForRemoval,
} from './softwarePolicyRemovalArming';
import { evaluateRuleArming, evaluateSoftwarePolicyArming, matchesSoftwareRule } from './softwarePolicyService';

const flagged = { software: [{ name: 'Example Toolbar', vendor: 'Example', autoRemove: true }] };
const stored = { mode: 'blocklist', enforceMode: true, isActive: true, rules: flagged, remediationOptions: null };

describe('willBeArmedForRemoval (#8959)', () => {
  it('a create of an enforced blocklist with a flagged rule arms', () => {
    expect(willBeArmedForRemoval(null, { mode: 'blocklist', enforceMode: true, rules: flagged })).toBe(true);
  });
  it('nothing is armed on an inactive list, without enforcement, or outside a blocklist', () => {
    expect(willBeArmedForRemoval(null, { mode: 'blocklist', enforceMode: true, isActive: false, rules: flagged })).toBe(false);
    expect(willBeArmedForRemoval(null, { mode: 'blocklist', enforceMode: false, rules: flagged })).toBe(false);
    expect(willBeArmedForRemoval(null, { mode: 'audit', enforceMode: true, rules: flagged })).toBe(false);
  });
  it('setting a flagged list active again arms', () => {
    expect(willBeArmedForRemoval({ ...stored, isActive: false }, { isActive: true })).toBe(true);
  });
  it('switching a flagged list to blocklist arms', () => {
    expect(willBeArmedForRemoval({ ...stored, mode: 'audit' }, { mode: 'blocklist' })).toBe(true);
  });
  it('a version bound change on an armed rule arms the changed rule', () => {
    expect(willBeArmedForRemoval(stored, {
      rules: { software: [{ name: 'Example Toolbar', vendor: 'Example', maxVersion: '9', autoRemove: true }] },
    })).toBe(true);
  });
  it('case-only changes, disarming and unrelated edits do not arm', () => {
    expect(willBeArmedForRemoval(stored, { rules: { software: [{ name: 'EXAMPLE TOOLBAR', vendor: 'example', autoRemove: true }] } })).toBe(false);
    expect(willBeArmedForRemoval(stored, { enforceMode: false })).toBe(false);
    expect(willBeArmedForRemoval(stored, {})).toBe(false);
  });
});

describe('willBeArmedForRemoval and the list-wide automatic uninstall option', () => {
  const plain = { software: [{ name: 'Example Toolbar', vendor: 'Example' }] };
  const listWide = { ...stored, rules: plain, remediationOptions: { autoUninstall: true } };
  const off = { ...listWide, remediationOptions: null };

  it('a create of an enforced blocklist with the option on arms, for any rule', () => {
    expect(willBeArmedForRemoval(null, { mode: 'blocklist', enforceMode: true, rules: plain, remediationOptions: { autoUninstall: true } })).toBe(true);
  });
  it.each([
    ['absent options', undefined],
    ['null options', null],
    ['options without autoUninstall', { gracePeriod: 24 }],
    ['autoUninstall off', { autoUninstall: false }],
    ['a value that is not the boolean true', { autoUninstall: 'true' }],
  ])('%s arm nothing, as the evaluator reads them', (_label, remediationOptions) => {
    expect(willBeArmedForRemoval(null, { mode: 'blocklist', enforceMode: true, rules: plain, remediationOptions })).toBe(false);
    expect(evaluateRuleArming(
      { mode: 'blocklist', enforceMode: true, isActive: true, remediationOptions },
      { name: 'Example Toolbar' },
    ).armed).toBe(false);
  });
  it('turning the option on, or turning enforcement, activation or blocklist mode on with it stored, arms', () => {
    expect(willBeArmedForRemoval(off, { remediationOptions: { autoUninstall: true } })).toBe(true);
    expect(willBeArmedForRemoval({ ...listWide, enforceMode: false }, { enforceMode: true })).toBe(true);
    expect(willBeArmedForRemoval({ ...listWide, isActive: false }, { isActive: true })).toBe(true);
    expect(willBeArmedForRemoval({ ...listWide, mode: 'audit' }, { mode: 'blocklist' })).toBe(true);
  });
  it('a rule added or widened on a list with the option on arms', () => {
    expect(willBeArmedForRemoval(listWide, { rules: { software: [...plain.software, { name: 'Second Title' }] } })).toBe(true);
    expect(willBeArmedForRemoval(listWide, { rules: { software: [{ name: 'Example Toolbar' }] } })).toBe(true);
  });
  it('a save that leaves an armed list as it was needs nothing', () => {
    expect(willBeArmedForRemoval(listWide, {})).toBe(false);
    expect(willBeArmedForRemoval(listWide, { mode: 'blocklist', enforceMode: true, rules: plain, remediationOptions: { autoUninstall: true, gracePeriod: 48 } })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { rules: { software: [{ name: 'EXAMPLE TOOLBAR', vendor: 'example' }] } })).toBe(false);
  });
  it('a save that turns removal off, or takes a rule away, needs nothing', () => {
    expect(willBeArmedForRemoval(listWide, { remediationOptions: { autoUninstall: false } })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { remediationOptions: { gracePeriod: 24 } })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { enforceMode: false })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { isActive: false })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { rules: { software: [] } })).toBe(false);
  });
  it('moving a title between its own flag and the option arms only the titles that were not removed before', () => {
    expect(willBeArmedForRemoval(stored, { remediationOptions: { autoUninstall: true } })).toBe(false);
    expect(willBeArmedForRemoval(listWide, { rules: flagged, remediationOptions: { autoUninstall: false } })).toBe(false);
    expect(willBeArmedForRemoval(
      { ...stored, rules: { software: [...flagged.software, { name: 'Second Title' }] } },
      { remediationOptions: { autoUninstall: true } },
    )).toBe(true);
  });
});

describe('policyUninstallsByItself: one definition for both modes', () => {
  const rules = { software: [{ name: 'Example Toolbar' }], allowUnknown: false };
  const on = { enforceMode: true, isActive: true, rules, remediationOptions: { autoUninstall: true } };

  it.each(['blocklist', 'allowlist'])('an active, enforced %s with the option on uninstalls by itself', (mode) => {
    expect(policyUninstallsByItself({ ...on, mode })).toBe(true);
    expect(policyUninstallsByItself({ ...on, mode, isActive: undefined })).toBe(true);
    expect(evaluateSoftwarePolicyArming({ ...on, mode }, 'uninstall').armed).toBe(true);
  });
  it.each([
    ['inactive', { isActive: false }],
    ['not enforced', { enforceMode: false }],
    ['with the option off', { remediationOptions: { autoUninstall: false } }],
    ['with no options', { remediationOptions: null }],
    ['in audit mode', { mode: 'audit' }],
  ])('a list %s uninstalls nothing', (_label, change) => {
    for (const mode of ['blocklist', 'allowlist']) {
      expect(policyUninstallsByItself({ ...on, mode, ...change })).toBe(false);
    }
  });
  it('an allowlist that allows unknown software uninstalls nothing; one without rules uninstalls everything', () => {
    expect(policyUninstallsByItself({ ...on, mode: 'allowlist', rules: { ...rules, allowUnknown: true } })).toBe(false);
    expect(policyUninstallsByItself({ ...on, mode: 'allowlist', rules: { software: [] } })).toBe(true);
    expect(policyUninstallsByItself({ ...on, mode: 'allowlist', rules: null })).toBe(true);
  });
  it('a blocklist without rules uninstalls nothing, and one with an autoRemove rule needs no option', () => {
    expect(policyUninstallsByItself({ ...on, mode: 'blocklist', rules: { software: [] } })).toBe(false);
    expect(policyUninstallsByItself({ ...stored })).toBe(true);
    expect(policyUninstallsByItself({ ...stored, mode: 'allowlist' })).toBe(false);
  });
});

describe('willBeArmedForRemoval on an allowlist', () => {
  const zoom = { name: 'Zoom', vendor: 'Zoom Inc', minVersion: '4.0', maxVersion: '5.0' };
  const list = {
    mode: 'allowlist', enforceMode: true, isActive: true,
    rules: { software: [zoom, { name: 'Slack' }], allowUnknown: false },
    remediationOptions: { autoUninstall: true, gracePeriod: 72 },
  };
  const software = (...rules: unknown[]) => ({ rules: { software: rules, allowUnknown: false } });

  it('a create with the option on needs the right, and without it needs nothing', () => {
    const { isActive: _isActive, ...create } = list;
    expect(willBeArmedForRemoval(null, create)).toBe(true);
    expect(willBeArmedForRemoval(null, { ...create, enforceMode: false })).toBe(false);
    expect(willBeArmedForRemoval(null, { ...create, isActive: false })).toBe(false);
    expect(willBeArmedForRemoval(null, { ...create, remediationOptions: undefined })).toBe(false);
    expect(willBeArmedForRemoval(null, { ...create, rules: { ...create.rules, allowUnknown: true } })).toBe(false);
  });
  it('turning the option, enforcement or the policy on needs the right', () => {
    expect(willBeArmedForRemoval({ ...list, remediationOptions: null }, { remediationOptions: { autoUninstall: true } })).toBe(true);
    expect(willBeArmedForRemoval({ ...list, enforceMode: false }, { enforceMode: true })).toBe(true);
    expect(willBeArmedForRemoval({ ...list, isActive: false }, { isActive: true })).toBe(true);
  });
  it('a mode change while the option stays on needs the right, in both directions', () => {
    const blocklist = { ...list, mode: 'blocklist' };
    expect(willBeArmedForRemoval(blocklist, { mode: 'allowlist' })).toBe(true);
    expect(willBeArmedForRemoval(list, { mode: 'blocklist' })).toBe(true);
    expect(willBeArmedForRemoval({ ...stored }, { mode: 'allowlist' })).toBe(false);
  });
  it('turning "allow unknown software" off needs the right, turning it on does not', () => {
    const allowing = { ...list, rules: { ...list.rules, allowUnknown: true } };
    expect(willBeArmedForRemoval(allowing, { rules: list.rules })).toBe(true);
    expect(willBeArmedForRemoval(allowing, { rules: { software: list.rules.software } })).toBe(true);
    expect(willBeArmedForRemoval(list, { rules: allowing.rules })).toBe(false);
  });
  it.each([
    ['a rule taken away', [zoom]],
    ['every rule taken away', []],
    ['a vendor added', [zoom, { name: 'Slack', vendor: 'Slack Technologies' }]],
    ['a vendor changed', [{ ...zoom, vendor: 'Other' }, { name: 'Slack' }]],
    ['a lower newest version', [{ ...zoom, maxVersion: '4.9' }, { name: 'Slack' }]],
    ['a higher oldest version', [{ ...zoom, minVersion: '4.1' }, { name: 'Slack' }]],
    ['a version limit added', [zoom, { name: 'Slack', minVersion: '4' }]],
    ['a package link added', [zoom, { name: 'Slack', catalogId: 'c1' }]],
    ['a renamed rule', [zoom, { name: 'Slack Beta' }]],
  ])('%s needs the right', (_label, rules) => {
    expect(willBeArmedForRemoval(list, software(...rules))).toBe(true);
  });
  it.each([
    ['the same rules', [zoom, { name: 'Slack' }]],
    ['the same rules in another order and case', [{ name: 'SLACK' }, { ...zoom, vendor: 'zoom inc' }]],
    ['a rule added', [zoom, { name: 'Slack' }, { name: '7-Zip' }]],
    ['a vendor dropped', [{ ...zoom, vendor: undefined }, { name: 'Slack' }]],
    ['a higher newest version', [{ ...zoom, maxVersion: '5.10' }, { name: 'Slack' }]],
    ['version limits dropped', [{ name: 'Zoom', vendor: 'Zoom Inc' }, { name: 'Slack' }]],
    ['a wildcard that contains the old name', [zoom, { name: 'Sla*' }]],
    ['a reason or a permitted mark', [{ ...zoom, reason: 'r' }, { name: 'Slack', permittedOnly: true }]],
  ])('%s needs nothing', (_label, rules) => {
    expect(willBeArmedForRemoval(list, software(...rules))).toBe(false);
  });
  it('a name matched as written does not cover the same name as a wildcard', () => {
    const wildcard = { ...list, rules: { software: [{ name: 'Note*' }] } };
    const written = { ...list, rules: { software: [{ name: 'Note*', literalName: true }] } };
    expect(willBeArmedForRemoval(wildcard, { rules: written.rules })).toBe(true);
    expect(willBeArmedForRemoval(written, { rules: wildcard.rules })).toBe(false);
  });
  it('turning removal off needs nothing', () => {
    expect(willBeArmedForRemoval(list, { remediationOptions: { autoUninstall: false } })).toBe(false);
    expect(willBeArmedForRemoval(list, { enforceMode: false })).toBe(false);
    expect(willBeArmedForRemoval(list, { isActive: false })).toBe(false);
    expect(willBeArmedForRemoval(list, { mode: 'audit' })).toBe(false);
    expect(willBeArmedForRemoval(list, {})).toBe(false);
  });

  // Every pair of these rules, judged by the worker's own match on every title:
  // whenever one title loses its permission, the change needs the right.
  it('never misses a title that the new rules no longer allow', () => {
    const pool = ['Zoom', 'Zoo*', '*', 'Z*m', 'Zoom*', 'zoom'].flatMap((name) => [
      { name }, { name, literalName: true }, { name, vendor: 'V' }, { name, minVersion: '2' }, { name, maxVersion: '10.0' },
      { name, minVersion: '2.0', maxVersion: '3' }, { name, catalogId: 'c1' },
    ]);
    const titles = ['Zoom', 'Zoo*', 'Zoom*', 'Zoomer', 'Z*m', '*', 'x', 'Zm'].flatMap((name) =>
      ['V', 'W', null].flatMap((vendor) => ['1', '2.0', '3', '9.9', '10', '10.0.1', null].flatMap((version) =>
        ['c1', 'c2', null].map((catalogId) => ({ name, vendor, version, catalogId })))));
    let asked = 0;
    let free = 0;
    for (const before of pool) {
      for (const after of pool) {
        const needs = willBeArmedForRemoval({ ...list, rules: { software: [before] } }, { rules: { software: [after] } });
        const lost = titles.some((title) => matchesSoftwareRule(title, before) && !matchesSoftwareRule(title, after));
        if (lost) expect({ before, after, needs }).toEqual({ before, after, needs: true });
        if (needs) asked += 1; else free += 1;
      }
    }
    expect(asked).toBeGreaterThan(100);
    expect(free).toBeGreaterThan(100);
  });
});

describe('willBeArmedForRemoval and the grace period', () => {
  const waiting = { autoUninstall: true, gracePeriod: 72 };
  const lists = [
    { ...stored, rules: { software: [{ name: 'Example Toolbar' }] }, remediationOptions: waiting },
    { ...stored, mode: 'allowlist', rules: { software: [{ name: 'Example Toolbar' }] }, remediationOptions: waiting },
    { ...stored, remediationOptions: { gracePeriod: 72 } },
  ];
  it.each(lists)('a shorter one needs the right, a longer or equal one does not ($mode)', (list) => {
    const options = (gracePeriod?: number) => ({
      remediationOptions: { ...(list.remediationOptions as object), gracePeriod },
    });
    expect(willBeArmedForRemoval(list, options(24))).toBe(true);
    expect(willBeArmedForRemoval(list, options(0))).toBe(true);
    // Not set: the compliance check uninstalls at once.
    expect(willBeArmedForRemoval(list, options(undefined))).toBe(true);
    expect(willBeArmedForRemoval(list, options(72))).toBe(false);
    expect(willBeArmedForRemoval(list, options(96))).toBe(false);
  });
  it('a shorter one on a list that uninstalls nothing needs nothing', () => {
    expect(willBeArmedForRemoval({ ...lists[0]!, enforceMode: false }, { remediationOptions: { autoUninstall: true } })).toBe(false);
  });
});

describe('willBeArmedForRemoval and a name matched as written', () => {
  it('a rule on a list with the option on that becomes a wildcard needs the right', () => {
    const list = { ...stored, rules: { software: [{ name: 'Note*', literalName: true }] }, remediationOptions: { autoUninstall: true } };
    expect(willBeArmedForRemoval(list, { rules: { software: [{ name: 'Note*' }] } })).toBe(true);
    expect(willBeArmedForRemoval(list, { rules: { software: [{ name: 'NOTE*', literalName: true }] } })).toBe(false);
  });
});

describe('rulesArmedForRemoval (#14736)', () => {
  const rules = { software: [{ name: 'Flagged', autoRemove: true }, { name: 'Plain' }] };
  const enforced = { mode: 'blocklist', enforceMode: true, isActive: true, rules, remediationOptions: null };
  const names = (state: Parameters<typeof rulesArmedForRemoval>[0]) => rulesArmedForRemoval(state).map((rule) => rule.name);

  it('an enforced active blocklist arms its autoRemove rules only', () => {
    expect(names(enforced)).toEqual(['Flagged']);
  });
  it('the list-wide automatic uninstall arms every rule', () => {
    expect(names({ ...enforced, remediationOptions: { autoUninstall: true } })).toEqual(['Flagged', 'Plain']);
  });
  it('nothing is armed when the list is inactive, unenforced, or not a blocklist', () => {
    const listWide = { ...enforced, remediationOptions: { autoUninstall: true } };
    expect(names({ ...listWide, isActive: false })).toEqual([]);
    expect(names({ ...listWide, enforceMode: false })).toEqual([]);
    expect(names({ ...listWide, mode: 'allowlist' })).toEqual([]);
    expect(names({ ...listWide, mode: 'audit' })).toEqual([]);
  });
});

describe('disarmsRemoval (#14736)', () => {
  const before = { mode: 'blocklist', enforceMode: true, isActive: true, remediationOptions: null, rules: flagged };
  it('clearing the flag, deleting the rule, deactivating or unenforcing the list disarms', () => {
    expect(disarmsRemoval(before, { ...before, rules: { software: [{ name: 'Example Toolbar', vendor: 'Example' }] } })).toBe(true);
    expect(disarmsRemoval(before, { ...before, rules: { software: [] } })).toBe(true);
    expect(disarmsRemoval(before, { ...before, isActive: false })).toBe(true);
    expect(disarmsRemoval(before, { ...before, enforceMode: false })).toBe(true);
  });
  it('the list-wide option turned off disarms the rules only it armed', () => {
    const listWide = { ...before, remediationOptions: { autoUninstall: true }, rules: { software: [{ name: 'Plain' }] } };
    expect(disarmsRemoval(listWide, { ...listWide, remediationOptions: { autoUninstall: false } })).toBe(true);
    expect(disarmsRemoval({ ...before, remediationOptions: { autoUninstall: true } }, before)).toBe(false);
  });
  it('a rename, a case-only change or a list that was never armed disarms nothing', () => {
    expect(disarmsRemoval(before, { ...before })).toBe(false);
    expect(disarmsRemoval(before, { ...before, rules: { software: [{ name: 'EXAMPLE TOOLBAR', vendor: 'example', autoRemove: true }] } })).toBe(false);
    expect(disarmsRemoval({ ...before, enforceMode: false }, { ...before, isActive: false })).toBe(false);
  });
});

describe('protectedAutoRemoveRefusal (#8959)', () => {
  it('refuses autoRemove on a protected title only', () => {
    expect(protectedAutoRemoveRefusal({ software: [{ name: 'Breeze Agent', autoRemove: true }] })?.code)
      .toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(protectedAutoRemoveRefusal({ software: [{ name: 'Breeze Agent' }] })).toBeNull();
    expect(protectedAutoRemoveRefusal(flagged)).toBeNull();
    expect(protectedAutoRemoveRefusal(null)).toBeNull();
  });
});

describe('emptyAllowlistRefusal', () => {
  const state = {
    mode: 'allowlist', enforceMode: true, isActive: true,
    rules: { software: [], allowUnknown: false } as unknown, remediationOptions: { autoUninstall: true } as unknown,
  };
  const REFUSAL = { code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY', field: 'remediationOptions.autoUninstall' };

  it.each<[string, Partial<typeof state>]>([
    ['with an empty list', {}],
    ['whose rules have blank names', { rules: { software: [{ name: '  ' }] } }],
    ['with executable rules only', { rules: { executable: [{ name: 'setup.exe' }] } }],
    ['without rules', { rules: undefined }],
    ['that is inactive', { isActive: false }],
  ])('a new allowlist %s is refused', (_label, over) => {
    expect(emptyAllowlistRefusal(null, { ...state, ...over })).toMatchObject(REFUSAL);
  });

  it.each<[string, Partial<typeof state>]>([
    ['with a software rule', { rules: { software: [{ name: '7-Zip' }] } }],
    ['that allows unknown software', { rules: { software: [], allowUnknown: true } }],
    ['without enforcement', { enforceMode: false }],
    ['without automatic uninstall', { remediationOptions: null }],
    ['of another mode', { mode: 'blocklist' }],
  ])('a new policy %s is accepted', (_label, over) => {
    expect(emptyAllowlistRefusal(null, { ...state, ...over })).toBeNull();
  });

  it('a stored one is refused only a change that sets it active', () => {
    expect(emptyAllowlistRefusal(state, {})).toBeNull();
    expect(emptyAllowlistRefusal(state, { ...state, isActive: undefined })).toBeNull();
    expect(emptyAllowlistRefusal({ ...state, isActive: false }, {})).toBeNull();
    expect(emptyAllowlistRefusal({ ...state, isActive: false }, { isActive: true })).toMatchObject(REFUSAL);
  });
});

describe('a change of mode and the stored lists', () => {
  const both = { mode: 'allowlist', rules: { software: [{ name: 'A' }], denied: [{ name: 'B' }] } };
  const deniedOnly = { mode: 'allowlist', rules: { software: [], denied: [{ name: 'B' }] } };
  const plain = { mode: 'blocklist', rules: { software: [{ name: 'A' }] } };

  it('a policy with an opposite list needs every list it has', () => {
    expect(carriedRuleListsRefusal(both, 'audit', undefined)?.error).toContain('Missing: software, denied.');
    expect(carriedRuleListsRefusal(both, 'audit', { software: [] })?.error).toContain('Missing: denied.');
    expect(carriedRuleListsRefusal(both, 'audit', { software: [], denied: null })?.error).toContain('Missing: denied.');
    expect(carriedRuleListsRefusal(both, 'audit', { software: [], denied: [] })).toBeNull();
    expect(carriedRuleListsRefusal(deniedOnly, 'blocklist', { denied: [] })).toBeNull();
  });

  it('the same mode, no mode, and a policy without such a list need nothing', () => {
    expect(carriedRuleListsRefusal(both, 'allowlist', undefined)).toBeNull();
    expect(carriedRuleListsRefusal(both, undefined, undefined)).toBeNull();
    expect(carriedRuleListsRefusal(plain, 'allowlist', undefined)).toBeNull();
  });

  it('the assistant sends the software list to or from allowlist, and every list beside an opposite one', () => {
    expect(carriedSoftwareListRefusal(plain, 'allowlist', undefined)?.code).toBe('SOFTWARE_LIST_REQUIRED_FOR_MODE');
    expect(carriedSoftwareListRefusal(plain, 'allowlist', { software: [] })).toBeNull();
    expect(carriedSoftwareListRefusal(plain, 'audit', undefined)).toBeNull();
    expect(carriedSoftwareListRefusal(both, 'blocklist', { software: [] })?.code).toBe('SOFTWARE_LIST_REQUIRED_FOR_MODE');
  });
});
