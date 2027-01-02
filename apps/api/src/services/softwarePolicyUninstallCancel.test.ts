import { describe, expect, it } from 'vitest';
import { disarmedUninstallNames } from './softwarePolicyUninstallCancel';

const armed = (software: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => ({
  mode: 'blocklist',
  enforceMode: true,
  isActive: true,
  remediationOptions: null,
  rules: { software },
  ...over,
});
const queued = (name: string, version: string | null = '1.0') => ({ name, version });

describe('disarmedUninstallNames (#14736)', () => {
  it('a title whose rule loses autoRemove is disarmed', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'Example Toolbar', autoRemove: true }]),
      armed([{ name: 'Example Toolbar' }]),
      [queued('Example Toolbar')],
    )).toEqual(['Example Toolbar']);
  });

  it('a rule left armed disarms nothing, whatever else changed', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'Example Toolbar', autoRemove: true }], { remediationOptions: { autoUninstall: true } }),
      armed([{ name: 'Example Toolbar', autoRemove: true }]),
      [queued('Example Toolbar')],
    )).toEqual([]);
  });

  it('every armed title is disarmed when the list stops being armed', () => {
    const before = armed([{ name: 'A', autoRemove: true }, { name: 'B' }], { remediationOptions: { autoUninstall: true } });
    for (const after of [
      { ...before, isActive: false },
      { ...before, enforceMode: false },
      { ...before, mode: 'allowlist' },
    ]) {
      expect(disarmedUninstallNames(before, after, [queued('A'), queued('B')])).toEqual(['A', 'B']);
    }
  });

  it('the list-wide option turned off disarms the titles only it armed', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'A', autoRemove: true }, { name: 'B' }], { remediationOptions: { autoUninstall: true } }),
      armed([{ name: 'A', autoRemove: true }, { name: 'B' }], { remediationOptions: { autoUninstall: false } }),
      [queued('A'), queued('B')],
    )).toEqual(['B']);
  });

  it('a wildcard rule disarmed disarms the queued names it matched', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'Example*', autoRemove: true }]),
      armed([{ name: 'Example*' }]),
      [queued('Example Toolbar'), queued('Unrelated')],
    )).toEqual(['Example Toolbar']);
  });

  it('a flagged rule renamed disarms the old name and keeps the new one', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'Old Name', autoRemove: true }]),
      armed([{ name: 'New Name', autoRemove: true }]),
      [queued('Old Name'), queued('New Name')],
    )).toEqual(['Old Name']);
  });

  it('a queued name no armed rule matched before is left alone', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'A', autoRemove: true }]),
      armed([{ name: 'A' }]),
      [queued('Old title')],
    )).toEqual([]);
  });

  it('matches on name and version, not vendor: the payload carries none', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'A', vendor: 'Example', autoRemove: true }]),
      armed([{ name: 'A', vendor: 'Example' }]),
      [queued('a')],
    )).toEqual(['a']);
    // A rule that still arms the name under another vendor keeps it queued.
    expect(disarmedUninstallNames(
      armed([{ name: 'A', vendor: 'Example', autoRemove: true }, { name: 'A', vendor: 'Other', autoRemove: true }]),
      armed([{ name: 'A', vendor: 'Example' }, { name: 'A', vendor: 'Other', autoRemove: true }]),
      [queued('A')],
    )).toEqual([]);
  });

  it('a name still armed for one of its queued versions is not cancelled (the cancel is by name)', () => {
    expect(disarmedUninstallNames(
      armed([{ name: 'A', autoRemove: true }]),
      armed([{ name: 'A', maxVersion: '1.5', autoRemove: true }]),
      [queued('A', '1.0'), queued('A', '2.0')],
    )).toEqual([]);
    expect(disarmedUninstallNames(
      armed([{ name: 'A', autoRemove: true }]),
      armed([{ name: 'A', maxVersion: '1.5', autoRemove: true }]),
      [queued('A', '2.0')],
    )).toEqual(['A']);
  });
});

describe('disarmedUninstallNames and the denied titles of an allowlist', () => {
  const list = (denied: Array<Record<string, unknown>>, over: { software?: Array<Record<string, unknown>>; allowUnknown?: boolean } & Record<string, unknown> = {}) => {
    const { software = [{ name: 'Example Notes' }], allowUnknown = true, ...state } = over;
    return armed([], { mode: 'allowlist', remediationOptions: { autoUninstall: true }, rules: { software, denied, allowUnknown }, ...state });
  };
  const denial = { name: 'Example Toolbar' };

  it('a title that leaves denied is disarmed', () => {
    expect(disarmedUninstallNames(list([denial]), list([]), [queued('Example Toolbar'), queued('Other')])).toEqual(['Example Toolbar']);
  });

  it('one that a strict list still removes, because nothing allows it, is not', () => {
    const strict = { allowUnknown: false };
    expect(disarmedUninstallNames(list([denial], strict), list([], strict), [queued('Example Toolbar')])).toEqual([]);
    // Something allows it now.
    const allowed = { ...strict, software: [{ name: 'Example Toolbar', vendor: 'Example', permittedOnly: true }] };
    expect(disarmedUninstallNames(list([denial], strict), list([], allowed), [queued('Example Toolbar')])).toEqual(['Example Toolbar']);
  });

  it('a strict list that no longer removes by itself disarms it', () => {
    const strict = { allowUnknown: false };
    for (const over of [{ enforceMode: false }, { isActive: false }, { remediationOptions: null }]) {
      expect(disarmedUninstallNames(list([denial], strict), list([denial], { ...strict, ...over }), [queued('Example Toolbar')]))
        .toEqual(['Example Toolbar']);
    }
  });

  it('a title that another denial still covers is not', () => {
    expect(disarmedUninstallNames(list([denial, { name: 'Example*' }]), list([{ name: 'Example*' }]), [queued('Example Toolbar')])).toEqual([]);
  });

  it('reads a name with blanks around it as the workers do', () => {
    const padded = { name: ' Example Toolbar ' };
    expect(disarmedUninstallNames(list([denial, { name: 'Example Game' }]), list([padded]), [queued('Example Toolbar'), queued('Example Game')]))
      .toEqual(['Example Game']);
    expect(disarmedUninstallNames(list([denial], { allowUnknown: false }), list([], { allowUnknown: false, software: [padded] }), [queued('Example Toolbar')]))
      .toEqual(['Example Toolbar']);
  });

  it('a list that becomes a strict allowlist disarms the titles of the blocklist it was', () => {
    const before = armed([{ name: 'Example Toolbar', autoRemove: true }]);
    expect(disarmedUninstallNames(before, list([], { allowUnknown: false }), [queued('Example Toolbar')])).toEqual(['Example Toolbar']);
  });
});
