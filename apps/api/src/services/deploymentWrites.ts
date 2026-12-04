import { ERROR_CODES } from '@breeze/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { deployments, devices } from '../db/schema';
import {
  canMutateOrgWideGovernance,
  SiteCeilingWriteDeniedError,
  type SiteCeilingAuth,
} from './siteCeilingAccess';

/**
 * Shared creation path for generic deployments (`deployments` table), used by
 * both `POST /deployments` and the `manage_deployments` AI tool.
 *
 * A deployment has no site of its own: its target (`all`, a filter, groups or
 * a device list) is resolved against the whole organization when it is
 * initialized, so creating, editing or driving one is an organization-wide
 * change gated by `canMutateOrgWideGovernance`. Callers carrying a site or
 * exact-device ceiling may read the deployments their sites cover, and retry
 * their own failed member devices, but may not create or change a deployment.
 */

export type DraftDeploymentValues = Omit<typeof deployments.$inferInsert, 'id' | 'status'>;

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
 * error JSON for the AI tool via its safe handler).
 */
export async function assertOwnTargetDevices(orgId: string, targetConfig: unknown): Promise<void> {
  if (!targetConfig || typeof targetConfig !== 'object') return;
  const config = targetConfig as { type?: unknown; deviceIds?: unknown };
  if (config.type !== 'devices') return;
  const requestedDeviceIds = Array.isArray(config.deviceIds)
    ? config.deviceIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (requestedDeviceIds.length === 0) return;

  const ownDevices = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, requestedDeviceIds)));
  const ownIds = new Set(ownDevices.map((row) => row.id));
  const foreignDeviceIds = requestedDeviceIds.filter((id) => !ownIds.has(id));
  if (foreignDeviceIds.length > 0) {
    throw new ForeignTargetDeviceIdsError(foreignDeviceIds);
  }
}

/**
 * Insert a deployment in `draft` status. Throws `SiteCeilingWriteDeniedError`
 * before any database access when the caller may not change deployments, and
 * `ForeignTargetDeviceIdsError` when a listed target device is not the
 * organization's.
 */
export async function createDraftDeployment(
  auth: SiteCeilingAuth,
  values: DraftDeploymentValues,
): Promise<typeof deployments.$inferSelect | undefined> {
  if (!canMutateOrgWideGovernance(auth)) throw new SiteCeilingWriteDeniedError();
  await assertOwnTargetDevices(values.orgId, values.targetConfig);
  const [deployment] = await db
    .insert(deployments)
    .values({ ...values, status: 'draft' })
    .returning();
  return deployment;
}
