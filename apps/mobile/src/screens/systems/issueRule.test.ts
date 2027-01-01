import { describe, expect, it } from 'vitest';

import { countIssues, isIssue, issueTier } from './issueRule';

describe('issueTier', () => {
  it.each([
    ['critical', 'critical'],
    ['high', 'warning'],
    ['medium', 'warning'],
    ['CRITICAL', 'critical'],
    ['low', null],
    ['info', null],
    ['', null],
    [undefined, null],
    [null, null],
  ])('%s -> %s', (severity, tier) => {
    expect(issueTier(severity)).toBe(tier);
  });
});

describe('isIssue', () => {
  it('leaves out what someone has already taken care of', () => {
    expect(isIssue({ severity: 'high' })).toBe(true);
    expect(isIssue({ severity: 'high', acknowledged: true })).toBe(false);
    expect(isIssue({ severity: 'high', status: 'active' })).toBe(true);
    for (const status of ['acknowledged', 'resolved', 'suppressed', 'dismissed']) {
      expect(isIssue({ severity: 'critical', status })).toBe(false);
    }
  });
});

describe('countIssues', () => {
  it('splits the issues by tier', () => {
    const alerts = ['critical', 'high', 'high', 'medium', 'low', 'info'].map((severity) => ({ severity }));
    expect(countIssues(alerts)).toEqual({ critical: 1, warning: 3, total: 4 });
  });
});
