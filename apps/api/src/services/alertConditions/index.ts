/**
 * Alert Condition Evaluator
 *
 * Modular handler registry for evaluating JSONB conditions from alert templates
 * against device metrics and monitoring data. Supports threshold conditions,
 * offline detection, event log conditions, service/process stopped conditions,
 * process resource conditions, bandwidth, disk I/O, network errors,
 * patch compliance, cert expiry, and compound AND/OR logic.
 */

import { interpolateAlertTemplate, type EvidenceCursor } from '@breeze/shared';
import { conditionRegistry } from './registry';
import { getLatestMetric, normalizeMetricName, getOperatorDisplay } from './utils';

// Register all built-in handlers
import { thresholdHandler } from './handlers/threshold';
import { offlineHandler } from './handlers/offline';
import { eventLogHandler } from './handlers/eventLog';
import { serviceHandler } from './handlers/service';
import { processHandler } from './handlers/process';
import { processCpuHighHandler, processMemoryHighHandler } from './handlers/processResource';
import { bandwidthHighHandler } from './handlers/bandwidthHigh';
import { diskIoHighHandler } from './handlers/diskIoHigh';
import { networkErrorsHandler } from './handlers/networkErrors';
import { patchComplianceHandler } from './handlers/patchCompliance';
import { certExpiryHandler } from './handlers/certExpiry';
// W04 coverage kinds (#5287 / #5291).
import { antivirusHandler } from './handlers/antivirus';
import { softwarePresenceHandler } from './handlers/softwarePresence';
import { backupContinuityHandler } from './handlers/backupContinuity';
import { scriptMonitorHandler } from './handlers/scriptMonitor';
import { networkCheckHandler } from './handlers/networkCheck';
import { hardwareHealthHandler } from './handlers/hardwareHealth';
import { timeSyncHandler } from './handlers/timeSync';
import { containerImageCurrencyHandler } from './handlers/containerImageCurrency';
import { diskRunwayHandler } from './handlers/diskRunway';

conditionRegistry.register(thresholdHandler);
conditionRegistry.register(offlineHandler);
conditionRegistry.register(eventLogHandler);
conditionRegistry.register(serviceHandler);
conditionRegistry.register(processHandler);
conditionRegistry.register(processCpuHighHandler);
conditionRegistry.register(processMemoryHighHandler);
conditionRegistry.register(bandwidthHighHandler);
conditionRegistry.register(diskIoHighHandler);
conditionRegistry.register(networkErrorsHandler);
conditionRegistry.register(patchComplianceHandler);
conditionRegistry.register(certExpiryHandler);
conditionRegistry.register(antivirusHandler);
conditionRegistry.register(softwarePresenceHandler);
conditionRegistry.register(backupContinuityHandler);
conditionRegistry.register(scriptMonitorHandler);
conditionRegistry.register(networkCheckHandler);
conditionRegistry.register(hardwareHealthHandler);
conditionRegistry.register(timeSyncHandler);
conditionRegistry.register(containerImageCurrencyHandler);
conditionRegistry.register(diskRunwayHandler);

// Re-export types for backward compatibility
export type {
  SubjectEvidence,
  SubjectStatus,
  HardwareHealthCondition,
  HardwareHealthComponentFilter,
  TimeSyncCondition,
  ContainerImageCurrencyCondition,
  DiskRunwayCondition,
  ComparisonOperator,
  MetricName,
  ThresholdCondition,
  OfflineCondition,
  EventLogCondition,
  ServiceCondition,
  ProcessCondition,
  ProcessResourceCondition,
  BandwidthHighCondition,
  DiskIoHighCondition,
  NetworkErrorsCondition,
  PatchComplianceCondition,
  CertExpiryCondition,
  AntivirusCondition,
  SoftwarePresenceCondition,
  BackupContinuityCondition,
  ScriptMonitorCondition,
  NetworkCheckCondition,
  AlertCondition,
  ConditionGroup,
  RootCondition,
  EvaluationResult,
  ConditionResult,
  ConditionEvalContext
} from './types';

// Re-export utilities
export { conditionRegistry } from './registry';
export { compareValue, getOperatorDisplay, normalizeMetricName, METRIC_NAME_MAP } from './utils';

// Type imports for internal use
import type {
  AlertCondition,
  ConditionGroup,
  RootCondition,
  EvaluationResult,
  ThresholdCondition,
  SubjectEvidence,
  ConditionTemplateValues,
} from './types';

export interface EvaluateOptions {
  cursors?: Record<string, EvidenceCursor>;
  side?: 'trigger' | 'resolve';
  /** Applies to evidence leaves without a stored cursor. */
  legacyIngestedBefore?: Date;
}

function normalizeConditions(conditions: unknown): RootCondition | undefined {
  if (Array.isArray(conditions)) {
    return { logic: 'and', conditions: conditions as AlertCondition[] };
  }
  return conditions && typeof conditions === 'object' ? conditions as RootCondition : undefined;
}

export function evidenceLeafPaths(conditions: unknown): string[] {
  const root = normalizeConditions(conditions);
  if (!root) return [];
  const paths: string[] = [];
  const visit = (condition: RootCondition, path: string): void => {
    if (isConditionGroup(condition)) {
      condition.conditions.forEach((child, i) => visit(child, path === 'root' ? String(i) : `${path}.${i}`));
    } else if (conditionRegistry.get(condition.type)?.evidence === true) {
      paths.push(path);
    }
  };
  visit(root, 'root');
  return paths;
}

function isConditionGroup(condition: RootCondition): condition is ConditionGroup {
  return 'logic' in condition && 'conditions' in condition;
}

/**
 * A leaf's contribution toward `context.actualValue`, recorded in TREE ORDER
 * (left-to-right, depth-first) — never completion order. Sibling leaves under
 * a group are evaluated via `Promise.all`, so whichever settles first is not
 * a stable choice; the slot for each leaf is reserved SYNCHRONOUSLY, before
 * its `await`, so array position always matches the condition tree's own
 * left-to-right order regardless of which leaf's async work finishes first.
 */
type LeafActualValueCandidate = {
  /** The leaf condition's own `type`, e.g. 'threshold' | 'patch_compliance'. */
  type?: string;
  actualValue?: number;
  passed?: boolean;
  templateValues?: ConditionTemplateValues;
};

type EvaluationAccumulator = {
  evidenceWatermarks: Record<string, EvidenceCursor>;
  met: string[];
  notMet: string[];
  /** Filled in by pickPrimaryActualValue() after the whole tree resolves. */
  primaryActualValue?: number;
  leafActualValues: LeafActualValueCandidate[];
  sawUnknown?: boolean;
  subjects?: SubjectEvidence[];
};

/**
 * Deterministically picks the leaf whose actualValue should drive
 * `context.actualValue`, from candidates recorded in tree order (#6932
 * follow-up: `results.primaryActualValue` used to be set by whichever
 * sibling leaf's Promise settled FIRST under `Promise.all`, which is
 * non-deterministic for a composite mixing e.g. hardware_health with a
 * threshold leaf). Threshold/metric leaves win when present — that is the
 * shape every pre-existing composite alert's template was written against
 * (#1980) — so this must render identically to before this whole class of
 * kind ever existed. Otherwise, first leaf in tree order wins.
 */
function pickPrimaryActualValue(candidates: LeafActualValueCandidate[]): number | undefined {
  for (const c of candidates) {
    if ((c.type === 'threshold' || c.type === 'metric') && typeof c.actualValue === 'number') {
      return c.actualValue;
    }
  }
  for (const c of candidates) {
    if (typeof c.actualValue === 'number') return c.actualValue;
  }
  return undefined;
}

/**
 * The template values that fill the alert copy, merged across leaves: leaves
 * that passed first, in tree order (the leaves the alert is about), then the
 * rest. A leaf contributes whole or not at all: one whose keys overlap a leaf
 * already taken is skipped, so two leaves of the same kind (two event_log
 * leaves) never mix their {{count}} and {{message}}, while leaves of different
 * kinds (software_presence beside event_log) each keep their own tokens.
 */
function pickLeafTemplateValues(candidates: LeafActualValueCandidate[]): ConditionTemplateValues | undefined {
  const ordered = [...candidates.filter(c => c.passed), ...candidates.filter(c => !c.passed)];
  let merged: ConditionTemplateValues | undefined;
  for (const { templateValues } of ordered) {
    if (!templateValues) continue;
    if (merged && Object.keys(templateValues).some(key => key in merged!)) continue;
    merged = { ...merged, ...templateValues };
  }
  return merged;
}

async function evaluateConditionRecursive(
  condition: RootCondition,
  deviceId: string,
  results: EvaluationAccumulator,
  path: string,
  opts?: EvaluateOptions
): Promise<boolean> {
  if (isConditionGroup(condition)) {
    const evaluations = await Promise.all(
      condition.conditions.map((c, i) => evaluateConditionRecursive(
        c, deviceId, results, path === 'root' ? String(i) : `${path}.${i}`, opts
      ))
    );

    if (condition.logic === 'and') {
      return evaluations.every(e => e);
    } else {
      return evaluations.some(e => e);
    }
  } else {
    // Reserve this leaf's ordered slot BEFORE the await below — see
    // LeafActualValueCandidate's doc comment for why this must happen
    // synchronously rather than after the evaluation resolves.
    const slot: LeafActualValueCandidate = { type: (condition as { type?: string }).type };
    results.leafActualValues.push(slot);

    const ctx = opts ? {
      evidenceAfter: opts.cursors?.[path],
      side: opts.side,
      legacyIngestedBefore: opts.cursors?.[path] ? undefined : opts.legacyIngestedBefore,
    } : undefined;

    // Evaluate via registry
    const result = await conditionRegistry.evaluate(
      condition as { type: string },
      deviceId,
      ctx
    );

    if (result.evidenceWatermark) {
      results.evidenceWatermarks[path] = result.evidenceWatermark;
    }

    // W03 — carry per-subject evidence, but only a single leaf's is ever
    // surfaced on the root result (see evaluateConditions below).
    results.subjects = result.subjects;

    if (result.dataAvailable === false) {
      results.sawUnknown = true;
    }

    if (result.passed) {
      results.met.push(result.description);
    } else {
      results.notMet.push(result.description);
    }

    // Every handler that populates a template's {{actualValue}} placeholder
    // returns a numeric `actualValue` on its ConditionResult (#6932), so this
    // is not limited to threshold/metric conditions — pickPrimaryActualValue
    // (called once the whole tree has resolved) is what prefers a
    // threshold/metric leaf among these candidates.
    if (typeof result.actualValue === 'number') {
      slot.actualValue = result.actualValue;
    }
    slot.passed = result.passed;
    slot.templateValues = result.templateValues;

    return result.passed;
  }
}

/**
 * Main entry point: Evaluate conditions against a device
 *
 * @param conditions - JSONB conditions from alert template (can be object or array)
 * @param deviceId - Device to evaluate
 * @returns Evaluation result with triggered status and context
 */
export async function evaluateConditions(
  conditions: unknown,
  deviceId: string,
  opts?: EvaluateOptions
): Promise<EvaluationResult> {
  const evaluatedAt = new Date().toISOString();

  if (!conditions) {
    return {
      triggered: false,
      conditionsMet: [],
      conditionsNotMet: ['No conditions defined'],
      dataState: 'unknown',
      evidenceWatermarks: {},
      context: { deviceId, evaluatedAt }
    };
  }

  const rootCondition = normalizeConditions(conditions);
  if (!rootCondition) {
    return {
      triggered: false,
      conditionsMet: [],
      conditionsNotMet: ['Invalid conditions format'],
      dataState: 'unknown',
      evidenceWatermarks: {},
      context: { deviceId, evaluatedAt }
    };
  }

  const results: EvaluationAccumulator = { met: [], notMet: [], leafActualValues: [], evidenceWatermarks: {} };
  const triggered = await evaluateConditionRecursive(rootCondition, deviceId, results, 'root', opts);
  // Deterministic: chosen from leaf candidates recorded in tree order, never
  // from whichever sibling's Promise happened to settle first.
  results.primaryActualValue = pickPrimaryActualValue(results.leafActualValues);

  // Get latest metric for context
  const latestMetric = await getLatestMetric(deviceId);

  const context: EvaluationResult['context'] = {
    ...pickLeafTemplateValues(results.leafActualValues),
    deviceId,
    evaluatedAt,
  };

  // Find the first condition carrying operator/value (threshold-shaped)
  // fields to include in context. `ThresholdCondition` is one such shape,
  // but several other kinds (bandwidth_high, disk_io_high,
  // process_cpu_high/process_memory_high, network_errors, patch_compliance)
  // also compare an `operator`/`value` pair and their templates reference
  // {{operator}}/{{threshold}} — those were left unfilled before #6932.
  type ThresholdLikeCondition = { operator: ThresholdCondition['operator']; value: number; metric?: string; durationMinutes?: number };
  const isThresholdLike = (cond: AlertCondition): cond is AlertCondition & ThresholdLikeCondition =>
    'operator' in cond && typeof (cond as { value?: unknown }).value === 'number';

  const findFirstThreshold = (cond: RootCondition): ThresholdLikeCondition | undefined => {
    if (isConditionGroup(cond)) {
      for (const c of cond.conditions) {
        const found = findFirstThreshold(c);
        if (found) return found;
      }
      return undefined;
    } else if (isThresholdLike(cond)) {
      return cond;
    }
    return undefined;
  };

  // #7966 — service/process watch templates reference {{serviceName}} /
  // {{processName}}; carry the first leaf's value so the title renders.
  const findFirstLeafString = (cond: RootCondition, key: 'serviceName' | 'processName'): string | undefined => {
    if (isConditionGroup(cond)) {
      for (const c of cond.conditions) {
        const found = findFirstLeafString(c, key);
        if (found) return found;
      }
      return undefined;
    }
    const value = (cond as unknown as Record<string, unknown>)[key];
    return typeof value === 'string' && value ? value : undefined;
  };
  const serviceName = findFirstLeafString(rootCondition, 'serviceName');
  if (serviceName) context.serviceName = serviceName;
  const processName = findFirstLeafString(rootCondition, 'processName');
  if (processName) context.processName = processName;

  const primaryThreshold = findFirstThreshold(rootCondition);
  if (primaryThreshold) {
    const normalizedMetric = primaryThreshold.metric ? normalizeMetricName(primaryThreshold.metric) : undefined;
    const latestValue = normalizedMetric ? latestMetric?.[normalizedMetric] ?? undefined : undefined;
    if (primaryThreshold.metric) {
      context.metric = primaryThreshold.metric;
    }
    // Prefer the averaged value the handler evaluated; fall back to the latest
    // raw sample only when no handler value was captured (e.g. window empty).
    // The raw-sample fallback only applies to real device metrics.
    context.actualValue = results.primaryActualValue ?? latestValue;
    context.threshold = primaryThreshold.value;
    context.operator = getOperatorDisplay(primaryThreshold.operator);
    context.durationMinutes = primaryThreshold.durationMinutes;
  } else if (results.primaryActualValue !== undefined) {
    // No threshold-shaped condition, but a leaf handler (e.g. network_check,
    // antivirus) still reported a numeric actualValue its template uses.
    context.actualValue = results.primaryActualValue;
  }

  return {
    triggered,
    evidenceWatermarks: results.evidenceWatermarks,
    conditionsMet: results.met,
    conditionsNotMet: results.notMet,
    dataState: results.sawUnknown ? 'unknown' : 'ok',
    context,
    ...(!isConditionGroup(rootCondition) && results.subjects !== undefined ? { subjects: results.subjects } : {}),
  };
}

/**
 * Evaluate explicit auto-resolve conditions. Returns shouldResolve: true when the specified conditions are met.
 */
export async function evaluateAutoResolveConditions(
  conditions: unknown,
  deviceId: string,
  opts?: EvaluateOptions
): Promise<{ shouldResolve: boolean; reason: string; evidenceWatermarks: Record<string, EvidenceCursor>; dataState: 'ok' | 'unknown' }> {
  if (!conditions) {
    return { shouldResolve: false, reason: 'No auto-resolve conditions defined', evidenceWatermarks: {}, dataState: 'unknown' };
  }

  const result = await evaluateConditions(conditions, deviceId, opts);

  if (result.triggered) {
    return {
      shouldResolve: true,
      evidenceWatermarks: result.evidenceWatermarks,
      dataState: result.dataState,
      reason: `Conditions cleared: ${result.conditionsMet.join(', ')}`
    };
  }

  return {
    shouldResolve: false,
    evidenceWatermarks: result.evidenceWatermarks,
    dataState: result.dataState,
    reason: `Conditions still active: ${result.conditionsNotMet.join(', ')}`
  };
}

/**
 * Validate condition structure
 */
export function validateConditions(conditions: unknown): string[] {
  const errors: string[] = [];

  if (!conditions) {
    return ['Conditions cannot be empty'];
  }

  const validateSingle = (cond: unknown, path: string): void => {
    if (!cond || typeof cond !== 'object') {
      errors.push(`${path}: Must be an object`);
      return;
    }

    const c = cond as Record<string, unknown>;

    if ('logic' in c) {
      if (c.logic !== 'and' && c.logic !== 'or') {
        errors.push(`${path}.logic: Must be 'and' or 'or'`);
      }
      if (!Array.isArray(c.conditions)) {
        errors.push(`${path}.conditions: Must be an array`);
      } else {
        c.conditions.forEach((sub, i) => validateSingle(sub, `${path}.conditions[${i}]`));
      }
    } else if ('type' in c) {
      const handlerErrors = conditionRegistry.validate(
        c as { type: string } & Record<string, unknown>,
        path
      );
      errors.push(...handlerErrors);
    } else {
      errors.push(`${path}: Missing 'type' or 'logic' property`);
    }
  };

  if (Array.isArray(conditions)) {
    conditions.forEach((c, i) => validateSingle(c, `conditions[${i}]`));
  } else {
    validateSingle(conditions, 'conditions');
  }

  return errors;
}

// Deepest nesting a conditions tree is walked to. Groups nest via
// `{logic, conditions[]}`; anything past this is malformed or hostile and is
// not worth recursing into.
const MAX_CONDITION_DEPTH = 10;

// Ceiling on how many nodes the walk will visit, so an oversized or hostile
// payload can't turn this boundary check into a CPU sink. Exceeding it is
// reported as `truncated` and rejected — never silently treated as clean.
const MAX_CONDITION_NODES = 2000;

/**
 * Condition types that were once writable but have no evaluator behind them.
 *
 * **A denylist, deliberately — NOT "every type absent from `conditionRegistry`".**
 * The registry is not the complete set of live condition types:
 *   * `dns_threat` is a seeded built-in template (`db/seed.ts`) whose alerts are
 *     raised directly by `services/dnsThreatAlerts.ts` off the
 *     `dns.threat.blocked` event. That path inserts alerts itself and never
 *     evaluates a condition, so the type is live despite having no handler —
 *     and the seed documents narrowing it via the rule's
 *     `override_settings.conditions.categories`, i.e. a plain PUT.
 *   * The alert-template editor writes `type: 'event'` triggers.
 * Rejecting "unregistered" types would 400 both of those working features.
 *
 * So the failure mode is chosen on purpose: this misses a hypothetical future
 * dead type rather than breaking a live one. Add an entry here when a type is
 * retired, alongside a cleanup migration for rows that already carry it.
 */
export const RETIRED_CONDITION_TYPES: ReadonlySet<string> = new Set([
  // #2948 — offered by both alert-rule editors, never had a handler.
  // `conditionRegistry.evaluate` answered "Unknown condition type: custom" with
  // passed=false, and a root-level array is evaluated as an implicit AND
  // (`evaluateConditions` wraps it in `{logic:'and'}`), so a rule carrying one
  // could never fire. Inside an explicit `or` group it would not be fatal, but
  // the write boundary rejects it there too: a type with no evaluator is a bug
  // in the payload either way.
  'custom',
]);

export interface RetiredConditionScan {
  /** Retired type names found, deduped. */
  retired: string[];
  /**
   * The walk hit its depth or node ceiling and did NOT finish. The result is
   * therefore inconclusive, not clean — callers must reject rather than accept.
   */
  truncated: boolean;
}

/**
 * Scan a conditions payload for retired condition types.
 *
 * The walk is structure-agnostic — it descends into every nested object and
 * array rather than only `{logic, conditions[]}` groups — because the write
 * paths accept several envelopes for the same data: a bare array
 * (`POST /alerts/rules`), a `{logic, conditions[]}` group, a bare object, and
 * the alert-template editor's `{triggers: [...], thresholdDefaults, ...}`
 * (`z.record` on those routes, never an array). A structure-aware walk silently
 * missed the last of those. Over-walking is safe *because* this is a denylist:
 * the worst case is finding a retired type somewhere unexpected, which is still
 * a type nobody can evaluate.
 *
 * Callers must pass the condition-bearing values only (see
 * `conditionPayloadsFrom`), not whole override blobs — a rule targeting several
 * thousand devices carries a `targetIds` array big enough to exhaust the node
 * budget on its own, which would truncate the scan of a payload that is
 * perfectly legitimate.
 */
export function findRetiredConditionTypes(conditions: unknown): RetiredConditionScan {
  const retired = new Set<string>();
  let visited = 0;
  let truncated = false;

  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object') return;
    if (depth > MAX_CONDITION_DEPTH || ++visited > MAX_CONDITION_NODES) {
      truncated = true;
      return;
    }

    if (Array.isArray(node)) {
      // Arrays don't add a nesting level: a `{logic, conditions[]}` group costs
      // one level, matching the evaluator's own recursion in
      // evaluateConditionRecursive. Primitives are skipped before the call so a
      // long array of strings can't burn the node budget.
      for (const child of node) {
        if (child !== null && typeof child === 'object') walk(child, depth);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.type === 'string' && RETIRED_CONDITION_TYPES.has(record.type)) {
      retired.add(record.type);
    }
    for (const value of Object.values(record)) {
      if (value !== null && typeof value === 'object') walk(value, depth + 1);
    }
  };

  walk(conditions, 0);
  return { retired: [...retired], truncated };
}

/**
 * Pull the condition-bearing values out of an alert-rule overrides object.
 *
 * `overrideSettings` / `overrides` are `z.any()` passthroughs carrying targets,
 * device id lists and notification bindings alongside the two keys the
 * evaluator actually reads back (`conditions`, `autoResolveConditions` — see
 * alertService). Handing the whole blob to the scanner both wastes the node
 * budget and risks truncating on a large-but-legitimate `targetIds`.
 */
export function conditionPayloadsFrom(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  return [record.conditions, record.autoResolveConditions].filter((v) => v !== undefined);
}

/**
 * Boundary check for the alert-rule / alert-template write paths. Returns a
 * user-facing error message when the payload carries a retired condition type
 * — or when it was too large to scan conclusively — and null when it is safe.
 *
 * Fails CLOSED on truncation. An inconclusive scan reported as clean would
 * re-open exactly the #2948 hole: a stored rule that is enabled, looks healthy,
 * and can never fire.
 */
export function retiredConditionTypeError(conditions: unknown): string | null {
  if (conditions === undefined || conditions === null) return null;

  const { retired, truncated } = findRetiredConditionTypes(conditions);

  if (retired.length > 0) {
    return `Retired alert condition type(s): ${retired.join(', ')}. `
      + 'These never had an evaluator behind them, so a rule containing one can never fire. '
      + 'Remove or replace the condition.';
  }

  if (truncated) {
    return 'Alert conditions are too large or too deeply nested to validate. '
      + 'Simplify the conditions and try again.';
  }

  return null;
}

/**
 * #10740 — script and backup-continuity templates use `{{description}}`;
 * composite uses `{{conditionsMet}}`. Handlers return that text on
 * `ConditionResult.description`, and `evaluateConditions` only collects it
 * onto `conditionsMet` / `conditionsNotMet`. Copy it into the template
 * context before interpolation. `description` is that met-handler text;
 * `conditionsMet` is the same lines joined for the composite token. The
 * stored alert still keeps the array — this object is for rendering only.
 */
export function withMetConditionDescriptions(
  context: Record<string, unknown>,
  conditionsMet: readonly string[],
): Record<string, unknown> {
  const lines = conditionsMet.map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return context;
  const text = lines.join(', ');
  return { ...context, description: text, conditionsMet: text };
}

/**
 * Interpolate template strings with context values
 * Supports {{variable}} syntax. `{{device}}` fills from deviceName/hostname.
 */
export function interpolateTemplate(
  template: string,
  context: Record<string, unknown>
): string {
  // A measured value is an average with many digits; the text gets one decimal
  // at most. Thresholds stay as they were typed, and the stored context as it was measured.
  const { actualValue } = context;
  return interpolateAlertTemplate(
    template,
    typeof actualValue === 'number' ? { ...context, actualValue: Math.round(actualValue * 10) / 10 } : context,
  );
}
