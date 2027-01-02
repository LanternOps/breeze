import { describe, expect, it } from 'vitest';
import {
  oppositeListRuleSchema,
  softwarePolicyRuleSchema,
  MODE_ONLY_RULE_KEYS,
  MODE_ONLY_RULE_LISTS,
  SOFTWARE_RULE_LISTS,
  ruleKeyModeIssues,
  ruleListModeIssues,
} from './softwarePolicyRules';

describe('softwarePolicyRuleSchema', () => {
  it("accepts today's rule shape", () => {
    const rule = { name: 'Zoom', vendor: 'Zoom', minVersion: '1', maxVersion: '2', catalogId: '5b3f2c1e-1111-4222-8333-444455556666', reason: 'x' };
    expect(softwarePolicyRuleSchema.safeParse(rule).success).toBe(true);
  });
  it('accepts permittedOnly on a rule', () => {
    expect(softwarePolicyRuleSchema.safeParse({ name: 'A', permittedOnly: true }).success).toBe(true);
  });
  it('accepts literalName on a rule', () => {
    expect(softwarePolicyRuleSchema.safeParse({ name: 'A*', literalName: true }).success).toBe(true);
  });
  it('ruleKeyModeIssues flags permittedOnly under blocklist and audit', () => {
    const rules = [{ name: 'A' }, { name: 'B', permittedOnly: true }];
    expect(ruleKeyModeIssues('blocklist', rules)).toEqual([{ index: 1, key: 'permittedOnly' }]);
    expect(ruleKeyModeIssues('audit', rules)).toEqual([{ index: 1, key: 'permittedOnly' }]);
    expect(ruleKeyModeIssues('allowlist', rules)).toEqual([]);
  });
  it('ruleKeyModeIssues ignores permittedOnly false', () => {
    expect(ruleKeyModeIssues('blocklist', [{ name: 'A', permittedOnly: false }])).toEqual([]);
  });
  it('accepts autoRemove on a rule (#8959)', () => {
    expect(softwarePolicyRuleSchema.parse({ name: 'A', autoRemove: true }).autoRemove).toBe(true);
  });
  it('ruleKeyModeIssues flags autoRemove under allowlist and audit, not blocklist (#8959)', () => {
    const rules = [{ name: 'A' }, { name: 'B', autoRemove: true }];
    expect(ruleKeyModeIssues('allowlist', rules)).toEqual([{ index: 1, key: 'autoRemove' }]);
    expect(ruleKeyModeIssues('audit', rules)).toEqual([{ index: 1, key: 'autoRemove' }]);
    expect(ruleKeyModeIssues('blocklist', rules)).toEqual([]);
  });
  it('every MODE_ONLY_RULE_KEYS key is a schema key', () => {
    for (const key of Object.keys(MODE_ONLY_RULE_KEYS)) {
      expect(Object.keys(softwarePolicyRuleSchema.shape)).toContain(key);
    }
  });
  it('rejects a blank name in approved and denied, which the server would drop from the list', () => {
    expect(oppositeListRuleSchema.safeParse({ name: ' ' }).success).toBe(false);
    expect(oppositeListRuleSchema.safeParse({ name: ' 7-Zip ', autoRemove: true }).success).toBe(true);
  });
  it('rejects a 501-character name', () => {
    expect(softwarePolicyRuleSchema.safeParse({ name: 'a'.repeat(501) }).success).toBe(false);
    expect(softwarePolicyRuleSchema.safeParse({ name: 'a'.repeat(500) }).success).toBe(true);
  });
});

describe('the three rule lists of a policy', () => {
  const MODES = ['allowlist', 'blocklist', 'audit'] as const;

  it('are software, approved and denied, and each opposite list has one mode', () => {
    expect(SOFTWARE_RULE_LISTS).toEqual(['software', 'approved', 'denied']);
    expect(MODE_ONLY_RULE_LISTS).toEqual({ approved: 'blocklist', denied: 'allowlist' });
  });

  // The key table of the contract, one case per cell and mode.
  it.each([
    ['permittedOnly', 'software', ['allowlist']],
    ['permittedOnly', 'denied', []],
    ['permittedOnly', 'approved', []],
    ['autoRemove', 'software', ['blocklist']],
    ['autoRemove', 'denied', ['allowlist', 'blocklist', 'audit']],
    ['autoRemove', 'approved', []],
    // The server sets or drops it; a value sent along refuses nothing.
    ['since', 'software', ['allowlist', 'blocklist', 'audit']],
    ['since', 'denied', ['allowlist', 'blocklist', 'audit']],
    ['since', 'approved', ['allowlist', 'blocklist', 'audit']],
  ] as const)('%s in %s is valid under %j', (key, list, validModes) => {
    const rules = [{ name: 'A' }, { name: 'B', [key]: key === 'since' ? '2027-01-01T00:00:00.000Z' : true }];
    for (const mode of MODES) {
      const expected = (validModes as readonly string[]).includes(mode) ? [] : [{ index: 1, key }];
      expect(ruleKeyModeIssues(mode, rules, list), mode).toEqual(expected);
    }
  });

  it('a key that is false is no issue in any list', () => {
    for (const list of SOFTWARE_RULE_LISTS) {
      expect(ruleKeyModeIssues('audit', [{ name: 'A', permittedOnly: false, autoRemove: false }], list)).toEqual([]);
    }
  });

  it('approved is refused on an allowlist and on audit', () => {
    const rules = { software: [], approved: [{ name: 'A' }] };
    expect(ruleListModeIssues('allowlist', rules)).toEqual(['approved']);
    expect(ruleListModeIssues('audit', rules)).toEqual(['approved']);
    expect(ruleListModeIssues('blocklist', rules)).toEqual([]);
  });

  it('denied is refused on a blocklist and on audit', () => {
    const rules = { software: [], denied: [{ name: 'A' }] };
    expect(ruleListModeIssues('blocklist', rules)).toEqual(['denied']);
    expect(ruleListModeIssues('audit', rules)).toEqual(['denied']);
    expect(ruleListModeIssues('allowlist', rules)).toEqual([]);
  });

  it('an absent or empty list is no issue, and software is valid in every mode', () => {
    for (const mode of MODES) {
      expect(ruleListModeIssues(mode, { software: [{ name: 'A' }], approved: [], denied: [] }), mode).toEqual([]);
      expect(ruleListModeIssues(mode, { software: [{ name: 'A' }] }), mode).toEqual([]);
    }
  });

  it('since passes and is typed', () => {
    const since = '2027-01-01T00:00:00.000Z';
    expect(softwarePolicyRuleSchema.parse({ name: 'A', since }).since).toBe(since);
    expect(softwarePolicyRuleSchema.safeParse({ name: 'A', since: 1 }).success).toBe(false);
    expect(softwarePolicyRuleSchema.safeParse({ name: 'A', since: 'yesterday' }).success).toBe(false);
  });
});
