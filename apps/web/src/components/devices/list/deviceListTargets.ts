/**
 * Client for "select all matching" on the device list (contract C7,
 * `POST /devices/query/targets`): the preflight that counts each bulk
 * action's eligible rows when the bulk bar opens, and the resolution that
 * turns the captured query into device ids when the user confirms one action.
 * Both are reads; the bulk endpoints still receive `deviceIds` and keep their
 * own checks.
 */
import { DEVICE_BULK_ACTIONS, type DeviceBulkActionId, type DeviceListQuery } from '@breeze/shared';
import type { MatchingCount, MatchingResolution } from '../../shared/list/types';
import { i18n } from '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';

/** A failed targets request, with the server's message when it sent one. */
export class DeviceTargetsError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, extra: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'DeviceTargetsError';
    this.status = extra.status;
    this.code = extra.code;
  }
}

/** Whether "all matching" may target this action id (a known bulk action with `matching: true`). */
export function isMatchingBulkAction(id: string): id is DeviceBulkActionId {
  return Object.prototype.hasOwnProperty.call(DEVICE_BULK_ACTIONS, id) && DEVICE_BULK_ACTIONS[id as DeviceBulkActionId].matching;
}

async function postTargets<T>(body: Record<string, unknown>, isBody: (value: unknown) => value is T): Promise<T> {
  let res: Response;
  try {
    res = await fetchWithAuth('/devices/query/targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      skipOrgIdInjection: true, // the org scope is in the query
    });
  } catch (err) {
    throw new DeviceTargetsError(i18n.t('devices:deviceListV2.matching.requestFailed'), { cause: err });
  }
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const err = (parsed ?? {}) as { error?: unknown; code?: unknown };
    throw new DeviceTargetsError(
      typeof err.error === 'string' && err.error ? err.error : i18n.t('devices:deviceListV2.matching.requestFailed'),
      { status: res.status, code: typeof err.code === 'string' ? err.code : undefined },
    );
  }
  if (!isBody(parsed)) {
    throw new DeviceTargetsError(i18n.t('devices:deviceListV2.matching.requestFailed'), { status: res.status });
  }
  return parsed;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCountsBody = (value: unknown): value is { counts: Record<string, MatchingCount> } =>
  isRecord(value) && isRecord(value.counts);

const isResolutionBody = (value: unknown): value is MatchingResolution =>
  isRecord(value) &&
  Array.isArray(value.eligibleIds) &&
  typeof value.eligibleCount === 'number' &&
  typeof value.overCap === 'boolean' &&
  isRecord(value.skipped) &&
  Array.isArray(value.deviceReportedFields);

/**
 * Each action's eligible count for the matching set. Ids that "all matching"
 * may not target are left out of the request (the server refuses them); the
 * list shows such an action as unavailable.
 */
export async function preflightMatchingTargets(
  query: DeviceListQuery,
  excluded: readonly string[],
  actionIds: readonly string[],
): Promise<Record<string, MatchingCount>> {
  const actions = actionIds.filter(isMatchingBulkAction);
  if (actions.length === 0) return {};
  const body = await postTargets({ query, excluded, countOnly: true, actions }, isCountsBody);
  return body.counts;
}

/** The ids one action may run on, with the eligible and skipped counts read in the same statement. */
export async function resolveMatchingTargets(
  query: DeviceListQuery,
  excluded: readonly string[],
  action: DeviceBulkActionId,
): Promise<MatchingResolution> {
  return postTargets({ query, excluded, action }, isResolutionBody);
}
