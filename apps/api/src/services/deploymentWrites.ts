import { ERROR_CODES, checkFilterBounds } from '@breeze/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { deployments, devices } from '../db/schema';
import {
  canMutateOrgWideGovernance,
  SiteCeilingWriteDeniedError,
  type SiteCeilingAuth,
} from './siteCeilingAccess';
import { checkGroupTargetsForSave, type GroupTargetBrokenBody } from './groupTargetSaveRule';
import { checkedTargetConfig } from './requestRule';
export { checkedTargetConfig, InvalidTargetFilterError } from './requestRule';
import type { RefusalCaller } from './groupRefusalDisclosure';

/**
 * Shared creation path for generic deployments (`deployments` table), used by
 * both `POST /deployments` and the `manage_deployments` AI tool. `PUT
 * /deployments/:id` runs the same target checks (`assertOwnTargetDevices`,
 * `checkTargetGroups`) on a replaced target.
 *
 * A deployment has no site of its own: its target (`all`, a filter, groups or
 * a device list) is resolved against the whole organization when it is
 * initialized, so creating, editing or driving one is an organization-wide
 * change gated by `canMutateOrgWideGovernance`. Callers carrying a site or
 * exact-device ceiling may read the deployments their sites cover, and retry
 * their own failed member devices, but may not create or change a deployment.
 */

export type DraftDeploymentValues = Omit<typeof deployments.$inferInsert, 'id' | 'status'>;

/**
 * Upper bound for `targetConfig.deviceIds`, shared with the route schema
 * (apps/api/src/routes/deployments.ts) so the AI tool, which bypasses zod,
 * cannot push an unbounded `inArray` device list either.
 */
export const MAX_TARGET_DEVICE_IDS = 1000;

/**
 * Shape of a `devices.id` value (a uuid column). Ids that are not
 * uuid-shaped cannot belong to any organization, so the ownership check
 * treats them as foreign without querying the database for them.
 */
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Target device ids the organization does not own (foreign or non-existent). */
export class ForeignTargetDeviceIdsError extends Error {
  readonly deviceIds: string[];

  constructor(deviceIds: string[]) {
    super(`Deployment targets devices outside this organization (${deviceIds.join(', ')})`);
    this.name = 'ForeignTargetDeviceIdsError';
    this.deviceIds = deviceIds;
  }
}

/**
 * API refusal body for `ForeignTargetDeviceIdsError`, mirroring the
 * partner-group refusal shape: `error` + machine-readable `code` + the
 * offending ids.
 */
export function foreignTargetDeviceRefusal(ids: string[]): {
  error: string;
  code: 'FOREIGN_TARGET_DEVICE_IDS';
  deviceIds: string[];
} {
  return {
    error: 'Deployment targets devices outside this organization',
    code: ERROR_CODES.FOREIGN_TARGET_DEVICE_IDS,
    deviceIds: ids,
  };
}

/** Target device id list longer than `MAX_TARGET_DEVICE_IDS`. */
export class TooManyTargetDeviceIdsError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`Deployment targets more than ${limit} devices`);
    this.name = 'TooManyTargetDeviceIdsError';
    this.limit = limit;
  }
}

/** A target filter over the filter limits (`MAX_FILTER_CONDITIONS`, `MAX_FILTER_DEPTH`). */
export class FilterTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FilterTooLargeError';
  }
}

/** API refusal body for `FilterTooLargeError`, as the route's schema answers the same input. */
export function filterTooLargeRefusal(err: FilterTooLargeError): { error: string; code: 'FILTER_TOO_LARGE' } {
  return { error: err.message, code: ERROR_CODES.FILTER_TOO_LARGE };
}

/**
 * API refusal body for `TooManyTargetDeviceIdsError`, mirroring the shape
 * the route's zod bound produces for the same input.
 */
export function tooManyTargetDeviceIdsRefusal(limit: number): {
  error: string;
  code: 'VALIDATION_FAILED';
  limit: number;
} {
  return {
    error: `Deployment target device ids exceed the maximum (${limit})`,
    code: ERROR_CODES.VALIDATION_FAILED,
    limit,
  };
}

/**
 * Own the target before the draft is persisted. `targetConfig.deviceIds` is
 * stored verbatim and the orgId filter only runs later, when the deployment is
 * initialized (services/deploymentTargetResolver.ts filters devices by
 * orgId): a device id from another org, or a non-existent one, is silently
 * dropped there, leaving a draft that targets fewer devices than the caller
 * asked for. Reject such ids up front instead, mirroring the resolver's
 * orgId filter.
 *
 * Only a `devices` target carries explicit ids — `groups`, `filter` and `all`
 * resolve server-side and ignore `deviceIds`, so there is nothing to check
 * for them. Throws `ForeignTargetDeviceIdsError` BEFORE any write; every
 * write path maps it to its own error channel (HTTP 400 for the routes, tool
 * error JSON for the AI tool via its safe handler). Ids that are not
 * uuid-shaped are foreign without a query (a device id is a uuid), and a
 * list longer than `MAX_TARGET_DEVICE_IDS` throws
 * `TooManyTargetDeviceIdsError` before the query runs.
 */
export async function assertOwnTargetDevices(orgId: string, targetConfig: unknown): Promise<void> {
  if (!targetConfig || typeof targetConfig !== 'object') return;
  const config = targetConfig as { type?: unknown; deviceIds?: unknown };
  if (config.type !== 'devices') return;
  const requestedDeviceIds = Array.isArray(config.deviceIds)
    ? config.deviceIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (requestedDeviceIds.length === 0) return;
  // The AI tool reaches this check without the route's zod bound, so the cap
  // lives here too: an unbounded list would build an unbounded `inArray`.
  if (requestedDeviceIds.length > MAX_TARGET_DEVICE_IDS) {
    throw new TooManyTargetDeviceIdsError(MAX_TARGET_DEVICE_IDS);
  }
  // Ids that are not uuid-shaped cannot be any organization's device id
  // (the column is a uuid), so they are foreign without a query; only the
  // uuid-shaped remainder reaches the database.
  const uuidDeviceIds = requestedDeviceIds.filter((id) => DEVICE_ID_PATTERN.test(id));
  const ownDevices = uuidDeviceIds.length === 0 ? [] : await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, uuidDeviceIds)));
  const ownIds = new Set(ownDevices.map((row) => row.id));
  const foreignDeviceIds = requestedDeviceIds.filter((id) => !ownIds.has(id));
  if (foreignDeviceIds.length > 0) {
    throw new ForeignTargetDeviceIdsError(foreignDeviceIds);
  }
}

/** A `groups` target names a group whose definition is broken (`groupTargetSaveRule.ts`). */
export class BrokenTargetGroupsError extends Error {
  readonly body: GroupTargetBrokenBody;

  constructor(body: GroupTargetBrokenBody) {
    super(body.error);
    this.name = 'BrokenTargetGroupsError';
    this.body = body;
  }
}

/**
 * The save rule for a `groups` target, before the draft is persisted: a group
 * the execution-target judge refuses for a broken definition throws
 * `BrokenTargetGroupsError`; a group refused only for device-reported fields
 * is accepted and its warning returned. A requested group that is not one of
 * the organization's (unknown, or another organization's) is not refused here:
 * as before, the deployment resolver drops it when the deployment is
 * initialized. Other target types name no group and read nothing. `caller`:
 * who saves (what the answer may say about a referenced group).
 */
export async function checkTargetGroups(orgId: string, targetConfig: unknown, caller: RefusalCaller): Promise<string[]> {
  if (!targetConfig || typeof targetConfig !== 'object') return [];
  const config = targetConfig as { type?: unknown; groupIds?: unknown };
  if (config.type !== 'groups' || !Array.isArray(config.groupIds)) return [];
  const groupIds = config.groupIds.filter((id): id is string => typeof id === 'string');
  const check = await checkGroupTargetsForSave(groupIds, { orgId }, caller);
  if (!check.ok) throw new BrokenTargetGroupsError(check.body);
  return check.warnings;
}

export interface DraftDeploymentResult {
  deployment: typeof deployments.$inferSelect | undefined;
  /** Notices for target groups that run on no device until their rule changes. */
  warnings: string[];
}

/**
 * Insert a deployment in `draft` status. Throws `SiteCeilingWriteDeniedError`
 * before any database access when the caller may not change deployments, and
 * `ForeignTargetDeviceIdsError` when a listed target device is not the
 * organization's, and `TooManyTargetDeviceIdsError` when the id list is
 * longer than `MAX_TARGET_DEVICE_IDS`, `FilterTooLargeError` when a target
 * filter is over the filter limits, `InvalidTargetFilterError` when the full
 * check refuses a filter target's rule, and `BrokenTargetGroupsError` when a
 * target group's definition is broken.
 */
export async function createDraftDeployment(
  auth: SiteCeilingAuth & RefusalCaller,
  values: DraftDeploymentValues,
): Promise<DraftDeploymentResult> {
  if (!canMutateOrgWideGovernance(auth)) throw new SiteCeilingWriteDeniedError();
  // The route's schema checks this too; the AI tool reaches here with an unchecked config.
  const filterIssue = checkFilterBounds((values.targetConfig as { filter?: unknown } | null)?.filter);
  if (filterIssue) throw new FilterTooLargeError(filterIssue.message);
  // A filter target is checked as sent and stored in the form the check returns (#14387).
  values = { ...values, targetConfig: checkedTargetConfig(values.targetConfig) };
  await assertOwnTargetDevices(values.orgId, values.targetConfig);
  const warnings = await checkTargetGroups(values.orgId, values.targetConfig, auth);
  const [deployment] = await db
    .insert(deployments)
    .values({ ...values, status: 'draft' })
    .returning();
  return { deployment, warnings };
}
