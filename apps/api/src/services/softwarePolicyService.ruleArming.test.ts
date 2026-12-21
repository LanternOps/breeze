import { describe, expect, it } from 'vitest';
import { evaluateRuleArming, hasArmedRemovalRule, matchArmedUninstallViolations } from './softwarePolicyService';

const blocklist = { mode: 'blocklist', enforceMode: true, remediationOptions: null, isActive: true };
const rules = { software: [{ name: 'Example*', vendor: 'Example', autoRemove: true }, { name: 'Other' }] };
const v = (name: string, vendor: string | null = 'Example') => ({ type: 'unauthorized', software: { name, version: '1', vendor } });

describe('evaluateRuleArming (#8959)', () => {
  it('a flagged blocklist rule is armed with automatic uninstall off', () => {
    expect(evaluateRuleArming(blocklist, { name: 'A', autoRemove: true })).toEqual({ armed: true });
    expect(evaluateRuleArming(blocklist, { name: 'A' })).toEqual({ armed: false, reason: 'auto_uninstall_off' });
  });
  it('enforcement, audit mode, inactivity and protected titles disarm', () => {
    expect(evaluateRuleArming({ ...blocklist, enforceMode: false }, { name: 'A', autoRemove: true })).toMatchObject({ reason: 'enforce_mode_off' });
    expect(evaluateRuleArming({ ...blocklist, mode: 'audit' }, { name: 'A', autoRemove: true })).toMatchObject({ reason: 'audit_mode' });
    expect(evaluateRuleArming({ ...blocklist, isActive: false }, { name: 'A', autoRemove: true })).toMatchObject({ reason: 'policy_inactive' });
    expect(evaluateRuleArming({ ...blocklist, remediationOptions: { autoUninstall: true } }, { name: 'Breeze Agent' })).toMatchObject({ reason: 'protected_title' });
  });
  it('autoRemove outside a blocklist arms nothing', () => {
    expect(evaluateRuleArming({ ...blocklist, mode: 'allowlist' }, { name: 'A', autoRemove: true }).armed).toBe(false);
  });
});

describe('matchArmedUninstallViolations (#8959)', () => {
  it('returns only violations an armed live rule matches, by name and vendor', () => {
    const out = matchArmedUninstallViolations(blocklist, rules, [v('Example Tool'), v('Example Tool', 'Someone Else'), v('Other'), { type: 'missing' }]);
    expect(out).toEqual([v('Example Tool')]);
  });
  it('every unauthorized violation when the policy is armed, except protected titles', () => {
    const armed = { ...blocklist, remediationOptions: { autoUninstall: true } };
    const out = matchArmedUninstallViolations(armed, { software: [{ name: '*' }] }, [v('Other'), v('Breeze Agent'), v(' breeze helper ')]);
    expect(out).toEqual([v('Other')]);
  });
  it('a wildcard autoRemove rule never returns a protected title', () => {
    expect(matchArmedUninstallViolations(blocklist, { software: [{ name: 'Breeze*', autoRemove: true }] }, [v('Breeze Agent', null)])).toEqual([]);
  });
  it('hasArmedRemovalRule', () => {
    expect(hasArmedRemovalRule(blocklist, rules)).toBe(true);
    expect(hasArmedRemovalRule({ ...blocklist, enforceMode: false }, rules)).toBe(false);
    expect(hasArmedRemovalRule(blocklist, { software: [{ name: 'Breeze Agent', autoRemove: true }] })).toBe(false);
  });
});
