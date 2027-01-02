import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { captureException } from './sentry';
import { matchesRuleName } from './softwareRuleNameMatch';
import { compareSoftwareVersions } from './softwarePolicyVersionCompare';
import { softwareRuleIdentity } from './softwarePolicyRuleLists';
import { isProtectedSoftwareTitle } from './softwareProtectedTitles';
import { isSqlServerInstance } from './sqlServerServicing';
import { PamActuationNotFoundError, requestPamCleanup } from './pamActuationLifecycle';
import {
  devices,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  softwarePolicyAudit,
  type SoftwarePolicyExecutableRule,
  type SoftwarePolicyRuleDefinition,
  type SoftwarePolicyRulesDefinition,
  type SoftwarePolicyViolation,
} from '../db/schema';
import type { SoftwareRuleList } from '@breeze/shared';

export { compareSoftwareVersions } from './softwarePolicyVersionCompare';

const BULK_CHUNK_SIZE = 500;

type SoftwarePolicyRow = typeof softwarePolicies.$inferSelect;

export type SoftwareInventoryRow = {
  name: string;
  version: string | null;
  vendor: string | null;
  catalogId: string | null;
  /** Set on a row the agent adds itself (#15625). */
  kind?: string | null;
};

export type SoftwarePolicyComplianceStatus = 'compliant' | 'violation' | 'unknown';
/**
 * The uninstall verb's status. 'gave_up' (#14640 W1): the consecutive-attempt
 * limit was reached with nothing in flight, and the automatic path stopped.
 */
export type SoftwarePolicyRemediationStatus = 'none' | 'pending' | 'in_progress' | 'completed' | 'failed' | 'gave_up';

/**
 * Feature #5505 (contract D1): the install verb's own status axis. It is a
 * SUPERSET of SoftwarePolicyRemediationStatus, adding 'skipped'. ('gave_up',
 * first added here for installs, is now on both axes since #14640 W1.)
 *  - 'gave_up'  — the consecutive-attempt counter hit
 *                 SOFTWARE_INSTALL_REMEDIATION_MAX_ATTEMPTS. This is the
 *                 install-loop terminator (spec Risks §1); a policy whose rule
 *                 never matches what the installer registers would otherwise
 *                 reinstall every 15 minutes forever.
 *  - 'skipped'  — nothing was attempted and nothing is wrong with the device:
 *                 the rule carries no catalogId (so there is nothing to
 *                 install), the per-pass cap was reached, or (W03) the
 *                 catalog item has no install method for this device's OS.
 * Deliberately NOT a DB enum — remediation_status is a bare varchar(20) too.
 */
export type SoftwarePolicyInstallRemediationStatus =
  | 'none'
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'gave_up'
  | 'skipped';

export type SoftwareComplianceUpsertInput = {
  deviceId: string;
  policyId: string;
  status: SoftwarePolicyComplianceStatus;
  violations: SoftwarePolicyViolation[];
  checkedAt?: Date;
  /**
   * When the caller read which devices the policy decides; `checkedAt` when
   * left out. The policy is in force on the device since then if the row is new
   * or was out of force before then (#15435).
   */
  decidedAt?: Date;
  /**
   * OPTIONAL ON PURPOSE, for all three of these. `undefined` means "this pass
   * has nothing to say about that column" and the generated statement must not
   * name it at all — see upsertSoftwareComplianceStatuses. Passing a value when
   * you mean "leave it alone" silently overwrites a live status.
   */
  remediationStatus?: SoftwarePolicyRemediationStatus;
  installRemediationStatus?: SoftwarePolicyInstallRemediationStatus;
  installRemediationAttempts?: number;
  /** #14640 W1: the uninstall verb's consecutive counter; 0 is the reset and is written. */
  uninstallRemediationAttempts?: number;
  /**
   * #6958 PR E: the derived `service_running` watch names. The compliance pass
   * always passes it (an array, or null when the policy derives no names for
   * the device) so a rule edit clears stale watches within one cycle; other
   * writers leave it undefined and the column untouched.
   */
  serviceWatches?: Array<{ name: string }> | null;
};

type DeviceSoftwareInventoryRow = SoftwareInventoryRow & {
  deviceId: string;
};

function chunkArray<T>(items: T[], size = BULK_CHUNK_SIZE): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function normalizeComparable(value: string): string {
  return value.trim().toLowerCase();
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function violationFingerprint(violation: SoftwarePolicyViolation): string {
  const type = violation.type.toLowerCase();
  if (violation.type === 'unauthorized') {
    const name = normalizeComparable(violation.software?.name ?? '');
    const version = normalizeComparable(violation.software?.version ?? '');
    return `${type}:software:${name}:${version}`;
  }

  const ruleName = normalizeComparable(violation.rule?.name ?? '');
  const minVersion = normalizeComparable(violation.rule?.minVersion ?? '');
  const maxVersion = normalizeComparable(violation.rule?.maxVersion ?? '');
  return `${type}:rule:${ruleName}:${minVersion}:${maxVersion}`;
}

/** Whether the stored findings name the same things as these, whatever their order and `detectedAt`. */
export function sameFindings(previous: unknown, next: SoftwarePolicyViolation[]): boolean {
  if (!Array.isArray(previous)) return false;
  const before = new Set(previous.map((raw) => (typeof raw?.type === 'string' ? violationFingerprint(raw) : '')));
  const after = new Set(next.map(violationFingerprint));
  return before.size === after.size && [...after].every((key) => before.has(key));
}

/** The later of two stored times. A damaged one is none. */
function laterStart(a: string | undefined, b: string | undefined): string | undefined {
  const [first, second] = [a, b].map((value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN)) as [number, number];
  if (Number.isNaN(second)) return Number.isNaN(first) ? undefined : a;
  return first >= second ? a : b;
}

/** `waitsSince` where the wait started later than the rule that makes the finding now, else nothing. */
function withWaitStart<V extends { rule?: { since?: string }; waitsSince?: string }>(violation: V, start: string | undefined): V {
  const since = violation.rule?.since;
  const latest = laterStart(violation.waitsSince, start);
  if (latest === undefined || Date.parse(latest) <= Date.parse(since ?? '')) return violation;
  return { ...violation, waitsSince: latest };
}

/**
 * The findings of a pass with what the stored ones know: when each title was
 * found, and the start of a newer denial that is gone by now (`waitsSince`), so
 * that taking a denial away never shortens the wait it started (#15435).
 */
export function withStableViolationTimestamps(
  nextViolations: SoftwarePolicyViolation[],
  previousViolations: unknown
): SoftwarePolicyViolation[] {
  if (!Array.isArray(previousViolations) || nextViolations.length === 0) {
    return nextViolations;
  }

  const previousByKey = new Map<string, string>();
  const waitByKey = new Map<string, string | undefined>();
  for (const raw of previousViolations) {
    if (!raw || typeof raw !== 'object') continue;
    const candidate = raw as SoftwarePolicyViolation;
    const key = violationFingerprint(candidate);
    if (!key) continue;
    if (candidate.type === 'unauthorized') {
      waitByKey.set(key, laterStart(waitByKey.get(key), laterStart(candidate.rule?.since, candidate.waitsSince)));
    }
    const detectedAt = candidate.detectedAt;
    if (typeof detectedAt !== 'string') continue;
    const normalized = new Date(detectedAt);
    if (Number.isNaN(normalized.getTime())) continue;
    const existing = previousByKey.get(key);
    if (!existing || normalized.getTime() < new Date(existing).getTime()) {
      previousByKey.set(key, normalized.toISOString());
    }
  }

  return nextViolations.map((violation) => {
    const key = violationFingerprint(violation);
    const previousDetectedAt = previousByKey.get(key);
    const waiting = withWaitStart(violation, waitByKey.get(key));
    if (!previousDetectedAt) return waiting;
    return {
      ...waiting,
      detectedAt: previousDetectedAt,
    };
  });
}

/**
 * Remediation-arming gate (#3543, incident #3381; verb-aware since #5505).
 *
 * A policy only authorises remediation commands for a given verb when all three
 * are true: `mode !== 'audit'`, `enforceMode`, and that verb's own flag —
 * `remediationOptions.autoUninstall` for `'uninstall'`,
 * `remediationOptions.autoInstall` for `'install'`. The two flags are
 * deliberately independent: a policy armed to REMOVE unauthorised software is
 * not thereby armed to INSTALL anything.
 *
 * Until #3543 the gate lived ONLY inline in softwareComplianceWorker.ts, so
 * every other path that reached `scheduleSoftwareRemediation` (the AI tool, the
 * manual route, a replayed BullMQ job) could queue mass uninstalls against a
 * policy whose owner had deliberately left enforcement off. This is the single
 * shared definition — callers must use it rather than re-deriving the check.
 *
 * `verb` is REQUIRED and has no default: an unarmed policy must never be
 * mistaken for an armed one because a caller forgot an argument.
 */
export type PolicyRemediationVerb = 'uninstall' | 'install';

export type SoftwarePolicyUnarmedReason =
  | 'audit_mode'
  | 'enforce_mode_off'
  | 'auto_uninstall_off'
  | 'auto_install_off';

export type SoftwarePolicyArmingState =
  | { armed: true }
  | { armed: false; reason: SoftwarePolicyUnarmedReason; message: string };

export type SoftwarePolicyArmingInput = {
  mode: string | null | undefined;
  enforceMode: boolean | null | undefined;
  remediationOptions: unknown;
};

/** `autoUninstall` is opt-in: absent or non-object options mean NOT armed. */
export function readSoftwarePolicyAutoUninstall(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return (raw as Record<string, unknown>).autoUninstall === true;
}

/** `autoInstall` is opt-in: absent or non-object options mean NOT armed. */
export function readSoftwarePolicyAutoInstall(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return (raw as Record<string, unknown>).autoInstall === true;
}

export function evaluateSoftwarePolicyArming(
  policy: SoftwarePolicyArmingInput,
  verb: PolicyRemediationVerb
): SoftwarePolicyArmingState {
  if (policy.mode === 'audit') {
    return {
      armed: false,
      reason: 'audit_mode',
      message: `Policy is audit-only (mode="audit"); it cannot ${verb} software.`,
    };
  }
  if (policy.enforceMode !== true) {
    return {
      armed: false,
      reason: 'enforce_mode_off',
      message:
        `Policy enforcement is off (enforceMode=false), so it is detect-only and must not ${verb} software. `
        + 'An administrator has to enable enforcement on the policy first.',
    };
  }
  if (verb === 'install') {
    if (!readSoftwarePolicyAutoInstall(policy.remediationOptions)) {
      return {
        armed: false,
        reason: 'auto_install_off',
        message:
          'Policy remediation is not armed (remediationOptions.autoInstall is not true), so it must not install software. '
          + 'An administrator has to enable automatic install on the policy first.',
      };
    }
    return { armed: true };
  }
  if (!readSoftwarePolicyAutoUninstall(policy.remediationOptions)) {
    return {
      armed: false,
      reason: 'auto_uninstall_off',
      message:
        'Policy remediation is not armed (remediationOptions.autoUninstall is not true), so it must not uninstall software. '
        + 'An administrator has to enable automatic uninstall on the policy first.',
    };
  }
  return { armed: true };
}

/** The list whose rules deny a title: `software` of a blocklist, `denied` of an allowlist. */
type DenyingList = 'software' | 'denied';

type DenialLists = Pick<SoftwarePolicyRulesDefinition, 'software' | 'denied'>;

/** Null for an audit policy, which denies nothing. */
function denyingListOf(mode: string | null | undefined): DenyingList | null {
  if (mode === 'blocklist') return 'software';
  return mode === 'allowlist' ? 'denied' : null;
}

/**
 * Per-rule uninstall arming (#8959 W4a). `evaluateSoftwarePolicyArming` keeps
 * its policy-level answer; this answers for one rule. A rule is armed when the
 * policy is active, not audit, enforced, and either the policy's automatic
 * uninstall is on or the rule is a denial with `autoRemove` ("keep removing").
 * `list` is the list that holds the rule: `software` denies on a blocklist, and
 * `denied` on an allowlist. `enforceMode` stays the policy's off switch for
 * every rule. A rule naming the Breeze agent or Breeze Assist is never armed:
 * the command queue refuses those uninstalls.
 */
export type SoftwareRuleUnarmedReason = SoftwarePolicyUnarmedReason | 'policy_inactive' | 'protected_title';

export type SoftwareRuleArmingInput = SoftwarePolicyArmingInput & { isActive?: boolean | null };

export function evaluateRuleArming(
  policy: SoftwareRuleArmingInput,
  rule: Pick<SoftwarePolicyRuleDefinition, 'name' | 'autoRemove'>,
  list: SoftwareRuleList = 'software',
): { armed: true } | { armed: false; reason: SoftwareRuleUnarmedReason } {
  if (policy.isActive === false) return { armed: false, reason: 'policy_inactive' };
  if (isProtectedSoftwareTitle(rule.name)) return { armed: false, reason: 'protected_title' };
  const policyArming = evaluateSoftwarePolicyArming(policy, 'uninstall');
  if (policyArming.armed) return { armed: true };
  if (policyArming.reason !== 'auto_uninstall_off') return { armed: false, reason: policyArming.reason };
  if (list === denyingListOf(policy.mode) && rule.autoRemove === true) return { armed: true };
  return { armed: false, reason: 'auto_uninstall_off' };
}

/** For the evaluator: whether a denial of this policy is armed, by itself or through the whole policy. */
export function isArmedDenial(policy: SoftwareRuleArmingInput): (rule: SoftwarePolicyRuleDefinition) => boolean {
  const list = denyingListOf(policy.mode);
  return (rule) => list !== null && evaluateRuleArming(policy, rule, list).armed;
}

/** The denials of a policy that remove by themselves, or through the whole policy. */
function armedDenials(
  policy: SoftwareRuleArmingInput,
  rules: DenialLists,
): { list: DenyingList; rules: SoftwarePolicyRuleDefinition[] } | null {
  const list = denyingListOf(policy.mode);
  return list && { list, rules: (rules[list] ?? []).filter(isArmedDenial(policy)) };
}

/**
 * True when automatic uninstall is off on the policy but at least one of its
 * rules is armed by `autoRemove`: the policy then removes those titles only.
 */
export function hasArmedRemovalRule(policy: SoftwareRuleArmingInput, rules: DenialLists): boolean {
  return (armedDenials(policy, rules)?.rules ?? []).some((rule) => rule.autoRemove === true);
}

/**
 * The denial that an uninstall acts for: its list, and the fields that decide
 * what it matches. Findings and commands store the fields, never their
 * `softwareRuleIdentity`: its text may change between versions, so it is made
 * on both sides at the moment of comparing.
 */
export type RemovalRule = { list: DenyingList } & Pick<
  SoftwarePolicyRuleDefinition, 'name' | 'vendor' | 'minVersion' | 'maxVersion' | 'catalogId' | 'literalName'>;

type FoundSoftware = { name?: string; version?: string | null; vendor?: string | null; catalogId?: string | null };

const installedRow = (name: string, software: FoundSoftware | undefined): SoftwareInventoryRow => ({
  name,
  version: software?.version ?? null,
  vendor: software?.vendor ?? null,
  catalogId: software?.catalogId ?? null,
});

type UninstallViolationLike = {
  type?: string;
  software?: FoundSoftware;
  rule?: Partial<Omit<RemovalRule, 'list'>> & { list?: string };
};

/**
 * The denial that made an `unauthorized` finding. Null: no rule names the title
 * (a strict allowlist). Undefined: the finding does not say, because an audit
 * policy made it or because it was stored before findings carried their rule
 * and the installed catalog item. It then removes nothing by itself: the next
 * compliance pass writes it again.
 */
export function removalRuleOfFinding(finding: UninstallViolationLike): RemovalRule | null | undefined {
  if (finding.software?.catalogId === undefined) return undefined;
  if (!finding.rule) return null;
  return readRemovalRule(finding.rule) ?? undefined;
}

/** The rule of a stored finding or command; null when it names no denial. */
export function readRemovalRule(stored: unknown): RemovalRule | null {
  if (!stored || typeof stored !== 'object') return null;
  const { list, name, vendor, minVersion, maxVersion, catalogId, literalName } = stored as Partial<RemovalRule>;
  if ((list !== 'software' && list !== 'denied') || typeof name !== 'string' || !name.trim()) return null;
  return {
    list,
    name,
    ...(vendor ? { vendor } : {}),
    ...(minVersion ? { minVersion } : {}),
    ...(maxVersion ? { maxVersion } : {}),
    ...(catalogId ? { catalogId } : {}),
    ...(literalName === true ? { literalName } : {}),
  };
}

/**
 * Whether the denial that ordered an uninstall still orders it: a rule of the
 * same list and identity is in the live rules, is armed (itself or through the
 * whole policy), and matches the software with its vendor, version and catalog
 * item. Another rule that covers the title does not count, because its own
 * finding starts its own waiting time.
 */
export function armedRemovalCheck(
  policy: SoftwareRuleArmingInput,
  rules: DenialLists,
): (rule: RemovalRule, software: FoundSoftware | undefined) => boolean {
  const armed = armedDenials(policy, rules);
  const byIdentity = new Map((armed?.rules ?? []).map((rule) => [softwareRuleIdentity(rule), rule]));
  return (rule, software) => {
    const name = software?.name?.trim();
    if (!name || isProtectedSoftwareTitle(name) || rule.list !== armed?.list) return false;
    const live = byIdentity.get(softwareRuleIdentity(rule));
    return live !== undefined && matchesSoftwareRule(installedRow(name, software), live);
  };
}

/**
 * The `unauthorized` findings an automatic uninstall may act on. One that a
 * denial made needs that very rule, live and armed (`armedRemovalCheck`). One
 * on a title that a strict allowlist does not name needs the whole policy, and
 * a list that is still strict and still does not name the title. One that does
 * not say which rule made it is left to the next compliance pass. A
 * protected title is never returned, whatever matched it (a wildcard rule can
 * match the agent).
 */
export function matchArmedUninstallViolations<V extends UninstallViolationLike>(
  policy: SoftwareRuleArmingInput,
  rules: DenialLists & Pick<SoftwarePolicyRulesDefinition, 'allowUnknown'>,
  violations: readonly V[],
): V[] {
  if (policy.isActive === false) return [];
  const removesUnnamed = policy.mode === 'allowlist' && rules.allowUnknown !== true
    && evaluateSoftwarePolicyArming(policy, 'uninstall').armed;
  const naming = [...(rules.software ?? []), ...(rules.denied ?? [])];
  const stillRemoves = armedRemovalCheck(policy, rules);
  return violations.filter((violation) => {
    if (violation.type !== 'unauthorized') return false;
    const name = violation.software?.name?.trim();
    if (!name || isProtectedSoftwareTitle(name)) return false;
    const rule = removalRuleOfFinding(violation);
    if (rule === undefined) return false;
    if (rule !== null) return stillRemoves(rule, violation.software);
    const installed = installedRow(name, violation.software);
    return removesUnnamed && !naming.some((live) => matchesSoftwareRule(installed, live));
  });
}

/**
 * Findings with the start of the denials that cover each title NOW. A stored
 * finding knows the rules of the pass that wrote it; since then its denial may
 * have been taken away and given again, or a newer one added. A job and the
 * check at delivery judge the wait (services/softwareRemovalWait.ts) on these.
 */
export function withLiveDenialStart<V extends UninstallViolationLike & { rule?: { since?: string }; waitsSince?: string }>(
  policy: SoftwareRuleArmingInput,
  rules: DenialLists,
  violations: readonly V[],
): V[] {
  const armed = armedDenials(policy, rules)?.rules ?? [];
  return violations.map((violation) => {
    const installed = installedRow(violation.software?.name?.trim() ?? '', violation.software);
    const live = decidingDenial(armed.filter((rule) => matchesSoftwareRule(installed, rule)), () => true);
    if (!live?.since) return violation;
    // A damaged start stays, and counts as now.
    if (Number.isNaN(Date.parse(live.since))) return { ...violation, waitsSince: live.since };
    return withWaitStart(violation, live.since);
  });
}

/**
 * Install-remediation audit actions (#5505 D6).
 *
 * `software_policy_audit.action` is a bare `varchar(50)`
 * (`db/schema/softwarePolicies.ts:142`) written as `action: string` — no enum,
 * no pre-existing const set — so this object IS the registry. Every emitter
 * imports it; no install emit site writes a string literal.
 *
 * Install actions never reuse an uninstall action value: an audit reader must
 * never have to infer which verb an event describes. The older uninstall
 * action strings stay literals; only the uninstall give-up is named, in
 * SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS below.
 */
export const SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS = {
  /** An install was queued for a (policy, device). */
  queued: 'install_queued',
  /** The queued install reported success. */
  succeeded: 'install_succeeded',
  /** The queued install reported failure (one attempt). */
  failed: 'install_failed',
  /** Consecutive attempts exhausted; the install loop guard stopped retrying. */
  gaveUp: 'install_gave_up',
  /**
   * The pass ran to completion and created NO deployment, with nothing having
   * errored — every candidate was skipped (unreachable catalog item, no
   * install target for the device's OS, or a payload id the policy no longer
   * reports missing).
   *
   * Added by #5505 W03. Without it the emit site had to fall back to `queued`
   * for this outcome, which put "an install was queued for this device" in the
   * durable audit trail when nothing was: `action` is the dimension a
   * technician filters on, and the contradiction was visible only by reading
   * details.deploymentsCreated. The reason for each skip travels in
   * details.skipped.
   */
  skipped: 'install_skipped',
} as const;

/**
 * Audit actions of the uninstall verb that have a named constant (#14640 W1).
 * The older uninstall actions are written as literals at their call sites.
 */
export const SOFTWARE_POLICY_UNINSTALL_AUDIT_ACTIONS = {
  /** Consecutive uninstall attempts exhausted; the automatic path stopped. */
  gaveUp: 'remediation_gave_up',
  /**
   * Queued automatic uninstalls were cancelled because a person ended the
   * decision to remove (Clear, Approve, a policy save that disarms, #14736).
   * The `audit_logs` action is `software_policy.` + this value.
   */
  uninstallsCancelled: 'inventory_uninstalls_cancelled',
} as const;

export type SoftwarePolicyInstallAuditAction =
  (typeof SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS)[keyof typeof SOFTWARE_POLICY_INSTALL_AUDIT_ACTIONS];

/** The rules of one list, rebuilt from the known keys. An entry without a name is no rule. */
function normalizeRuleList(raw: unknown): SoftwarePolicyRuleDefinition[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => {
      const name = readOptionalString(entry.name);
      if (!name) {
        return null;
      }

      const rule: SoftwarePolicyRuleDefinition = { name };
      const vendor = readOptionalString(entry.vendor);
      const minVersion = readOptionalString(entry.minVersion);
      const maxVersion = readOptionalString(entry.maxVersion);
      const catalogId = readOptionalString(entry.catalogId);
      const reason = readOptionalString(entry.reason);
      const since = readOptionalString(entry.since);

      if (vendor) rule.vendor = vendor;
      if (minVersion) rule.minVersion = minVersion;
      if (maxVersion) rule.maxVersion = maxVersion;
      if (catalogId) rule.catalogId = catalogId;
      if (reason) rule.reason = reason;
      if (entry.literalName === true) rule.literalName = true;
      // Allowlist-only keys (#7947)
      if (entry.permittedOnly === true) rule.permittedOnly = true;
      // Blocklist-only keys (#8959), also on a denial of an allowlist
      if (entry.autoRemove === true) rule.autoRemove = true;
      // Set by the server on a denial (softwarePolicyRuleLists.stampDenialsSince)
      if (since) rule.since = since;

      return rule;
    })
    .filter((entry): entry is SoftwarePolicyRuleDefinition => entry !== null);
}

export function normalizeSoftwarePolicyRules(rules: unknown): SoftwarePolicyRulesDefinition {
  if (!rules || typeof rules !== 'object') {
    return { software: [], allowUnknown: false };
  }

  const raw = rules as Record<string, unknown>;
  const software = normalizeRuleList(raw.software);
  const approved = normalizeRuleList(raw.approved);
  const denied = normalizeRuleList(raw.denied);

  const rawExecutable = Array.isArray(raw.executable) ? raw.executable : [];
  const executable = rawExecutable
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => {
      const name = readOptionalString(entry.name);
      if (!name) {
        return null;
      }

      const rule: SoftwarePolicyExecutableRule = { name };
      const sha256 = readOptionalString(entry.sha256);
      const signer = readOptionalString(entry.signer);
      const publisher = readOptionalString(entry.publisher);
      const pathGlob = readOptionalString(entry.pathGlob);

      if (sha256) rule.sha256 = sha256;
      if (signer) rule.signer = signer;
      if (publisher) rule.publisher = publisher;
      if (pathGlob) rule.pathGlob = pathGlob;

      return rule;
    })
    .filter((entry): entry is SoftwarePolicyExecutableRule => entry !== null);

  const result: SoftwarePolicyRulesDefinition = {
    software,
    allowUnknown: raw.allowUnknown === true,
  };
  if (approved.length > 0) result.approved = approved;
  if (denied.length > 0) result.denied = denied;
  if (executable.length > 0) {
    result.executable = executable;
  }
  return result;
}

export function matchesSoftwareRule(
  installed: SoftwareInventoryRow,
  rule: SoftwarePolicyRuleDefinition
): boolean {
  if (rule.catalogId && installed.catalogId && installed.catalogId !== rule.catalogId) {
    return false;
  }

  // Bounded wildcard match: rule names are tenant-written with any number
  // of `*`, and this runs for every installed row in a shared worker.
  // A literalName rule (a name taken from inventory) treats `*` as a character.
  if (!matchesRuleName(rule.name, installed.name, { literal: rule.literalName === true })) {
    return false;
  }

  if (rule.vendor && normalizeComparable(installed.vendor ?? '') !== normalizeComparable(rule.vendor)) {
    return false;
  }

  if (rule.minVersion) {
    if (!installed.version) return false;
    if (compareSoftwareVersions(installed.version, rule.minVersion) < 0) return false;
  }

  if (rule.maxVersion) {
    if (!installed.version) return false;
    if (compareSoftwareVersions(installed.version, rule.maxVersion) > 0) return false;
  }

  return true;
}

/**
 * True when a rule limits this title to some versions, so other versions of it
 * may be allowed. The vendor is not compared: publishers rename themselves
 * between versions, and a wrong "true" only cancels an uninstall that the next
 * pass decides again.
 */
export function titleHasVersionRule(
  rules: DenialLists,
  title: { name?: string },
): boolean {
  const name = title.name?.trim();
  if (!name) return false;
  return [...(rules.software ?? []), ...(rules.denied ?? [])].some((rule) =>
    Boolean(rule.minVersion || rule.maxVersion)
    && matchesSoftwareRule(
      { name, version: null, vendor: null, catalogId: null },
      { ...rule, vendor: undefined, minVersion: undefined, maxVersion: undefined },
    ));
}

export function evaluateSoftwareInventory(
  mode: typeof softwarePolicies.$inferSelect.mode,
  rules: SoftwarePolicyRulesDefinition,
  inventory: SoftwareInventoryRow[]
): SoftwarePolicyViolation[] {
  return evaluateSoftwareInventoryDetailed(mode, rules, inventory).violations;
}

/** When a denial started. One without a start is the oldest; a damaged start is the latest, so it never shortens a wait. */
function denialStart(rule: SoftwarePolicyRuleDefinition): number {
  if (!rule.since) return Number.NEGATIVE_INFINITY;
  const time = Date.parse(rule.since);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

/** Of the denials that match one title, the one its finding names: the latest armed one, else the first. */
function decidingDenial(
  matching: SoftwarePolicyRuleDefinition[],
  isArmed: ((rule: SoftwarePolicyRuleDefinition) => boolean) | undefined,
): SoftwarePolicyRuleDefinition | undefined {
  if (!isArmed || matching.length < 2) return matching[0];
  const armed = matching.filter(isArmed);
  if (armed.length === 0) return matching[0];
  return armed.reduce((latest, rule) => (denialStart(rule) > denialStart(latest) ? rule : latest));
}

/**
 * evaluateSoftwareInventory plus the rules that some inventory row matched
 * (#6958 PR E: the service_running bridge needs "inventory matched" per rule,
 * which the violation list only implies for allowlist rules). They are the rule
 * objects of `rules`, never names: two rules can share a name, and a permitted
 * one must not count as the match of a required one.
 *
 * On an allowlist a title that `denied` matches is a critical finding, whatever
 * else matches it and also with `allowUnknown`. `approved` is not read.
 *
 * `isArmed` (`isArmedDenial(policy)`) decides which of several matching denials
 * the finding names. An uninstall needs the rule that its finding names, so
 * pass it wherever the findings are stored or lead to an uninstall.
 */
export function evaluateSoftwareInventoryDetailed(
  mode: typeof softwarePolicies.$inferSelect.mode,
  rules: SoftwarePolicyRulesDefinition,
  reported: SoftwareInventoryRow[],
  options: { isArmed?: (rule: SoftwarePolicyRuleDefinition) => boolean } = {},
): { violations: SoftwarePolicyViolation[]; matchedRules: ReadonlySet<SoftwarePolicyRuleDefinition> } {
  // The agent's row of a SQL Server instance only carries its patch level (#15625). The
  // program is listed under its own name, so a policy judges that one, and only once.
  const inventory = reported.filter((row) => !isSqlServerInstance(row));
  const violations: SoftwarePolicyViolation[] = [];
  const matchedRules = new Set<SoftwarePolicyRuleDefinition>();
  const detectedAt = new Date().toISOString();
  const softwareRules = rules.software ?? [];
  const allowUnknown = rules.allowUnknown === true;
  const found = (installed: SoftwareInventoryRow) => ({
    name: installed.name,
    version: installed.version,
    vendor: installed.vendor,
    catalogId: installed.catalogId ?? null,
  });
  const denialOf = (installed: SoftwareInventoryRow, denials: SoftwarePolicyRuleDefinition[]) => {
    const matching = denials.filter((rule) => matchesSoftwareRule(installed, rule));
    for (const rule of matching) matchedRules.add(rule);
    return decidingDenial(matching, options.isArmed);
  };
  // Every field of softwareRuleIdentity, so that the uninstall can find the rule again.
  const storedDenial = (rule: SoftwarePolicyRuleDefinition, list: DenyingList) => ({
    name: rule.name,
    list,
    vendor: rule.vendor,
    minVersion: rule.minVersion,
    maxVersion: rule.maxVersion,
    catalogId: rule.catalogId,
    literalName: rule.literalName,
    since: rule.since,
    reason: rule.reason,
  });

  if (mode === 'allowlist') {
    for (const installed of inventory) {
      const denial = denialOf(installed, rules.denied ?? []);
      if (denial) {
        violations.push({
          type: 'unauthorized',
          software: found(installed),
          rule: storedDenial(denial, 'denied'),
          severity: 'critical',
          detectedAt,
        });
        continue;
      }
      const allowed = softwareRules.some((rule) => matchesSoftwareRule(installed, rule));
      if (!allowed && !allowUnknown) {
        violations.push({
          type: 'unauthorized',
          software: found(installed),
          severity: 'medium',
          detectedAt,
        });
      }
    }

    for (const rule of softwareRules) {
      const matched = inventory.some((installed) => matchesSoftwareRule(installed, rule));
      if (matched) matchedRules.add(rule);
      // #7947: a permitted title is authorized where installed (the loop
      // above) and asked for nowhere, so its absence is not a violation.
      if (!matched && rule.permittedOnly !== true) {
        violations.push({
          type: 'missing',
          rule: {
            name: rule.name,
            minVersion: rule.minVersion,
            maxVersion: rule.maxVersion,
            // #5505 D9: the install path resolves the catalog item from here.
            // `reason` mirrors the audit-mode branch below, which has always
            // carried it — a `missing` violation dropping it was an oversight.
            catalogId: rule.catalogId,
            reason: rule.reason,
          },
          severity: 'high',
          detectedAt,
        });
      }
    }

    return { violations, matchedRules };
  }

  // Audit mode uses blocklist-style detection but does not auto-remediate. Its
  // findings name no list: they come from no denial, so none can remove.
  for (const installed of inventory) {
    const matchedRule = denialOf(installed, softwareRules);
    if (!matchedRule) continue;

    violations.push({
      type: 'unauthorized',
      software: found(installed),
      rule: mode === 'blocklist'
        ? storedDenial(matchedRule, 'software')
        : {
            name: matchedRule.name,
            minVersion: matchedRule.minVersion,
            maxVersion: matchedRule.maxVersion,
            reason: matchedRule.reason,
          },
      severity: mode === 'blocklist' ? 'critical' : 'medium',
      detectedAt,
    });
  }

  return { violations, matchedRules };
}

export function evaluateSoftwarePolicyAgainstInventory(
  policy: Pick<typeof softwarePolicies.$inferSelect, 'mode' | 'rules'>,
  inventory: SoftwareInventoryRow[],
  options: { isArmed?: (rule: SoftwarePolicyRuleDefinition) => boolean } = {},
): {
  status: Exclude<SoftwarePolicyComplianceStatus, 'unknown'>;
  violations: SoftwarePolicyViolation[];
} {
  const rules = normalizeSoftwarePolicyRules(policy.rules);
  const { violations } = evaluateSoftwareInventoryDetailed(policy.mode, rules, inventory, options);
  return {
    status: violations.length > 0 ? 'violation' : 'compliant',
    violations,
  };
}

export async function getSoftwareInventoryByDeviceIds(
  deviceIds: string[]
): Promise<Map<string, SoftwareInventoryRow[]>> {
  const normalizedDeviceIds = Array.from(
    new Set(deviceIds.filter((id): id is string => typeof id === 'string' && id.length > 0))
  );
  const byDeviceId = new Map<string, SoftwareInventoryRow[]>();
  if (normalizedDeviceIds.length === 0) {
    return byDeviceId;
  }

  for (const deviceId of normalizedDeviceIds) {
    byDeviceId.set(deviceId, []);
  }

  for (const chunk of chunkArray(normalizedDeviceIds)) {
    const rows = await db
      .select({
        deviceId: softwareInventory.deviceId,
        name: softwareInventory.name,
        version: softwareInventory.version,
        vendor: softwareInventory.vendor,
        catalogId: softwareInventory.catalogId,
        kind: softwareInventory.kind,
      })
      .from(softwareInventory)
      .where(inArray(softwareInventory.deviceId, chunk));

    for (const row of rows as DeviceSoftwareInventoryRow[]) {
      const bucket = byDeviceId.get(row.deviceId);
      if (!bucket) continue;
      bucket.push({
        name: row.name,
        version: row.version,
        vendor: row.vendor,
        catalogId: row.catalogId,
        kind: row.kind,
      });
    }
  }

  return byDeviceId;
}

export async function evaluateSoftwarePolicyForDevice(
  policy: typeof softwarePolicies.$inferSelect,
  deviceId: string
): Promise<{
  status: Exclude<SoftwarePolicyComplianceStatus, 'unknown'>;
  violations: SoftwarePolicyViolation[];
}> {
  const inventory = await db
    .select({
      name: softwareInventory.name,
      version: softwareInventory.version,
      vendor: softwareInventory.vendor,
      catalogId: softwareInventory.catalogId,
      kind: softwareInventory.kind,
    })
    .from(softwareInventory)
    .where(eq(softwareInventory.deviceId, deviceId));

  return evaluateSoftwarePolicyAgainstInventory(policy, inventory, { isArmed: isArmedDenial(policy) });
}

/**
 * Optional columns of software_compliance_status, keyed by their
 * SoftwareComplianceUpsertInput field name. Values are FACTORIES, not shared
 * SQL objects, so each generated statement gets its own fragment.
 */
type ComplianceUpsertOptionalKey = keyof SoftwareComplianceUpsertInput
  & ('remediationStatus' | 'installRemediationStatus' | 'installRemediationAttempts' | 'uninstallRemediationAttempts' | 'serviceWatches');

const COMPLIANCE_UPSERT_OPTIONAL_COLUMNS: Record<ComplianceUpsertOptionalKey, () => SQL> = {
  remediationStatus: () => sql`excluded.remediation_status`,
  installRemediationStatus: () => sql`excluded.install_remediation_status`,
  installRemediationAttempts: () => sql`excluded.install_remediation_attempts`,
  uninstallRemediationAttempts: () => sql`excluded.uninstall_remediation_attempts`,
  serviceWatches: () => sql`excluded.service_watches`,
};

const COMPLIANCE_UPSERT_OPTIONAL_KEYS = Object.keys(
  COMPLIANCE_UPSERT_OPTIONAL_COLUMNS
) as ComplianceUpsertOptionalKey[];

export async function upsertSoftwareComplianceStatuses(
  inputs: SoftwareComplianceUpsertInput[]
): Promise<void> {
  if (inputs.length === 0) return;

  const normalized = inputs.filter((input) => (
    typeof input.deviceId === 'string'
    && input.deviceId.length > 0
    && typeof input.policyId === 'string'
    && input.policyId.length > 0
  ));
  if (normalized.length === 0) return;

  const backInForce = sql`${softwareComplianceStatus.outOfForceAt} < excluded.in_force_since`;

  // Group by WHICH optional columns each input actually carries.
  //
  // A bulk onConflictDoUpdate shares ONE `set` clause across its whole chunk,
  // and `excluded.<col>` reads the value of the row this statement tried to
  // insert. So an input that says nothing about a column must not travel in the
  // same statement as one that does — otherwise the silent input's insert-time
  // DEFAULT ('none' / 0) is written over a live value. That is exactly why the
  // original implementation split on "was remediationStatus provided"; this
  // generalises the same split to every optional column and is byte-equivalent
  // for callers that pass only remediationStatus (they still produce the same
  // two groups, with the same set clauses, as before).
  //
  // The membership test is `!== undefined`, NOT truthiness:
  // installRemediationAttempts: 0 is the counter RESET and must be written.
  const byShape = new Map<string, SoftwareComplianceUpsertInput[]>();
  for (const input of normalized) {
    const presentKeys = COMPLIANCE_UPSERT_OPTIONAL_KEYS.filter((key) => input[key] !== undefined);
    const shapeKey = presentKeys.join('|');
    const bucket = byShape.get(shapeKey);
    if (bucket) bucket.push(input);
    else byShape.set(shapeKey, [input]);
  }

  for (const [shapeKey, group] of byShape) {
    const optionalKeys = shapeKey.length > 0
      ? (shapeKey.split('|') as ComplianceUpsertOptionalKey[])
      : [];

    for (const chunk of chunkArray(group)) {
      if (chunk.length === 0) continue;
      await db
        .insert(softwareComplianceStatus)
        .values(chunk.map((input) => {
          const row: Record<string, unknown> = {
            deviceId: input.deviceId,
            policyId: input.policyId,
            status: input.status,
            violations: input.violations,
            lastChecked: input.checkedAt ?? new Date(),
            inForceSince: input.decidedAt ?? input.checkedAt ?? new Date(),
          };
          for (const key of optionalKeys) {
            row[key] = input[key];
          }
          return row as typeof softwareComplianceStatus.$inferInsert;
        }))
        .onConflictDoUpdate({
          target: [softwareComplianceStatus.deviceId, softwareComplianceStatus.policyId],
          set: {
            status: sql`excluded.status`,
            violations: sql`excluded.violations`,
            lastChecked: sql`excluded.last_checked`,
            // forceAfterPass (softwareRemovalWait.ts), on the row as it is now.
            inForceSince: sql`CASE WHEN ${backInForce} THEN excluded.in_force_since ELSE ${softwareComplianceStatus.inForceSince} END`,
            outOfForceAt: sql`CASE WHEN ${backInForce} THEN NULL ELSE ${softwareComplianceStatus.outOfForceAt} END`,
            ...Object.fromEntries(
              optionalKeys.map((key) => [key, COMPLIANCE_UPSERT_OPTIONAL_COLUMNS[key]()])
            ),
          },
        });
    }
  }
}

/**
 * Before a compliance pass writes its rows (#15435): locks them, and marks the
 * rows of the devices that the policy no longer decides as out of force. A pass
 * over some of the devices (`markOthers` false) cannot tell, and marks none.
 *
 * A pass, a scan, a save that switches the policy off, a delete, "remediate
 * now" and the generator of managed policies each write many rows of one policy.
 * They lock them in id order in one statement before the first write (here,
 * markOutOfForce, services/softwareComplianceRowLock.ts), so they wait for each
 * other. So does a cancel of a policy's or a removal's commands. Any other
 * cancel and the reaper of stale commands settle one row for each command, in
 * the order of the commands.
 *
 * The policy comes before its rows. A pass and "remediate now" write audits or
 * rows that refer to the policy after they locked rows, so they take the policy
 * FOR KEY SHARE first. "Keep removing" holds the policy FOR UPDATE and then does
 * wait for rows, when it goes on to a removal (settleAutomaticAttempts,
 * services/softwareRemoval/run.ts). With this order it waits for those two at
 * the policy, before it holds anything they need. The job holds the policy FOR
 * SHARE before its row. The other writers that wait for rows while they hold
 * the policy (the saves, a delete, the generator, Approve and Clear in the
 * inventory, "stop removing") lock it FOR NO KEY UPDATE, which does not stop a
 * reference.
 */
export async function settlePolicyForce(input: {
  policyId: string;
  decidedDeviceIds: readonly string[];
  decidedAt: Date;
  markOthers: boolean;
}): Promise<void> {
  // A pass goes on without a policy that is gone, as its writes then decide.
  await db.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.id, input.policyId)).for('key share');
  const decided = new Set(input.decidedDeviceIds);
  const rows = await db
    .select({
      id: softwareComplianceStatus.id,
      deviceId: softwareComplianceStatus.deviceId,
      inForceSince: softwareComplianceStatus.inForceSince,
      outOfForceAt: softwareComplianceStatus.outOfForceAt,
    })
    .from(softwareComplianceStatus)
    .where(and(
      eq(softwareComplianceStatus.policyId, input.policyId),
      input.markOthers ? undefined : inArray(softwareComplianceStatus.deviceId, [...decided]),
    ))
    .orderBy(asc(softwareComplianceStatus.id))
    .for('update');
  if (!input.markOthers) return;
  // A later pass may have brought a device in that this one did not see yet.
  const gone = rows
    .filter((row) => !row.outOfForceAt && !decided.has(row.deviceId) && !(row.inForceSince && row.inForceSince > input.decidedAt))
    .map((row) => row.id);
  for (const chunk of chunkArray(gone)) {
    await db
      .update(softwareComplianceStatus)
      .set({ outOfForceAt: input.decidedAt })
      .where(inArray(softwareComplianceStatus.id, chunk));
  }
}

/** Locks the rows that match, in id order, and marks them as of now. */
async function markOutOfForce(executor: Pick<SoftwarePolicyTx, 'select' | 'update'>, where: SQL | undefined): Promise<void> {
  await executor
    .select({ id: softwareComplianceStatus.id })
    .from(softwareComplianceStatus)
    .where(where)
    .orderBy(asc(softwareComplianceStatus.id))
    .for('update');
  await executor.update(softwareComplianceStatus).set({ outOfForceAt: new Date() }).where(where);
}

/**
 * A save switched the policy off or on: it is out of force on every device, and
 * comes into force with the next pass. A row that has a mark gets the new time
 * too: a delayed pass that read its devices after the old mark would clear that
 * one. Switching on marks again, so the time in between counts for nothing also
 * when no mark was made or a pass has cleared it.
 *
 * Call it in the save's transaction, after the uninstalls are cancelled. It
 * waits for rows, so the save must not hold the policy FOR UPDATE
 * (settlePolicyForce).
 */
export async function markPolicyOutOfForce(tx: Pick<SoftwarePolicyTx, 'select' | 'update'>, policyId: string): Promise<void> {
  await markOutOfForce(tx, eq(softwareComplianceStatus.policyId, policyId));
}

/**
 * The scan asks this: marks the rows without a mark of each policy that is off,
 * whoever switched it off.
 */
export async function markInactivePoliciesOutOfForce(): Promise<void> {
  await markOutOfForce(db, and(
    isNull(softwareComplianceStatus.outOfForceAt),
    inArray(
      softwareComplianceStatus.policyId,
      db.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.isActive, false)),
    ),
  ));
}

export async function upsertSoftwareComplianceStatus(params: {
  deviceId: string;
  policyId: string;
  status: SoftwarePolicyComplianceStatus;
  violations: SoftwarePolicyViolation[];
  remediationStatus?: 'none' | 'pending' | 'in_progress' | 'completed' | 'failed';
}): Promise<void> {
  await upsertSoftwareComplianceStatuses([{
    deviceId: params.deviceId,
    policyId: params.policyId,
    status: params.status,
    violations: params.violations,
    checkedAt: new Date(),
    remediationStatus: params.remediationStatus,
  }]);
}

export async function recordSoftwarePolicyAudit(input: {
  // Dual-owner audit (#2126): a device-level event under a partner-wide policy
  // carries BOTH the device's orgId (org-admin visibility) and the policy's
  // partnerId (partner-admin visibility); policy-level events carry whichever
  // axis owns the policy. At least one must be set (DB CHECK enforces it).
  orgId: string | null;
  partnerId?: string | null;
  policyId?: string | null;
  deviceId?: string | null;
  action: string;
  actor: 'user' | 'system' | 'ai';
  actorId?: string | null;
  details?: Record<string, unknown> | null;
}): Promise<void> {
  try {
    if (!input.orgId && !input.partnerId) {
      throw new Error('software policy audit requires at least one owner axis (orgId or partnerId)');
    }
    // Deliberately no savepoint (#11225): most callers fire this without awaiting.
    // A savepoint would delay the insert by a round trip, past the caller's commit
    // or into its next statements. A failed insert still fails the caller's commit.
    await db.insert(softwarePolicyAudit).values({
      orgId: input.orgId,
      partnerId: input.partnerId ?? null,
      policyId: input.policyId ?? null,
      deviceId: input.deviceId ?? null,
      action: input.action,
      actor: input.actor,
      actorId: input.actorId ?? null,
      details: input.details ?? null,
    });
  } catch (err) {
    // Audit rows exist for accountability — losing one silently defeats the
    // point, so surface to Sentry (mirrors auditService's exhausted-retry
    // posture) in addition to the structured log.
    console.error('[softwarePolicyService] Failed to write policy audit record', {
      orgId: input.orgId,
      partnerId: input.partnerId,
      policyId: input.policyId,
      deviceId: input.deviceId,
      action: input.action,
      error: err,
    });
    captureException(err);
  }
}

type SoftwarePolicyTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Revokes live PAM elevations minted by this policy's matches and requests
 * device-side cleanup. Call inside the same transaction as the policy's
 * deactivation/deletion (REST PATCH/DELETE and the AI tool both do).
 */
export async function cleanupSoftwarePolicyElevations(
  tx: SoftwarePolicyTx,
  policyId: string,
): Promise<number> {
  const result = await tx.execute<{ id: string }>(sql`
    WITH matching AS (
      SELECT id
      FROM elevation_requests
      WHERE software_policy_match_id = ${policyId}
        AND status IN ('approved', 'auto_approved', 'actuating')
      FOR UPDATE
    )
    UPDATE elevation_requests AS request
    SET status = 'revoked',
        revoked_at = now(),
        revision = request.revision + 1,
        updated_at = now()
    FROM matching
    WHERE request.id = matching.id
      AND request.status IN ('approved', 'auto_approved', 'actuating')
    RETURNING request.id
  `);
  const rows = (result as { rows?: Array<{ id: string }> }).rows ?? (result as unknown as Array<{ id: string }>);
  for (const row of rows) {
    try {
      await requestPamCleanup(tx, {
        elevationRequestId: row.id,
        cause: 'policy_removed',
      });
    } catch (err) {
      // No pam_actuations row: the grant was approved but never actuated, so
      // nothing reached the device and the revoke above is the whole cleanup
      // (the expiry enforcer's reading, jobs/pamJobs.ts). Any other failure
      // rolls the caller's transaction back.
      if (!(err instanceof PamActuationNotFoundError)) throw err;
    }
  }
  return rows.length;
}
