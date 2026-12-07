export const SLA_EMPTY_SCOPE_MESSAGE =
  'Choose at least one device or device group for this SLA. A config that targets nothing measures nothing.';

type ScopeArray = unknown;

/** True when the scope names at least one device or device group. */
export function hasSlaTarget(targetDevices: ScopeArray, targetGroups: ScopeArray): boolean {
  const n = (v: ScopeArray) => (Array.isArray(v) ? v.length : 0);
  return n(targetDevices) + n(targetGroups) > 0;
}

export type SlaConfigScope = { id: string; targetDevices?: unknown; targetGroups?: unknown };

export type SlaComplianceSummary = {
  activeConfigs: number;
  /** Active configs that target at least one device or group. */
  measuredConfigs: number;
  /** Active configs that target nothing: they measure nothing, so they never count as compliant. */
  unscopedConfigs: number;
  compliantConfigs: number;
  /** null when nothing is measured. Never 100 for "no data". */
  compliancePercent: number | null;
};

export function summarizeSlaCompliance(
  activeConfigs: SlaConfigScope[],
  breachedConfigIds: Iterable<string>,
): SlaComplianceSummary {
  const breached = new Set(breachedConfigIds);
  const measured = activeConfigs.filter((c) => hasSlaTarget(c.targetDevices, c.targetGroups));
  const compliant = measured.filter((c) => !breached.has(c.id)).length;
  return {
    activeConfigs: activeConfigs.length,
    measuredConfigs: measured.length,
    unscopedConfigs: activeConfigs.length - measured.length,
    compliantConfigs: compliant,
    compliancePercent: measured.length > 0 ? Math.round((compliant / measured.length) * 100) : null,
  };
}
