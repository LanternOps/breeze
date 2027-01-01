import { describe, expect, it } from 'vitest';
import type { SoftwarePolicyViolation } from '../db/schema';
import {
  evaluateRuleArming, evaluateSoftwareInventoryDetailed, hasArmedRemovalRule, isArmedDenial, matchArmedUninstallViolations,
  normalizeSoftwarePolicyRules, type SoftwareInventoryRow,
} from './softwarePolicyService';

const blocklist = { mode: 'blocklist', enforceMode: true, remediationOptions: null, isActive: true };
const allowlist = { ...blocklist, mode: 'allowlist' };
const whole = { remediationOptions: { autoUninstall: true } };
const rules = { software: [{ name: 'Example*', vendor: 'Example', autoRemove: true }, { name: 'Other' }] };
const row = (name: string, over: Partial<SoftwareInventoryRow> = {}): SoftwareInventoryRow => ({ name, version: '1', vendor: 'Example', catalogId: null, ...over });
type Policy = { mode: string; enforceMode: boolean; remediationOptions: unknown; isActive: boolean };
/** The findings a compliance pass stores, as they come back from the database. */
const pass = (policy: Policy, lists: unknown, inventory: SoftwareInventoryRow[]): SoftwarePolicyViolation[] =>
  JSON.parse(JSON.stringify(evaluateSoftwareInventoryDetailed(
    policy.mode as 'blocklist', normalizeSoftwarePolicyRules(lists), inventory, { isArmed: isArmedDenial(policy) },
  ).violations));
const removed = (policy: Policy, lists: unknown, findings: SoftwarePolicyViolation[]) =>
  matchArmedUninstallViolations(policy, normalizeSoftwarePolicyRules(lists), findings).map((v) => v.software?.name);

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
  it('autoRemove arms only a rule of the list that denies', () => {
    const flagged = { name: 'A', autoRemove: true };
    expect(evaluateRuleArming(allowlist, flagged).armed).toBe(false);
    expect(evaluateRuleArming(allowlist, flagged, 'denied')).toEqual({ armed: true });
    expect(evaluateRuleArming(blocklist, flagged, 'denied').armed).toBe(false);
    expect(evaluateRuleArming(blocklist, flagged, 'approved').armed).toBe(false);
  });
});

describe('matchArmedUninstallViolations (#8959)', () => {
  it('returns only findings of an armed live rule, by name and vendor', () => {
    const findings = pass(blocklist, rules, [row('Example Tool'), row('Example Tool', { vendor: 'Someone Else' }), row('Other')]);
    expect(findings).toHaveLength(2);
    expect(removed(blocklist, rules, findings)).toEqual(['Example Tool']);
    expect(removed(blocklist, rules, [{ type: 'missing' } as never])).toEqual([]);
  });
  it('every finding when the policy is armed, except protected titles', () => {
    const lists = { software: [{ name: '*' }] };
    const armed = { ...blocklist, ...whole };
    expect(removed(armed, lists, pass(armed, lists, [row('Other'), row('Breeze Agent'), row(' breeze helper ')]))).toEqual(['Other']);
  });
  it('a wildcard autoRemove rule never returns a protected title', () => {
    const lists = { software: [{ name: 'Breeze*', autoRemove: true }] };
    expect(removed(blocklist, lists, pass(blocklist, lists, [row('Breeze Agent')]))).toEqual([]);
  });
  it('hasArmedRemovalRule', () => {
    expect(hasArmedRemovalRule(blocklist, rules)).toBe(true);
    expect(hasArmedRemovalRule({ ...blocklist, enforceMode: false }, rules)).toBe(false);
    expect(hasArmedRemovalRule(blocklist, { software: [{ name: 'Breeze Agent', autoRemove: true }] })).toBe(false);
  });
  it('hasArmedRemovalRule reads the denials of an allowlist, and nothing else on one', () => {
    const flagged = [{ name: 'A', autoRemove: true }];
    expect(hasArmedRemovalRule(allowlist, { software: [], denied: flagged })).toBe(true);
    expect(hasArmedRemovalRule(allowlist, { software: flagged })).toBe(false);
    expect(hasArmedRemovalRule(blocklist, { software: [], denied: flagged })).toBe(false);
  });
});

describe('only the rule that made the finding removes', () => {
  // Each case on both lists: a denial works the same on a blocklist and on an allowlist.
  describe.each([
    ['blocklist', blocklist, (denials: unknown[]) => ({ software: denials })],
    ['allowlist', allowlist, (denials: unknown[]) => ({ software: [], denied: denials, allowUnknown: true })],
  ] as const)('%s', (_mode, policy, lists) => {
    const CATALOG = '88888888-8888-4888-8888-888888888888';
    const rule = { name: 'Example Tool', vendor: 'Example', maxVersion: '1.9', catalogId: CATALOG, autoRemove: true };
    const tool = row('Example Tool', { catalogId: CATALOG });
    const found = () => pass(policy, lists([rule]), [tool]);

    it('the same rule is still there, also with another reason or start', () => {
      expect(removed(policy, lists([rule]), found())).toEqual(['Example Tool']);
      expect(removed(policy, lists([{ name: 'First' }, { ...rule, reason: 'new', since: '2027-01-01T00:00:00.000Z' }]), found())).toEqual(['Example Tool']);
    });

    it.each([
      ['gone', []],
      ['no longer armed', [{ ...rule, autoRemove: false }]],
      ['for another vendor', [{ ...rule, vendor: 'Someone Else' }]],
      ['for any vendor', [{ ...rule, vendor: undefined }]],
      ['for other versions', [{ ...rule, maxVersion: '1.5' }]],
      ['for another catalog item', [{ ...rule, catalogId: undefined }]],
      ['a literal name now', [{ ...rule, literalName: true }]],
      ['replaced by a wider armed rule', [{ name: 'Example*', autoRemove: true }]],
    ])('the rule is %s: not removed', (_label, now) => {
      expect(removed(policy, lists(now), found())).toEqual([]);
      // The next pass judges the title again.
      const next = pass(policy, lists(now), [tool]);
      expect(removed(policy, lists(now), next)).toEqual(now.some((r) => (r as { autoRemove?: boolean; vendor?: string }).autoRemove === true && (r as { vendor?: string }).vendor !== 'Someone Else') ? ['Example Tool'] : []);
    });

    it('an armed rule beside an unarmed one: the armed one makes the finding, and it alone removes', () => {
      const both = lists([{ name: 'Example*' }, rule]);
      const findings = pass(policy, both, [tool, row('Example Other')]);
      expect(findings).toHaveLength(2);
      expect(removed(policy, both, findings)).toEqual(['Example Tool']);
      expect(removed(policy, lists([{ name: 'Example*' }]), findings)).toEqual([]);
    });

    it('two rules with the same identity, one armed: armed', () => {
      expect(removed(policy, lists([{ ...rule, autoRemove: false }, rule]), found())).toEqual(['Example Tool']);
    });

    it('a version limit, a vendor and a catalog item are matched against what is installed', () => {
      const finding = found()[0]!;
      const but = (software: Partial<SoftwareInventoryRow>) => ({ ...finding, software: { ...finding.software!, ...software } });
      expect(removed(policy, lists([rule]), [but({ version: '2.0' })])).toEqual([]);
      expect(removed(policy, lists([rule]), [but({ version: null })])).toEqual([]);
      expect(removed(policy, lists([rule]), [but({ vendor: null })])).toEqual([]);
      expect(removed(policy, lists([rule]), [but({ catalogId: '99999999-9999-4999-8999-999999999999' })])).toEqual([]);
    });

    it('no vendor: a rule without one removes the title of every vendor', () => {
      const any = lists([{ name: 'Example Tool', autoRemove: true }]);
      expect(removed(policy, any, pass(policy, any, [tool, row('Example Tool', { vendor: null, version: '3' })]))).toEqual(['Example Tool', 'Example Tool']);
    });

    it('the whole policy arms every denial, and the finding still needs its rule', () => {
      const armed = { ...policy, ...whole };
      const unflagged = { name: 'Example Tool' };
      const findings = pass(armed, lists([unflagged]), [tool]);
      expect(removed(armed, lists([unflagged]), findings)).toEqual(['Example Tool']);
      expect(removed(armed, lists([{ name: 'Example*' }]), findings)).toEqual([]);
      expect(removed({ ...armed, enforceMode: false }, lists([unflagged]), findings)).toEqual([]);
      expect(removed({ ...armed, isActive: false }, lists([unflagged]), findings)).toEqual([]);
    });

    it('a finding from before this wave removes nothing until the next pass', () => {
      const armed = { ...policy, ...whole };
      const lost = { type: 'unauthorized', severity: 'critical', detectedAt: '2026-01-01T00:00:00.000Z', software: { name: 'Example Tool', version: '1', vendor: 'Example' } } as SoftwarePolicyViolation;
      for (const old of [lost, { ...lost, rule: { name: 'Example Tool', maxVersion: '1.9' } }]) {
        expect(removed(policy, lists([rule]), [old])).toEqual([]);
        expect(removed(armed, lists([rule]), [old])).toEqual([]);
      }
      expect(removed(armed, lists([rule]), found())).toEqual(['Example Tool']);
    });
  });

  it('an unnamed title of a strict allowlist needs the whole policy', () => {
    const lists = { software: [{ name: 'Allowed' }], denied: [{ name: 'Denied', autoRemove: true }] };
    const inventory = [row('Allowed'), row('Denied'), row('Unnamed')];
    expect(removed(allowlist, lists, pass(allowlist, lists, inventory))).toEqual(['Denied']);
    const armed = { ...allowlist, ...whole };
    expect(removed(armed, lists, pass(armed, lists, inventory))).toEqual(['Denied', 'Unnamed']);
  });

  it('an unnamed title is judged by the lists of now: allowed, denied or open since then, it is not removed', () => {
    const armed = { ...allowlist, ...whole };
    const findings = pass(armed, { software: [{ name: 'Allowed' }] }, [row('Unnamed')]);
    expect(removed(armed, { software: [{ name: 'Allowed' }] }, findings)).toEqual(['Unnamed']);
    for (const now of [
      { software: [{ name: 'Unnamed', permittedOnly: true }] },
      { software: [{ name: 'Allowed' }], allowUnknown: true },
      { software: [{ name: 'Allowed' }], denied: [{ name: 'Unnamed', autoRemove: true }] },
    ]) expect(removed(armed, now, findings)).toEqual([]);
    // Allowed for another vendor only.
    expect(removed(armed, { software: [{ name: 'Unnamed', vendor: 'Someone Else' }] }, findings)).toEqual(['Unnamed']);
  });

  it('a finding made under another mode is no order: a rule that allows never removes', () => {
    const same = { software: [{ name: 'Example Tool', autoRemove: true }] };
    const armed = { ...blocklist, ...whole };
    const blocked = pass(armed, same, [row('Example Tool')]);
    expect(removed({ ...armed, mode: 'allowlist' }, same, blocked)).toEqual([]);
    const audited = pass({ ...armed, mode: 'audit' }, same, [row('Example Tool')]);
    expect(audited).toHaveLength(1);
    expect(removed(armed, same, audited)).toEqual([]);
    const unnamed = pass({ ...armed, mode: 'allowlist' }, { software: [] }, [row('Example Tool')]);
    expect(unnamed).toHaveLength(1);
    expect(removed(armed, same, unnamed)).toEqual([]);
  });

  it('a stored rule that is damaged removes nothing', () => {
    const lists = { software: [{ name: 'Example Tool', autoRemove: true }] };
    const [finding] = pass(blocklist, lists, [row('Example Tool')]);
    for (const list of ['approved', 'denied', 'other', 5, null]) {
      expect(removed(blocklist, lists, [{ ...finding!, rule: { ...finding!.rule!, list: list as never } }])).toEqual([]);
    }
  });
});
