/**
 * A policy without `approved` and `denied` is judged exactly as it was before
 * the lists were counted. RECORDED holds what the functions answered for these
 * states before that change, and is not generated from the code under test.
 *
 * One line per stored state: does it uninstall by itself, the rules it arms,
 * and then one mark per state that a save could leave behind (in the order of
 * STATES): the right it needs, whether it disarms, whether it is refused as an
 * allowlist without software, and the queued titles whose uninstalls it cancels.
 */
import { describe, expect, it } from 'vitest';
import {
  disarmsRemoval, emptyAllowlistRefusal, policyUninstallsByItself, protectedAutoRemoveRefusal, rulesArmedForRemoval,
  willBeArmedForRemoval, type SoftwarePolicyRemovalState,
} from './softwarePolicyRemovalArming';
import { disarmedUninstallNames } from './softwarePolicyUninstallCancel';
import { RECORDED } from './softwarePolicyRemovalArming.unchanged.fixtures';

const A = { name: 'Alpha', vendor: 'Example' };
const RULES: Record<string, unknown> = {
  none: { software: [] },
  A: { software: [A] },
  flagged: { software: [{ ...A, autoRemove: true }] },
  narrow: { software: [{ ...A, maxVersion: '2.0' }] },
  both: { software: [A, { name: 'Beta', autoRemove: true }] },
  wild: { software: [{ name: 'Al*' }], allowUnknown: false },
  open: { software: [A], allowUnknown: true },
};
const SWITCHES: Record<string, Pick<SoftwarePolicyRemovalState, 'enforceMode' | 'isActive' | 'remediationOptions'>> = {
  on: { enforceMode: true, isActive: true, remediationOptions: { autoUninstall: true, gracePeriod: 72 } },
  soon: { enforceMode: true, isActive: true, remediationOptions: { autoUninstall: true } },
  flags: { enforceMode: true, isActive: true, remediationOptions: null },
  report: { enforceMode: false, isActive: true, remediationOptions: { autoUninstall: true, gracePeriod: 72 } },
  off: { enforceMode: true, isActive: false, remediationOptions: { autoUninstall: true, gracePeriod: 72 } },
};
const STATES = ['blocklist', 'allowlist', 'audit'].flatMap((mode) =>
  Object.entries(SWITCHES).flatMap(([switches, values]) =>
    // An audit policy never removes: two rule sets say it for all.
    Object.entries(RULES).filter(([name]) => mode !== 'audit' || name === 'flagged' || name === 'none')
      .map(([name, rules]) => ({ label: `${mode} ${switches} ${name}`, state: { mode, ...values, rules } }))));
const QUEUED = [{ name: 'Alpha', version: '1.0' }, { name: 'Alpine', version: '3.0' }, { name: 'beta', version: null }];

/** The answers for one stored state, `null` for a new policy. */
function line(before: SoftwarePolicyRemovalState | null): string {
  const each = (mark: (after: SoftwarePolicyRemovalState) => string | number) => STATES.map(({ state }) => mark(state)).join('');
  return [
    each((after) => (willBeArmedForRemoval(before, after) ? 'R' : '.')),
    each((after) => (emptyAllowlistRefusal(before, after) ? 'E' : '.')),
    ...(before ? [
      each((after) => (disarmsRemoval(before, after) ? 'D' : '.')),
      each((after) => disarmedUninstallNames(before, after, QUEUED).reduce((bits, name) => bits + 2 ** QUEUED.findIndex((t) => t.name === name), 0)),
      policyUninstallsByItself(before) ? 'uninstalls' : '-',
      rulesArmedForRemoval(before).map((rule) => rule.name).join('+') || '-',
      protectedAutoRemoveRefusal(before.rules) ? 'protected' : '-',
    ] : []),
  ].join(' ');
}

const table = () => [`new: ${line(null)}`, ...STATES.map(({ label, state }) => `${label}: ${line(state)}`)];

describe('a policy without approved and denied', () => {
  it('is judged as it was before the lists were counted', () => {
    expect(table()).toEqual(RECORDED);
  });
  it('the recorded table has every kind of answer', () => {
    for (const mark of [/R/, /D/, /E/, / [1-7]/, /uninstalls/]) expect(RECORDED.join('\n')).toMatch(mark);
  });
});
