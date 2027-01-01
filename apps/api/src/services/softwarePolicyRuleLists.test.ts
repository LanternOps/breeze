import { describe, expect, it } from 'vitest';
import {
  addsListEntries,
  givenRuleLists,
  mergeRuleLists,
  readRuleList,
  requiredAndDenied,
  ruleListChanges,
  ruleListSaveRefusal,
  rulesCanMeet,
  rulesToStore,
  softwareRuleIdentity,
  stampDenialsSince,
  type StoredRule,
} from './softwarePolicyRuleLists';
import { matchesSoftwareRule } from './softwarePolicyService';
import { matchesRuleName } from './softwareRuleNameMatch';

const OLD = '2027-01-01T00:00:00.000Z';
const NOW = new Date('2027-02-01T00:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const CATALOG = '5b3f2c1e-1111-4222-8333-444455556666';
const OTHER_CATALOG = '5b3f2c1e-2222-4222-8333-444455556666';

describe('readRuleList', () => {
  it('keeps unknown keys of a stored rule', () => {
    const rule = { name: 'Example Reader', laterKey: { a: 1 } };
    expect(readRuleList({ software: [], denied: [rule] }, 'denied')).toEqual([rule]);
  });

  it.each([null, undefined, 'x', {}, { denied: null }, { denied: { name: 'A' } }])('%j has no rules', (rules) => {
    expect(readRuleList(rules, 'denied')).toEqual([]);
  });

  it('leaves out entries that are no rule', () => {
    expect(readRuleList({ approved: [null, 'A', { name: 'B' }] }, 'approved')).toEqual([{ name: 'B' }]);
  });
});

describe('softwareRuleIdentity', () => {
  const rule = { name: 'Example Reader', vendor: 'Example', minVersion: '1', maxVersion: '2', catalogId: CATALOG };

  it('reads name and vendor without case and outer spaces', () => {
    expect(softwareRuleIdentity({ ...rule, name: ' EXAMPLE reader ', vendor: 'example ' })).toBe(softwareRuleIdentity(rule));
  });

  // The Kelvin sign and the long s lower or upper to an ASCII letter, but the matcher keeps them apart from it.
  it.each([
    ['Kit', 'kIT'], ['Kit', '\u212Ait'], ['Set', '\u017Fet'], ['\u00C4pp', '\u00E4pp'], ['\u03A3', '\u03C2'], ['Stra\u00DFe', 'STRASSE'], ['\u0130x', 'i\u0307x'],
  ])('tells the names %s and %s apart exactly when the matcher does', (a, b) => {
    expect(softwareRuleIdentity({ name: a }) === softwareRuleIdentity({ name: b })).toBe(matchesRuleName(a, b, { literal: true }));
  });

  it('compares vendors as the evaluator does, which is not how it compares names', () => {
    const installed = { name: 'A', version: null, vendor: '\u212Ait', catalogId: null };
    expect(matchesSoftwareRule(installed, { name: 'A', vendor: 'Kit' })).toBe(true);
    expect(softwareRuleIdentity({ name: 'A', vendor: '\u212Ait' })).toBe(softwareRuleIdentity({ name: 'A', vendor: 'Kit' }));
  });

  it.each([
    ['name', 'Other'], ['vendor', 'Other'], ['minVersion', '1.1'], ['maxVersion', '3'], ['catalogId', OTHER_CATALOG], ['literalName', true],
  ])('another %s is another rule', (key, value) => {
    expect(softwareRuleIdentity({ ...rule, [key]: value })).not.toBe(softwareRuleIdentity(rule));
  });

  it.each([['reason', 'x'], ['autoRemove', true], ['permittedOnly', true], ['since', OLD]])('%s does not change it', (key, value) => {
    expect(softwareRuleIdentity({ ...rule, [key]: value })).toBe(softwareRuleIdentity(rule));
  });
});

describe('mergeRuleLists', () => {
  const stored = {
    software: [{ name: 'A', laterKey: 1 }], denied: [{ name: 'B', laterKey: 2 }], allowUnknown: true, executable: [{ name: 'setup.exe' }],
  };

  it('keeps a list that the request leaves out', () => {
    expect(mergeRuleLists(stored, { software: [{ name: 'C' }] }, 'allowlist')).toEqual({ ...stored, software: [{ name: 'C' }] });
    expect(mergeRuleLists(stored, { denied: [] }, 'allowlist').software).toEqual(stored.software);
    expect(mergeRuleLists(stored, {}, 'allowlist')).toEqual(stored);
  });

  it('an empty list clears it', () => {
    expect(mergeRuleLists(stored, { denied: [] }, 'allowlist')).not.toHaveProperty('denied');
    expect(mergeRuleLists(stored, { software: [] }, 'allowlist').software).toEqual([]);
    expect(mergeRuleLists(stored, { executable: [] }, 'allowlist')).not.toHaveProperty('executable');
  });

  it('keeps a list under a mode that cannot hold it, so that the save is refused and nothing is lost', () => {
    expect(mergeRuleLists(stored, { software: [] }, 'blocklist').denied).toEqual(stored.denied);
  });

  it('drops an empty stored list only under a mode that cannot hold it', () => {
    const empty = { software: [], denied: [] };
    expect(mergeRuleLists(empty, {}, 'allowlist')).toHaveProperty('denied', []);
    expect(mergeRuleLists(empty, {}, 'blocklist')).not.toHaveProperty('denied');
  });

  it('adds no list to a policy that has none, and reads a missing policy as empty', () => {
    expect(mergeRuleLists({ software: [{ name: 'A' }] }, {}, 'allowlist')).toEqual({ software: [{ name: 'A' }], allowUnknown: false });
    expect(mergeRuleLists(null, { software: [{ name: 'A' }] }, 'allowlist')).toEqual({ software: [{ name: 'A' }], allowUnknown: false });
  });

  it('takes allowUnknown from the request, else from the stored rules', () => {
    expect(mergeRuleLists(stored, {}, 'allowlist').allowUnknown).toBe(true);
    expect(mergeRuleLists(stored, { allowUnknown: false }, 'allowlist').allowUnknown).toBe(false);
  });
});

describe('givenRuleLists', () => {
  it('takes the normalized form of each list the request names, an emptied one as empty', () => {
    expect(givenRuleLists(
      { software: [{ name: ' A ' }], denied: [{ name: ' ' }] },
      { software: [{ name: 'A' }] },
    )).toEqual({ software: [{ name: 'A' }], denied: [] });
  });
});

describe('stampDenialsSince', () => {
  it("drops a client's since", () => {
    const next = { software: [{ name: 'A', since: '2020-01-01T00:00:00.000Z' }] };
    expect(stampDenialsSince(null, next, 'blocklist', NOW).software).toEqual([{ name: 'A', since: NOW_ISO }]);
    expect(stampDenialsSince({ software: [{ name: 'A', since: OLD }] }, next, 'blocklist', NOW).software).toEqual([{ name: 'A', since: OLD }]);
    // A rule from before the upgrade has none, and a client cannot give it one.
    expect(stampDenialsSince({ software: [{ name: 'A' }] }, next, 'blocklist', NOW).software).toEqual([{ name: 'A' }]);
    expect(stampDenialsSince(null, next, 'allowlist', NOW).software).toEqual([{ name: 'A' }]);
    expect(stampDenialsSince(null, next, 'audit', NOW).software).toEqual([{ name: 'A' }]);
  });

  it('stamps a new or changed denial and keeps the since of an unchanged one', () => {
    const stored = { software: [], denied: [{ name: 'Same', since: OLD }, { name: 'Changed', vendor: 'Example', since: OLD }] };
    const next = { software: [{ name: 'Allowed' }], denied: [{ name: 'SAME' }, { name: 'Changed' }, { name: 'New' }] };
    expect(stampDenialsSince(stored, next, 'allowlist', NOW)).toEqual({
      software: [{ name: 'Allowed' }],
      denied: [{ name: 'SAME', since: OLD }, { name: 'Changed', since: NOW_ISO }, { name: 'New', since: NOW_ISO }],
    });
  });

  it('turning autoRemove on keeps since', () => {
    const next = { software: [{ name: 'A', autoRemove: true }] };
    expect(stampDenialsSince({ software: [{ name: 'A', since: OLD }] }, next, 'blocklist', NOW).software)
      .toEqual([{ name: 'A', autoRemove: true, since: OLD }]);
  });

  it('a rule in approved gets none', () => {
    const next = { software: [], approved: [{ name: 'A', since: OLD }, { name: 'B' }] };
    expect(stampDenialsSince(null, next, 'blocklist', NOW).approved).toEqual([{ name: 'A' }, { name: 'B' }]);
  });

  it('of two stored rules with one identity the later since counts, in either order', () => {
    const later = '2027-01-15T00:00:00.000Z';
    for (const times of [[OLD, later], [later, OLD]]) {
      const stored = { software: times.map((since) => ({ name: 'A', since })) };
      expect(stampDenialsSince(stored, { software: [{ name: 'A' }] }, 'blocklist', NOW).software).toEqual([{ name: 'A', since: later }]);
    }
  });

  it('adds no list and changes neither argument', () => {
    const stored = { software: [{ name: 'A', since: OLD }] };
    const next = { software: [{ name: 'B' }], allowUnknown: true, executable: [{ name: 'setup.exe' }] };
    const before = JSON.stringify([stored, next]);
    expect(stampDenialsSince(stored, next, 'blocklist', NOW)).toEqual({ ...next, software: [{ name: 'B', since: NOW_ISO }] });
    expect(JSON.stringify([stored, next])).toBe(before);
  });
});

describe('rulesToStore', () => {
  it('a rule that turns into a denial with the mode is a new denial', () => {
    const rules = { software: [{ name: 'A', since: OLD }] };
    expect(rulesToStore({ mode: 'audit', rules }, {}, 'blocklist', NOW).software).toEqual([{ name: 'A', since: NOW_ISO }]);
    expect(rulesToStore({ mode: 'blocklist', rules }, {}, 'blocklist', NOW).software).toEqual([{ name: 'A', since: OLD }]);
    expect(rulesToStore({ mode: 'blocklist', rules }, {}, 'audit', NOW).software).toEqual([{ name: 'A' }]);
  });
});

describe('addsListEntries', () => {
  const stored = { software: [{ name: 'S' }], denied: [{ name: 'A' }, { name: 'B' }] };
  it.each<[string, Record<string, unknown>, boolean]>([
    ['the same lists', { denied: [{ name: 'A' }, { name: 'B' }] }, false],
    ['an entry taken out', { denied: [{ name: 'a' }] }, false],
    ['a list cleared', {}, false],
    ['a new title in software', { software: [{ name: 'N' }] }, false],
    ['autoRemove turned on', { denied: [{ name: 'A', autoRemove: true }] }, false],
    ['a new title', { denied: [{ name: 'A' }, { name: 'N' }] }, true],
    ['a changed match', { denied: [{ name: 'A', vendor: 'Example' }] }, true],
    ['a title moved to the other list', { denied: [{ name: 'A' }], approved: [{ name: 'B' }] }, true],
  ])('%s: %j is %s', (_label, next, expected) => {
    expect(addsListEntries(stored, { software: [], ...next })).toBe(expected);
  });
});

describe('two names that only toLowerCase makes equal', () => {
  const stored = { software: [], denied: [{ name: 'Kit', since: OLD }] };
  const next = { software: [], denied: [{ name: 'Kit' }, { name: '\u212Ait' }] };

  it('the second one is a new entry', () => {
    expect(addsListEntries(stored, next)).toBe(true);
  });

  it('the second one does not inherit the since of the first', () => {
    expect(stampDenialsSince(stored, next, 'allowlist', NOW).denied!.map((rule) => rule.since)).toEqual([OLD, NOW_ISO]);
  });
});

describe('rulesCanMeet', () => {
  const cases: Array<[string, StoredRule, StoredRule, boolean]> = [
    ['equal names, whatever the case', { name: 'Example Reader' }, { name: ' example READER ' }, true],
    ['two names', { name: 'Example Reader' }, { name: 'Example Writer' }, false],
    ['a wildcard and a name it matches', { name: 'Example*' }, { name: 'example reader' }, true],
    ['a wildcard and a name it does not match', { name: 'Example*' }, { name: 'Other Reader' }, false],
    ['two wildcards with room for both', { name: 'Example*' }, { name: '*Reader' }, true],
    ['two wildcards, one start inside the other', { name: 'Example*' }, { name: 'Example Re*' }, true],
    ['two wildcards with the same middle', { name: '*mple*' }, { name: '*ader*' }, true],
    ['two wildcards with different starts', { name: 'Example*' }, { name: 'Other*' }, false],
    ['two wildcards with different ends', { name: '*Reader' }, { name: '*Writer' }, false],
    ['no vendor against a vendor', { name: 'A' }, { name: 'A', vendor: 'Example' }, true],
    ['equal vendors, whatever the case', { name: 'A', vendor: ' EXAMPLE' }, { name: 'A', vendor: 'Example' }, true],
    ['two different vendors', { name: 'A', vendor: 'Other' }, { name: 'A', vendor: 'Example' }, false],
    ['version ranges that do not touch', { name: 'A', maxVersion: '1.9' }, { name: 'A', minVersion: '2.0' }, false],
    ['version ranges that share one version', { name: 'A', maxVersion: '2.0' }, { name: 'A', minVersion: '2' }, true],
    ['a range and no range', { name: 'A', minVersion: '2.0' }, { name: 'A' }, true],
    ['the same catalog item under two names', { name: 'A', catalogId: CATALOG }, { name: 'B', catalogId: CATALOG }, true],
    ['the same catalog item from two vendors', { name: 'A', vendor: 'X', catalogId: CATALOG }, { name: 'B', vendor: 'Y', catalogId: CATALOG.toUpperCase() }, true],
    ['the same catalog item, ranges that do not touch', { name: 'A', catalogId: CATALOG, maxVersion: '1' }, { name: 'A', catalogId: CATALOG, minVersion: '2' }, false],
    // Installed software often has no catalog item, and then both rules match it by name.
    ['two catalog items under one name', { name: 'A', catalogId: CATALOG }, { name: 'A', catalogId: OTHER_CATALOG }, true],
    ['a literal * against another name', { name: 'Example*', literalName: true }, { name: 'Example Reader' }, false],
    ['a literal * against the same text', { name: 'Example*', literalName: true }, { name: 'example*', literalName: true }, true],
    ['a literal * under a wildcard', { name: 'Example* Reader', literalName: true }, { name: 'Example*' }, true],
    ['a rule without a name, which matches nothing', { name: ' ' }, { name: '*' }, false],
  ];
  it.each(cases)('%s', (_label, a, b, expected) => {
    expect(rulesCanMeet(a, b)).toBe(expected);
    expect(rulesCanMeet(b, a)).toBe(expected);
  });
});

describe('requiredAndDenied', () => {
  it('names the first denial and required rule that can meet', () => {
    const required = { name: 'Example Reader' };
    const denied = { name: 'Example*' };
    expect(requiredAndDenied({ software: [{ name: 'Z' }, required], denied: [{ name: 'Y' }, denied] })).toEqual({ denied, required });
  });

  it('a permitted rule is not required, and a list without denials has no pair', () => {
    expect(requiredAndDenied({ software: [{ name: 'A', permittedOnly: true }], denied: [{ name: 'A' }] })).toBeNull();
    expect(requiredAndDenied({ software: [{ name: 'A' }], approved: [{ name: 'A' }] })).toBeNull();
  });
});

describe('ruleListSaveRefusal', () => {
  const pair = { software: [{ name: 'A' }], denied: [{ name: 'A' }] };
  const allowlist = (rules: unknown) => ({ mode: 'allowlist', rules });

  it('accepts a pair that was stored, also when another rule changes', () => {
    expect(ruleListSaveRefusal(allowlist(pair), pair, 'allowlist')).toBeNull();
    expect(ruleListSaveRefusal(allowlist(pair), { software: [{ name: 'A' }, { name: 'B' }], denied: pair.denied }, 'allowlist')).toBeNull();
  });

  it('refuses it when the mode under which it was stored changes: there it was no pair', () => {
    expect(ruleListSaveRefusal({ mode: 'blocklist', rules: pair }, pair, 'allowlist')?.body.code).toBe('SOFTWARE_TITLE_REQUIRED');
  });

  it.each(['blocklist', 'audit'] as const)('a leftover denied list on %s does not refuse a new software rule: nothing is required there', (mode) => {
    const stored = { mode, rules: { software: [{ name: 'B' }], denied: pair.denied } };
    expect(ruleListSaveRefusal(stored, { software: [{ name: 'B' }, { name: 'A' }], denied: pair.denied }, mode)).toBeNull();
  });

  it('refuses a permitted rule that becomes required beside its stored denial, and names both', () => {
    const stored = { software: [{ name: 'Example Reader', permittedOnly: true }], denied: [{ name: 'Example*' }] };
    const refusal = ruleListSaveRefusal(allowlist(stored), { ...stored, software: [{ name: 'Example Reader' }] }, 'allowlist');
    expect(refusal).toMatchObject({ status: 409, body: { code: 'SOFTWARE_TITLE_REQUIRED' } });
    expect(refusal!.body.error).toContain('Example*');
    expect(refusal!.body.error).toContain('Example Reader');
  });

  it('finds a new pair behind a stored one', () => {
    const next = { software: [{ name: 'A' }, { name: 'B' }], denied: [{ name: 'A' }, { name: 'B' }] };
    const stored = { software: [{ name: 'A' }], denied: next.denied };
    expect(ruleListSaveRefusal(allowlist(stored), next, 'allowlist')?.body.code).toBe('SOFTWARE_TITLE_REQUIRED');
  });

  it('refuses a new entry while an older server runs, and accepts it otherwise', () => {
    const notReady = { status: 409 as const, body: { error: 'Some servers', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' as const } };
    const denied = { software: [], denied: [{ name: 'A' }] };
    expect(ruleListSaveRefusal(null, denied, 'allowlist', notReady)).toEqual(notReady);
    expect(ruleListSaveRefusal(null, denied, 'allowlist')).toBeNull();
    // Kept, or taken out: never refused for the servers.
    expect(ruleListSaveRefusal(allowlist(denied), denied, 'allowlist', notReady)).toBeNull();
    expect(ruleListSaveRefusal(allowlist(denied), { software: [] }, 'allowlist', notReady)).toBeNull();
    // Waiting does not help a pair that no server stores, so that is said first.
    expect(ruleListSaveRefusal(allowlist({ software: pair.software }), pair, 'allowlist', notReady)?.body.code).toBe('SOFTWARE_TITLE_REQUIRED');
  });

  it('refuses a list and a rule option that the mode does not have', () => {
    const stored = allowlist({ software: [], denied: [{ name: 'A' }] });
    expect(ruleListSaveRefusal(stored, { software: [], denied: [{ name: 'A' }] }, 'blocklist'))
      .toMatchObject({ status: 400, body: { code: 'SOFTWARE_RULE_KEY_MODE_MISMATCH', lists: ['denied'] } });
    expect(ruleListSaveRefusal(stored, { software: [], denied: [{ name: 'A', permittedOnly: true }] }, 'allowlist'))
      .toMatchObject({ status: 400, body: { code: 'SOFTWARE_RULE_KEY_MODE_MISMATCH', issues: [{ index: 0, key: 'permittedOnly', list: 'denied' }] } });
  });

  // An older server can change the mode and leave the list behind. The policy must stay editable.
  it('accepts a stored list that the unchanged mode does not have', () => {
    const rules = { software: [{ name: 'A' }], denied: [{ name: 'B' }] };
    expect(ruleListSaveRefusal({ mode: 'blocklist', rules }, rules, 'blocklist')).toBeNull();
    expect(ruleListSaveRefusal({ mode: 'blocklist', rules }, { ...rules, denied: [{ name: 'C' }] }, 'blocklist')?.status).toBe(400);
  });
});

describe('ruleListChanges', () => {
  it('counts each list the request supplied, before and after, and no other', () => {
    const stored = { software: [{ name: 'A' }], denied: [{ name: 'B' }, { name: 'C' }] };
    expect(ruleListChanges(stored, { denied: [{ name: 'B' }] }, { software: stored.software, denied: [{ name: 'B' }] }))
      .toEqual({ denied: { before: 2, after: 1 } });
    expect(ruleListChanges(stored, { software: undefined }, { software: [] })).toEqual({});
  });
});
