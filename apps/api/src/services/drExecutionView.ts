/**
 * DR plans and executions as readers see them.
 *
 * `results.definition` is the group definition the execution worker runs
 * (drExecutionService.ts); it stays in storage and out of API, AI-tool and
 * dashboard responses, which already carry per-group results.
 *
 * A rebuild host is shown only to a reader who may open that device, in the
 * plan's organization. Otherwise its id is left out of the group configuration,
 * the group carries `rebuildHostWithheld: true`, and the id is null in the
 * results; the rest of the answer is unchanged.
 */
import type { AuthContext } from '../middleware/auth';
import { drRebuildHostId } from './drGroupDevices';
import { openableDrHosts, type DrHostOpenable, type DrHostRef } from './drReadAuthorization';

type GroupLike = { orgId: string; restoreConfig?: unknown };
type ExecutionLike = { orgId: string; results?: unknown };
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function records(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.map(asRecord).filter((entry): entry is JsonRecord => entry !== null) : [];
}

/** Result entries that carry the host a recovery runs on. */
function hostedEntries(results: JsonRecord): JsonRecord[] {
  return [...records(results.queuedRecoveries), ...records(results.groupResults).flatMap((group) => records(group.devices))];
}

function withoutClosedHost<T extends { restoreConfig?: unknown }>(group: T, orgId: string, openable: DrHostOpenable): T {
  const host = drRebuildHostId(group.restoreConfig);
  if (host === null || openable(orgId, host)) return group;
  const { rebuildHostDeviceId: _host, ...restoreConfig } = group.restoreConfig as JsonRecord;
  return { ...group, restoreConfig, rebuildHostWithheld: true };
}

export function drExecutionView<T extends ExecutionLike>(execution: T, openable: DrHostOpenable): T {
  const stored = asRecord(execution.results);
  if (!stored) return execution;
  const { definition: _definition, ...results } = stored;
  const hosted = (entry: unknown): unknown => {
    const host = asRecord(entry)?.executingDeviceId;
    return typeof host === 'string' && !openable(execution.orgId, host) ? { ...asRecord(entry), executingDeviceId: null } : entry;
  };
  if (Array.isArray(results.plannedGroups)) {
    results.plannedGroups = results.plannedGroups.map((group) => (asRecord(group) ? withoutClosedHost(group, execution.orgId, openable) : group));
  }
  if (Array.isArray(results.queuedRecoveries)) results.queuedRecoveries = results.queuedRecoveries.map(hosted);
  if (Array.isArray(results.groupResults)) {
    results.groupResults = results.groupResults.map((group) => {
      const devices = asRecord(group)?.devices;
      return Array.isArray(devices) ? { ...asRecord(group), devices: devices.map(hosted) } : group;
    });
  }
  return { ...execution, results };
}

/**
 * The executions and groups of one answer as `auth` sees them, with one device
 * lookup for all of them (none when no rebuild host is named).
 * `allowedSiteIds` is the route's site grant, as for the other DR reads.
 */
export async function drAnswerView<E extends ExecutionLike = never, G extends GroupLike = never>(
  answer: { executions?: readonly E[]; groups?: readonly G[] },
  auth: AuthContext,
  allowedSiteIds?: string[],
): Promise<{ executions: E[]; groups: G[] }> {
  const executions = answer.executions ?? [];
  const groups = answer.groups ?? [];
  const named: DrHostRef[] = [];
  const name = (orgId: string, deviceId: unknown) => {
    if (typeof deviceId === 'string') named.push({ orgId, deviceId });
  };
  for (const group of groups) name(group.orgId, drRebuildHostId(group.restoreConfig));
  for (const { orgId, results } of executions) {
    const stored = asRecord(results);
    if (!stored) continue;
    for (const group of records(stored.plannedGroups)) name(orgId, drRebuildHostId(group.restoreConfig));
    for (const entry of hostedEntries(stored)) name(orgId, entry.executingDeviceId);
  }
  const openable = await openableDrHosts(named, auth, allowedSiteIds);
  return {
    executions: executions.map((execution) => drExecutionView(execution, openable)),
    groups: groups.map((group) => withoutClosedHost(group, group.orgId, openable)),
  };
}

export type RecordedDrExecutionGroup = {
  id: string;
  name: string;
  sequence: number;
  dependsOnGroupId: string | null;
  devices: string[];
  estimatedDurationMinutes: number | null;
};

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
