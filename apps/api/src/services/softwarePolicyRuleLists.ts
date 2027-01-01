/**
 * The three rule lists of a software policy, as they are stored: `software`,
 * and beside it `approved` (blocklist) or `denied` (allowlist), which hold the
 * opposite answer. Pure, no database: the readers and the three policy saves
 * share these.
 */
import {
  ERROR_CODES,
  MODE_ONLY_RULE_LISTS,
  SOFTWARE_RULE_LISTS,
  ruleKeyModeIssues,
  ruleListModeIssues,
  type SoftwarePolicyRuleMode,
  type SoftwareRuleList,
} from '@breeze/shared';
import { foldRuleName, matchesRuleName } from './softwareRuleNameMatch';
import { compareSoftwareVersions } from './softwarePolicyVersionCompare';

export type StoredRule = Record<string, unknown>;

/** The stored `rules` of a policy. `approved` and `denied` are absent when a policy has none. */
export type StoredRules = {
  software: StoredRule[];
  approved?: StoredRule[];
  denied?: StoredRule[];
  allowUnknown?: boolean;
  executable?: unknown[];
};

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const lowerText = (value: unknown) => text(value).toLowerCase();
const asRecord = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});

/** The rules of one stored list. Keeps unknown keys. */
export function readRuleList(rules: unknown, list: SoftwareRuleList): StoredRule[] {
  const entries = asRecord(rules)[list];
  return Array.isArray(entries)
    ? entries.filter((rule): rule is StoredRule => !!rule && typeof rule === 'object')
    : [];
}

/**
 * Everything that decides what a rule matches: name, vendor, both versions,
 * catalog item, literalName. Name and vendor are each folded as
 * matchesSoftwareRule compares them, and it compares the two in different ways.
 */
export function softwareRuleIdentity(rule: StoredRule): string {
  return JSON.stringify([
    foldRuleName(text(rule.name)),
    lowerText(rule.vendor),
    text(rule.minVersion),
    text(rule.maxVersion),
    text(rule.catalogId),
    rule.literalName === true,
  ]);
}

/**
 * The lists that a request names, each in its normalized form. The normalizer
 * leaves an empty `approved` or `denied` out, so one that the request cleared
 * is told apart here from one that it did not send.
 */
export function givenRuleLists(
  given: Partial<Record<SoftwareRuleList, unknown>>,
  normalized: Partial<Record<SoftwareRuleList, unknown[]>>,
): Partial<Record<SoftwareRuleList, unknown[]>> {
  return Object.fromEntries(SOFTWARE_RULE_LISTS
    .filter((list) => Array.isArray(given[list]))
    .map((list) => [list, normalized[list] ?? []]));
}

/**
 * The rules a save stores. A list that the request leaves out keeps its stored
 * value, also under a mode that cannot hold it: ruleListSaveRefusal refuses
 * that, so nothing is lost unseen. A given list replaces the stored one, and an
 * empty one clears it. `allowUnknown` and `executable` work the same way.
 */
export function mergeRuleLists(
  stored: unknown,
  requested: Record<string, unknown>,
  mode: SoftwarePolicyRuleMode,
): StoredRules {
  const current = asRecord(stored);
  const pick = (key: string): unknown[] => {
    const value = Array.isArray(requested[key]) ? requested[key] : current[key];
    return Array.isArray(value) ? value : [];
  };
  const executable = pick('executable');
  const merged: StoredRules = {
    software: pick('software') as StoredRule[],
    allowUnknown: typeof requested.allowUnknown === 'boolean' ? requested.allowUnknown : current.allowUnknown === true,
    ...(executable.length > 0 ? { executable } : {}),
  };
  for (const list of ['approved', 'denied'] as const) {
    const rules = pick(list) as StoredRule[];
    const untouchedEmpty = !Array.isArray(requested[list]) && Array.isArray(current[list]) && MODE_ONLY_RULE_LISTS[list] === mode;
    if (rules.length > 0 || untouchedEmpty) merged[list] = rules;
  }
  return merged;
}

/** The list whose rules deny, by mode. An audit policy denies nothing. */
function denyingList(mode: SoftwarePolicyRuleMode): SoftwareRuleList | null {
  if (mode === 'blocklist') return 'software';
  return mode === 'allowlist' ? 'denied' : null;
}

/**
 * `since` = now on a denying rule whose identity is new; else the stored one,
 * and none if the stored rule has none (a rule from before the upgrade). A
 * client's value is dropped, and a rule that denies nothing gets none.
 */
export function stampDenialsSince(
  stored: unknown,
  next: StoredRules,
  mode: SoftwarePolicyRuleMode,
  now: Date,
): StoredRules {
  const denying = denyingList(mode);
  const known = new Map<string, string>();
  for (const rule of denying ? readRuleList(stored, denying) : []) {
    const identity = softwareRuleIdentity(rule);
    const since = text(rule.since);
    const other = known.get(identity);
    // Of two equal rules the later start counts, so a save never shortens a wait.
    if (other === undefined || !other || Date.parse(since) > Date.parse(other)) known.set(identity, since);
  }
  const stamp = (rule: StoredRule, list: SoftwareRuleList): StoredRule => {
    if (!rule || typeof rule !== 'object') return rule;
    const { since: _dropped, ...rest } = rule;
    if (list !== denying) return rest;
    const since = known.get(softwareRuleIdentity(rule)) ?? now.toISOString();
    return since ? { ...rest, since } : rest;
  };
  const stamped: StoredRules = { ...next };
  for (const list of SOFTWARE_RULE_LISTS) {
    const rules = next[list];
    if (rules) stamped[list] = rules.map((rule) => stamp(rule, list));
  }
  return stamped;
}

/**
 * What a save writes: the merged lists with the server's `since`. A rule that
 * becomes a denial because the mode changes is a new denial. `stored` is null
 * for a new policy.
 */
export function rulesToStore(
  stored: { mode: string; rules: unknown } | null,
  requested: Record<string, unknown>,
  mode: SoftwarePolicyRuleMode,
  now: Date = new Date(),
): StoredRules {
  const merged = mergeRuleLists(stored?.rules, requested, mode);
  return stampDenialsSince(stored?.mode === mode ? stored.rules : null, merged, mode, now);
}

function listAddsEntries(stored: unknown, next: StoredRules, list: SoftwareRuleList): boolean {
  const known = new Set(readRuleList(stored, list).map(softwareRuleIdentity));
  return readRuleList(next, list).some((rule) => !known.has(softwareRuleIdentity(rule)));
}

/** An identity in `approved` or `denied` that the stored list lacks. */
export function addsListEntries(stored: unknown, next: StoredRules): boolean {
  return listAddsEntries(stored, next, 'approved') || listAddsEntries(stored, next, 'denied');
}

/** True when one name could match both rule names, compared as matchesRuleName compares them. */
function namesCanMeet(a: StoredRule, b: StoredRule): boolean {
  const [first, second] = [text(a.name), text(b.name)];
  if (!first || !second) return false;
  const firstWild = a.literalName !== true && first.includes('*');
  const secondWild = b.literalName !== true && second.includes('*');
  if (!secondWild) return matchesRuleName(first, second, { literal: !firstWild });
  if (!firstWild) return matchesRuleName(second, first);
  // Two wildcards: any two middles fit one after the other into one long name,
  // so only a fixed start or a fixed end can keep the rules apart.
  const equal = (x: string, y: string) => matchesRuleName(x, y, { literal: true });
  const [startA, startB] = [first.slice(0, first.indexOf('*')), second.slice(0, second.indexOf('*'))];
  const start = Math.min(startA.length, startB.length);
  if (!equal(startA.slice(0, start), startB.slice(0, start))) return false;
  const [endA, endB] = [first.slice(first.lastIndexOf('*') + 1), second.slice(second.lastIndexOf('*') + 1)];
  const end = Math.min(endA.length, endB.length);
  return equal(endA.slice(endA.length - end), endB.slice(endB.length - end));
}

/**
 * True when one installed title could match both. Two wildcards that may
 * overlap count as true, and so do two rules for one catalog item under
 * different names: that item would be installed and removed in turns. Two
 * different catalog items do not keep rules apart, because installed software
 * without a catalog item matches either.
 */
export function rulesCanMeet(a: StoredRule, b: StoredRule): boolean {
  const lows = [text(a.minVersion), text(b.minVersion)].filter(Boolean);
  const highs = [text(a.maxVersion), text(b.maxVersion)].filter(Boolean);
  if (lows.some((low) => highs.some((high) => compareSoftwareVersions(low, high) > 0))) return false;
  if (lowerText(a.catalogId) && lowerText(a.catalogId) === lowerText(b.catalogId)) return true;
  if (lowerText(a.vendor) && lowerText(b.vendor) && lowerText(a.vendor) !== lowerText(b.vendor)) return false;
  return namesCanMeet(a, b);
}

type RequiredAndDenied = { denied: StoredRule; required: StoredRule };

const requiredRules = (rules: unknown) => readRuleList(rules, 'software').filter((rule) => rule.permittedOnly !== true);

/** The first pair for which `counts` holds. */
function findPair(rules: StoredRules, counts: (pair: RequiredAndDenied) => boolean): RequiredAndDenied | null {
  const required = requiredRules(rules);
  for (const denied of readRuleList(rules, 'denied')) {
    for (const rule of required) {
      if (rulesCanMeet(denied, rule) && counts({ denied, required: rule })) return { denied, required: rule };
    }
  }
  return null;
}

/** The first denial and required rule that can meet, or null. */
export function requiredAndDenied(rules: StoredRules): RequiredAndDenied | null {
  return findPair(rules, () => true);
}

/** As requiredAndDenied, without a pair that is stored already: a save that does not touch it is not refused for it. */
function newRequiredAndDenied(stored: unknown, next: StoredRules): RequiredAndDenied | null {
  const denied = new Set(readRuleList(stored, 'denied').map(softwareRuleIdentity));
  const required = new Set(requiredRules(stored).map(softwareRuleIdentity));
  return findPair(next, (pair) =>
    !denied.has(softwareRuleIdentity(pair.denied)) || !required.has(softwareRuleIdentity(pair.required)));
}

export type RuleListRefusal = {
  status: 400 | 409;
  body: {
    error: string;
    code: 'SOFTWARE_RULE_KEY_MODE_MISMATCH' | 'SOFTWARE_LIST_ANSWERS_NOT_READY' | 'SOFTWARE_TITLE_REQUIRED';
    issues?: Array<{ index: number; key: string; list?: SoftwareRuleList }>;
    lists?: SoftwareRuleList[];
    /** SOFTWARE_TITLE_REQUIRED, as a refused Deny names them: the entry of `denied`, and the rule that requires it. */
    titles?: Array<{ name: string; vendor: string | null }>;
    rule?: { name: string };
  };
};

/**
 * True when a request brings entries for `approved` or `denied`. Then the save
 * asks before its first lock whether every running server knows the two lists
 * (softwareListAnswersReady.ts), and hands the answer to ruleListSaveRefusal.
 */
export function givesListEntries(requested: unknown): boolean {
  return readRuleList(requested, 'approved').length > 0 || readRuleList(requested, 'denied').length > 0;
}

/**
 * What the three policy saves refuse about the rules they would store
 * (`stored` is null on create): a rule option (#7947) or a list that the mode
 * does not have, a title that an allowlist would require and deny at once, and
 * `notReady`, the refusal of the running servers, when `approved` or `denied`
 * gets a new entry. A save that changes nothing in them is never refused for it.
 */
export function ruleListSaveRefusal(
  stored: { mode: string; rules: unknown } | null,
  next: StoredRules,
  mode: SoftwarePolicyRuleMode,
  notReady: RuleListRefusal | null = null,
): RuleListRefusal | null {
  const issues = SOFTWARE_RULE_LISTS.flatMap((list) =>
    ruleKeyModeIssues(mode, readRuleList(next, list), list)
      .map((issue) => (list === 'software' ? issue : { ...issue, list })));
  if (issues.length > 0) {
    const keys = Array.from(new Set(issues.map((issue) => issue.key))).join(', ');
    return {
      status: 400,
      body: { error: `Rule option ${keys} is not valid for a ${mode} policy`, code: ERROR_CODES.SOFTWARE_RULE_KEY_MODE_MISMATCH, issues },
    };
  }

  // An older server can change the mode and leave a list behind. Such a list
  // stays, and does not block a save that brings nothing into it.
  const lists = ruleListModeIssues(mode, next)
    .filter((list) => stored?.mode !== mode || listAddsEntries(stored.rules, next, list));
  if (lists.length > 0) {
    return {
      status: 400,
      body: {
        error: `${lists.map((list) => `rules.${list}`).join(', ')} is not valid for a ${mode} policy`,
        code: ERROR_CODES.SOFTWARE_RULE_KEY_MODE_MISMATCH,
        lists,
      },
    };
  }

  // Only an allowlist requires software. Under another mode the stored lists
  // said something else, so no pair is an old one.
  const pair = mode === 'allowlist' ? newRequiredAndDenied(stored?.mode === mode ? stored.rules : null, next) : null;
  if (pair) {
    return {
      status: 409,
      body: {
        error: `The rule "${text(pair.denied.name)}" denies software that the rule "${text(pair.required.name)}" requires. `
          + 'Remove or narrow one of the two.',
        code: ERROR_CODES.SOFTWARE_TITLE_REQUIRED,
        titles: [{ name: text(pair.denied.name), vendor: text(pair.denied.vendor) || null }],
        rule: { name: text(pair.required.name) },
      },
    };
  }
  return notReady && addsListEntries(stored?.rules, next) ? notReady : null;
}

/** For an audit entry: the lists a request supplied, with the number of rules before and after. Never the rules. */
export function ruleListChanges(
  stored: unknown,
  requested: Record<string, unknown> | undefined,
  next: unknown,
): Partial<Record<SoftwareRuleList, { before: number; after: number }>> {
  return Object.fromEntries(SOFTWARE_RULE_LISTS
    .filter((list) => requested?.[list] !== undefined)
    .map((list) => [list, { before: readRuleList(stored, list).length, after: readRuleList(next, list).length }]));
}
