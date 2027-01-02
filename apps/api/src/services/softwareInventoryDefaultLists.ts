/**
 * The one write path of an organization's two default software lists, the
 * "Default Allowlist" and the "Default Blocklist" (#7947 W1). The row actions
 * (Approve, Deny, Clear) and the bulk route both call applyDefaultListChange,
 * so one title and a thousand titles are written the same way:
 *
 *  - Approve records an answer and does nothing else: no list, link or
 *    assignment is created. On each active Default Allowlist the title gets
 *    `{ name, vendor, permittedOnly: true }`, unless a rule of its own already
 *    allows every version; no rule in an allowlist's `software` is changed or
 *    removed. Every denial of the title goes, from each active default list. An
 *    approval that only `approved` of a blocklist could hold is not stored in
 *    this version: the title is skipped, or the request refused if none can be.
 *  - Deny writes `{ name, vendor }` to the Default Blocklist, unless a rule of
 *    its own already denies every version; a denial with a version or a catalog
 *    limit stays as it is beside it. Every rule that allows the title goes, from
 *    each active default list, a required one too. A Blocklist that is switched
 *    off refuses the request. A title that another required rule of an active
 *    Default Allowlist covers, or that Breeze installs, is not written.
 *  - Clear takes the title off both, with the opposite answers they hold
 *    (active lists only, as it always has). A
 *    title another active policy still names is reported as governed by it.
 *
 * A title is the key the inventory list shows: name and vendor, compared
 * case-insensitively, a missing vendor equal to an empty one. Product rules:
 * the name is stored as the device reported it and matches literally (a name
 * that carries `*` gets `literalName`, so the `*` is not a wildcard), and the
 * vendor the device reported is recorded on the rule.
 *
 * Concurrency: a transaction-scoped advisory lock per organization serializes
 * every default-list write in the organization, including the first creation
 * of either list, which the placement check alone cannot (two first-time
 * Approve and Deny calls could both pass it and tie). The lock is taken before
 * the placement check and held until the outermost transaction ends, so a
 * caller that re-links after this function (inside the same request
 * transaction) is still covered. Both list rows are then locked in one
 * statement ordered by name (Allowlist before Blocklist), FOR NO KEY UPDATE:
 * Approve and Clear go on to wait for the status rows of the uninstalls they
 * cancel, and who holds such a row may write an audit that refers to the list.
 */
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { ERROR_CODES, SOFTWARE_RULE_LISTS, type SoftwareRuleList } from '@breeze/shared';
import type {
  SoftwareTitleApproveSkipCode, SoftwareTitleBulkAction, SoftwareTitleBulkCode, SoftwareTitleCoveringRule, SoftwareTitleDenySkipCode, SoftwareTitleKey,
} from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { db } from '../db';
import { devices, organizations, softwareInventory, softwarePolicies, type SoftwarePolicyRulesDefinition } from '../db/schema';
import { bumpApprovalGeneration } from './approvalGeneration';
import { checkDefaultListPlacement, type SoftwarePolicyCompetitor } from './softwarePolicyCoverage';
import { isProtectedSoftwareTitle } from './softwareProtectedTitles';
import { readRuleList, rulesCanMeet, stampDenialsSince } from './softwarePolicyRuleLists';
import { foldRuleName } from './softwareRuleNameMatch';
import { evaluateRuleArming, matchesSoftwareRule } from './softwarePolicyService';

export type DefaultListTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const DEFAULT_ALLOWLIST_NAME = 'Default Allowlist';
export const DEFAULT_BLOCKLIST_NAME = 'Default Blocklist';
export const DEFAULT_ALLOWLIST_CONFIG_NAME = 'Default Allowlist Config';
export const DEFAULT_BLOCKLIST_CONFIG_NAME = 'Default Blocklist Config';

/** A locked default-list row, as read under the request's RLS context. */
export interface DefaultListRow {
  id: string;
  name: string;
  mode: 'allowlist' | 'blocklist' | 'audit';
  isActive: boolean;
  enforceMode: boolean;
  remediationOptions: unknown;
  rules: unknown;
}

type StoredRule = Record<string, unknown>;
type ListRules = Record<string, unknown> & { software: StoredRule[]; approved?: StoredRule[]; denied?: StoredRule[] };

export interface DefaultListTitleResult {
  title: SoftwareTitleKey;
  /** `skipped`: an Approve that this version cannot store, or a Deny of a title that is required or managed, beside titles that are written. */
  outcome: 'succeeded' | 'unchanged' | 'skipped';
  code?: SoftwareTitleBulkCode | SoftwareTitleApproveSkipCode | SoftwareTitleDenySkipCode;
  /** Existing list rows this title changed (a list created by the write is not one). Only on `succeeded`. */
  changedRows?: string[];
  /** Approve: the other denials of the active default lists that still cover the title. Absent when there is none. */
  stillCoveredBy?: SoftwareTitleCoveringRule[];
  /** Approve: a required rule of the title already allows every version, and stays. */
  alreadyRequired?: true;
  /** Approve: the switched-off default lists that hold the title, with the answer each holds. They are not written. */
  switchedOff?: Array<{ name: string; answer: 'approved' | 'denied' }>;
  /** Clear: the allowlist rows whose `denied` the title left. */
  leftDenied?: string[];
  /** Deny, skipped with SOFTWARE_TITLE_REQUIRED: the name of the rule that requires the title. */
  requiredBy?: string;
  /** Deny, skipped with SOFTWARE_MANAGED_BY_POLICY: the configuration policy, null where the caller may not see its name. */
  managedBy?: string | null;
}

/** What a Deny has to know about its titles beside the two lists, by titleKeyIdentity. */
export interface DenyTitleFacts {
  /** Titles that Breeze installs on a device of the organization (managedTitlesInOrg). */
  managed?: ReadonlyMap<string, { configPolicyName: string | null }>;
  /** The catalog items under which the organization has the titles installed. */
  catalogIds?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface DefaultListRefusal {
  status: 400 | 403 | 409;
  body: Record<string, unknown>;
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/**
 * True when a stored rule is the rule for this inventory title: same name, as
 * the evaluator folds it, same vendor, case-insensitively, and literal. Two
 * names that only lower case joins (the Kelvin sign and K) are two titles. A
 * rule whose name carries `*` without `literalName` is a person's wildcard
 * pattern, not this title's rule: the write leaves it alone and keeps the
 * title's own literal rule beside it.
 */
export function ruleMatchesTitle(rule: StoredRule, title: SoftwareTitleKey): boolean {
  if (typeof rule.name !== 'string') return false;
  if (foldRuleName(rule.name) !== foldRuleName(title.name)) return false;
  if (lower(rule.vendor) !== (title.vendor ?? '').toLowerCase()) return false;
  return !rule.name.includes('*') || rule.literalName === true;
}

/** The rule the write adds for a title. */
function ruleForTitle(title: SoftwareTitleKey, action: 'approve' | 'deny'): StoredRule {
  const rule: StoredRule = { name: title.name };
  if (title.vendor) rule.vendor = title.vendor;
  if (title.name.includes('*')) rule.literalName = true;
  if (action === 'approve') rule.permittedOnly = true;
  return rule;
}

const blank = (value: unknown) => typeof value !== 'string' || value.trim() === '';

/** True when the rule is the title's own, for every version and under every catalog item. */
export function coversEveryVersion(rule: StoredRule, title: SoftwareTitleKey): boolean {
  return ruleMatchesTitle(rule, title)
    && blank(rule.minVersion) && blank(rule.maxVersion) && blank(rule.catalogId);
}

/** The evaluation's own match, without the version and catalog bounds: whether the rule is about the title. */
function coversTitle(rule: StoredRule & { name: string }, title: SoftwareTitleKey): boolean {
  return matchesSoftwareRule(
    { name: title.name, vendor: title.vendor ?? null, version: null, catalogId: null },
    { name: rule.name.trim(), ...(blank(rule.vendor) ? {} : { vendor: rule.vendor as string }), ...(rule.literalName === true ? { literalName: true } : {}) },
  );
}

type DefaultMode = 'allowlist' | 'blocklist';
/** The array that denies on each default list, and the one that allows. */
const DENIES = { allowlist: 'denied', blocklist: 'software' } as const satisfies Record<DefaultMode, SoftwareRuleList>;
const ALLOWS = { allowlist: 'software', blocklist: 'approved' } as const satisfies Record<DefaultMode, SoftwareRuleList>;

function isDefaultList(row: Pick<DefaultListRow, 'name' | 'mode'>, mode: DefaultMode): boolean {
  return row.mode === mode && row.name === (mode === 'allowlist' ? DEFAULT_ALLOWLIST_NAME : DEFAULT_BLOCKLIST_NAME);
}

/** The rows that are a default list by name and mode, each with that mode. */
function defaultLists(rows: DefaultListRow[]): Array<{ row: DefaultListRow; mode: DefaultMode }> {
  return rows.flatMap((row) => (['allowlist', 'blocklist'] as const)
    .filter((mode) => isDefaultList(row, mode))
    .map((mode) => ({ row, mode })));
}

/**
 * The denials left on the active default lists, after `plan`, that cover the
 * title in some version: a wildcard, or the name without a vendor. They are
 * not the title's own rule, so an Approve leaves them and the answer names
 * them, and says whether each uninstalls the title now (`removes`): the
 * workers' own arming of the rule, and never for a protected title.
 */
export function blocklistRulesStillCovering(rows: DefaultListRow[], plan: DefaultListPlan, title: SoftwareTitleKey): SoftwareTitleCoveringRule[] {
  const removable = !isProtectedSoftwareTitle(title.name);
  const found = new Map<string, SoftwareTitleCoveringRule>();
  for (const { row, mode } of defaultLists(rows)) {
    if (!row.isActive) continue;
    for (const rule of readRuleList(plan.changed.get(row.id) ?? row.rules, DENIES[mode])) {
      if (typeof rule.name !== 'string' || !coversTitle(rule as StoredRule & { name: string }, title)) continue;
      const { name } = rule;
      const vendor = blank(rule.vendor) ? null : rule.vendor as string;
      const identity = titleKeyIdentity({ name, vendor });
      const removes = removable && evaluateRuleArming(row, { name, autoRemove: rule.autoRemove === true }, DENIES[mode]).armed;
      found.set(identity, { name, vendor, removes: removes || found.get(identity)?.removes === true });
    }
  }
  return [...found.values()];
}

function readRules(rules: unknown): ListRules {
  const raw = (rules && typeof rules === 'object' ? rules : {}) as Record<string, unknown>;
  const lists = Object.fromEntries(SOFTWARE_RULE_LISTS
    .filter((list) => list === 'software' || Array.isArray(raw[list]))
    .map((list) => [list, readRuleList(raw, list).map((rule) => ({ ...rule }))]));
  return { ...raw, ...lists } as ListRules;
}

/** Folds a blank vendor to null and drops repeats (first one wins). */
function distinctTitles(titles: SoftwareTitleKey[]): SoftwareTitleKey[] {
  const seen = new Set<string>();
  const out: SoftwareTitleKey[] = [];
  for (const raw of titles) {
    // Name and vendor are kept as the device reported them (only the identity is trimmed).
    const vendor = typeof raw.vendor === 'string' && raw.vendor.trim() !== '' ? raw.vendor : null;
    const title = { name: raw.name, vendor };
    if (!title.name.trim()) continue;
    const identity = titleKeyIdentity(title);
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push(title);
  }
  return out;
}

const DENY_TARGET = { name: DEFAULT_BLOCKLIST_NAME, mode: 'blocklist', configName: DEFAULT_BLOCKLIST_CONFIG_NAME } as const;

export interface DefaultListPlan {
  /** Deny: the Default Blocklist, null when the write creates it. Approve: the first active Default Allowlist, or null. */
  target: DefaultListRow | null;
  /** Deny: the rules of the list to create, when there is none. An Approve creates nothing. */
  create: ListRules | null;
  /** New rules for each existing row the write changes, by row id (insertion order = lock order). */
  changed: Map<string, ListRules>;
  results: DefaultListTitleResult[];
}

/**
 * What the write does to the locked rows, without touching the database.
 * `rows` are every non-generated row named "Default Allowlist" or "Default
 * Blocklist" in the organization, as locked.
 */
export function planDefaultListChange(input: {
  action: SoftwareTitleBulkAction;
  rows: DefaultListRow[];
  titles: SoftwareTitleKey[];
  facts?: DenyTitleFacts;
}): DefaultListPlan {
  const { action, rows } = input;
  const titles = distinctTitles(input.titles);
  const working = new Map<string, ListRules>(rows.map((row) => [row.id, readRules(row.rules)]));
  const touched = new Set<string>();
  const results: DefaultListTitleResult[] = [];

  if (action === 'approve') return planApprove(rows, titles);

  if (action === 'clear') {
    // As before W1: only active rows named either default, whatever their mode.
    const clearable = rows.filter((row) => row.isActive);
    for (const title of titles) {
      const from = (list: SoftwareRuleList) => takeTitleOff(clearable, working, touched, title, list);
      const [own, denied, approved] = [from('software'), from('denied'), from('approved')];
      const left = new Set([...own, ...denied, ...approved]);
      const leftDenied = clearable.filter((row) => row.mode === 'allowlist' && denied.includes(row.id)).map((row) => row.id);
      results.push(left.size > 0
        ? {
            title, outcome: 'succeeded', changedRows: rows.filter((row) => left.has(row.id)).map((row) => row.id),
            ...(leftDenied.length > 0 ? { leftDenied } : {}),
          }
        : { title, outcome: 'unchanged' });
    }
    return { target: null, create: null, changed: pick(rows, working, touched), results };
  }

  return planDeny(rows, titles, input.facts ?? {});
}

/** A rule that requires the title beside its own ones: a wildcard, the name without a vendor, or the same catalog item under another name. */
function requiredBy(allowlists: DefaultListRow[], title: SoftwareTitleKey, catalogIds: ReadonlySet<string> | undefined): string | null {
  const own = (rule: StoredRule) => ruleMatchesTitle(rule, title);
  const asDenied = { name: title.name, vendor: title.vendor, literalName: true };
  for (const { rules } of allowlists) {
    const software = readRuleList(rules, 'software');
    const items = [...catalogIds ?? [], ...software.filter(own).map((rule) => rule.catalogId)].filter((id) => !blank(id));
    const denied = [asDenied, ...items.map((catalogId) => ({ ...asDenied, catalogId }))];
    const found = software.find((rule) => rule.permittedOnly !== true && !own(rule) && denied.some((title) => rulesCanMeet(title, rule)));
    if (found) return String(found.name);
  }
  return null;
}

/** Deny. Only active default lists are written; the caller refuses a Blocklist that is switched off. */
function planDeny(rows: DefaultListRow[], titles: SoftwareTitleKey[], facts: DenyTitleFacts): DefaultListPlan {
  const working = new Map<string, ListRules>(rows.map((row) => [row.id, readRules(row.rules)]));
  const touched = new Set<string>();
  const target = rows.find((row) => isDefaultList(row, 'blocklist')) ?? null;
  const active = (mode: DefaultMode) => rows.filter((row) => row.isActive && isDefaultList(row, mode));
  const [allowlists, blocklists] = [active('allowlist'), active('blocklist')];
  const create: ListRules | null = target ? null : { software: [] };

  const results = titles.map((title): DefaultListTitleResult => {
    const identity = titleKeyIdentity(title);
    const required = requiredBy(allowlists, title, facts.catalogIds?.get(identity));
    if (required !== null) return { title, outcome: 'skipped', code: 'SOFTWARE_TITLE_REQUIRED', requiredBy: required };
    const managed = facts.managed?.get(identity);
    if (managed) return { title, outcome: 'skipped', code: 'SOFTWARE_MANAGED_BY_POLICY', managedBy: managed.configPolicyName };

    const changedRows = new Set<string>();
    const { software } = target ? working.get(target.id)! : create!;
    const adds = !software.some((rule) => coversEveryVersion(rule, title));
    if (adds) {
      // Beside the title's other denials: those with a version or a catalog limit keep their flag and their time.
      software.push(ruleForTitle(title, 'deny'));
      if (target) {
        changedRows.add(target.id);
        touched.add(target.id);
      }
    }
    for (const id of takeTitleOff(blocklists, working, touched, title, 'approved')) changedRows.add(id);
    const left = takeTitleOff(allowlists, working, touched, title, 'software');
    for (const id of left) changedRows.add(id);

    if (!adds && changedRows.size === 0) return { title, outcome: 'unchanged' };
    return { title, outcome: 'succeeded', ...(left.length > 0 ? { code: 'MOVED_FROM_OTHER_LIST' as const } : {}), changedRows: [...changedRows] };
  });

  return {
    target,
    create: create && create.software.length > 0 ? create : null,
    changed: pick(rows, working, touched),
    results,
  };
}

/**
 * Approve. Only active default lists are written. An answer that no list could
 * hold is skipped: `SOFTWARE_DEFAULT_LIST_OFF` when a switched-off list could
 * have taken it, else `SOFTWARE_ANSWER_NOT_STORABLE`.
 */
function planApprove(rows: DefaultListRow[], titles: SoftwareTitleKey[]): DefaultListPlan {
  const working = new Map<string, ListRules>(rows.map((row) => [row.id, readRules(row.rules)]));
  const touched = new Set<string>();
  const lists = defaultLists(rows);
  const active = lists.filter(({ row }) => row.isActive);
  const off = lists.filter(({ row }) => !row.isActive);
  const of = (from: typeof lists, mode: DefaultMode) => from.filter((list) => list.mode === mode).map(({ row }) => row);
  const [allowlists, blocklists] = [of(active, 'allowlist'), of(active, 'blocklist')];
  const holds = (row: DefaultListRow, list: SoftwareRuleList, title: SoftwareTitleKey) =>
    readRuleList(row.rules, list).some((rule) => ruleMatchesTitle(rule, title));

  const results = titles.map((title): DefaultListTitleResult => {
    const switchedOff = off.flatMap(({ row, mode }) => [
      ...(holds(row, DENIES[mode], title) ? [{ name: row.name, answer: 'denied' as const }] : []),
      ...(holds(row, ALLOWS[mode], title) ? [{ name: row.name, answer: 'approved' as const }] : []),
    ]);
    const facts = switchedOff.length > 0 ? { switchedOff } : {};

    const leftBlocklist = takeTitleOff(blocklists, working, touched, title, 'software');
    if (allowlists.length === 0) {
      if (leftBlocklist.length > 0) {
        return { title, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST', changedRows: leftBlocklist, ...facts };
      }
      if (blocklists.some((row) => holds(row, 'approved', title))) return { title, outcome: 'unchanged', ...facts };
      const couldTakeIt = of(off, 'allowlist').length > 0 || of(off, 'blocklist').some((row) => holds(row, 'software', title));
      return { title, outcome: 'skipped', code: couldTakeIt ? 'SOFTWARE_DEFAULT_LIST_OFF' : 'SOFTWARE_ANSWER_NOT_STORABLE', ...facts };
    }

    const changedRows = new Set(takeTitleOff(allowlists, working, touched, title, 'denied'));
    let alreadyRequired = false;
    for (const row of allowlists) {
      const { software } = working.get(row.id)!;
      const own = software.filter((rule) => coversEveryVersion(rule, title));
      if (own.some((rule) => rule.permittedOnly !== true)) alreadyRequired = true;
      if (own.length > 0) continue;
      // Beside the title's other rules: those with a version or a catalog limit stay as they are.
      software.push(ruleForTitle(title, 'approve'));
      touched.add(row.id);
      changedRows.add(row.id);
    }
    const also = { ...(alreadyRequired ? { alreadyRequired: true as const } : {}), ...facts };
    if (changedRows.size === 0 && leftBlocklist.length === 0) return { title, outcome: 'unchanged', ...also };
    return {
      title,
      outcome: 'succeeded',
      ...(leftBlocklist.length > 0 ? { code: 'MOVED_FROM_OTHER_LIST' as const } : {}),
      changedRows: [...changedRows, ...leftBlocklist],
      ...also,
    };
  });
  return { target: allowlists[0] ?? null, create: null, changed: pick(rows, working, touched), results };
}

/**
 * Stable error code: only a switched-off default list could take the answer.
 * Like SOFTWARE_POLICY_WOULD_NOT_APPLY it has no text of its own in the web
 * app, so the page shows the message, which names the list.
 */
export const SOFTWARE_DEFAULT_LIST_OFF = 'SOFTWARE_DEFAULT_LIST_OFF';

/** Only an organization without a Default Allowlist, switched off or not, gets this refusal. */
const NO_ALLOWLIST_MESSAGE = `This organization has no "${DEFAULT_ALLOWLIST_NAME}", so this answer was not saved. `
  + `Create an allowlist with the name "${DEFAULT_ALLOWLIST_NAME}" under Software policies, then try again.`;

/** The refusal of an Approve of which no title could be stored, or null. */
function approveRefusal(rows: DefaultListRow[], results: DefaultListTitleResult[]): DefaultListRefusal | null {
  if (results.length === 0 || results.some((result) => result.outcome !== 'skipped')) return null;
  if (results.some((result) => result.code !== 'SOFTWARE_DEFAULT_LIST_OFF')) {
    return { status: 409, body: { error: NO_ALLOWLIST_MESSAGE, code: ERROR_CODES.SOFTWARE_ANSWER_NOT_STORABLE } };
  }
  // The list that could take the answer: a blocklist only where it is the one that denies the title.
  const off = defaultLists(rows).filter(({ row }) => !row.isActive);
  const allowlists = off.filter(({ mode }) => mode === 'allowlist');
  return listOffRefusal([...new Set((allowlists.length > 0 ? allowlists : off).map(({ row }) => row.name))]);
}

function listOffRefusal(lists: string[]): DefaultListRefusal {
  return {
    status: 409,
    body: {
      error: `${lists.map((name) => `"${name}"`).join(' and ')} ${lists.length > 1 ? 'are' : 'is'} switched off, so this answer was not saved. `
        + 'Switch the list on under Software policies, then try again.',
      code: SOFTWARE_DEFAULT_LIST_OFF,
      lists,
    },
  };
}

/** Stable error code: Breeze installs the title by itself. No text of its own in the web app, like SOFTWARE_DEFAULT_LIST_OFF. */
export const SOFTWARE_MANAGED_BY_POLICY = 'SOFTWARE_MANAGED_BY_POLICY';

/** The refusal of a Deny that may not leave a title out, or null. */
function denySkipRefusal(results: DefaultListTitleResult[]): DefaultListRefusal | null {
  const first = results.find((result) => result.outcome === 'skipped');
  if (!first) return null;
  const error = first.code === 'SOFTWARE_TITLE_REQUIRED'
    ? `The rule "${first.requiredBy}" on the "${DEFAULT_ALLOWLIST_NAME}" requires this application, so nothing was saved. `
      + 'Remove or narrow that rule under Software policies, then try again.'
    : `Breeze installs this application on devices of this organization, by ${first.managedBy ? `the configuration policy "${first.managedBy}"` : 'a configuration policy'}, `
      + 'so nothing was saved. Change the security agents setting of that policy first.';
  return {
    status: 409,
    body: {
      error,
      code: first.code,
      titles: results.filter((result) => result.code === first.code).map((result) => result.title),
      ...(first.requiredBy ? { rule: { name: first.requiredBy } } : {}),
      // Null for a caller who may not see the policy.
      ...(first.code === SOFTWARE_MANAGED_BY_POLICY ? { configPolicyName: first.managedBy ?? null } : {}),
    },
  };
}

/** Drops the title's own rules from one array of each row in `from`; the ids of the rows it was on. */
function takeTitleOff(
  from: DefaultListRow[],
  working: Map<string, ListRules>,
  touched: Set<string>,
  title: SoftwareTitleKey,
  list: SoftwareRuleList,
): string[] {
  const left: string[] = [];
  for (const row of from) {
    const rules = working.get(row.id)!;
    const stored = rules[list] ?? [];
    const kept = stored.filter((rule) => !ruleMatchesTitle(rule, title));
    if (kept.length === stored.length) continue;
    rules[list] = kept;
    touched.add(row.id);
    left.push(row.id);
  }
  return left;
}

function pick(rows: DefaultListRow[], working: Map<string, ListRules>, touched: Set<string>): Map<string, ListRules> {
  const out = new Map<string, ListRules>();
  for (const row of rows) if (touched.has(row.id)) out.set(row.id, working.get(row.id)!);
  return out;
}

/**
 * Serializes every default-list write in one organization until the outermost
 * transaction ends. The first lock of Approve, Deny, Clear, "keep removing" and
 * "stop removing". Each of them takes its locks in this order, and skips the
 * ones it does not need:
 *
 *  1. this lock;
 *  2. the `software_policies` rows, Default Allowlist before Default Blocklist.
 *     "Keep removing" takes the Blocklist FOR UPDATE, every other writer FOR NO
 *     KEY UPDATE (the reason is at settlePolicyForce, softwarePolicyService.ts);
 *  3. the configuration policy rows in id order, then their links, then their
 *     assignments (lockJudgedConfiguration, softwareInventoryDenial.ts). "Keep
 *     removing" does not wait for them: an edit that holds one refers to the
 *     list, which the FOR UPDATE of step 2 would keep from it;
 *  4. commands in id order;
 *  5. compliance rows in id order.
 *
 * All of 1 to 3 come before the first write: a trigger takes the organization's
 * export lock with a write, and an edit of a configuration policy holds that
 * policy's row when it waits for the export lock.
 */
export async function takeDefaultListsLock(tx: Pick<DefaultListTx, 'execute'>, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`software-default-lists:${orgId}`}, 0))`);
}

/** The rows named as a default list. #6960: never a policy generated from a config policy. */
const defaultListRows = (orgId: string) => and(
  eq(softwarePolicies.orgId, orgId),
  inArray(softwarePolicies.name, [DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME]),
  isNull(softwarePolicies.managedByLinkId),
);

/** The organization's active default lists as stored now, read without a lock. */
export async function activeDefaultListIds(orgId: string): Promise<string[]> {
  const rows = await db.select({ id: softwarePolicies.id, name: softwarePolicies.name, mode: softwarePolicies.mode })
    .from(softwarePolicies).where(and(defaultListRows(orgId), eq(softwarePolicies.isActive, true)));
  return rows.filter((row) => isDefaultList(row, 'allowlist') || isDefaultList(row, 'blocklist')).map((row) => row.id);
}

/** Both default rows of the organization, locked in one statement, Allowlist before Blocklist. */
async function lockDefaultListRows(tx: DefaultListTx, orgId: string): Promise<DefaultListRow[]> {
  const rows = await tx
    .select({
      id: softwarePolicies.id,
      name: softwarePolicies.name,
      mode: softwarePolicies.mode,
      isActive: softwarePolicies.isActive,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(defaultListRows(orgId))
    .orderBy(asc(softwarePolicies.name), asc(softwarePolicies.createdAt), asc(softwarePolicies.id))
    .for('no key update');
  return rows as DefaultListRow[];
}

/**
 * The catalog items under which the organization has the titles installed.
 * Asked only where an active Default Allowlist requires a catalog item.
 */
async function readCatalogIds(tx: DefaultListTx, orgId: string, rows: DefaultListRow[], titles: SoftwareTitleKey[]): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  const asks = rows.some((row) => row.isActive && isDefaultList(row, 'allowlist')
    && readRuleList(row.rules, 'software').some((rule) => rule.permittedOnly !== true && !blank(rule.catalogId)));
  if (!asks || titles.length === 0) return found;
  const installed = await tx
    .selectDistinct({
      name: sql<string>`lower(btrim(${softwareInventory.name}))`,
      vendor: sql<string>`lower(btrim(coalesce(${softwareInventory.vendor}, '')))`,
      catalogId: softwareInventory.catalogId,
    })
    .from(softwareInventory)
    .innerJoin(devices, and(eq(softwareInventory.deviceId, devices.id), eq(softwareInventory.orgId, devices.orgId)))
    .where(and(
      eq(softwareInventory.orgId, orgId),
      isNotNull(softwareInventory.catalogId),
      sql`lower(btrim(${softwareInventory.name})) IN (SELECT lower(btrim(n)) FROM jsonb_array_elements_text(${JSON.stringify(titles.map((title) => title.name))}::jsonb) AS n)`,
    ));
  for (const title of titles) {
    const [name, vendor] = [title.name.trim().toLowerCase(), (title.vendor ?? '').trim().toLowerCase()];
    // A denial without a vendor covers the name from every vendor.
    const ids = installed.filter((row) => row.name === name && (vendor === '' || row.vendor === vendor)).map((row) => row.catalogId!);
    if (ids.length > 0) found.set(titleKeyIdentity(title), new Set(ids));
  }
  return found;
}

/** The rules as they are written: a title that is denied anew starts its waiting time now (#15435). */
function withDenialStarts(stored: { mode: string; rules: unknown }, next: ListRules): SoftwarePolicyRulesDefinition {
  return stampDenialsSince(stored.rules, next, stored.mode as DefaultListRow['mode'], new Date()) as unknown as SoftwarePolicyRulesDefinition;
}

/**
 * The titles another active software policy of the organization (its own, or
 * a partner-wide one of its partner) still names, by title identity. Read
 * under the caller's RLS context, so a partner-wide policy the caller cannot
 * see is not reported.
 */
async function titlesNamedByOtherPolicies(
  tx: DefaultListTx,
  orgId: string,
  defaultRowIds: string[],
  titles: SoftwareTitleKey[],
): Promise<Set<string>> {
  const others = await tx
    .select({ id: softwarePolicies.id, rules: softwarePolicies.rules })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.isActive, true),
      or(
        eq(softwarePolicies.orgId, orgId),
        and(
          isNull(softwarePolicies.orgId),
          sql`${softwarePolicies.partnerId} = (SELECT ${organizations.partnerId} FROM ${organizations} WHERE ${organizations.id} = ${orgId})`,
        ),
      ),
      ...(defaultRowIds.length > 0 ? [notInArray(softwarePolicies.id, defaultRowIds)] : []),
    ));
  const named = new Set<string>();
  for (const policy of others as Array<{ id: string; rules: unknown }>) {
    const software = readRules(policy.rules).software
      .flatMap((rule) => (typeof rule.name === 'string' ? [{ name: foldRuleName(rule.name), vendor: rule.vendor }] : []));
    for (const title of titles) {
      const identity = titleKeyIdentity(title);
      if (named.has(identity)) continue;
      if (software.some((rule) => rule.name === foldRuleName(title.name) && lower(rule.vendor) === (title.vendor ?? '').toLowerCase())) {
        named.add(identity);
      }
    }
  }
  return named;
}

/** An existing default list a write is about to change, as locked, with the rules it will hold. */
export interface DefaultListChange {
  row: DefaultListRow;
  rules: unknown;
}

export type DefaultListChangeResult =
  | { refused: DefaultListRefusal }
  | {
    applied: {
      /** Deny: the list the titles went to (found or created), null when every title was skipped. Approve: the active Default Allowlist, or null. Clear: null. */
      target: { id: string; name: string } | null;
      created: boolean;
      /** Software policies a newly created default now takes devices from (placement check). */
      overrides: SoftwarePolicyCompetitor[];
      results: DefaultListTitleResult[];
      /** Every row the write changed, with its mode, for the audit trail. */
      changedRows: Array<{ id: string; name: string; mode: DefaultListRow['mode'] }>;
      /** Approve without an active Default Allowlist: the blocklist that the titles left, or that holds them as approved. */
      blocklist?: { id: string; name: string };
      /** Approve: the active default lists. An answer holds on a device only if one of them decides it. */
      activeListIds?: string[];
    };
  };

/**
 * Applies one action to many titles in the organization's default lists, in
 * the caller's transaction (`tx`, a savepoint of the request transaction).
 * Re-linking the list and writing the audit trail are the caller's.
 *
 * `onLocked` (Deny) runs on the locked target row (null when the write would
 * create it) before anything is written; a refusal it returns ends the write
 * with nothing changed. It judges the list about to be linked.
 *
 * `onChange` runs for Deny and Clear, on the existing lists the write changes and
 * the rules it gives them, before anything is written; a refusal it returns
 * ends the write the same way. A list the write creates is not enforced, so it
 * is not among them.
 *
 * `beforeWrite` (Deny) is the last step before the first write, after every
 * permission: it gets the locked target and the titles that will be denied, and
 * throws to end the write.
 *
 * A Deny whose titles are all left out (bulk) writes nothing and calls none of
 * the three.
 *
 * An Approve asks neither, and no placement: it links nothing, and it adds no
 * uninstall and no install.
 */
export async function applyDefaultListChange(
  tx: DefaultListTx,
  params: {
    orgId: string;
    action: SoftwareTitleBulkAction;
    titles: SoftwareTitleKey[];
    actorUserId: string | null;
    onLocked?: (target: DefaultListRow | null) => Promise<DefaultListRefusal | null>;
    onChange?: (changes: DefaultListChange[]) => Promise<DefaultListRefusal | null>;
    beforeWrite?: (target: DefaultListRow | null, titles: SoftwareTitleKey[]) => Promise<void>;
    /** Deny: the titles of the request that Breeze installs (managedTitlesInOrg). */
    managed?: DenyTitleFacts['managed'];
    /** Deny in bulk: a title that is required or managed is skipped. Otherwise it refuses the request. */
    skipTitles?: boolean;
  },
): Promise<DefaultListChangeResult> {
  const { orgId, action, actorUserId } = params;

  await takeDefaultListsLock(tx, orgId);

  let overrides: SoftwarePolicyCompetitor[] = [];
  if (action === 'deny') {
    // #9635: refuse rather than feed a list that would govern no device. The
    // placement is per list, so one refusal refuses every title.
    const placement = await checkDefaultListPlacement({
      orgId, mode: DENY_TARGET.mode, policyName: DENY_TARGET.name, configPolicyName: DENY_TARGET.configName,
    });
    if (!placement.ok) return { refused: { status: 409, body: placement.body } };
    overrides = placement.overrides;
  }

  const rows = await lockDefaultListRows(tx, orgId);
  if (action === 'deny') {
    const blocklist = rows.find((row) => isDefaultList(row, 'blocklist'));
    if (blocklist && !blocklist.isActive) return { refused: listOffRefusal([blocklist.name]) };
  }
  const facts = action === 'deny' ? { managed: params.managed, catalogIds: await readCatalogIds(tx, orgId, rows, params.titles) } : undefined;
  const plan = planDefaultListChange({ action, rows, titles: params.titles, facts });
  if (action === 'approve') {
    const refusal = approveRefusal(rows, plan.results);
    if (refusal) return { refused: refusal };
  }
  const denied = plan.results.filter((result) => result.outcome !== 'skipped').map((result) => result.title);
  if (action === 'deny') {
    const refusal = params.skipTitles ? null : denySkipRefusal(plan.results);
    if (refusal) return { refused: refusal };
    if (denied.length === 0) return { applied: { target: null, created: false, overrides: [], results: plan.results, changedRows: [] } };
  }
  if (params.onLocked && action === 'deny') {
    const refusal = await params.onLocked(plan.target);
    if (refusal) return { refused: refusal };
  }
  if (params.onChange && action !== 'approve') {
    const changes = rows.flatMap((row): DefaultListChange[] => {
      const rules = plan.changed.get(row.id);
      return rules ? [{ row, rules }] : [];
    });
    const refusal = await params.onChange(changes);
    if (refusal) return { refused: refusal };
  }
  if (action === 'deny') await params.beforeWrite?.(plan.target, denied);

  for (const [rowId, rules] of plan.changed) {
    await tx
      .update(softwarePolicies)
      .set({
        // Stored rules keep any key a newer writer added; the shape is the column's.
        rules: withDenialStarts(rows.find((row) => row.id === rowId)!, rules),
        updatedAt: new Date(),
        // Site-ceiling gate contract §3: editing the default allowlist/
        // blocklist rules is a governing edit a queued compliance job needs
        // to detect. Once per changed list, however many titles.
        approvalGeneration: bumpApprovalGeneration(softwarePolicies.approvalGeneration),
      })
      .where(eq(softwarePolicies.id, rowId));
  }

  let target: { id: string; name: string } | null = plan.target ? { id: plan.target.id, name: plan.target.name } : null;
  let created = false;
  if (action === 'deny' && !plan.target && plan.create) {
    const [row] = await tx
      .insert(softwarePolicies)
      .values({
        orgId,
        name: DENY_TARGET.name,
        description: 'Auto-created blocklist for denied software',
        mode: DENY_TARGET.mode,
        rules: withDenialStarts({ mode: DENY_TARGET.mode, rules: null }, plan.create),
        isActive: true,
        enforceMode: false,
        createdBy: actorUserId,
      })
      .returning({ id: softwarePolicies.id, name: softwarePolicies.name });
    // A list the titles were written to and that cannot be named would be
    // neither linked nor audited: fail the write rather than report success.
    if (!row) throw new Error('The default software list was not created');
    target = { id: row.id, name: row.name };
    created = true;
  }

  let results = plan.results;
  if (action === 'clear') {
    const named = await titlesNamedByOtherPolicies(tx, orgId, rows.map((row) => row.id), results.map((r) => r.title));
    results = results.map((r) => (named.has(titleKeyIdentity(r.title)) ? { ...r, code: 'GOVERNED_BY_OTHER_POLICY' as const } : r));
  }

  if (action === 'approve') {
    results = results.map((r) => {
      const rules = r.outcome === 'skipped' ? [] : blocklistRulesStillCovering(rows, plan, r.title);
      return rules.length > 0 ? { ...r, stillCoveredBy: rules } : r;
    });
  }

  const changedRows = rows
    .filter((row) => plan.changed.has(row.id))
    .map((row) => ({ id: row.id, name: row.name, mode: row.mode }));

  if (action !== 'approve') return { applied: { target, created, overrides, results, changedRows } };
  const active = defaultLists(rows).filter(({ row }) => row.isActive);
  const holder = target ? undefined : changedRows[0] ?? active[0]?.row;
  return {
    applied: {
      target, created, overrides, results, changedRows,
      ...(holder ? { blocklist: { id: holder.id, name: holder.name } } : {}),
      activeListIds: active.map(({ row }) => row.id),
    },
  };
}
