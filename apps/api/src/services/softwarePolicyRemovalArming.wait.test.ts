/**
 * Which writes make a policy remove a title sooner, now that each title waits
 * from the start of its own denial (#15435).
 */
import { describe, expect, it } from 'vitest';
import { willBeArmedForRemoval, type SoftwarePolicyRemovalState } from './softwarePolicyRemovalArming';
import { evaluateSoftwarePolicyAgainstInventory, isArmedDenial } from './softwarePolicyService';
import { removalDueAt } from './softwareRemovalWait';

const NOW = new Date('2027-03-10T12:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

type Rule = Record<string, unknown> & { name: string };
const OLD: Rule = { name: 'Example*', since: hoursAgo(400) };
const NEW: Rule = { name: 'Example Toolbar', since: hoursAgo(1) };
const ON = (gracePeriod: number) => ({ autoUninstall: true, gracePeriod });

const blocklist = (software: Rule[], remediationOptions: unknown = ON(24)): SoftwarePolicyRemovalState =>
  ({ mode: 'blocklist', enforceMode: true, isActive: true, remediationOptions, rules: { software } });
const allowlist = (denied: Rule[], over: { software?: Rule[]; allowUnknown?: boolean; remediationOptions?: unknown } = {}): SoftwarePolicyRemovalState => {
  const { software = [{ name: 'Example Notes' }], allowUnknown = true, remediationOptions = ON(24) } = over;
  return { mode: 'allowlist', enforceMode: true, isActive: true, remediationOptions, rules: { software, denied, allowUnknown } };
};
const asks = (before: SoftwarePolicyRemovalState, after: SoftwarePolicyRemovalState) => willBeArmedForRemoval(before, after, NOW);

describe('a shorter waiting time', () => {
  it('asks, and the same or a longer one does not', () => {
    for (const list of [blocklist, (rules: Rule[], options: unknown) => allowlist(rules, { remediationOptions: options })]) {
      expect(asks(list([NEW], ON(24)), list([NEW], ON(23)))).toBe(true);
      expect(asks(list([NEW], ON(24)), list([NEW], ON(0)))).toBe(true);
      // Options without a waiting time mean the time that is not set.
      expect(asks(list([NEW], ON(24)), list([NEW], { autoUninstall: true }))).toBe(true);
      expect(asks(list([NEW], ON(24)), list([NEW], ON(24)))).toBe(false);
      expect(asks(list([NEW], ON(24)), list([NEW], ON(48)))).toBe(false);
    }
  });
});

describe('a denial that still waits, taken away or no longer armed', () => {
  it('asks where an older rule removes its titles sooner', () => {
    expect(asks(blocklist([OLD, NEW]), blocklist([OLD]))).toBe(true);
    expect(asks(allowlist([OLD, NEW]), allowlist([OLD]))).toBe(true);
    const flagged = [{ ...OLD, autoRemove: true }, { ...NEW, autoRemove: true }];
    expect(asks(blocklist(flagged, { gracePeriod: 24 }), blocklist([flagged[0]!, NEW], { gracePeriod: 24 }))).toBe(true);
  });
  it('asks on a strict allowlist that removes the title because nothing names it', () => {
    expect(asks(allowlist([NEW], { allowUnknown: false }), allowlist([], { allowUnknown: false }))).toBe(true);
    // Allowed from now on, it stays.
    expect(asks(allowlist([NEW], { allowUnknown: false }), allowlist([], { allowUnknown: false, software: [{ name: 'Example*' }] }))).toBe(false);
  });
  it('asks nothing where no other rule removes them', () => {
    expect(asks(blocklist([{ name: 'Other', since: hoursAgo(400) }, NEW]), blocklist([{ name: 'Other', since: hoursAgo(400) }]))).toBe(false);
    expect(asks(allowlist([NEW]), allowlist([]))).toBe(false);
  });
  it('asks nothing once its wait is over, or where the other rule waits as long', () => {
    expect(asks(blocklist([OLD, { ...NEW, since: hoursAgo(24) }]), blocklist([OLD]))).toBe(false);
    expect(asks(blocklist([{ ...OLD, since: hoursAgo(1) }, NEW]), blocklist([{ ...OLD, since: hoursAgo(1) }]))).toBe(false);
    expect(asks(blocklist([OLD, NEW], ON(0)), blocklist([OLD], ON(0)))).toBe(false);
  });
  it('a waiting time made longer in the same save counts', () => {
    expect(asks(blocklist([OLD, NEW]), blocklist([OLD], ON(400 + 23)))).toBe(false);
    expect(asks(blocklist([OLD, NEW]), blocklist([OLD], ON(400 + 22)))).toBe(true);
  });
  it('a damaged start counts as a wait that is not over', () => {
    expect(asks(blocklist([OLD, { ...NEW, since: 'soon' }]), blocklist([OLD]))).toBe(true);
  });
});

it('never misses a save that lets a title come due sooner', () => {
  const inventory = ['Example Toolbar', 'Example Notes', 'Example Toolbar Pro', 'Other'].flatMap((name) =>
    ['1.0', '3.0'].map((version) => ({ name, version, vendor: name === 'Other' ? null : 'Example', catalogId: null })));
  const due = (state: SoftwarePolicyRemovalState) => {
    const policy = { ...state, id: 'policy' } as never;
    const armed = isArmedDenial(policy);
    const { violations } = evaluateSoftwarePolicyAgainstInventory(policy, inventory, { isArmed: armed });
    const grace = (state.remediationOptions as { gracePeriod: number }).gracePeriod;
    const strict = state.mode === 'allowlist' && !(state.rules as { allowUnknown?: boolean }).allowUnknown;
    return new Map(violations.filter((violation) => violation.type === 'unauthorized')
      .filter((violation) => (violation.rule ? true : strict))
      // Found long ago, so that only the denial's own start can hold it back.
      .map((violation) => [`${violation.software!.name} ${violation.software!.version}`,
        removalDueAt({ ...violation, detectedAt: hoursAgo(5000) }, { gracePeriodHours: grace, inForceSince: null }, NOW).getTime()] as const));
  };
  const pool: Rule[] = [
    OLD, NEW, { name: 'Example Toolbar', maxVersion: '2', since: hoursAgo(2) }, { name: 'Example Toolbar*', vendor: 'Example', since: hoursAgo(30) },
    { name: 'Other', since: hoursAgo(3) }, { name: 'Example Notes' },
  ];
  const picks = Array.from({ length: 2 ** pool.length }, (_, bits) => pool.filter((_rule, index) => bits & (1 << index)));
  let sooner = 0;
  for (const make of [
    (rules: Rule[], grace: number) => blocklist(rules, ON(grace)),
    (rules: Rule[], grace: number) => allowlist(rules, { remediationOptions: ON(grace) }),
    (rules: Rule[], grace: number) => allowlist(rules, { allowUnknown: false, remediationOptions: ON(grace) }),
  ]) {
    const states = [24, 72].flatMap((grace) => picks.map((rules) => { const state = make(rules, grace); return { state, due: due(state) }; }));
    for (const before of states) for (const after of states) {
      const earlier = [...after.due].some(([title, at]) => {
        const was = before.due.get(title) ?? Infinity;
        return was > NOW.getTime() && at < was;
      });
      if (!earlier) continue;
      sooner += 1;
      if (!asks(before.state, after.state)) {
        expect.fail(`not asked: ${JSON.stringify(before.state)} -> ${JSON.stringify(after.state)}`);
      }
    }
  }
  expect(sooner).toBeGreaterThan(1000);
});
