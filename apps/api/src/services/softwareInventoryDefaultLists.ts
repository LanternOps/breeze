/**
 * The one write path of an organization's two default software lists, the
 * "Default Allowlist" and the "Default Blocklist" (#7947 W1). The row actions
 * (Approve, Deny, Clear) and the bulk route both call applyDefaultListChange,
 * so one title and a thousand titles are written the same way:
 *
 *  - Approve writes `{ name, vendor, permittedOnly: true }` to the Default
 *    Allowlist, or sets the flag on a rule there without it: an approved title
 *    is permitted where installed and asked for nowhere. It takes the title off
 *    the Default Blocklist. Where the Default Allowlist would apply to no
 *    device (#14797), a title on the Default Blocklist is only taken off it:
 *    no allowlist is created, changed or linked.
 *  - Deny writes `{ name, vendor }` to the Default Blocklist and takes the title
 *    off the Default Allowlist. The two lists stay exclusive.
 *  - Clear takes the title off both (active lists only, as it always has). A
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
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import type { SoftwareTitleBulkAction, SoftwareTitleBulkCode, SoftwareTitleCoveringRule, SoftwareTitleKey } from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import type { db } from '../db';
import { organizations, softwarePolicies, type SoftwarePolicyRulesDefinition } from '../db/schema';
import { bumpApprovalGeneration } from './approvalGeneration';
import { checkDefaultListPlacement, type SoftwarePolicyCompetitor } from './softwarePolicyCoverage';
import { isProtectedSoftwareTitle } from './softwareProtectedTitles';
import { stampDenialsSince } from './softwarePolicyRuleLists';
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
type ListRules = Record<string, unknown> & { software: StoredRule[] };

export interface DefaultListTitleResult {
  title: SoftwareTitleKey;
  /** `skipped`: only an Approve that could take other titles off the blocklist but had nothing to do for this one. */
  outcome: 'succeeded' | 'unchanged' | 'skipped';
  code?: SoftwareTitleBulkCode;
  /** Existing list rows this title changed (a list created by the write is not one). Only on `succeeded`. */
  changedRows?: string[];
  /** Approve: the other rules of the active Default Blocklist that still cover the title. Absent when there is none. */
  stillCoveredBy?: SoftwareTitleCoveringRule[];
}

export interface DefaultListRefusal {
  status: 400 | 403 | 409;
  body: Record<string, unknown>;
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

/**
 * True when a stored rule is the rule for this inventory title: same name and
 * vendor, case-insensitively, and literal. A rule whose name carries `*`
 * without `literalName` is a person's wildcard pattern, not this title's rule:
 * the write leaves it alone and keeps the title's own literal rule beside it.
 */
export function ruleMatchesTitle(rule: StoredRule, title: SoftwareTitleKey): boolean {
  if (typeof rule.name !== 'string') return false;
  if (rule.name.toLowerCase() !== title.name.toLowerCase()) return false;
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

/**
 * The rules left on the active Default Blocklist, after `plan`, that cover the
 * title in some version: a wildcard, or the name without a vendor. They are
 * not the title's own rule, so an Approve leaves them and the answer names
 * them, and says whether each uninstalls the title now (`removes`): the
 * workers' own arming of the rule, and never for a protected title.
 */
export function blocklistRulesStillCovering(rows: DefaultListRow[], plan: DefaultListPlan, title: SoftwareTitleKey): SoftwareTitleCoveringRule[] {
  const installed = { name: title.name, vendor: title.vendor ?? null, version: null, catalogId: null };
  const removable = !isProtectedSoftwareTitle(title.name);
  const found = new Map<string, SoftwareTitleCoveringRule>();
  for (const row of rows) {
    if (!row.isActive || row.name !== DEFAULT_BLOCKLIST_NAME || row.mode !== 'blocklist') continue;
    for (const rule of (plan.changed.get(row.id) ?? readRules(row.rules)).software) {
      if (typeof rule.name !== 'string') continue;
      const { name, literalName } = rule;
      const vendor = typeof rule.vendor === 'string' && rule.vendor.trim() !== '' ? rule.vendor : null;
      // The evaluation's own match, without the version and catalog bounds: this is about the title.
      if (!matchesSoftwareRule(installed, { name, ...(vendor ? { vendor } : {}), ...(literalName === true ? { literalName } : {}) })) continue;
      const identity = titleKeyIdentity({ name, vendor });
      const removes = removable && evaluateRuleArming(row, { name, autoRemove: rule.autoRemove === true }).armed;
      found.set(identity, { name, vendor, removes: removes || found.get(identity)?.removes === true });
    }
  }
  return [...found.values()];
}

function readRules(rules: unknown): ListRules {
  const raw = (rules && typeof rules === 'object' ? rules : {}) as Record<string, unknown>;
  const software = Array.isArray(raw.software)
    ? raw.software.filter((r): r is StoredRule => !!r && typeof r === 'object').map((r) => ({ ...r }))
    : [];
  return { ...raw, software };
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

const TARGET = {
  approve: { name: DEFAULT_ALLOWLIST_NAME, mode: 'allowlist' },
  deny: { name: DEFAULT_BLOCKLIST_NAME, mode: 'blocklist' },
} as const;
const OTHER = {
  approve: { name: DEFAULT_BLOCKLIST_NAME, mode: 'blocklist' },
  deny: { name: DEFAULT_ALLOWLIST_NAME, mode: 'allowlist' },
} as const;

export interface DefaultListPlan {
  /** Approve / Deny: the existing list the titles go to; null when the write creates it. */
  target: DefaultListRow | null;
  /** Approve / Deny: the rules of the list to create, when there is none and a title goes there. */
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
}): DefaultListPlan {
  const { action, rows } = input;
  const titles = distinctTitles(input.titles);
  const working = new Map<string, ListRules>(rows.map((row) => [row.id, readRules(row.rules)]));
  const touched = new Set<string>();
  const results: DefaultListTitleResult[] = [];

  if (action === 'clear') {
    // As before W1: only active rows named either default, whatever their mode.
    const clearable = rows.filter((row) => row.isActive);
    for (const title of titles) {
      const changedRows = takeTitleOff(clearable, working, touched, title);
      results.push(changedRows.length > 0
        ? { title, outcome: 'succeeded', changedRows }
        : { title, outcome: 'unchanged' });
    }
    return { target: null, create: null, changed: pick(rows, working, touched), results };
  }

  const target = rows.find((row) => row.name === TARGET[action].name && row.mode === TARGET[action].mode) ?? null;
  const others = rows.filter((row) => row.name === OTHER[action].name && row.mode === OTHER[action].mode);
  const create: ListRules | null = target
    ? null
    : (action === 'approve' ? { software: [], allowUnknown: false } : { software: [] });

  for (const title of titles) {
    const changedRows: string[] = [];
    let changed = false;

    const targetRules = target ? working.get(target.id)! : create!;
    const existing = targetRules.software.filter((rule) => ruleMatchesTitle(rule, title));
    if (existing.length === 0) {
      targetRules.software.push(ruleForTitle(title, action));
      changed = true;
      if (target) changedRows.push(target.id);
    } else if (action === 'approve') {
      for (const rule of existing) {
        if (rule.permittedOnly === true) continue;
        rule.permittedOnly = true;
        changed = true;
        if (target && !changedRows.includes(target.id)) changedRows.push(target.id);
      }
    }
    if (target && changed) touched.add(target.id);

    const left = takeTitleOff(others, working, touched, title);
    changedRows.push(...left);
    const moved = left.length > 0;

    if (changed || moved) {
      results.push({ title, outcome: 'succeeded', ...(moved ? { code: 'MOVED_FROM_OTHER_LIST' as const } : {}), changedRows });
    } else {
      results.push({ title, outcome: 'unchanged' });
    }
  }

  return {
    target,
    create: create && create.software.length > 0 ? create : null,
    changed: pick(rows, working, touched),
    results,
  };
}

/**
 * Approve where the Default Allowlist would apply to no device (#14797): the
 * titles on the Default Blocklist are taken off it, the others are skipped.
 * The allowlist is neither changed nor created.
 */
export function planBlocklistTakeOff(rows: DefaultListRow[], input: SoftwareTitleKey[]): DefaultListPlan {
  const working = new Map<string, ListRules>(rows.map((row) => [row.id, readRules(row.rules)]));
  const touched = new Set<string>();
  const blocklists = rows.filter((row) => row.name === OTHER.approve.name && row.mode === OTHER.approve.mode);
  const results = distinctTitles(input).map((title): DefaultListTitleResult => {
    const changedRows = takeTitleOff(blocklists, working, touched, title);
    return changedRows.length > 0
      ? { title, outcome: 'succeeded', code: 'TAKEN_OFF_BLOCKLIST', changedRows }
      : { title, outcome: 'skipped', code: 'ALLOWLIST_WOULD_NOT_APPLY' };
  });
  return { target: null, create: null, changed: pick(rows, working, touched), results };
}

/** Drops the title's own rules from `from`; the ids of the rows it was on. */
function takeTitleOff(
  from: DefaultListRow[],
  working: Map<string, ListRules>,
  touched: Set<string>,
  title: SoftwareTitleKey,
): string[] {
  const left: string[] = [];
  for (const row of from) {
    const rules = working.get(row.id)!;
    const kept = rules.software.filter((rule) => !ruleMatchesTitle(rule, title));
    if (kept.length === rules.software.length) continue;
    rules.software = kept;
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

/** Serializes every default-list write in one organization until the outermost transaction ends. */
export async function takeDefaultListsLock(tx: Pick<DefaultListTx, 'execute'>, orgId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`software-default-lists:${orgId}`}, 0))`);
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
    .where(and(
      eq(softwarePolicies.orgId, orgId),
      inArray(softwarePolicies.name, [DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME]),
      // #6960: never adopt a policy generated from a config policy.
      isNull(softwarePolicies.managedByLinkId),
    ))
    .orderBy(asc(softwarePolicies.name), asc(softwarePolicies.createdAt), asc(softwarePolicies.id))
    .for('no key update');
  return rows as DefaultListRow[];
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
    const { software } = readRules(policy.rules);
    for (const title of titles) {
      const identity = titleKeyIdentity(title);
      if (named.has(identity)) continue;
      if (software.some((rule) => lower(rule.name) === title.name.toLowerCase() && lower(rule.vendor) === (title.vendor ?? '').toLowerCase())) {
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
      /** Approve / Deny: the list the titles went to (found or created). Clear: null. */
      target: { id: string; name: string } | null;
      created: boolean;
      /** Software policies a newly created default now takes devices from (placement check). */
      overrides: SoftwarePolicyCompetitor[];
      results: DefaultListTitleResult[];
      /** Every row the write changed, with its mode, for the audit trail. */
      changedRows: Array<{ id: string; name: string; mode: DefaultListRow['mode'] }>;
      /** Approve where the allowlist would apply to no device: titles only left the blocklist, `target` is null. */
      takenOffOnly?: true;
    };
  };

/**
 * Applies one action to many titles in the organization's default lists, in
 * the caller's transaction (`tx`, a savepoint of the request transaction).
 * Re-linking the list and writing the audit trail are the caller's.
 *
 * `onLocked` runs on the locked target row (null when the write would create
 * it) before anything is written; a refusal it returns ends the write with
 * nothing changed. It judges the list about to be linked, so it does not run
 * for an Approve that only takes titles off the Default Blocklist.
 *
 * `onChange` runs for every action, on the existing lists the write changes and
 * the rules it gives them, before anything is written; a refusal it returns
 * ends the write the same way. A list the write creates is not enforced, so it
 * is not among them.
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
  },
): Promise<DefaultListChangeResult> {
  const { orgId, action, actorUserId } = params;

  await takeDefaultListsLock(tx, orgId);

  let overrides: SoftwarePolicyCompetitor[] = [];
  let placementRefusal: DefaultListRefusal | null = null;
  if (action !== 'clear') {
    // #9635: refuse rather than feed a list that would govern no device. The
    // placement is per list, so one refusal refuses every title. Except
    // (#14797): an Approve still takes a denied title off the Default
    // Blocklist, so only a request with no such title is refused.
    const placement = await checkDefaultListPlacement({
      orgId,
      mode: TARGET[action].mode,
      policyName: TARGET[action].name,
      configPolicyName: action === 'approve' ? DEFAULT_ALLOWLIST_CONFIG_NAME : DEFAULT_BLOCKLIST_CONFIG_NAME,
    });
    if (placement.ok) {
      overrides = placement.overrides;
    } else {
      placementRefusal = { status: 409, body: placement.body };
      if (action !== 'approve') return { refused: placementRefusal };
    }
  }

  const rows = await lockDefaultListRows(tx, orgId);
  const plan = placementRefusal
    ? planBlocklistTakeOff(rows, params.titles)
    : planDefaultListChange({ action, rows, titles: params.titles });
  if (placementRefusal && plan.changed.size === 0) return { refused: placementRefusal };

  if (params.onLocked && !placementRefusal) {
    const refusal = await params.onLocked(plan.target);
    if (refusal) return { refused: refusal };
  }
  if (params.onChange) {
    const changes = rows.flatMap((row): DefaultListChange[] => {
      const rules = plan.changed.get(row.id);
      return rules ? [{ row, rules }] : [];
    });
    const refusal = await params.onChange(changes);
    if (refusal) return { refused: refusal };
  }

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
  if (action !== 'clear' && !plan.target && plan.create) {
    const [row] = await tx
      .insert(softwarePolicies)
      .values({
        orgId,
        name: TARGET[action].name,
        description: action === 'approve' ? 'Auto-created allowlist for approved software' : 'Auto-created blocklist for denied software',
        mode: TARGET[action].mode,
        rules: withDenialStarts({ mode: TARGET[action].mode, rules: null }, plan.create),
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

  return { applied: { target, created, overrides, results, changedRows, ...(placementRefusal ? { takenOffOnly: true as const } : {}) } };
}
