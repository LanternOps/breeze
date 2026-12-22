/**
 * The execution as status readers see it. `results.definition` is the group
 * definition the execution worker runs (drExecutionService.ts); it stays in
 * storage and out of API, AI-tool and dashboard responses, which already carry
 * per-group results.
 */
export function drExecutionView<T extends { results?: unknown }>(execution: T): T {
  const results = execution.results;
  if (!results || typeof results !== 'object' || Array.isArray(results)) return execution;
  const { definition: _definition, ...visible } = results as Record<string, unknown>;
  return { ...execution, results: visible };
}

export type RecordedDrExecutionGroup = {
  id: string;
  name: string;
  sequence: number;
  dependsOnGroupId: string | null;
  devices: string[];
  estimatedDurationMinutes: number | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function recordedGroup(
  value: unknown,
  estimates: ReadonlyMap<unknown, unknown> = new Map(),
): RecordedDrExecutionGroup | null {
  const group = asRecord(value);
  const id = group?.id ?? group?.groupId;
  if (!group || typeof id !== 'string' || typeof group.name !== 'string' || !Array.isArray(group.devices)) return null;
  const estimate = group.estimatedDurationMinutes ?? estimates.get(id);
  return {
    id,
    name: group.name,
    sequence: typeof group.sequence === 'number' ? group.sequence : 0,
    dependsOnGroupId: typeof group.dependsOnGroupId === 'string' ? group.dependsOnGroupId : null,
    // A definition lists device ids, a stored result lists one object per device.
    devices: group.devices
      .map((device) => (typeof device === 'string' ? device : asRecord(device)?.id ?? asRecord(device)?.deviceId))
      .filter((deviceId): deviceId is string => typeof deviceId === 'string'),
    estimatedDurationMinutes: typeof estimate === 'number' ? estimate : null,
  };
}

/**
 * The groups and devices an execution ran, read only from what was stored with
 * it: the definition it was started with, else the per-group results of an
 * execution older than that definition. Never the plan, which may have changed
 * since. `null` means nothing usable was recorded.
 *
 * Restore configuration is left out, as in `drExecutionView`.
 */
export function recordedDrExecutionGroups(results: unknown): RecordedDrExecutionGroup[] | null {
  const doc = asRecord(results);
  if (!doc) return null;
  const planned = Array.isArray(doc.plannedGroups) ? doc.plannedGroups.map(asRecord) : [];
  const estimates = new Map(planned.map((group) => [group?.id, group?.estimatedDurationMinutes]));

  const definition = asRecord(doc.definition)?.groups;
  const stored = Array.isArray(definition) ? definition : doc.groupResults;
  // An empty definition says the plan had no groups; empty results say nothing.
  if (!Array.isArray(stored) || (stored.length === 0 && stored !== definition)) return null;

  const groups = stored.map((group) => recordedGroup(group, estimates));
  if (groups.some((group) => group === null)) return null;
  return (groups as RecordedDrExecutionGroup[]).sort((a, b) => a.sequence - b.sequence);
}
