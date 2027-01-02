/**
 * What an allowlist with `denied` titles removes by itself, and which writes
 * make it remove more. A denied title is removed while the list is active and
 * enforced and either automatic uninstall is on or its rule has `autoRemove`,
 * also on a list that allows unknown software.
 */
import { describe, expect, it } from 'vitest';
import {
  disarmsRemoval, emptyAllowlistRefusal, policyUninstallsByItself, protectedAutoRemoveRefusal, rulesArmedForRemoval,
  willBeArmedForRemoval, type SoftwarePolicyRemovalState,
} from './softwarePolicyRemovalArming';
import { matchesSoftwareRule } from './softwarePolicyService';

type Rule = Record<string, unknown> & { name: string };
const TOOLBAR: Rule = { name: 'Example Toolbar' };
const FLAGGED: Rule = { ...TOOLBAR, autoRemove: true };
const NOTES: Rule = { name: 'Example Notes' };
const ON = { autoUninstall: true, gracePeriod: 72 };

const allowlist = (denied: Rule[] | undefined, over: {
  software?: Rule[]; allowUnknown?: boolean; enforceMode?: boolean; isActive?: boolean; remediationOptions?: unknown; mode?: string;
} = {}): SoftwarePolicyRemovalState => {
  const { software = [NOTES], allowUnknown = true, ...state } = over;
  return {
    mode: 'allowlist', enforceMode: true, isActive: true, remediationOptions: ON, ...state,
    rules: { software, ...(denied ? { denied } : {}), allowUnknown },
  };
};
const armed = (state: SoftwarePolicyRemovalState) => rulesArmedForRemoval(state).map((rule) => rule.name);

describe('what an allowlist with denials removes by itself', () => {
  const cases = [true, false].flatMap((allowUnknown) => [true, false].flatMap((enforceMode) =>
    [true, false].flatMap((autoUninstall) => [true, false].flatMap((autoRemove) =>
      [true, false].map((isActive) => ({ allowUnknown, enforceMode, autoUninstall, autoRemove, isActive }))))));

  it.each(cases)('$allowUnknown/$enforceMode/$autoUninstall/$autoRemove/$isActive (allowUnknown/enforceMode/autoUninstall/autoRemove/isActive)', (c) => {
    const state = allowlist([c.autoRemove ? FLAGGED : TOOLBAR], { ...c, remediationOptions: { autoUninstall: c.autoUninstall } });
    const removesDenied = c.isActive && c.enforceMode && (c.autoUninstall || c.autoRemove);
    expect(armed(state)).toEqual(removesDenied ? ['Example Toolbar'] : []);
    // A strict list with automatic uninstall removes its denials too, so this is all of it.
    expect(policyUninstallsByItself(state)).toBe(removesDenied);
  });

  it('an open allowlist with automatic uninstall removes its denials', () => {
    expect(policyUninstallsByItself(allowlist([TOOLBAR]))).toBe(true);
  });
  it('the same list without denials removes nothing', () => {
    expect(policyUninstallsByItself(allowlist(undefined))).toBe(false);
    expect(policyUninstallsByItself(allowlist([]))).toBe(false);
  });
  it('only the flagged denial is armed where automatic uninstall is off', () => {
    expect(armed(allowlist([FLAGGED, { name: 'Example Game' }], { remediationOptions: null }))).toEqual(['Example Toolbar']);
  });
  it('approved titles, a denied list under another mode and a flag on an allow rule arm nothing', () => {
    const blocklist = { ...allowlist(undefined), mode: 'blocklist' };
    expect(armed({ ...blocklist, rules: { software: [], approved: [FLAGGED], denied: [FLAGGED] } })).toEqual([]);
    expect(armed({ ...blocklist, mode: 'audit', rules: { software: [], denied: [FLAGGED] } })).toEqual([]);
    expect(policyUninstallsByItself(allowlist(undefined, { software: [FLAGGED], remediationOptions: null }))).toBe(false);
  });
});

describe('a write that makes an allowlist with denials remove more than before', () => {
  const needs = (before: SoftwarePolicyRemovalState | null, after: SoftwarePolicyRemovalState) => willBeArmedForRemoval(before, after);

  it('the first denial on an open, armed allowlist needs both', () => {
    expect(needs(allowlist(undefined), allowlist([TOOLBAR]))).toBe(true);
  });
  it('a second denial needs both again', () => {
    expect(needs(allowlist([TOOLBAR]), allowlist([TOOLBAR, { name: 'Example Game' }]))).toBe(true);
  });
  it('turning allowUnknown off later needs both again', () => {
    expect(needs(allowlist([TOOLBAR]), allowlist([TOOLBAR], { allowUnknown: false }))).toBe(true);
  });
  it('turning automatic uninstall on beside an armed denial needs both on a strict list, and on an open one for the other denials', () => {
    const flags = { remediationOptions: null };
    expect(needs(allowlist([FLAGGED], { ...flags, allowUnknown: false }), allowlist([FLAGGED], { allowUnknown: false }))).toBe(true);
    expect(needs(allowlist([FLAGGED, { name: 'Example Game' }], flags), allowlist([FLAGGED, { name: 'Example Game' }]))).toBe(true);
    expect(needs(allowlist([FLAGGED], { remediationOptions: { gracePeriod: 72 } }), allowlist([FLAGGED]))).toBe(false);
  });
  it.each<[string, Parameters<typeof allowlist>[1], Rule]>([
    ['enforcement, with automatic uninstall stored', { enforceMode: false }, TOOLBAR],
    ['enforcement, with a flagged denial', { enforceMode: false, remediationOptions: null }, FLAGGED],
    ['the list itself', { isActive: false }, TOOLBAR],
    ['automatic uninstall', { remediationOptions: null }, TOOLBAR],
  ])('turning on %s needs both', (_label, before, denial) => {
    const { enforceMode: _e, isActive: _a, ...after } = before!;
    const on = 'remediationOptions' in after && denial === TOOLBAR ? {} : after;
    expect(needs(allowlist([denial], before), allowlist([denial], on))).toBe(true);
    expect(needs(allowlist([denial], on), allowlist([denial], before))).toBe(false);
  });
  it('"keep removing" on a denial needs both, and taking it off neither', () => {
    const flags = { remediationOptions: null };
    expect(needs(allowlist([TOOLBAR], flags), allowlist([FLAGGED], flags))).toBe(true);
    expect(needs(allowlist([FLAGGED], flags), allowlist([TOOLBAR], flags))).toBe(false);
  });
  it('an allow rule taken away or narrowed on a strict one needs both', () => {
    const strict = { allowUnknown: false };
    const before = allowlist([TOOLBAR], strict);
    expect(needs(before, allowlist([TOOLBAR], { ...strict, software: [] }))).toBe(true);
    expect(needs(before, allowlist([TOOLBAR], { ...strict, software: [{ ...NOTES, maxVersion: '2' }] }))).toBe(true);
    // An open list keeps what it does not name.
    expect(needs(allowlist([TOOLBAR]), allowlist([TOOLBAR], { software: [] }))).toBe(false);
  });
  it('an allow rule taken away under an armed denial of the same title needs neither: the denial removed it already', () => {
    const permitted = { ...TOOLBAR, permittedOnly: true };
    const before = allowlist([TOOLBAR], { allowUnknown: false, software: [NOTES, permitted] });
    expect(needs(before, allowlist([TOOLBAR], { allowUnknown: false }))).toBe(false);
    // Also when the denial goes in the same save: nothing allows the title now.
    expect(needs(before, allowlist([], { allowUnknown: false }))).toBe(false);
    // A denial of some versions covers only those.
    const some = allowlist([{ ...TOOLBAR, maxVersion: '2' }], { allowUnknown: false, software: [NOTES, permitted] });
    expect(needs(some, allowlist([{ ...TOOLBAR, maxVersion: '2' }], { allowUnknown: false }))).toBe(true);
  });
  it('a denial that a stored armed denial already covers needs neither', () => {
    expect(needs(allowlist([{ name: 'Example*' }]), allowlist([{ name: 'Example*' }, TOOLBAR]))).toBe(false);
    expect(needs(allowlist([TOOLBAR]), allowlist([{ name: 'EXAMPLE TOOLBAR', vendor: 'Example' }]))).toBe(false);
    expect(needs(allowlist([TOOLBAR]), allowlist([{ name: 'Example*' }]))).toBe(true);
    // Stored, but not armed.
    expect(needs(allowlist([{ name: 'Example*' }], { remediationOptions: null }), allowlist([{ name: 'Example*' }, FLAGGED], { remediationOptions: null }))).toBe(true);
  });
  it('a denial whose name the matcher tells apart from the stored one needs both', () => {
    // The Kelvin sign becomes a k in lower case, and matches no k.
    expect(needs(allowlist([{ name: '\u212Aodi' }]), allowlist([{ name: 'kodi' }]))).toBe(true);
    expect(disarmsRemoval(allowlist([{ name: '\u212Aodi' }]), allowlist([{ name: 'kodi' }]))).toBe(true);
  });
  it('a denial on a strict list that removed the title already needs neither; one of an allowed title needs both', () => {
    const strict = { allowUnknown: false };
    expect(needs(allowlist(undefined, strict), allowlist([TOOLBAR], strict))).toBe(false);
    expect(needs(allowlist(undefined, strict), allowlist([{ name: 'Example*' }], strict))).toBe(true);
    expect(needs(allowlist(undefined, strict), allowlist([NOTES], { ...strict, software: [] }))).toBe(true);
    // Automatic uninstall off: the strict list only reported it.
    const flags = { ...strict, remediationOptions: null };
    expect(needs(allowlist(undefined, flags), allowlist([FLAGGED], flags))).toBe(true);
  });
  it('a shorter wait needs both', () => {
    expect(needs(allowlist([TOOLBAR]), allowlist([TOOLBAR], { remediationOptions: { ...ON, gracePeriod: 1 } }))).toBe(true);
    expect(needs(allowlist([TOOLBAR]), allowlist([TOOLBAR], { remediationOptions: { ...ON, gracePeriod: 96 } }))).toBe(false);
  });
  it('taking a denial away, or saving the list as it is, needs neither', () => {
    for (const allowUnknown of [true, false]) {
      const before = allowlist([TOOLBAR, { name: 'Example Game' }], { allowUnknown });
      expect(needs(before, allowlist([TOOLBAR], { allowUnknown }))).toBe(false);
      expect(needs(before, allowlist([], { allowUnknown }))).toBe(false);
      expect(needs(before, before)).toBe(false);
    }
  });
  it('a new list with a denial, and a change of mode of a list that removes, need both', () => {
    expect(needs(null, allowlist([TOOLBAR]))).toBe(true);
    expect(needs(null, allowlist([TOOLBAR], { enforceMode: false }))).toBe(false);
    const blocklist = { ...allowlist(undefined, { software: [TOOLBAR] }), mode: 'blocklist' };
    expect(needs(blocklist, allowlist([TOOLBAR]))).toBe(true);
    expect(needs(allowlist([TOOLBAR]), blocklist)).toBe(true);
  });

  // Every pair of generated lists, judged by the worker's own match on every
  // title: a title that is removed after the write and was not before always
  // asks. The other way round some writes ask although no title of these is new.
  it('never misses a title that the list did not remove before', () => {
    const titles = ['Alpha', 'Alpine', 'Al*', 'Beta'].flatMap((name) => ['V', null].flatMap((vendor) =>
      ['1.0', '3.0', null].flatMap((version) => ['c1', null].map((catalogId) => ({ name, vendor, version, catalogId })))));
    const matches = (rules: Rule[], title: (typeof titles)[number]) => rules.some((rule) => matchesSoftwareRule(title, rule));
    const ruleSets: Rule[][] = [
      [], [{ name: 'Alpha' }], [{ name: 'Al*' }], [{ name: 'Al*', literalName: true }], [{ name: 'Alpha', vendor: 'V' }],
      [{ name: 'Alpha', maxVersion: '2.0' }], [{ name: 'Alpha', minVersion: '2.0' }], [{ name: 'Alpha', catalogId: 'c1' }],
      [{ name: 'Beta' }, { name: '*pha' }],
    ];
    const lists = ruleSets.flatMap((software) => ruleSets.flatMap((denied) => [true, false].flatMap((allowUnknown) => [
      { software, denied, allowUnknown, listWide: true },
      { software, denied: denied.map((rule, i) => (i === 0 ? { ...rule, autoRemove: true } : rule)), allowUnknown, listWide: false },
    ])));
    const removed = lists.map((list) => titles.map((title) =>
      matches(list.denied.filter((rule) => list.listWide || rule.autoRemove === true), title)
      || (list.listWide && !list.allowUnknown && !matches(list.software, title))));
    const states = lists.map((list) => allowlist(list.denied, {
      software: list.software, allowUnknown: list.allowUnknown, remediationOptions: { autoUninstall: list.listWide },
    }));
    const missed: string[] = [];
    let asked = 0;
    let free = 0;
    states.forEach((before, i) => states.forEach((after, j) => {
      const needsBoth = needs(before, after);
      if (needsBoth) asked += 1; else free += 1;
      if (!needsBoth && removed[j]!.some((now, t) => now && !removed[i]![t])) missed.push(`${JSON.stringify(lists[i])} -> ${JSON.stringify(lists[j])}`);
    }));
    expect(missed.slice(0, 3)).toEqual([]);
    expect(Math.min(asked, free)).toBeGreaterThan(10_000);
  });
});

describe('a write that stops the removal of a denied title', () => {
  it('a denial taken away, changed, or no longer armed disarms', () => {
    const before = allowlist([TOOLBAR]);
    expect(disarmsRemoval(before, allowlist([]))).toBe(true);
    expect(disarmsRemoval(before, allowlist([{ ...TOOLBAR, vendor: 'Example' }]))).toBe(true);
    for (const over of [{ enforceMode: false }, { isActive: false }, { remediationOptions: null }]) {
      expect(disarmsRemoval(before, allowlist([TOOLBAR], over))).toBe(true);
    }
    expect(disarmsRemoval(before, { ...allowlist([TOOLBAR]), mode: 'audit' })).toBe(true);
  });
  it('one that stays armed, or was never armed, does not', () => {
    expect(disarmsRemoval(allowlist([TOOLBAR]), allowlist([{ name: 'EXAMPLE TOOLBAR', since: '2026-01-01T00:00:00.000Z' }]))).toBe(false);
    expect(disarmsRemoval(allowlist([TOOLBAR], { remediationOptions: null }), allowlist([]))).toBe(false);
  });
});

describe('a list with only denials, and protected titles', () => {
  it('a strict allowlist with only denials and automatic uninstall stays refused', () => {
    const only = { software: [], allowUnknown: false };
    const REFUSAL = { code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY' };
    expect(emptyAllowlistRefusal(null, allowlist([TOOLBAR], only))).toMatchObject(REFUSAL);
    expect(emptyAllowlistRefusal(allowlist([TOOLBAR], { ...only, allowUnknown: true }), allowlist([TOOLBAR], only))).toMatchObject(REFUSAL);
    expect(emptyAllowlistRefusal(allowlist([TOOLBAR], { allowUnknown: false }), allowlist([TOOLBAR], only))).toMatchObject(REFUSAL);
  });
  it('an open one, and one that only keeps removing its flagged denial, are accepted', () => {
    expect(emptyAllowlistRefusal(null, allowlist([TOOLBAR], { software: [] }))).toBeNull();
    expect(emptyAllowlistRefusal(null, allowlist([FLAGGED], { software: [], allowUnknown: false, remediationOptions: null }))).toBeNull();
  });
  it('Breeze Agent in denied cannot carry autoRemove', () => {
    expect(protectedAutoRemoveRefusal({ software: [], denied: [{ name: ' breeze agent ', autoRemove: true }] })?.code)
      .toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(protectedAutoRemoveRefusal({ software: [], denied: [{ name: 'Breeze Agent' }] })).toBeNull();
  });
});
