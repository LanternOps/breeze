import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { testRegexBounded } from '@breeze/shared/validators';
import { db } from '../db';
import {
  auditBaselines,
  auditBaselineResults,
  auditPolicyStates,
  devices,
  organizations,
} from '../db/schema';
import { publishEvent } from './eventBus';
import { notHoldingOrgCondition } from './unassignedPool/selectorPredicate';

/** Hard stop for one `regex` rule match (see matchesExpected). */
const AUDIT_REGEX_TIMEOUT_MS = 100;
/**
 * Total match time all `regex` rules of one comparison may use. Once spent,
 * the remaining regex rules are reported as not evaluated without running,
 * so a baseline with many slow rules cannot multiply the per-rule stop.
 * Only time spent matching is charged (helper start-up is not), so a cold
 * helper does not take turns away from ordinary rules.
 */
const AUDIT_REGEX_BUDGET_PER_COMPARISON_MS = 250;
/**
 * Upper bound on the wall-clock time one comparison spends in `regex` rules,
 * start-up included, so a helper that keeps restarting slowly cannot hold
 * the thread either. Generous: a cold start takes tens of milliseconds.
 */
const AUDIT_REGEX_WALL_CAP_PER_COMPARISON_MS = 1_000;

/** State shared by the `regex` rules of one comparison. */
interface RegexBudget {
  remainingMs: number;
  /** performance.now() after which no further regex rule is started. */
  wallDeadline: number;
  /** The matcher answered `unavailable`; do not call it again this comparison. */
  matcherUnavailable: boolean;
  /** Rules that could not run, by cause; logged once per comparison. */
  notEvaluated: Record<'timeout' | 'budget' | 'unavailable', number>;
}

/** A rule outcome: matched, did not match, or could not be evaluated. */
type RuleOutcome = boolean | 'not_evaluated';

export type AuditBaselineOsType = 'windows' | 'macos' | 'linux';
export type AuditBaselineProfile = 'cis_l1' | 'cis_l2' | 'custom';

export interface AuditDeviation {
  setting: string;
  expected: unknown;
  actual: unknown;
  /**
   * `not_evaluated`: the rule could not run this time (a `regex` rule that hit
   * its stop, the comparison's time budget was spent, or the matcher was
   * unavailable). It is listed for visibility but is not a drift.
   */
  reason: 'missing' | 'mismatch' | 'not_evaluated';
}

interface RuleExpected {
  op: 'equals' | 'in' | 'includes' | 'gte' | 'lte' | 'regex';
  value?: unknown;
  values?: unknown[];
}

interface AuditComparisonResult {
  /** No `missing` or `mismatch` deviation among the rules that ran. */
  compliant: boolean;
  /** Share of the rules that ran which matched (100 when none ran). */
  score: number;
  deviations: AuditDeviation[];
  /** Rules reported as `not_evaluated`. */
  notEvaluated: number;
}

type BaselineTemplate = {
  name: string;
  osType: AuditBaselineOsType;
  profile: Exclude<AuditBaselineProfile, 'custom'>;
  settings: Record<string, unknown>;
};

export const DEFAULT_AUDIT_BASELINE_TEMPLATES: BaselineTemplate[] = [
  {
    name: 'CIS L1 Audit Baseline (Windows)',
    osType: 'windows',
    profile: 'cis_l1',
    settings: {
      'auditpol:logon': 'success_and_failure',
      'auditpol:account lockout': 'success_and_failure',
      'auditpol:security state change': 'success',
      'auditpol:system integrity': 'success_and_failure',
    },
  },
  {
    name: 'CIS L2 Audit Baseline (Windows)',
    osType: 'windows',
    profile: 'cis_l2',
    settings: {
      'auditpol:logon': 'success_and_failure',
      'auditpol:account lockout': 'success_and_failure',
      'auditpol:security state change': 'success',
      'auditpol:process creation': 'success_and_failure',
      'auditpol:credential validation': 'success_and_failure',
    },
  },
  {
    name: 'CIS L1 Audit Baseline (macOS)',
    osType: 'macos',
    profile: 'cis_l1',
    settings: {
      'audit_control.flags': { op: 'includes', value: 'lo' },
      'audit_control.naflags': { op: 'includes', value: 'lo' },
      'audit_control.policy': { op: 'includes', value: 'cnt' },
      'audit_control.filesz': { op: 'gte', value: 5 },
    },
  },
  {
    name: 'CIS L2 Audit Baseline (macOS)',
    osType: 'macos',
    profile: 'cis_l2',
    settings: {
      'audit_control.flags': { op: 'includes', value: 'aa' },
      'audit_control.naflags': { op: 'includes', value: 'lo' },
      'audit_control.policy': { op: 'includes', value: 'cnt' },
      'audit_control.filesz': { op: 'gte', value: 10 },
    },
  },
  {
    name: 'CIS L1 Audit Baseline (Linux)',
    osType: 'linux',
    profile: 'cis_l1',
    settings: {
      'auditd.enabled': true,
      'auditd.failure_mode': { op: 'in', values: ['single', '1'] },
      'auditd.max_log_file_action': { op: 'in', values: ['keep_logs', 'rotate'] },
      'auditd.space_left_action': { op: 'in', values: ['email', 'syslog', 'single'] },
    },
  },
  {
    name: 'CIS L2 Audit Baseline (Linux)',
    osType: 'linux',
    profile: 'cis_l2',
    settings: {
      'auditd.enabled': true,
      'auditd.failure_mode': { op: 'in', values: ['single', '2', 'panic'] },
      'auditd.max_log_file_action': 'keep_logs',
      'auditd.space_left_action': { op: 'in', values: ['email', 'single', 'halt'] },
      'auditd.admin_space_left_action': { op: 'in', values: ['single', 'halt'] },
    },
  },
];

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

function normalizeSettings(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const settings: Record<string, unknown> = {};
  for (const [key, settingValue] of Object.entries(value)) {
    const normalized = normalizeKey(key);
    if (!normalized) continue;
    settings[normalized] = settingValue;
  }

  return settings;
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableNormalize);
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, stableNormalize(child)] as const);
    return Object.fromEntries(entries);
  }

  return value;
}

function deepEquals(left: unknown, right: unknown): boolean {
  return JSON.stringify(stableNormalize(left)) === JSON.stringify(stableNormalize(right));
}

function asRuleExpected(value: unknown): RuleExpected | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  const candidate = value as Partial<RuleExpected>;
  if (!candidate.op) {
    return null;
  }

  if (!['equals', 'in', 'includes', 'gte', 'lte', 'regex'].includes(candidate.op)) {
    return null;
  }

  if (candidate.op === 'in' && !Array.isArray(candidate.values)) {
    console.warn(`[auditBaseline] asRuleExpected: op 'in' missing values array`);
    return null;
  }

  if (candidate.op !== 'in' && candidate.value === undefined) {
    console.warn(`[auditBaseline] asRuleExpected: op '${candidate.op}' missing value`);
    return null;
  }

  return candidate as RuleExpected;
}

function matchesExpected(actual: unknown, expected: unknown, regexBudget: RegexBudget): RuleOutcome {
  const rule = asRuleExpected(expected);
  if (!rule) {
    return deepEquals(actual, expected);
  }

  switch (rule.op) {
    case 'equals':
      return deepEquals(actual, rule.value);
    case 'in': {
      const values = Array.isArray(rule.values) ? rule.values : [];
      return values.some((value) => deepEquals(actual, value));
    }
    case 'includes': {
      if (Array.isArray(actual)) {
        return actual.some((value) => deepEquals(value, rule.value));
      }
      if (typeof actual === 'string' && typeof rule.value === 'string') {
        return actual.toLowerCase().includes(rule.value.toLowerCase());
      }
      return false;
    }
    case 'gte': {
      const actualNum = Number(actual);
      const expectedNum = Number(rule.value);
      return Number.isFinite(actualNum) && Number.isFinite(expectedNum) && actualNum >= expectedNum;
    }
    case 'lte': {
      const actualNum = Number(actual);
      const expectedNum = Number(rule.value);
      return Number.isFinite(actualNum) && Number.isFinite(expectedNum) && actualNum <= expectedNum;
    }
    case 'regex': {
      if (typeof actual !== 'string' || typeof rule.value !== 'string') {
        return false;
      }
      // The pattern is written by the tenant and the subject is reported by a
      // device, and this runs on threads that serve every organisation (the
      // drift evaluator, the command-result route). The match therefore runs
      // on a helper thread that is stopped at the deadline. A rule that could
      // not run is reported as not evaluated rather than as a drift; an
      // invalid pattern is still a mismatch.
      if (regexBudget.matcherUnavailable) {
        regexBudget.notEvaluated.unavailable += 1;
        return 'not_evaluated';
      }
      const timeoutMs = Math.min(AUDIT_REGEX_TIMEOUT_MS, regexBudget.remainingMs);
      if (timeoutMs <= 0 || performance.now() >= regexBudget.wallDeadline) {
        regexBudget.notEvaluated.budget += 1;
        return 'not_evaluated';
      }
      const outcome = testRegexBounded(rule.value, 'i', [actual], timeoutMs);
      switch (outcome.status) {
        case 'done':
          regexBudget.remainingMs -= Math.max(outcome.elapsedMs, 0);
          return outcome.matches[0] === true;
        case 'timeout':
          regexBudget.remainingMs -= timeoutMs;
          regexBudget.notEvaluated.timeout += 1;
          return 'not_evaluated';
        case 'invalid':
          return false;
        default:
          regexBudget.matcherUnavailable = true;
          regexBudget.notEvaluated.unavailable += 1;
          return 'not_evaluated';
      }
    }
    default:
      return false;
  }
}

export function compareAuditPolicySettings(
  actualInput: unknown,
  expectedInput: unknown
): AuditComparisonResult {
  const actual = normalizeSettings(actualInput);
  const expected = normalizeSettings(expectedInput);

  const deviations: AuditDeviation[] = [];
  const expectedEntries = Object.entries(expected);
  const regexBudget: RegexBudget = {
    remainingMs: AUDIT_REGEX_BUDGET_PER_COMPARISON_MS,
    wallDeadline: performance.now() + AUDIT_REGEX_WALL_CAP_PER_COMPARISON_MS,
    matcherUnavailable: false,
    notEvaluated: { timeout: 0, budget: 0, unavailable: 0 },
  };
  let notEvaluated = 0;

  for (const [setting, expectedValue] of expectedEntries) {
    if (!(setting in actual)) {
      deviations.push({
        setting,
        expected: expectedValue,
        actual: null,
        reason: 'missing',
      });
      continue;
    }

    const actualValue = actual[setting];
    const outcome = matchesExpected(actualValue, expectedValue, regexBudget);
    if (outcome !== true) {
      if (outcome === 'not_evaluated') notEvaluated += 1;
      deviations.push({
        setting,
        expected: expectedValue,
        actual: actualValue,
        reason: outcome === 'not_evaluated' ? 'not_evaluated' : 'mismatch',
      });
    }
  }

  if (notEvaluated > 0) {
    const { timeout, budget, unavailable } = regexBudget.notEvaluated;
    console.warn(
      `[auditBaseline] ${notEvaluated} regex rule(s) not evaluated in one comparison (stopped: ${timeout}, budget spent: ${budget}, matcher unavailable: ${unavailable})`,
    );
  }

  const evaluated = expectedEntries.length - notEvaluated;
  const drifted = deviations.length - notEvaluated;
  const score = evaluated === 0
    ? 100
    : Math.max(0, Math.round(((evaluated - drifted) / evaluated) * 100));

  return {
    compliant: drifted === 0,
    score,
    deviations,
    notEvaluated,
  };
}

export function getTemplateSettings(
  osType: AuditBaselineOsType,
  profile: Exclude<AuditBaselineProfile, 'custom'>
): Record<string, unknown> {
  const template = DEFAULT_AUDIT_BASELINE_TEMPLATES.find((candidate) => {
    return candidate.osType === osType && candidate.profile === profile;
  });

  return template?.settings ?? {};
}

export async function seedDefaultAuditBaselines(): Promise<{ created: number }> {
  // Quick Support exclusion: this enumerates EVERY organization and seeds a
  // baseline row into each. The hidden per-partner 'quick_support' org holds
  // ephemeral devices — a stranger's personal machine borrowed for one
  // ~20-minute session — and stays inside technicians' accessibleOrgIds for RLS
  // reasons, so it is not filtered for us. Seeding it would give a throwaway org
  // a permanent audit-baseline corpus and make its devices eligible for
  // audit-policy collection sweeps.
  const orgRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    // Nor the holding org for devices waiting to be assigned.
    .where(and(ne(organizations.type, 'quick_support'), notHoldingOrgCondition()));
  if (orgRows.length === 0) {
    return { created: 0 };
  }

  // Check which org+osType+profile combos already have baselines
  const existing = await db
    .select({
      orgId: auditBaselines.orgId,
      osType: auditBaselines.osType,
      profile: auditBaselines.profile,
    })
    .from(auditBaselines);

  const existingKeys = new Set(
    existing.map((e) => `${e.orgId}:${e.osType}:${e.profile}`)
  );

  const values = orgRows.flatMap((org) =>
    DEFAULT_AUDIT_BASELINE_TEMPLATES
      .filter((template) => !existingKeys.has(`${org.id}:${template.osType}:${template.profile}`))
      .map((template) => ({
        orgId: org.id,
        name: template.name,
        osType: template.osType,
        profile: template.profile,
        settings: template.settings,
        isActive: false,
        createdBy: null,
      }))
  );

  if (values.length === 0) {
    return { created: 0 };
  }

  const inserted = await db
    .insert(auditBaselines)
    .values(values)
    .returning({ id: auditBaselines.id });

  return { created: inserted.length };
}

export interface CollectAuditPolicyPayload {
  osType?: string;
  collectedAt?: string;
  settings?: Record<string, unknown>;
  raw?: Record<string, unknown>;
}

export async function insertAuditPolicyState(
  deviceId: string,
  payload: CollectAuditPolicyPayload
): Promise<typeof auditPolicyStates.$inferSelect> {
  const [device] = await db
    .select({ id: devices.id, orgId: devices.orgId, osType: devices.osType })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) {
    throw new Error('Device not found');
  }

  const now = new Date();
  const collectedAt = typeof payload.collectedAt === 'string'
    ? new Date(payload.collectedAt)
    : now;

  const [state] = await db
    .insert(auditPolicyStates)
    .values({
      orgId: device.orgId,
      deviceId: device.id,
      osType: payload.osType ?? device.osType,
      settings: normalizeSettings(payload.settings),
      raw: payload.raw ?? null,
      collectedAt: Number.isNaN(collectedAt.getTime()) ? now : collectedAt,
    })
    .returning();

  if (!state) {
    throw new Error('Failed to persist audit policy state');
  }

  return state;
}

/** Whether stored deviations include a rule that ran and drifted (not only rules that could not run). */
function hasObservedDrift(deviations: unknown): boolean {
  return Array.isArray(deviations) && deviations.some((deviation) => (
    (deviation as { reason?: unknown } | null)?.reason !== 'not_evaluated'
  ));
}

/** The observed drift in stored or new deviations, comparable whatever the order of keys and entries. */
function driftFingerprint(deviations: unknown): string {
  if (!Array.isArray(deviations)) return '';
  return deviations
    .filter((deviation) => hasObservedDrift([deviation]))
    .map((deviation) => JSON.stringify(stableNormalize(deviation)))
    .sort()
    .join();
}

/**
 * The latest result is non-compliant. True when that verdict rests on drift
 * a pass observed: the latest result itself recorded drift, or it carried the
 * verdict forward from a pass in which a rule could not run, and the latest
 * earlier result that was not carried forward (one recording drift, or a
 * compliant one) recorded drift.
 */
async function driftPrecedesNonCompliantVerdict(
  deviceId: string,
  baselineId: string,
  previousDeviations: unknown,
): Promise<boolean> {
  if (hasObservedDrift(previousDeviations)) return true;
  const [conclusive] = await db
    .select({
      compliant: auditBaselineResults.compliant,
      deviations: auditBaselineResults.deviations,
    })
    .from(auditBaselineResults)
    .where(and(
      eq(auditBaselineResults.deviceId, deviceId),
      eq(auditBaselineResults.baselineId, baselineId),
      sql`(${auditBaselineResults.compliant} OR (
        jsonb_typeof(${auditBaselineResults.deviations}) = 'array'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(${auditBaselineResults.deviations}) AS d
          WHERE d->>'reason' IS DISTINCT FROM 'not_evaluated'
        )
      ))`,
    ))
    .orderBy(desc(auditBaselineResults.checkedAt))
    .limit(1);
  return Boolean(conclusive && !conclusive.compliant && hasObservedDrift(conclusive.deviations));
}

async function evaluatePolicyStateAgainstBaseline(
  state: typeof auditPolicyStates.$inferSelect,
  baseline: typeof auditBaselines.$inferSelect
): Promise<typeof auditBaselineResults.$inferSelect> {
  const comparison = compareAuditPolicySettings(state.settings, baseline.settings);
  const checkedAt = new Date();

  const [previous] = await db
    .select({
      compliant: auditBaselineResults.compliant,
      score: auditBaselineResults.score,
      deviations: auditBaselineResults.deviations,
      checkedAt: auditBaselineResults.checkedAt,
    })
    .from(auditBaselineResults)
    .where(and(
      eq(auditBaselineResults.deviceId, state.deviceId),
      eq(auditBaselineResults.baselineId, baseline.id),
    ))
    .orderBy(desc(auditBaselineResults.checkedAt))
    .limit(1);

  // A pass in which some rule could not run, and no rule that ran drifted,
  // proves neither drift nor remediation: keep the previous verdict and score
  // and publish nothing. A first pass has nothing to keep, and compliance it
  // has not shown is not recorded: it is non-compliant, scored by the share
  // of all rules that ran and matched.
  const inconclusive = comparison.compliant && comparison.notEvaluated > 0;
  let compliant = comparison.compliant;
  let score = comparison.score;
  if (inconclusive) {
    if (previous) {
      compliant = previous.compliant;
      score = previous.score;
    } else {
      const totalRules = Object.keys(normalizeSettings(baseline.settings)).length;
      compliant = false;
      score = totalRules === 0
        ? 0
        : Math.round(((totalRules - comparison.notEvaluated) / totalRules) * 100);
    }
  }
  // Remediation needs evidence that drift was seen: a first pass in which a
  // rule could not run is stored non-compliant without any drift.
  const remediated = !inconclusive
    && comparison.compliant
    && Boolean(previous && !previous.compliant)
    && await driftPrecedesNonCompliantVerdict(state.deviceId, baseline.id, previous!.deviations);

  const [result] = await db
    .insert(auditBaselineResults)
    .values({
      orgId: state.orgId,
      deviceId: state.deviceId,
      baselineId: baseline.id,
      compliant,
      score,
      deviations: comparison.deviations,
      checkedAt,
      remediatedAt: remediated ? checkedAt : null,
    })
    .returning();

  if (!result) {
    throw new Error('Failed to persist audit baseline result');
  }

  // The evaluator runs every hour: a device that still fails in the same way is not announced again.
  const newDrift = !comparison.compliant && (
    !previous
    || previous.compliant
    || driftFingerprint(previous.deviations) !== driftFingerprint(comparison.deviations)
  );

  try {
    if (newDrift) {
      await publishEvent(
        'compliance.audit_deviation',
        state.orgId,
        {
          baselineId: baseline.id,
          deviceId: state.deviceId,
          score: comparison.score,
          deviations: comparison.deviations,
        },
        'audit-baseline-evaluator'
      );
    } else if (remediated) {
      await publishEvent(
        'compliance.audit_remediated',
        state.orgId,
        {
          baselineId: baseline.id,
          deviceId: state.deviceId,
          score: comparison.score,
        },
        'audit-baseline-evaluator'
      );
    }
  } catch (err) {
    console.error(`[auditBaseline] publishEvent failed for device ${state.deviceId}, baseline ${baseline.id}:`, err);
  }

  return result;
}

export async function evaluateLatestAuditPolicyForDevice(deviceId: string): Promise<typeof auditBaselineResults.$inferSelect | null> {
  const [state] = await db
    .select()
    .from(auditPolicyStates)
    .where(eq(auditPolicyStates.deviceId, deviceId))
    .orderBy(desc(auditPolicyStates.collectedAt))
    .limit(1);

  if (!state) {
    return null;
  }

  const [baseline] = await db
    .select()
    .from(auditBaselines)
    .where(and(
      eq(auditBaselines.orgId, state.orgId),
      eq(auditBaselines.osType, state.osType),
      eq(auditBaselines.isActive, true),
    ))
    .orderBy(desc(auditBaselines.updatedAt), desc(auditBaselines.createdAt))
    .limit(1);

  if (!baseline) {
    return null;
  }

  return evaluatePolicyStateAgainstBaseline(state, baseline);
}

export async function evaluateAuditBaselineDrift(options: { orgId?: string } = {}): Promise<{
  evaluated: number;
  compliant: number;
  nonCompliant: number;
}> {
  const latestStateTimestamps = db
    .select({
      deviceId: auditPolicyStates.deviceId,
      latestCollectedAt: sql<Date>`max(${auditPolicyStates.collectedAt})`.as('latest_collected_at'),
    })
    .from(auditPolicyStates)
    .where(options.orgId ? eq(auditPolicyStates.orgId, options.orgId) : undefined)
    .groupBy(auditPolicyStates.deviceId)
    .as('latest_audit_policy_states');

  const latestStatesRows = await db
    .select({ state: auditPolicyStates })
    .from(auditPolicyStates)
    .innerJoin(latestStateTimestamps, and(
      eq(auditPolicyStates.deviceId, latestStateTimestamps.deviceId),
      eq(auditPolicyStates.collectedAt, latestStateTimestamps.latestCollectedAt),
    ));

  const latestStates = latestStatesRows.map((row) => row.state);

  const activeBaselines = options.orgId
    ? await db
      .select()
      .from(auditBaselines)
      .where(and(eq(auditBaselines.orgId, options.orgId), eq(auditBaselines.isActive, true)))
      .orderBy(desc(auditBaselines.updatedAt), desc(auditBaselines.createdAt))
    : await db
      .select()
      .from(auditBaselines)
      .where(eq(auditBaselines.isActive, true))
      .orderBy(desc(auditBaselines.updatedAt), desc(auditBaselines.createdAt));

  const baselineByOrgOs = new Map<string, typeof auditBaselines.$inferSelect>();
  for (const baseline of activeBaselines) {
    const key = `${baseline.orgId}:${baseline.osType}`;
    if (!baselineByOrgOs.has(key)) {
      baselineByOrgOs.set(key, baseline);
    }
  }

  let evaluated = 0;
  let compliant = 0;
  let nonCompliant = 0;

  for (const state of latestStates) {
    const baseline = baselineByOrgOs.get(`${state.orgId}:${state.osType}`);
    if (!baseline) continue;

    const result = await evaluatePolicyStateAgainstBaseline(state, baseline);
    evaluated++;
    if (result.compliant) {
      compliant++;
    } else {
      nonCompliant++;
    }
  }

  return {
    evaluated,
    compliant,
    nonCompliant,
  };
}

export async function processCollectedAuditPolicyCommandResult(
  deviceId: string,
  stdout?: string
): Promise<{
  state: typeof auditPolicyStates.$inferSelect;
  evaluation: typeof auditBaselineResults.$inferSelect | null;
} | null> {
  if (!stdout) {
    console.warn(`[auditBaseline] processCollectedAuditPolicyCommandResult: no stdout for device ${deviceId}`);
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    console.error(`[auditBaseline] processCollectedAuditPolicyCommandResult: JSON parse error for device ${deviceId}:`, err);
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn(`[auditBaseline] processCollectedAuditPolicyCommandResult: unexpected shape (${typeof parsed}) for device ${deviceId}`);
    return null;
  }

  const payload = parsed as CollectAuditPolicyPayload;
  const state = await insertAuditPolicyState(deviceId, payload);
  const evaluation = await evaluateLatestAuditPolicyForDevice(deviceId);

  return { state, evaluation };
}
