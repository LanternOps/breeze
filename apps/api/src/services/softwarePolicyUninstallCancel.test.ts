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
