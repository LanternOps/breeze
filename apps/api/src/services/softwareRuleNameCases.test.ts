import { describe, expect, it } from 'vitest';
import { matchesRuleName } from './softwareRuleNameMatch';
import { RULE_NAME_CASES } from './softwareRuleNameCases.fixtures';

// The same table runs through SQL in softwareRuleNameMatchSql.integration.test.ts.
describe('the shared rule name cases', () => {
  it('matchesRuleName gives the answer of each case', () => {
    const wrong = RULE_NAME_CASES.filter((c) => matchesRuleName(c.rule, c.name, { literal: c.literal === true }) !== c.matches);
    expect(wrong).toEqual([]);
    expect(RULE_NAME_CASES.length).toBeGreaterThan(90);
  });
});
