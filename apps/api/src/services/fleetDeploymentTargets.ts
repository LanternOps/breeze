/**
 * #13183 — fleet software deployments (`POST /software/deployment-requests`):
 * who may send one, the request body, the package check, and the resolution of
 * partner-wide device groups to devices per organization. Writes nothing.
 *
 *  - Caller class (`fleetDeploymentAccess`): a partner user with access to
 *    every organization (`canManagePartnerWidePolicies`) and no site list, as
 *    fleet-scope script runs (`scriptRunTargets.ts`). Organization scope,
 *    system scope (no partner to pin the owner check to) and every other
 *    partner user get 403 naming what they lack.
 *  - Targets (`resolveFleetDeploymentTargets`): partner-owned group ids only,
 *    through the shared helper (`partnerGroupTargets.ts`) in its order: owner
 *    check, execution-target gate (a reviewed group reaches its admitted
 *    devices only; a refused group is left out with a warning, its refusal
 *    audited against no organization), the partner's owner organizations the
 *    caller can access, then the members there. An id of another partner, an
 *    organization's group and an unknown id get the same 404. Distinct devices
 *    above `MAX_FLEET_DEPLOYMENT_DEVICES` are refused with the count, never
 *    truncated.
 *  - Package (`checkFleetPackage`): partner-owned only (`org_id IS NULL`),
 *    of the caller's partner, not archived.
 *
 * Reads in the caller's DB context, in sequence.
 */
import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import type { ErrorCode } from '@breeze/shared';
import { db } from '../db';
import { organizations, softwareCatalog, softwareVersions } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { warningsForRefusedExecutionGroups } from './executionTargetGating';
import {
  judgePartnerGroupTargets,
  readOwnPartnerGroupIds,
  readPartnerGroupMembers,
  readPartnerOwnerOrgIds,
} from './partnerGroupTargets';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import type { UserPermissions } from './permissions';
import { activeCatalog } from './softwareCatalogOps';
import { SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES, type SoftwareDeploymentScheduleType } from './softwareDeploymentScheduleTypes';

/**
 * Distinct devices one fleet request may reach (owner ruling 2026-12-20). The
 * request creates every organization's rows and device commands in sequence
 * on the request path; raise it only with a timing measure.
 */
export const MAX_FLEET_DEPLOYMENT_DEVICES = 500;
/** Partner group ids one fleet request may name. */
export const MAX_FLEET_DEPLOYMENT_GROUPS = 100;

export const FLEET_DEPLOYMENT_FULL_ACCESS_ERROR =
  'Deploying to partner-wide device groups requires access to every organization of the partner (orgAccess "all")';
export const FLEET_DEPLOYMENT_SITE_RESTRICTED_ERROR =
  'Deploying to partner-wide device groups is not available to a user restricted to selected sites';

export type FleetDeploymentAccess =
  | { kind: 'allowed'; partnerId: string }
  | { kind: 'denied'; status: 403; code: ErrorCode; error: string };

export function fleetDeploymentAccess(
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess'>,
  permissions: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
): FleetDeploymentAccess {
  if (auth.scope !== 'partner' || !auth.partnerId || !canManagePartnerWidePolicies(auth)) {
    return { kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED', error: FLEET_DEPLOYMENT_FULL_ACCESS_ERROR };
  }
  // Defensive: the partner permission axis sets no site list today (permissions.ts resolvePartnerAxis).
  if (permissions?.allowedSiteIds) {
    return { kind: 'denied', status: 403, code: 'FLEET_DEPLOYMENT_SITE_RESTRICTED', error: FLEET_DEPLOYMENT_SITE_RESTRICTED_ERROR };
  }
  return { kind: 'allowed', partnerId: auth.partnerId };
}

const fleetDeploymentBody = {
  name: z.string().min(1).max(255),
  softwareVersionId: z.string().guid().optional(),
  catalogId: z.string().guid().optional(),
  versionMode: z.enum(['latest', 'exact']).optional(),
  requestedVersion: z.string().min(1).max(64).optional(),
  // Only install runs: uninstall and update are refused for every deployment.
  deploymentType: z.literal('install'),
  partnerGroupIds: z.array(z.string().guid()).min(1).max(MAX_FLEET_DEPLOYMENT_GROUPS),
  // 'policy_window': each device waits for the maintenance window of its own
  // Configuration Policy. 'maintenance' is parsed only to be refused with its
  // own code below.
  scheduleType: z.enum(SOFTWARE_DEPLOYMENT_SCHEDULE_TYPES),
  scheduledAt: z.string().datetime().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
};

type FleetBodyShape = {
  softwareVersionId?: string;
  catalogId?: string;
  versionMode?: 'latest' | 'exact';
  requestedVersion?: string;
  scheduleType: SoftwareDeploymentScheduleType;
  scheduledAt?: string;
};

/** The checks `createDeploymentSchema` makes, for the fields a fleet request has, plus the schedule ruling. */
function refineFleetBody(data: FleetBodyShape, ctx: z.RefinementCtx): void {
  if ((data.softwareVersionId == null) === (data.catalogId == null)) {
    ctx.addIssue({ code: 'custom', path: ['softwareVersionId'], message: 'Provide exactly one of softwareVersionId or catalogId' });
  }
  if (data.catalogId == null && (data.versionMode || data.requestedVersion)) {
    ctx.addIssue({ code: 'custom', path: ['versionMode'], message: 'versionMode/requestedVersion apply only to package-manager (catalogId) deployments' });
  }
  if (data.versionMode === 'exact' && !data.requestedVersion) {
    ctx.addIssue({ code: 'custom', path: ['requestedVersion'], message: "requestedVersion is required when versionMode is 'exact'" });
  }
  if (data.requestedVersion && data.versionMode !== 'exact') {
    ctx.addIssue({ code: 'custom', path: ['versionMode'], message: "requestedVersion requires versionMode 'exact'" });
  }
  // Owner ruling 2026-12-20: the window that `maintenance` names is one
  // organization's. With `policy_window` every device brings its own.
  if (data.scheduleType === 'maintenance') {
    ctx.addIssue({
      code: 'custom',
      path: ['scheduleType'],
      message: "A fleet deployment runs immediately, at a scheduled time or in each device's own maintenance window (policy_window); scheduleType 'maintenance' is not supported",
      params: { code: 'FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED' },
    });
  }
  if (data.scheduleType === 'scheduled') {
    if (!data.scheduledAt) {
      ctx.addIssue({ code: 'custom', path: ['scheduledAt'], message: 'scheduledAt is required for scheduled deployments' });
    } else if (new Date(data.scheduledAt).getTime() <= Date.now()) {
      ctx.addIssue({ code: 'custom', path: ['scheduledAt'], message: 'scheduledAt must be in the future' });
    }
  }
  if (data.scheduleType !== 'scheduled' && data.scheduledAt) {
    ctx.addIssue({ code: 'custom', path: ['scheduledAt'], message: "scheduledAt applies only to scheduleType 'scheduled'" });
  }
}

/** `POST /software/deployment-requests`: strict, so a key the route does not read is refused, not stripped. */
export const fleetDeploymentRequestSchema = z
  .strictObject({ requestId: z.string().guid(), ...fleetDeploymentBody })
  .superRefine(refineFleetBody);

/** `POST /software/deployment-requests/preview`: the same body without `requestId`. */
export const fleetDeploymentPreviewSchema = z.strictObject(fleetDeploymentBody).superRefine(refineFleetBody);

export type FleetDeploymentPayload = z.infer<typeof fleetDeploymentRequestSchema>;
export type FleetDeploymentPreviewPayload = z.infer<typeof fleetDeploymentPreviewSchema>;

type Failure<Status extends number> = { ok: false; status: Status; code: ErrorCode; error: string };

export type FleetTargetResolution =
  | {
      ok: true;
      /** Each organization's distinct devices, organizations in first-seen order. */
      byOrg: Map<string, string[]>;
      orgNames: Map<string, string>;
      deviceCount: number;
      warnings: string[];
    }
  | (Failure<400 | 404> & { count?: number; warnings?: string[] });

function groupNotFound(groupIds: string[]): Failure<404> {
  return {
    ok: false,
    status: 404,
    code: 'DEVICE_GROUP_NOT_FOUND',
    error: `Device group(s) not found or not accessible: ${groupIds.join(', ')}`,
  };
}

export async function resolveFleetDeploymentTargets(input: {
  auth: Pick<AuthContext, 'canAccessOrg'>;
  partnerId: string;
  partnerGroupIds: string[];
}): Promise<FleetTargetResolution> {
  const { auth, partnerId } = input;
  // Lowercase, as the database returns ids, so the owner check and every comparison match.
  const requestedIds = [...new Set(input.partnerGroupIds.map((id) => id.toLowerCase()))];

  const own = await readOwnPartnerGroupIds(partnerId, requestedIds);
  const notOwn = requestedIds.filter((id) => !own.has(id));
  if (notOwn.length > 0 || requestedIds.length === 0) return groupNotFound(notOwn);

  const judged = await judgePartnerGroupTargets(partnerId, requestedIds);
  if (judged.missing.length > 0) return groupNotFound(judged.missing.map((group) => group.id));
  const warnings = warningsForRefusedExecutionGroups(judged.refused);
  if (judged.groups.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_TARGETS',
      error: 'Every requested device group was refused as an execution target; nothing was deployed',
      warnings,
    };
  }

  const ownerOrgIds = (await readPartnerOwnerOrgIds(partnerId)).filter((orgId) => auth.canAccessOrg(orgId));
  const members = await readPartnerGroupMembers({ partnerId, groups: judged.groups, ownerOrgIds });

  // A group deleted while its members were read contributes none, which would
  // shrink the request silently. Answer as a request a moment later would.
  const stillOwn = await readOwnPartnerGroupIds(partnerId, requestedIds);
  const gone = requestedIds.filter((id) => !stillOwn.has(id));
  if (gone.length > 0) return groupNotFound(gone);

  const byOrg = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const member of members) {
    // The read is already limited to these organizations; checked again per row.
    if (!auth.canAccessOrg(member.orgId) || seen.has(member.deviceId)) continue;
    seen.add(member.deviceId);
    const list = byOrg.get(member.orgId);
    if (list) list.push(member.deviceId);
    else byOrg.set(member.orgId, [member.deviceId]);
  }

  const deviceCount = seen.size;
  if (deviceCount === 0) {
    return {
      ok: false,
      status: 400,
      code: 'NO_TARGETS',
      error: 'The requested device group(s) have no members; nothing was deployed',
      warnings,
    };
  }
  if (deviceCount > MAX_FLEET_DEPLOYMENT_DEVICES) {
    return {
      ok: false,
      status: 400,
      code: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES',
      error: `The device groups resolve to ${deviceCount} devices; one fleet deployment may reach at most ${MAX_FLEET_DEPLOYMENT_DEVICES}. Nothing was deployed.`,
      count: deviceCount,
      warnings,
    };
  }

  const orgRows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, [...byOrg.keys()]));
  const orgNames = new Map(orgRows.map((row) => [row.id, row.name]));

  return {
    ok: true,
    byOrg,
    orgNames,
    deviceCount,
    warnings,
  };
}

export type FleetPackageCheck = { ok: true; catalogId: string } | Failure<400 | 404>;

const PACKAGE_NOT_FOUND = 'Catalog item not found or access denied';

/** The package must be partner-owned, of `partnerId`, and not archived. */
export async function checkFleetPackage(
  payload: { softwareVersionId?: string; catalogId?: string },
  partnerId: string,
): Promise<FleetPackageCheck> {
  let catalogId = payload.catalogId;
  if (!catalogId) {
    const [version] = await db
      .select({ catalogId: softwareVersions.catalogId })
      .from(softwareVersions)
      .where(eq(softwareVersions.id, payload.softwareVersionId!))
      .limit(1);
    if (!version) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Software version not found' };
    catalogId = version.catalogId;
  }
  const [item] = await db
    .select({ id: softwareCatalog.id, orgId: softwareCatalog.orgId, partnerId: softwareCatalog.partnerId })
    .from(softwareCatalog)
    .where(and(eq(softwareCatalog.id, catalogId), activeCatalog))
    .limit(1);
  if (!item) return { ok: false, status: 404, code: 'NOT_FOUND', error: PACKAGE_NOT_FOUND };
  if (item.orgId !== null) {
    return {
      ok: false,
      status: 400,
      code: 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED',
      error: "A fleet deployment takes a partner-owned package; this package belongs to one organization",
    };
  }
  if (item.partnerId !== partnerId) return { ok: false, status: 404, code: 'NOT_FOUND', error: PACKAGE_NOT_FOUND };
  return { ok: true, catalogId: item.id };
}
