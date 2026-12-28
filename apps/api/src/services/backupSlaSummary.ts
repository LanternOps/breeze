export const SLA_EMPTY_SCOPE_MESSAGE =
  'Choose at least one device or device group for this SLA. A config that targets nothing measures nothing.';

type ScopeArray = unknown;

/** True when the scope names at least one device or device group. */
export function hasSlaTarget(targetDevices: ScopeArray, targetGroups: ScopeArray): boolean {
  const n = (v: ScopeArray) => (Array.isArray(v) ? v.length : 0);
  return n(targetDevices) + n(targetGroups) > 0;
}

/**
 * True when an edit changes which devices or groups the SLA targets (order and
 * duplicates ignored). Only such an edit voids the last evaluation: a form that
 * resends the same targets must not flip the config to "not measured".
 */
export function slaScopeChanged(
  before: { targetDevices?: ScopeArray; targetGroups?: ScopeArray },
  nextDevices: ScopeArray,
  nextGroups: ScopeArray,
): boolean {
  const key = (v: ScopeArray) => (Array.isArray(v) ? [...new Set(v.map(String))].sort().join(',') : '');
  return key(before.targetDevices) !== key(nextDevices) || key(before.targetGroups) !== key(nextGroups);
}

export type SlaConfigScope = {
  id: string;
  targetDevices?: unknown;
  targetGroups?: unknown;
  /** Set by the SLA worker once it has checked the config's targets; null/undefined = never evaluated. */
  lastEvaluatedAt?: Date | string | null;
};

export type SlaComplianceSummary = {
  activeConfigs: number;
  /** Active configs that target at least one device or group AND have been evaluated at least once. */
  measuredConfigs: number;
  /** Active configs that target nothing: they measure nothing, so they never count as compliant. */
  unscopedConfigs: number;
  /** Active configs that have a scope but were never evaluated: not measured yet, never counted as compliant. */
  unevaluatedConfigs: number;
  compliantConfigs: number;
  /** null when nothing is measured. Never 100 for "no data". */
  compliancePercent: number | null;
};

export function summarizeSlaCompliance(
  activeConfigs: SlaConfigScope[],
  breachedConfigIds: Iterable<string>,
): SlaComplianceSummary {
  const breached = new Set(breachedConfigIds);
  const scoped = activeConfigs.filter((c) => hasSlaTarget(c.targetDevices, c.targetGroups));
  // A scoped config nobody has evaluated has no breach events only because
  // nothing has looked yet, so it is not measured rather than compliant.
  const measured = scoped.filter((c) => c.lastEvaluatedAt != null);
  const compliant = measured.filter((c) => !breached.has(c.id)).length;
  return {
    activeConfigs: activeConfigs.length,
    measuredConfigs: measured.length,
    unscopedConfigs: activeConfigs.length - scoped.length,
    unevaluatedConfigs: scoped.length - measured.length,
    compliantConfigs: compliant,
    compliancePercent: measured.length > 0 ? Math.round((compliant / measured.length) * 100) : null,
  };
}
