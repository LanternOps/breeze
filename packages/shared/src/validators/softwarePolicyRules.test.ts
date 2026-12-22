import { describe, expect, it } from 'vitest';
import {
  softwarePolicyRuleSchema,
  MODE_ONLY_RULE_KEYS,
  ruleKeyModeIssues,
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
  it('rejects a 501-character name', () => {
    expect(softwarePolicyRuleSchema.safeParse({ name: 'a'.repeat(501) }).success).toBe(false);
    expect(softwarePolicyRuleSchema.safeParse({ name: 'a'.repeat(500) }).success).toBe(true);
  });
});
