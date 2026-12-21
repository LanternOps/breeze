import { describe, expect, it } from 'vitest';
import { disarmsRemoval, protectedAutoRemoveRefusal, rulesArmedForRemoval, willBeArmedForRemoval } from './softwarePolicyRemovalArming';

const flagged = { software: [{ name: 'Example Toolbar', vendor: 'Example', autoRemove: true }] };
const stored = { mode: 'blocklist', enforceMode: true, isActive: true, rules: flagged };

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
