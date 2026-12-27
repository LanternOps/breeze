import { Hono, type Context } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, desc, sql, inArray } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { findOversizedDiscoverySubnet, discoverySubnetTooLargeMessage, normalizeTimezone } from '@breeze/shared';
import type { SQL } from 'drizzle-orm';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { db } from '../db';
import { dateFromSqlValue } from '../services/portal/sqlTimestamp';
import {
  discoveryProfiles,
  discoveryJobs,
  discoveredAssets,
  networkTopology,
  topologyLayout,
  topologyManualNodes,
  sites,
  networkMonitors,
  snmpDevices,
  snmpAlertThresholds,
  snmpMetrics,
  devices
} from '../db/schema';
import { enqueueDiscoveryScanAfterCommit, getDiscoveryQueue } from '../jobs/discoveryWorker';
import { isRedisAvailable } from '../services/redis';
import { writeRouteAudit } from '../services/auditEvents';
import { withLegacyTopologyWrite, requireLegacyLayoutNodes } from '../services/topology/legacyWrites';
import { TopologyWriteError, lockLegacyTopologySourceRows } from '../services/topology/writes';
import { TopologyError } from '../services/topology/access';
import { limitTopologyMutationBody } from './topology/mutations';
import { isCronDue } from '../services/automationRuntime';
import { cronScheduleFault } from '../services/cronDue';
import { refusesScheduleTimeZone, scheduleTimeZoneErrorBody, withTrimmedTimeZone } from '../services/scheduleTimeZone';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';
import { DiscoveredAssetSiteMoveError, moveDiscoveredAssetsToSite } from '../services/discoveredAssetSiteMove';
import { discoveredAssetListWhere } from '../services/discoveredAssetListConditions';
import { createDiscoveryJobIfIdle } from '../services/discoveryJobCreation';
import {
  findLinkPlacementConflict,
  PlacementConcurrentUpdateError,
  PlacementLinkConflictError,
  reconcilePlacementOnLinkOrThrow,
} from '../services/assetPlacement';
import { maskOidShapedModel, nicVendorFromMac } from '../services/assetIdentity';
import { reachabilityToListStatus } from '../services/assetReachability';
import { loadReachability } from '../services/assetReachabilityLoader';
import {
  encryptSnmpCommunities,
  encryptSnmpCredentials,
  maskSnmpCommunities,
  maskSnmpCredentials,
  mergeEncryptSnmpCommunities,
  mergeEncryptSnmpCredentials,
  subnetChangeWouldRetainSnmpSecrets,
} from '../services/snmpSecrets';
import { lockSitesForNetworkGate } from '../services/learnedNetworks/siteLock';
import { lockProfileForSave } from '../services/learnedNetworks/profileSaveLock';
import {
  EMPTY_SNMP_SECRET_STATE,
  ProfileNetworkNotAssignableError,
  applySnmpGrantRulesOnSave,
  assertProfileNetworkAssignable,
  isFullSnmpReentry,
  profileWillHoldSnmpSecrets,
  snmpPatchSuppliesSecret,
} from '../services/learnedNetworks/snmpGrants';

// The worker stores the agent's OS string as `{ os: '<name>' }` in jsonb;
// the API contract is a plain string (#9645).
function normalizeOsFingerprint(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (value && typeof value === 'object') {
    const os = (value as { os?: unknown }).os;
    return typeof os === 'string' && os ? os : null;
  }
  return null;
}

export const discoveryRoutes = new Hono();
const requireDiscoveryRead = requirePermission(
  PERMISSIONS.DEVICES_READ.resource,
  PERMISSIONS.DEVICES_READ.action,
);
const requireDiscoveryWrite = requirePermission(
  PERMISSIONS.DEVICES_WRITE.resource,
  PERMISSIONS.DEVICES_WRITE.action,
);
const requireDiscoveryExecute = requirePermission(
  PERMISSIONS.DEVICES_EXECUTE.resource,
  PERMISSIONS.DEVICES_EXECUTE.action,
);
const requireTopologyRead = requirePermission(
  PERMISSIONS.TOPOLOGY_READ.resource,
  PERMISSIONS.TOPOLOGY_READ.action,
);
const requireTopologyWrite = requirePermission(
  PERMISSIONS.TOPOLOGY_WRITE.resource,
  PERMISSIONS.TOPOLOGY_WRITE.action,
);

// Second `devices` alias for GET /assets/:id's suggestedBridgeDeviceId join
// (devices is already joined once for linkedDeviceId in that query).
const bridgeDevices = alias(devices, 'bridge_devices');

// --- Helpers ---

function resolveOrgId(
  auth: { scope: string; orgId: string | null; canAccessOrg: (orgId: string) => boolean; accessibleOrgIds: string[] | null },
  requestedOrgId?: string,
  requireForNonOrg = false
) {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return { error: 'Organization context required', status: 403 } as const;
    if (requestedOrgId && requestedOrgId !== auth.orgId) return { error: 'Access to this organization denied', status: 403 } as const;
    return { orgId: auth.orgId } as const;
  }

  if (requestedOrgId) {
    if (!auth.canAccessOrg(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 } as const;
    }
    return { orgId: requestedOrgId } as const;
  }

  if (auth.scope === 'partner') {
    const accessibleOrgIds = auth.accessibleOrgIds ?? [];
    if (!requireForNonOrg && accessibleOrgIds.length === 1) {
      return { orgId: accessibleOrgIds[0]! } as const;
    }
    return { error: 'orgId is required when partner has multiple organizations', status: 400 } as const;
  }

  if (auth.scope === 'system' && !requestedOrgId) {
    return { error: 'orgId is required for system scope', status: 400 } as const;
  }

  if (requireForNonOrg && !requestedOrgId) return { error: 'orgId is required', status: 400 } as const;
  return { orgId: requestedOrgId ?? auth.orgId ?? null } as const;
}

async function resolveOrgIdForAsset(
  auth: { scope: string; orgId: string | null; canAccessOrg: (orgId: string) => boolean; accessibleOrgIds: string[] | null },
  assetId: string,
  requestedOrgId?: string
) {
  const orgResult = resolveOrgId(auth, requestedOrgId);
  if (!('error' in orgResult)) return orgResult;

  const needsAssetResolution = (
    orgResult.error === 'orgId is required when partner has multiple organizations'
    || orgResult.error === 'orgId is required for system scope'
    || orgResult.error === 'orgId is required'
  );
  if (!needsAssetResolution) return orgResult;

  const [asset] = await db
    .select({ orgId: discoveredAssets.orgId })
    .from(discoveredAssets)
    .where(eq(discoveredAssets.id, assetId))
    .limit(1);
  if (!asset) return { error: 'Asset not found', status: 404 } as const;
  if (!auth.canAccessOrg(asset.orgId)) return { error: 'Access to this organization denied', status: 403 } as const;

  return { orgId: asset.orgId } as const;
}

async function validateRequestedDiscoveryAgent(
  agentId: string | undefined,
  profile: { orgId: string; siteId: string }
) {
  if (!agentId) return { ok: true } as const;

  const [agentDevice] = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      siteId: devices.siteId,
      agentId: devices.agentId,
      status: devices.status,
      isEphemeral: devices.isEphemeral
    })
    .from(devices)
    .where(eq(devices.agentId, agentId))
    .limit(1);

  // Same rule as the pinned scan agent below: a Quick Support session machine
  // is never a scan source.
  if (!agentDevice || agentDevice.isEphemeral) {
    return { ok: false, error: 'Requested agent not found', status: 404 } as const;
  }

  if (agentDevice.orgId !== profile.orgId) {
    return { ok: false, error: 'Requested agent does not belong to the same organization as this profile', status: 403 } as const;
  }

  if (agentDevice.siteId !== profile.siteId) {
    return { ok: false, error: 'Requested agent does not belong to the same site as this profile', status: 403 } as const;
  }

  if (agentDevice.status !== 'online') {
    return { ok: false, error: 'Requested agent is not online', status: 409 } as const;
  }

  return { ok: true } as const;
}

/**
 * #7969: a profile's pinned scan agent must be a real, agent-backed device in
 * the profile's own org and site. Checked on every write that sets a pin or
 * moves a pinned profile's site; online status is deliberately NOT required
 * here — an offline pin fails the run visibly instead (worker
 * resolvePinnedDiscoveryAgent).
 *
 * The lookup runs under the caller's RLS context, so another tenant's device
 * reads as not found; the explicit org comparison is defence in depth (and
 * the composite FK (pinned_device_id, org_id) -> devices(id, org_id) refuses
 * it at the database). Parked and Quick Support devices live in their
 * partner's holding / quick_support org, so the org check excludes them too;
 * isEphemeral is checked anyway.
 */
async function validatePinnedDiscoveryDevice(
  pinnedDeviceId: string,
  profile: { orgId: string; siteId: string }
): Promise<{ ok: true } | { ok: false; error: string }> {
  const [device] = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      siteId: devices.siteId,
      agentId: devices.agentId,
      isEphemeral: devices.isEphemeral,
    })
    .from(devices)
    .where(eq(devices.id, pinnedDeviceId))
    .limit(1);

  if (!device || device.isEphemeral) {
    return { ok: false, error: 'Scan agent device not found' };
  }
  if (device.orgId !== profile.orgId) {
    return { ok: false, error: 'Scan agent must belong to the same organization as this profile' };
  }
  if (device.siteId !== profile.siteId) {
    return { ok: false, error: "Scan agent must be in this profile's site" };
  }
  if (!device.agentId) {
    return { ok: false, error: 'Scan agent device has no Breeze agent' };
  }
  return { ok: true };
}

/**
 * Learned networks (spec 8.3): the 400 body when `networkId` is not a network assigned to the profile's site as
 * saved; null when it is (or is null). The check's query succeeds and the refusal is an application error, so this
 * catch needs no savepoint; any other error is rethrown.
 */
async function refuseUnassignableNetwork(input: { orgId: string; siteId: string; networkId: string | null }):
  Promise<{ error: string; code: ProfileNetworkNotAssignableError['code'] } | null> {
  try {
    await assertProfileNetworkAssignable(input);
    return null;
  } catch (err) {
    if (err instanceof ProfileNetworkNotAssignableError) return { error: err.message, code: err.code };
    throw err;
  }
}

function serializeDiscoveryProfile(profile: typeof discoveryProfiles.$inferSelect) {
  return {
    ...profile,
    snmpCommunities: maskSnmpCommunities(profile.snmpCommunities),
    snmpCredentials: maskSnmpCredentials(profile.snmpCredentials),
  };
}

/**
 * Site scope is enforced in the application layer; tenant RLS only scopes by
 * organization. A restricted caller must therefore have an explicit,
 * allowlisted site on every record. Missing/null site attribution fails closed.
 */
function canAccessRecordSite(
  permissions: UserPermissions | undefined,
  siteId: string | null | undefined,
): boolean {
  if (!permissions?.allowedSiteIds) return true;
  return typeof siteId === 'string' && canAccessSite(permissions, siteId);
}

function withVerifiedAssetLink<
  T extends { linkedDeviceId: string | null; linkSource: string | null },
>(asset: T, verifiedLinkedDeviceId: string | null | undefined): T {
  if (verifiedLinkedDeviceId) {
    return { ...asset, linkedDeviceId: verifiedLinkedDeviceId };
  }
  return { ...asset, linkedDeviceId: null, linkSource: null };
}

async function authorizeRequestedSite(
  orgId: string,
  siteId: string,
  permissions: UserPermissions | undefined,
) {
  if (!canAccessRecordSite(permissions, siteId)) {
    return { ok: false, error: 'Access to this site denied', status: 403 } as const;
  }

  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)))
    .limit(1);
  if (!site) return { ok: false, error: 'Site not found', status: 404 } as const;
  return { ok: true } as const;
}

/**
 * The assets a profile "owns" for a site move: rows in the profile's org that
 * still sit in the profile's CURRENT site and whose `last_job_id` belongs to a
 * job of this profile. Assets already in another site, or last seen by a
 * different profile, stay where they are. Shared by the PATCH move and the
 * pre-commit count endpoint so the UI's "N devices" matches what moves.
 */
function selectMovableProfileAssets(
  executor: Pick<typeof db, 'select'>,
  profile: { id: string; orgId: string; siteId: string },
) {
  return executor
    .select({ id: discoveredAssets.id })
    .from(discoveredAssets)
    .innerJoin(discoveryJobs, eq(discoveryJobs.id, discoveredAssets.lastJobId))
    .where(and(
      eq(discoveredAssets.orgId, profile.orgId),
      eq(discoveredAssets.siteId, profile.siteId),
      eq(discoveryJobs.profileId, profile.id),
    ));
}

type ProfileAssetMoveSummary = {
  candidates: number;
  moved: number;
  unlinkedDevices: number;
  monitorsReattached: number;
  topologyPoliciesDisabled: number;
};

async function authorizeAssetSet(
  orgId: string | null,
  assetIds: string[],
  permissions: UserPermissions | undefined,
) {
  const uniqueAssetIds = Array.from(new Set(assetIds));
  const conditions: SQL[] = [inArray(discoveredAssets.id, uniqueAssetIds)];
  if (orgId) conditions.push(eq(discoveredAssets.orgId, orgId));

  const assets = await db
    .select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      siteId: discoveredAssets.siteId,
    })
    .from(discoveredAssets)
    .where(and(...conditions));

  if (assets.length !== uniqueAssetIds.length) {
    return { ok: false, error: 'One or more assets not found', status: 404 } as const;
  }
  if (assets.some((asset) => !canAccessRecordSite(permissions, asset.siteId))) {
    return { ok: false, error: 'Access to this site denied', status: 403 } as const;
  }
  return { ok: true, assets } as const;
}

async function loadAuthorizedAsset(
  assetId: string,
  orgId: string | null,
  permissions: UserPermissions | undefined,
) {
  const conditions: SQL[] = [eq(discoveredAssets.id, assetId)];
  if (orgId) conditions.push(eq(discoveredAssets.orgId, orgId));

  const [asset] = await db
    .select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      siteId: discoveredAssets.siteId,
    })
    .from(discoveredAssets)
    .where(and(...conditions))
    .limit(1);

  if (!asset) return { ok: false, error: 'Asset not found', status: 404 } as const;
  if (!canAccessRecordSite(permissions, asset.siteId)) {
    return { ok: false, error: 'Access to this site denied', status: 403 } as const;
  }
  return { ok: true, asset } as const;
}

// --- Zod Schemas ---

const listProfilesSchema = z.object({
  orgId: z.string().guid().optional()
});

const scheduleSchema = z.object({
  type: z.enum(['manual', 'cron', 'interval']),
  cron: z.string().min(1).optional(),
  intervalMinutes: z.number().int().positive().optional(),
  // The worker ignores spaces around it.
  timezone: z.string().trim().min(1).optional()
}).refine((data) => {
  if (data.type === 'cron') return Boolean(data.cron);
  if (data.type === 'interval') return Boolean(data.intervalMinutes);
  return true;
}, { message: 'Schedule details required for selected type' });

/** The fields of a profile schedule that decide when it runs. */
const SCHEDULE_KEYS = ['type', 'cron', 'intervalMinutes', 'timezone'] as const;

/**
 * The refusal for a cron schedule with an unknown time zone; `stored` is the
 * schedule the profile has now. The other types do not run by the zone; it is
 * checked when they become cron. `turnsOn`: the save switches the profile on,
 * so the stored zone is checked too.
 */
function scheduleTimeZoneRefusal(next: z.infer<typeof scheduleSchema> | undefined, stored?: unknown, turnsOn = false) {
  const schedule = withTrimmedTimeZone(next ?? (turnsOn ? stored : undefined)) as { type?: unknown; timezone?: unknown } | null | undefined;
  if (schedule?.type !== 'cron' || typeof schedule.timezone !== 'string') return null; // no text: the worker's default, UTC
  if (!refusesScheduleTimeZone(SCHEDULE_KEYS, schedule, stored, turnsOn)) return null;
  return scheduleTimeZoneErrorBody('Invalid profile schedule', ['schedule', 'timezone']);
}

const alertSettingsSchema = z.object({
  enabled: z.boolean(),
  alertOnNew: z.boolean(),
  alertOnDisappeared: z.boolean(),
  alertOnChanged: z.boolean(),
  changeRetentionDays: z.number().int().min(1).max(365)
}).optional();

const createProfileSchema = z.object({
  orgId: z.string().guid().optional(),
  siteId: z.string().guid(),
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  subnets: z.array(z.string().min(1)).min(1),
  excludeIps: z.array(z.string()).optional(),
  methods: z.array(z.string().min(1)).min(1),
  portRanges: z.any().optional(),
  snmpCommunities: z.array(z.string()).optional(),
  snmpCredentials: z.any().optional(),
  schedule: scheduleSchema,
  deepScan: z.boolean().optional(),
  identifyOS: z.boolean().optional(),
  resolveHostnames: z.boolean().optional(),
  timeout: z.number().int().positive().optional(),
  concurrency: z.number().int().positive().optional(),
  alertSettings: alertSettingsSchema,
  // #7969: devices.id of the agent that must run this profile's scans; null
  // or absent = automatic selection.
  pinnedDeviceId: z.string().guid().nullable().optional(),
  // Learned networks (#12369, spec 8.3): narrow the profile to one network assigned to its site; null or absent = all.
  networkId: z.string().guid().nullable().optional()
});

const updateProfileSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  // Changing the site only re-homes the profile (future jobs copy the new site).
  // `moveDiscoveredAssets` additionally moves the assets this profile discovered
  // that still sit in the OLD site (see selectMovableProfileAssets). Ignored
  // when `siteId` is absent or equals the current site.
  siteId: z.string().guid().optional(),
  moveDiscoveredAssets: z.boolean().optional(),
  description: z.string().optional(),
  subnets: z.array(z.string().min(1)).min(1).optional(),
  excludeIps: z.array(z.string()).optional(),
  methods: z.array(z.string().min(1)).min(1).optional(),
  portRanges: z.any().optional(),
  snmpCommunities: z.array(z.string()).optional(),
  snmpCredentials: z.any().optional(),
  schedule: scheduleSchema.optional(),
  enabled: z.boolean().optional(),
  deepScan: z.boolean().optional(),
  identifyOS: z.boolean().optional(),
  resolveHostnames: z.boolean().optional(),
  timeout: z.number().int().positive().optional(),
  concurrency: z.number().int().positive().optional(),
  alertSettings: alertSettingsSchema,
  // #7969: null clears the pin (automatic selection).
  pinnedDeviceId: z.string().guid().nullable().optional(),
  // Learned networks (#12369, spec 8.3): null clears the narrowing. A stored value is re-checked on every save.
  networkId: z.string().guid().nullable().optional(),
  // The `updatedAt` the caller read. When it is given and the profile was changed since, nothing is written (409).
  updatedAt: z.string().datetime({ offset: true }).optional()
});

const scanSchema = z.object({
  profileId: z.string().guid(),
  agentId: z.string().optional(),
  orgId: z.string().guid().optional()
});

const listJobsSchema = z.object({
  orgId: z.string().guid().optional()
});

// --- Next-run helpers ---

function getNextCronOccurrence(cronExpr: string, timezone: string, from: Date): Date | null {
  if (cronScheduleFault(cronExpr, timezone)) return null;
  // Walk minute-by-minute up to 7 days ahead
  const limit = 7 * 24 * 60;
  const candidate = new Date(from);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1); // start from next minute
  for (let i = 0; i < limit; i++) {
    if (isCronDue(cronExpr, timezone, candidate)) return candidate;
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  return null;
}

function getNextIntervalRun(lastRunAt: Date | null, intervalMinutes: number, now: Date): Date {
  if (!lastRunAt) return now; // due immediately
  const next = new Date(lastRunAt.getTime() + intervalMinutes * 60 * 1000);
  return next > now ? next : now; // if overdue, due now
}

const listAssetsSchema = z.object({
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  approvalStatus: z.enum(['pending', 'approved', 'dismissed']).optional(),
  assetType: z.enum([
    'workstation', 'server', 'printer', 'router', 'switch',
    'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'
  ]).optional(),
  linkedDeviceId: z.string().guid().optional()
});

const linkAssetSchema = z.object({
  deviceId: z.string().guid()
});

const topologyQuerySchema = z.object({
  orgId: z.string().guid().optional()
});

// LOCKED body contract for the drag-to-save layout upsert (#1728). `siteId`
// scopes the upsert key (rows are unique per site_id/node_type/node_id) and is
// validated against the caller's site access; `orgId` is server-derived via
// resolveOrgId. Each accepted position becomes an upsert with pinned=true.
const layoutPatchSchema = z.object({
  siteId: z.string().guid(),
  orgId: z.string().guid().optional(),
  positions: z.array(z.object({
    nodeType: z.enum(['discovered_asset', 'manual_node']),
    nodeId: z.string().guid(),
    x: z.number().finite().min(-1_000_000).max(1_000_000),
    y: z.number().finite().min(-1_000_000).max(1_000_000),
  })).min(1).max(2000),
});

// Manual topology placeholder node (#1728 phase 4). `orgId` is server-derived via
// resolveOrgId; `siteId` is validated against the resolved org + caller site access.
const manualNodeRoleSchema = z.enum(['switch', 'router', 'ap', 'firewall', 'patch_panel', 'other']);
const createManualNodeSchema = z.object({
  orgId: z.string().guid().optional(),
  siteId: z.string().guid(),
  label: z.string().trim().min(1).max(255),
  role: manualNodeRoleSchema,
  notes: z.string().trim().max(2000).optional(),
});

// Manual topology edge (#1728 phase 4). Each endpoint is an asset/manual-node in
// the resolved (org, site); `orgId` is server-derived via resolveOrgId.
const manualEdgeEndpointSchema = z.object({
  type: z.enum(['discovered_asset', 'manual_node']),
  id: z.string().guid(),
});
const createManualEdgeSchema = z.object({
  orgId: z.string().guid().optional(),
  siteId: z.string().guid(),
  source: manualEdgeEndpointSchema,
  target: manualEdgeEndpointSchema,
});

const bulkApproveSchema = z.object({
  assetIds: z.array(z.string().guid()).min(1).max(200)
});

const bulkDismissSchema = z.object({
  assetIds: z.array(z.string().guid()).min(1).max(200)
});

const updateAssetSchema = z.object({
  // null clears the display name — the edit form sends `label: null` for an
  // empty Display Name field, so this must be nullable, not just optional.
  label: z.string().max(255).nullish(),
  notes: z.string().nullish(),
  tags: z.string().array().optional(),
  // NOTE: keep this list literal — do NOT derive it from `discoveredAssetTypeEnum.enumValues`.
  // Several sibling tests fully mock '../db/schema' (vi.mock without importOriginal), so a
  // runtime reference to the enum here makes this module throw at import in those suites
  // (green locally, red in the full CI run — see #1424 / partner_multi_org_orgid.test.ts).
  assetType: z.enum([
    'workstation', 'server', 'printer', 'router', 'switch', 'firewall',
    'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown'
  ]).optional(),
  resetTypeToAuto: z.boolean().optional(),
  // Move the asset to another site of the same org. Runs through
  // services/discoveredAssetSiteMove.ts (device link + monitors + topology).
  siteId: z.string().guid().optional()
}).refine(
  (v) => !(v.assetType !== undefined && v.resetTypeToAuto === true),
  { message: 'assetType and resetTypeToAuto are mutually exclusive' }
);

// --- Routes ---

discoveryRoutes.use('*', authMiddleware);

// ==================== PROFILE ROUTES ====================

discoveryRoutes.get(
  '/profiles',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  zValidator('query', listProfilesSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const orgResult = resolveOrgId(auth, query.orgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: SQL[] = [];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      if (permissions.allowedSiteIds.length === 0) return c.json({ data: [] });
      conditions.push(inArray(discoveryProfiles.siteId, permissions.allowedSiteIds));
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const allResults = await db.select({ profile: discoveryProfiles })
      .from(discoveryProfiles)
      .where(where)
      .orderBy(desc(discoveryProfiles.createdAt));
    const results = allResults.filter((row) => canAccessRecordSite(permissions, row.profile.siteId));

    // Last run = newest completed job per profile. Deliberately a separate
    // grouped query, not a correlated subquery in the select above: a
    // single-table drizzle select strips table qualifiers from `sql` chunks,
    // which made `profile_id = id` bind to discovery_jobs.id and always
    // yield NULL (#9644). Scoped to the profiles the caller may access.
    const lastRunByProfile = new Map<string, string | Date | null>();
    if (results.length > 0) {
      const lastRuns = await db.select({
        profileId: discoveryJobs.profileId,
        lastRunAt: sql<string | null>`max(${discoveryJobs.completedAt})`
      }).from(discoveryJobs)
        .where(and(
          inArray(discoveryJobs.profileId, results.map((row) => row.profile.id)),
          eq(discoveryJobs.status, 'completed')
        ))
        .groupBy(discoveryJobs.profileId);
      for (const run of lastRuns) {
        if (run.profileId) lastRunByProfile.set(run.profileId, run.lastRunAt);
      }
    }

    return c.json({
      data: results.map((row) => {
        const p = row.profile;
        const lastRun = lastRunByProfile.get(p.id);
        return {
          id: p.id,
          orgId: p.orgId,
          siteId: p.siteId,
          name: p.name,
          description: p.description,
          enabled: p.enabled,
          subnets: p.subnets,
          methods: p.methods,
          schedule: p.schedule,
          deepScan: p.deepScan,
          resolveHostnames: p.resolveHostnames,
          alertSettings: p.alertSettings ?? null,
          pinnedDeviceId: p.pinnedDeviceId ?? null,
          createdAt: p.createdAt.toISOString(),
          updatedAt: p.updatedAt.toISOString(),
          lastRunAt: lastRun ? dateFromSqlValue(lastRun).toISOString() : null
        };
      })
    });
  }
);

discoveryRoutes.post(
  '/profiles',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', createProfileSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const body = c.req.valid('json');
    const timeZoneRefusal = scheduleTimeZoneRefusal(body.schedule);
    if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);
    const oversizedSubnet = body.deepScan ? null : findOversizedDiscoverySubnet(body.subnets);
    if (oversizedSubnet) return c.json({ error: discoverySubnetTooLargeMessage(oversizedSubnet) }, 400);
    const orgResult = resolveOrgId(auth, body.orgId, true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);
    const siteAuthorization = await authorizeRequestedSite(
      orgResult.orgId!,
      body.siteId,
      permissions,
    );
    if (!siteAuthorization.ok) {
      return c.json({ error: siteAuthorization.error }, siteAuthorization.status);
    }
    if (body.pinnedDeviceId) {
      const pin = await validatePinnedDiscoveryDevice(body.pinnedDeviceId, { orgId: orgResult.orgId!, siteId: body.siteId });
      if (!pin.ok) return c.json({ error: pin.error }, 400);
    }

    // Learned networks (spec 8.3): the shared site lock, then the insert; the profile, its secrets, mode and grants
    // commit together in this request transaction.
    await lockSitesForNetworkGate([body.siteId], 'shared');
    const networkRefusal = await refuseUnassignableNetwork({
      orgId: orgResult.orgId!, siteId: body.siteId, networkId: body.networkId ?? null,
    });
    if (networkRefusal) return c.json(networkRefusal, 400);

    const [profile] = await db.insert(discoveryProfiles).values({
      orgId: orgResult.orgId!,
      siteId: body.siteId,
      name: body.name,
      description: body.description ?? null,
      subnets: body.subnets,
      excludeIps: body.excludeIps ?? [],
      methods: body.methods as any,
      portRanges: body.portRanges ?? null,
      snmpCommunities: encryptSnmpCommunities(body.snmpCommunities) ?? [],
      snmpCredentials: body.snmpCredentials === undefined ? null : encryptSnmpCredentials(body.snmpCredentials),
      schedule: body.schedule,
      deepScan: body.deepScan ?? false,
      identifyOS: body.identifyOS ?? false,
      resolveHostnames: body.resolveHostnames ?? false,
      timeout: body.timeout ?? null,
      concurrency: body.concurrency ?? null,
      alertSettings: body.alertSettings ?? null,
      pinnedDeviceId: body.pinnedDeviceId ?? null,
      networkId: body.networkId ?? null,
      createdBy: auth.user?.id ?? null
    }).returning();

    if (profile) {
      // Creating a profile with secrets is a full re-entry (rule 1).
      const incoming = { communities: body.snmpCommunities, credentials: body.snmpCredentials };
      await applySnmpGrantRulesOnSave({
        orgId: profile.orgId,
        profileId: profile.id,
        siteId: profile.siteId,
        networkId: profile.networkId ?? null,
        fullReentry: isFullSnmpReentry({ existing: EMPTY_SNMP_SECRET_STATE, incoming }),
        suppliedAnySecret: snmpPatchSuppliesSecret(incoming),
        willHoldSecrets: profileWillHoldSnmpSecrets({ communities: profile.snmpCommunities ?? [], credentials: profile.snmpCredentials }),
        actorUserId: auth.user.id,
      });
    }

    writeRouteAudit(c, {
      orgId: profile?.orgId ?? orgResult.orgId,
      action: 'discovery.profile.create',
      resourceType: 'discovery_profile',
      resourceId: profile?.id,
      resourceName: profile?.name
    });

    return c.json(profile ? serializeDiscoveryProfile(profile) : profile, 201);
  }
);

discoveryRoutes.get(
  '/profiles/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const profileId = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryProfiles.id, profileId)];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));

    const [profile] = await db.select().from(discoveryProfiles)
      .where(and(...conditions)).limit(1);
    if (!profile) return c.json({ error: 'Profile not found' }, 404);
    if (!canAccessRecordSite(permissions, profile.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    return c.json(serializeDiscoveryProfile(profile));
  }
);

// GET /profiles/:id/movable-assets — how many assets a site change WITH
// `moveDiscoveredAssets` would move, so the UI can show the count before the
// user commits. Same selection as the PATCH path.
discoveryRoutes.get(
  '/profiles/:id/movable-assets',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const profileId = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryProfiles.id, profileId)];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));

    const [profile] = await db.select({
      id: discoveryProfiles.id,
      orgId: discoveryProfiles.orgId,
      siteId: discoveryProfiles.siteId,
    }).from(discoveryProfiles)
      .where(and(...conditions)).limit(1);
    if (!profile) return c.json({ error: 'Profile not found' }, 404);
    if (!canAccessRecordSite(permissions, profile.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const candidates = await selectMovableProfileAssets(db, profile);
    return c.json({ count: candidates.length, siteId: profile.siteId });
  }
);

discoveryRoutes.patch(
  '/profiles/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', updateProfileSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const profileId = c.req.param('id')!;
    const { updatedAt: readAt, ...updates } = c.req.valid('json');
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    if (Object.keys(updates).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryProfiles.id, profileId)];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));

    const [existing] = await db.select({
      id: discoveryProfiles.id,
      orgId: discoveryProfiles.orgId,
      siteId: discoveryProfiles.siteId,
      subnets: discoveryProfiles.subnets,
      excludeIps: discoveryProfiles.excludeIps,
      snmpCommunities: discoveryProfiles.snmpCommunities,
      snmpCredentials: discoveryProfiles.snmpCredentials,
      deepScan: discoveryProfiles.deepScan,
      pinnedDeviceId: discoveryProfiles.pinnedDeviceId,
    }).from(discoveryProfiles)
      .where(and(...conditions)).limit(1);
    if (!existing) return c.json({ error: 'Profile not found' }, 404);
    if (!canAccessRecordSite(permissions, existing.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Learned networks (spec 8.3): the unlocked read above serves the 404, the site-access check and the lock set
    // only. Shared site locks (both sites on a move), then the profile row FOR UPDATE; every read of the stored
    // profile from here on, retained secrets included, uses the locked row. The destination, secrets, mode and
    // grants then commit together in this request transaction.
    const locked = await lockProfileForSave({
      orgId: existing.orgId,
      profileId,
      siteIds: [existing.siteId, ...(updates.siteId ? [updates.siteId] : [])],
    });
    if (!locked) return c.json({ error: 'Profile not found' }, 404);
    const changedSinceRead = readAt !== undefined && Date.parse(readAt) !== locked.updatedAt.getTime();
    if (locked.siteId !== existing.siteId || changedSinceRead) {
      // The locks were taken for the site this request saw; a profile moved in between cannot be saved under them.
      return c.json({
        error: 'This profile changed while it was being saved. Reload it and try again.',
        code: 'PROFILE_CHANGED',
      }, 409);
    }

    const timeZoneRefusal = scheduleTimeZoneRefusal(updates.schedule, locked.schedule, updates.enabled === true && locked.enabled === false);
    if (timeZoneRefusal) return c.json(timeZoneRefusal, 400);

    // The agent skips subnets over the host limit unless DeepScan is on.
    // Re-check whenever the update touches either input to that rule.
    if (updates.subnets !== undefined || updates.deepScan !== undefined) {
      const effectiveDeepScan = updates.deepScan ?? locked.deepScan ?? false;
      const oversizedSubnet = effectiveDeepScan
        ? null
        : findOversizedDiscoverySubnet(updates.subnets ?? locked.subnets ?? []);
      if (oversizedSubnet) return c.json({ error: discoverySubnetTooLargeMessage(oversizedSubnet) }, 400);
    }

    const siteChanged = updates.siteId !== undefined && updates.siteId !== locked.siteId;

    // Same origin-binding contract as credentialOriginBinding.ts: a masked or simply omitted
    // snmpCommunities/snmpCredentials field must not carry the org's live
    // SNMP secrets forward onto a destination this profile has never probed
    // before. That covers a widened `subnets` set, a narrowed `excludeIps`
    // set (un-walling a host already inside an approved subnet), and any
    // `siteId` move (the stored subnets have no site binding of their own —
    // the site picks the physical LAN they're probed on).
    if (
      subnetChangeWouldRetainSnmpSecrets({
        existingSubnets: locked.subnets,
        nextSubnets: updates.subnets,
        existingExcludeIps: locked.excludeIps,
        nextExcludeIps: updates.excludeIps,
        siteChanged,
        existingCommunities: locked.snmpCommunities,
        nextCommunities: updates.snmpCommunities,
        existingCredentials: locked.snmpCredentials,
        nextCredentials: updates.snmpCredentials,
      })
    ) {
      return c.json({
        error: 'Adding or changing subnets requires re-entering the SNMP credentials, or clearing them',
      }, 400);
    }

    // Site change gate, mirroring PATCH /assets/:id: the target site must
    // exist in the profile's org, and a site-restricted caller must be allowed
    // to place the profile INTO it — the source-site check above does not
    // cover the destination.
    let siteMoveTarget: { fromSiteId: string; toSiteId: string } | null = null;
    if (updates.siteId !== undefined && updates.siteId !== locked.siteId) {
      const [targetSite] = await db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, updates.siteId), eq(sites.orgId, locked.orgId)))
        .limit(1);
      if (!targetSite) {
        return c.json({ error: 'Target site not found or belongs to a different organization' }, 400);
      }
      if (permissions?.allowedSiteIds && !canAccessSite(permissions, updates.siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }
      siteMoveTarget = { fromSiteId: locked.siteId, toSiteId: updates.siteId };
    }
    const moveAssets = siteMoveTarget !== null && updates.moveDiscoveredAssets === true;

    // #7969: the pin is checked against the site the profile will have AFTER
    // this update. A site move that leaves a stored pin behind is refused
    // rather than silently carried (it could never run) or silently cleared.
    // An unchanged pin re-sent by the form on an unrelated edit (rename,
    // schedule) is NOT re-validated: a pin gone stale since it was set fails
    // the scan visibly at run time, and must not lock the rest of the profile.
    const effectiveSiteId = siteMoveTarget?.toSiteId ?? locked.siteId;
    const nextPin = updates.pinnedDeviceId !== undefined ? updates.pinnedDeviceId : locked.pinnedDeviceId;
    const pinChanged = updates.pinnedDeviceId !== undefined && updates.pinnedDeviceId !== locked.pinnedDeviceId;
    if (nextPin && (pinChanged || siteMoveTarget)) {
      const pin = await validatePinnedDiscoveryDevice(nextPin, { orgId: locked.orgId, siteId: effectiveSiteId });
      if (!pin.ok) {
        return c.json({
          error: pinChanged
            ? pin.error
            : "This profile's pinned scan agent is not in the new site. Choose a scan agent in that site, or set it to automatic.",
        }, 400);
      }
    }

    // Learned networks (spec 8.3): every save whose resulting network_id is non-null is checked against the site the
    // profile will have after it, including a save that does not mention networkId (a site move leaving it behind).
    const networkRefusal = await refuseUnassignableNetwork({
      orgId: locked.orgId,
      siteId: effectiveSiteId,
      networkId: updates.networkId !== undefined ? updates.networkId : locked.networkId,
    });
    if (networkRefusal) return c.json(networkRefusal, 400);

    const setValues: Record<string, unknown> = { updatedAt: new Date() };
    if (siteMoveTarget) setValues.siteId = siteMoveTarget.toSiteId;
    if (updates.name !== undefined) setValues.name = updates.name;
    if (updates.description !== undefined) setValues.description = updates.description;
    if (updates.subnets !== undefined) setValues.subnets = updates.subnets;
    if (updates.excludeIps !== undefined) setValues.excludeIps = updates.excludeIps;
    if (updates.methods !== undefined) setValues.methods = updates.methods;
    if (updates.portRanges !== undefined) setValues.portRanges = updates.portRanges;
    if (updates.snmpCommunities !== undefined) setValues.snmpCommunities = mergeEncryptSnmpCommunities(updates.snmpCommunities, locked.snmpCommunities);
    if (updates.snmpCredentials !== undefined) setValues.snmpCredentials = mergeEncryptSnmpCredentials(updates.snmpCredentials, locked.snmpCredentials);
    if (updates.schedule !== undefined) setValues.schedule = updates.schedule;
    if (updates.enabled !== undefined) setValues.enabled = updates.enabled;
    if (updates.deepScan !== undefined) setValues.deepScan = updates.deepScan;
    if (updates.identifyOS !== undefined) setValues.identifyOS = updates.identifyOS;
    if (updates.resolveHostnames !== undefined) setValues.resolveHostnames = updates.resolveHostnames;
    if (updates.timeout !== undefined) setValues.timeout = updates.timeout;
    if (updates.concurrency !== undefined) setValues.concurrency = updates.concurrency;
    if (updates.alertSettings !== undefined) setValues.alertSettings = updates.alertSettings;
    if (updates.pinnedDeviceId !== undefined) setValues.pinnedDeviceId = updates.pinnedDeviceId;
    if (updates.networkId !== undefined) setValues.networkId = updates.networkId;

    const applyProfileUpdate = (executor: Pick<typeof db, 'update'>) => executor
      .update(discoveryProfiles)
      .set(setValues)
      .where(eq(discoveryProfiles.id, profileId))
      .returning();

    let updated: typeof discoveryProfiles.$inferSelect | undefined;
    let assetMove: ProfileAssetMoveSummary | null = null;
    if (moveAssets && siteMoveTarget) {
      // One transaction: the asset moves (device links, monitors, topology
      // triggers) and the profile's new site stand or fall together. The
      // candidates are selected on the tx so a concurrent scan cannot slip an
      // asset between the count and the move.
      const moveOrgId = locked.orgId;
      const moveTarget = siteMoveTarget;
      const source = { id: locked.id, orgId: locked.orgId, siteId: locked.siteId };
      try {
        ({ updated, assetMove } = await db.transaction(async (tx) => {
          const candidates = await selectMovableProfileAssets(tx, source);
          const results = candidates.length > 0
            ? await moveDiscoveredAssetsToSite({
              tx, orgId: moveOrgId, assetIds: candidates.map((row) => row.id), targetSiteId: moveTarget.toSiteId,
            })
            : [];
          const [row] = await applyProfileUpdate(tx);
          return {
            updated: row,
            assetMove: {
              candidates: candidates.length,
              moved: results.filter((r) => r.moved).length,
              unlinkedDevices: results.filter((r) => r.unlinkedDeviceId !== null).length,
              monitorsReattached: results.reduce((sum, r) => sum + r.monitorsReattached, 0),
              topologyPoliciesDisabled: results.reduce((sum, r) => sum + r.topologyPoliciesDisabled, 0),
            },
          };
        }));
      } catch (err) {
        if (err instanceof DiscoveredAssetSiteMoveError) {
          if (err.code === 'site_not_found') return c.json({ error: err.message }, 400);
          return c.json({ error: 'Failed to move discovered assets to the new site' }, 500);
        }
        throw err;
      }
    } else {
      [updated] = await applyProfileUpdate(db);
    }

    // 0-row write despite the prior access-checked SELECT => RLS rejection or a
    // race. Surface it rather than returning 200 + null (a silent failure).
    if (!updated) {
      return c.json({ error: 'Failed to update discovery profile' }, 500);
    }

    // Learned networks (spec 8.3): grants follow the profile as saved. After every early return, so a grant write
    // never precedes a response that leaves the profile row unchanged.
    const incoming = { communities: updates.snmpCommunities, credentials: updates.snmpCredentials };
    await applySnmpGrantRulesOnSave({
      orgId: updated.orgId,
      profileId: updated.id,
      siteId: updated.siteId,
      networkId: updated.networkId ?? null,
      fullReentry: isFullSnmpReentry({
        existing: { communities: locked.snmpCommunities ?? [], credentials: locked.snmpCredentials },
        incoming,
      }),
      suppliedAnySecret: snmpPatchSuppliesSecret(incoming),
      willHoldSecrets: profileWillHoldSnmpSecrets({ communities: updated.snmpCommunities ?? [], credentials: updated.snmpCredentials }),
      actorUserId: auth.user.id,
    });

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'discovery.profile.update',
      resourceType: 'discovery_profile',
      resourceId: updated.id,
      resourceName: updated.name,
      details: {
        changedFields: Object.keys(updates),
        ...(siteMoveTarget ? { siteMove: { ...siteMoveTarget, assetMove } } : {}),
      }
    });

    return c.json({
      ...serializeDiscoveryProfile(updated),
      ...(assetMove ? { assetMove } : {}),
    });
  }
);

discoveryRoutes.delete(
  '/profiles/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const profileId = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryProfiles.id, profileId)];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));

    const [existing] = await db.select({
      id: discoveryProfiles.id,
      orgId: discoveryProfiles.orgId,
      siteId: discoveryProfiles.siteId,
      name: discoveryProfiles.name
    }).from(discoveryProfiles)
      .where(and(...conditions)).limit(1);
    if (!existing) return c.json({ error: 'Profile not found' }, 404);
    if (!canAccessRecordSite(permissions, existing.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Delete related jobs and profile atomically
    await db.transaction(async (tx) => {
      await tx.delete(discoveryJobs).where(eq(discoveryJobs.profileId, profileId));
      await tx.delete(discoveryProfiles).where(eq(discoveryProfiles.id, profileId));
    });

    writeRouteAudit(c, {
      orgId: existing.orgId,
      action: 'discovery.profile.delete',
      resourceType: 'discovery_profile',
      resourceId: existing.id,
      resourceName: existing.name
    });

    return c.json({ success: true });
  }
);

// ==================== SCAN / JOB ROUTES ====================

discoveryRoutes.post(
  '/scan',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryExecute,
  requireMfa(),
  zValidator('json', scanSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const body = c.req.valid('json');
    const orgResult = resolveOrgId(auth, body.orgId ?? c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryProfiles.id, body.profileId)];
    if (orgResult.orgId) conditions.push(eq(discoveryProfiles.orgId, orgResult.orgId));

    const [profile] = await db.select().from(discoveryProfiles)
      .where(and(...conditions)).limit(1);
    if (!profile) return c.json({ error: 'Profile not found' }, 404);
    if (!canAccessRecordSite(permissions, profile.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const requestedAgentValidation = await validateRequestedDiscoveryAgent(body.agentId, {
      orgId: profile.orgId,
      siteId: profile.siteId
    });
    if (!requestedAgentValidation.ok) {
      return c.json({ error: requestedAgentValidation.error }, requestedAgentValidation.status);
    }

    const created = await createDiscoveryJobIfIdle({
      profileId: profile.id,
      orgId: profile.orgId,
      siteId: profile.siteId,
      agentId: body.agentId ?? null,
    });
    const job = created?.job;
    if (!job) return c.json({ error: 'Failed to create job' }, 500);
    if (!created.created) {
      return c.json({ error: 'A discovery job is already scheduled or running for this profile', jobId: job.id }, 409);
    }

    // Enqueue scan dispatch via BullMQ
    if (!isRedisAvailable()) {
      await db.update(discoveryJobs).set({
        status: 'failed',
        completedAt: new Date(),
        errors: { message: 'Background job service unavailable' },
        updatedAt: new Date()
      }).where(eq(discoveryJobs.id, job.id));
      return c.json({ error: 'Background job service unavailable. Redis is required for scan dispatch.' }, 503);
    }

    // The job row commits with this request's transaction; the dispatch worker
    // must not see the queue job before then (#7187 hazard). 201 means the job
    // is durably recorded: an enqueue that fails after commit leaves it
    // 'scheduled', and the scheduler's sweep re-enqueues it.
    enqueueDiscoveryScanAfterCommit({
      jobId: job.id,
      profileId: profile.id,
      orgId: profile.orgId,
      siteId: profile.siteId,
      agentId: body.agentId ?? null,
    });

    writeRouteAudit(c, {
      orgId: job.orgId,
      action: 'discovery.scan.queue',
      resourceType: 'discovery_job',
      resourceId: job.id,
      details: { profileId: profile.id, agentId: body.agentId ?? null }
    });

    return c.json(job, 201);
  }
);

discoveryRoutes.get(
  '/jobs',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  zValidator('query', listJobsSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const orgResult = resolveOrgId(auth, query.orgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const jobConditions: SQL[] = [];
    if (orgResult.orgId) jobConditions.push(eq(discoveryJobs.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      if (permissions.allowedSiteIds.length === 0) return c.json({ data: [] });
      jobConditions.push(inArray(discoveryJobs.siteId, permissions.allowedSiteIds));
    }
    const where = jobConditions.length > 0 ? and(...jobConditions) : undefined;

    const results = await db
      .select({
        id: discoveryJobs.id,
        orgId: discoveryJobs.orgId,
        siteId: discoveryJobs.siteId,
        profileId: discoveryProfiles.id,
        profileName: discoveryProfiles.name,
        agentId: discoveryJobs.agentId,
        status: discoveryJobs.status,
        scheduledAt: discoveryJobs.scheduledAt,
        startedAt: discoveryJobs.startedAt,
        completedAt: discoveryJobs.completedAt,
        hostsScanned: discoveryJobs.hostsScanned,
        hostsDiscovered: discoveryJobs.hostsDiscovered,
        newAssets: discoveryJobs.newAssets,
        errors: discoveryJobs.errors,
        createdAt: discoveryJobs.createdAt
      })
      .from(discoveryJobs)
      // Profile details only while the profile is in the job's org and site.
      .leftJoin(discoveryProfiles, and(
        eq(discoveryJobs.profileId, discoveryProfiles.id),
        eq(discoveryProfiles.orgId, discoveryJobs.orgId),
        eq(discoveryProfiles.siteId, discoveryJobs.siteId),
      ))
      .where(where)
      .orderBy(desc(discoveryJobs.createdAt));

    type JobRow = {
      id: string;
      orgId: string;
      siteId: string;
      profileId: string | null;
      profileName: string | null;
      agentId: string | null;
      status: string;
      scheduledAt: string | null;
      startedAt: string | null;
      completedAt: string | null;
      hostsScanned: number | null;
      hostsDiscovered: number | null;
      newAssets: number | null;
      errors: unknown;
      createdAt: string;
    };

    const jobRows: JobRow[] = results.filter((job) => canAccessRecordSite(permissions, job.siteId)).map((j) => ({
      ...j,
      status: j.status as string,
      createdAt: j.createdAt.toISOString(),
      scheduledAt: j.scheduledAt?.toISOString() ?? null,
      startedAt: j.startedAt?.toISOString() ?? null,
      completedAt: j.completedAt?.toISOString() ?? null
    }));

    // Build synthetic "pending" rows for the next scheduled run of each active profile
    const profileWhere: SQL[] = [eq(discoveryProfiles.enabled, true)];
    if (orgResult.orgId) profileWhere.push(eq(discoveryProfiles.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      profileWhere.push(inArray(discoveryProfiles.siteId, permissions.allowedSiteIds));
    }

    const activeProfiles = await db
      .select({
        id: discoveryProfiles.id,
        orgId: discoveryProfiles.orgId,
        siteId: discoveryProfiles.siteId,
        name: discoveryProfiles.name,
        schedule: discoveryProfiles.schedule
      })
      .from(discoveryProfiles)
      .where(and(...profileWhere));

    // Profiles that already have a scheduled/running job don't need a pending row
    const activeProfileIds = new Set(
      jobRows
        .filter((j) => j.status === 'scheduled' || j.status === 'running')
        .map((j) => j.profileId)
    );

    const now = new Date();
    const pendingRows: typeof jobRows = [];

    for (const profile of activeProfiles.filter((entry) => canAccessRecordSite(permissions, entry.siteId))) {
      if (activeProfileIds.has(profile.id)) continue;

      const sched = profile.schedule as { type?: string; cron?: string; intervalMinutes?: number; timezone?: unknown } | null;
      if (!sched || sched.type === 'manual') continue;

      let nextRunAt: Date | null = null;

      if (sched.type === 'interval' && sched.intervalMinutes) {
        // Find the most recent job for this profile to compute next interval
        const lastJob = jobRows.find((j) => j.profileId === profile.id);
        const lastRunAt = lastJob?.scheduledAt ? new Date(lastJob.scheduledAt) : null;
        nextRunAt = getNextIntervalRun(lastRunAt, sched.intervalMinutes, now);
      } else if (sched.type === 'cron' && sched.cron) {
        // The worker runs a profile whose stored zone is unknown on UTC (resolveScheduleTimeZone).
        const zone = typeof sched.timezone === 'string' ? sched.timezone.trim() : null;
        nextRunAt = getNextCronOccurrence(sched.cron, normalizeTimezone(zone), now);
      }

      if (nextRunAt) {
        pendingRows.push({
          id: `next-${profile.id}`,
          orgId: profile.orgId,
          siteId: profile.siteId,
          profileId: profile.id,
          profileName: profile.name,
          agentId: null,
          status: 'pending',
          scheduledAt: nextRunAt.toISOString(),
          startedAt: null,
          completedAt: null,
          hostsScanned: null,
          hostsDiscovered: null,
          newAssets: null,
          errors: null,
          createdAt: nextRunAt.toISOString()
        });
      }
    }

    // Pending rows go first, then real jobs by createdAt desc
    return c.json({ data: [...pendingRows, ...jobRows] });
  }
);

discoveryRoutes.get(
  '/jobs/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const jobId = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryJobs.id, jobId)];
    if (orgResult.orgId) conditions.push(eq(discoveryJobs.orgId, orgResult.orgId));

    const [job] = await db.select().from(discoveryJobs)
      .where(and(...conditions)).limit(1);
    if (!job) return c.json({ error: 'Job not found' }, 404);
    if (!canAccessRecordSite(permissions, job.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const assetRows = await db
      .select({ asset: discoveredAssets, linkedDeviceId: devices.id })
      .from(discoveredAssets)
      .leftJoin(devices, and(
        eq(discoveredAssets.linkedDeviceId, devices.id),
        eq(discoveredAssets.orgId, devices.orgId),
        eq(discoveredAssets.siteId, devices.siteId),
      ))
      .where(and(
        eq(discoveredAssets.lastJobId, jobId),
        eq(discoveredAssets.orgId, job.orgId),
        eq(discoveredAssets.siteId, job.siteId),
      ));
    const assets = assetRows
      .filter((row) => row.asset.orgId === job.orgId
        && row.asset.siteId === job.siteId
        && canAccessRecordSite(permissions, row.asset.siteId))
      .map((row) => withVerifiedAssetLink(row.asset, row.linkedDeviceId));

    return c.json({
      ...job,
      createdAt: job.createdAt.toISOString(),
      scheduledAt: job.scheduledAt?.toISOString() ?? null,
      startedAt: job.startedAt?.toISOString() ?? null,
      completedAt: job.completedAt?.toISOString() ?? null,
      assets
    });
  }
);

// POST /jobs/:id/cancel - Cancel a scheduled or running discovery job
discoveryRoutes.post(
  '/jobs/:id/cancel',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryExecute,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const jobId = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveryJobs.id, jobId)];
    if (orgResult.orgId) conditions.push(eq(discoveryJobs.orgId, orgResult.orgId));

    const [job] = await db.select().from(discoveryJobs)
      .where(and(...conditions)).limit(1);
    if (!job) return c.json({ error: 'Job not found' }, 404);
    if (!canAccessRecordSite(permissions, job.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const cancelableStatuses = ['scheduled', 'running'];
    if (!cancelableStatuses.includes(job.status)) {
      return c.json({ error: `Cannot cancel job with status: ${job.status}` }, 400);
    }

    const [updated] = await db.update(discoveryJobs)
      .set({
        status: 'cancelled',
        completedAt: new Date(),
        updatedAt: new Date()
      })
      .where(eq(discoveryJobs.id, jobId))
      .returning();

    if (!updated) return c.json({ error: 'Failed to cancel job' }, 500);

    // Best-effort: remove the queued dispatch from BullMQ if it hasn't run
    // yet. enqueueDiscoveryScan adds it under `discovery-dispatch-${jobId}`
    // (jobs/discoveryWorker.ts), never the bare row id — removing the bare id
    // was always a no-op, letting the queued scan dispatch after cancel and
    // flip the row back to 'running'.
    try {
      const queue = getDiscoveryQueue();
      await queue.remove(`discovery-dispatch-${jobId}`);
    } catch {
      // Job may already be processing or completed in the queue — ignore
    }

    writeRouteAudit(c, {
      orgId: updated.orgId ?? orgResult.orgId,
      action: 'discovery.job.cancel',
      resourceType: 'discovery_job',
      resourceId: updated.id,
      details: { previousStatus: job.status }
    });

    return c.json({
      ...updated,
      createdAt: updated.createdAt.toISOString(),
      scheduledAt: updated.scheduledAt?.toISOString() ?? null,
      startedAt: updated.startedAt?.toISOString() ?? null,
      completedAt: updated.completedAt?.toISOString() ?? null
    });
  }
);

// ==================== ASSET ROUTES ====================

discoveryRoutes.get(
  '/assets',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  zValidator('query', listAssetsSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const orgResult = resolveOrgId(auth, query.orgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    // One definition of the list's conditions, site allowlist included, shared
    // with the site summary's asset count (services/siteSummary.ts).
    const listWhere = discoveredAssetListWhere({ ...query, orgId: orgResult.orgId }, perms);
    if (listWhere.kind === 'site_denied') {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (listWhere.kind === 'no_sites') {
      return c.json({ data: [] });
    }
    const { where } = listWhere;
    const results = await db
      .select({
        asset: discoveredAssets,
        snmpMonitoringEnabled: sql<boolean>`exists (
          select 1
          from ${snmpDevices}
          where ${snmpDevices.assetId} = ${discoveredAssets.id}
            and ${snmpDevices.orgId} = ${discoveredAssets.orgId}
            and ${snmpDevices.isActive} = true
        )`,
        networkMonitoringEnabled: sql<boolean>`exists (
          select 1
          from ${networkMonitors}
          where ${networkMonitors.assetId} = ${discoveredAssets.id}
            and ${networkMonitors.orgId} = ${discoveredAssets.orgId}
            and ${networkMonitors.isActive} = true
        )`,
        linkedDeviceId: devices.id,
        linkedDeviceHostname: devices.hostname,
        linkedDeviceDisplayName: devices.displayName,
        profileId: discoveryProfiles.id,
        profileName: discoveryProfiles.name,
        profileSubnets: discoveryProfiles.subnets
      })
      .from(discoveredAssets)
      .leftJoin(devices, and(
        eq(discoveredAssets.linkedDeviceId, devices.id),
        eq(discoveredAssets.orgId, devices.orgId),
        eq(discoveredAssets.siteId, devices.siteId),
      ))
      .leftJoin(discoveryJobs, eq(discoveredAssets.lastJobId, discoveryJobs.id))
      // Profile details only while the profile is in the asset's org and site.
      .leftJoin(discoveryProfiles, and(
        eq(discoveryJobs.profileId, discoveryProfiles.id),
        eq(discoveryProfiles.orgId, discoveredAssets.orgId),
        eq(discoveryProfiles.siteId, discoveredAssets.siteId),
      ))
      .where(where)
      .orderBy(desc(discoveredAssets.lastSeenAt));

    const reachabilityByAsset = await loadReachability(results.map((row) => row.asset.id));

    return c.json({
      data: results.map((row) => {
        const a = row.asset;
        return {
          id: a.id,
          orgId: a.orgId,
          assetType: a.assetType,
          approvalStatus: a.approvalStatus,
          isOnline: a.isOnline,
          // W01 (spec §4.4). `isOnline` above is retained for one release and
          // means "last scan/controller verdict"; everything new reads this.
          reachability: reachabilityByAsset.get(a.id) ?? null,
          hostname: a.hostname,
          label: a.label,
          ipAddress: a.ipAddress,
          macAddress: a.macAddress,
          manufacturer: a.manufacturer,
          // Spec §9 read-time guard — a raw sysObjectID is not a model. The raw
          // value stays reachable through snmpData.sysObjectId.
          model: maskOidShapedModel(a.model),
          nicVendor: nicVendorFromMac(a.macAddress),
          openPorts: a.openPorts,
          osFingerprint: normalizeOsFingerprint(a.osFingerprint),
          snmpData: a.snmpData,
          responseTimeMs: a.responseTimeMs,
          linkedDeviceId: row.linkedDeviceId ?? null,
          linkedDeviceName: row.linkedDeviceDisplayName ?? row.linkedDeviceHostname ?? null,
          linkSource: row.linkedDeviceId ? a.linkSource : null,
          typeSource: a.typeSource,
          detectedAssetType: a.detectedAssetType,
          snmpMonitoringEnabled: Boolean(row.snmpMonitoringEnabled),
          networkMonitoringEnabled: Boolean(row.networkMonitoringEnabled),
          monitoringEnabled: Boolean(row.snmpMonitoringEnabled) || Boolean(row.networkMonitoringEnabled),
          discoveryMethods: a.discoveryMethods,
          profileId: row.profileId ?? null,
          profileName: row.profileName ?? null,
          profileSubnets: row.profileSubnets ?? null,
          notes: a.notes,
          tags: a.tags,
          firstSeenAt: a.firstSeenAt.toISOString(),
          lastSeenAt: a.lastSeenAt?.toISOString() ?? null,
          createdAt: a.createdAt.toISOString(),
          updatedAt: a.updatedAt.toISOString()
        };
      })
    });
  }
);

// GET /assets/:id — single discovered asset detail (topology node click + the
// `?asset=` deep link both fetch by id). Mirrors the list serialization for one
// row, scoped by resolveOrgIdForAsset so partner/system callers resolve the org
// from the asset when no orgId is supplied. The sibling bulk routes are POST, so
// this GET never shadows them. (#1728)
discoveryRoutes.get(
  '/assets/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryRead,
  zValidator('query', z.object({ orgId: z.string().guid().optional() })),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const assetId = c.req.param('id')!;
    const { orgId: requestedOrgId } = c.req.valid('query');

    const orgResult = await resolveOrgIdForAsset(auth, assetId, requestedOrgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: SQL[] = [eq(discoveredAssets.id, assetId)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const [row] = await db
      .select({
        asset: discoveredAssets,
        snmpMonitoringEnabled: sql<boolean>`exists (
          select 1
          from ${snmpDevices}
          where ${snmpDevices.assetId} = ${discoveredAssets.id}
            and ${snmpDevices.orgId} = ${discoveredAssets.orgId}
            and ${snmpDevices.isActive} = true
        )`,
        networkMonitoringEnabled: sql<boolean>`exists (
          select 1
          from ${networkMonitors}
          where ${networkMonitors.assetId} = ${discoveredAssets.id}
            and ${networkMonitors.orgId} = ${discoveredAssets.orgId}
            and ${networkMonitors.isActive} = true
        )`,
        linkedDeviceId: devices.id,
        linkedDeviceHostname: devices.hostname,
        linkedDeviceDisplayName: devices.displayName,
        profileId: discoveryProfiles.id,
        profileName: discoveryProfiles.name,
        profileSubnets: discoveryProfiles.subnets,
        // The agent device that ran the asset's most recent discovery scan —
        // discoveredAssets.lastJobId -> discoveryJobs.agentId (the varchar
        // agent identifier, globally unique) -> devices.agentId. This is the
        // "discovering agent" default for the proxy bridge picker (spec D.1) —
        // deliberately NOT linkedDeviceId, which is a same-device identity
        // link and semantically the wrong default (relaying to the asset
        // through the device IT WAS LINKED TO is a loopback).
        suggestedBridgeDeviceId: bridgeDevices.id,
        siteName: sites.name,
        // The site's IANA zone. The page formats every absolute timestamp in
        // it (spec §11 Formatting); `sites` is already left-joined for the
        // name, so this costs one more column and no extra query.
        siteTimezone: sites.timezone,
      })
      .from(discoveredAssets)
      .leftJoin(devices, and(
        eq(discoveredAssets.linkedDeviceId, devices.id),
        eq(discoveredAssets.orgId, devices.orgId),
        eq(discoveredAssets.siteId, devices.siteId),
      ))
      .leftJoin(discoveryJobs, eq(discoveredAssets.lastJobId, discoveryJobs.id))
      // Profile details only while the profile is in the asset's org and site.
      .leftJoin(discoveryProfiles, and(
        eq(discoveryJobs.profileId, discoveryProfiles.id),
        eq(discoveryProfiles.orgId, discoveredAssets.orgId),
        eq(discoveryProfiles.siteId, discoveredAssets.siteId),
      ))
      .leftJoin(bridgeDevices, and(
        eq(discoveryJobs.agentId, bridgeDevices.agentId),
        eq(bridgeDevices.orgId, discoveredAssets.orgId),
        eq(bridgeDevices.siteId, discoveredAssets.siteId),
      ))
      .leftJoin(sites, eq(discoveredAssets.siteId, sites.id))
      .where(and(...conditions))
      .limit(1);

    if (!row) return c.json({ error: 'Asset not found' }, 404);

    // Site-scope is an app-layer-only authz axis; RLS does not defend it.
    if (!canAccessRecordSite(perms, row.asset.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const a = row.asset;
    const reachability = (await loadReachability([a.id])).get(a.id) ?? null;
    return c.json({
      data: {
        id: a.id,
        orgId: a.orgId,
        siteId: a.siteId,
        siteName: row.siteName ?? null,
        siteTimezone: row.siteTimezone ?? null,
        assetType: a.assetType,
        approvalStatus: a.approvalStatus,
        isOnline: a.isOnline,
        // W01 (spec §4.4). `isOnline` is retained for one release and means
        // "last scan/controller verdict"; everything new reads this.
        reachability,
        probe: a.lastProbeStatus ? {
          state: a.lastProbeStatus,
          observedAt: a.lastProbeAt?.toISOString() ?? null,
          responseMs: a.lastProbeResponseMs ?? null,
        } : null,
        hostname: a.hostname,
        label: a.label,
        ipAddress: a.ipAddress,
        macAddress: a.macAddress,
        manufacturer: a.manufacturer,
        // Spec §9 read-time guard — a raw sysObjectID is not a model. The raw
        // value stays reachable through snmpData.sysObjectId.
        model: maskOidShapedModel(a.model),
        nicVendor: nicVendorFromMac(a.macAddress),
        openPorts: a.openPorts,
        osFingerprint: normalizeOsFingerprint(a.osFingerprint),
        snmpData: a.snmpData,
        responseTimeMs: a.responseTimeMs,
        linkedDeviceId: row.linkedDeviceId ?? null,
        linkedDeviceName: row.linkedDeviceDisplayName ?? row.linkedDeviceHostname ?? null,
        linkSource: row.linkedDeviceId ? a.linkSource : null,
        // Set by a manual unlink (Task 2 of #3261); cleared by any manual
        // link. Only meaningful while unlinked — the web override surface
        // uses it to explain why auto-linking hasn't re-found this asset.
        autoLinkSuppressedAt: a.autoLinkSuppressedAt?.toISOString() ?? null,
        suggestedBridgeDeviceId: row.suggestedBridgeDeviceId ?? null,
        typeSource: a.typeSource,
        detectedAssetType: a.detectedAssetType,
        snmpMonitoringEnabled: Boolean(row.snmpMonitoringEnabled),
        networkMonitoringEnabled: Boolean(row.networkMonitoringEnabled),
        monitoringEnabled: Boolean(row.snmpMonitoringEnabled) || Boolean(row.networkMonitoringEnabled),
        discoveryMethods: a.discoveryMethods,
        profileId: row.profileId ?? null,
        profileName: row.profileName ?? null,
        profileSubnets: row.profileSubnets ?? null,
        notes: a.notes,
        tags: a.tags,
        firstSeenAt: a.firstSeenAt.toISOString(),
        lastSeenAt: a.lastSeenAt?.toISOString() ?? null,
        createdAt: a.createdAt.toISOString(),
        updatedAt: a.updatedAt.toISOString()
      }
    });
  }
);

// POST /assets/bulk-approve — MUST be before /assets/:id routes
discoveryRoutes.post(
  '/assets/bulk-approve',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', bulkApproveSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const { assetIds } = c.req.valid('json');
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const authorization = await authorizeAssetSet(orgResult.orgId, assetIds, permissions);
    if (!authorization.ok) return c.json({ error: authorization.error }, authorization.status);

    const conditions: SQL[] = [inArray(discoveredAssets.id, assetIds)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const updated = await db
      .update(discoveredAssets)
      .set({
        approvalStatus: 'approved',
        approvedBy: auth.user?.id ?? null,
        approvedAt: new Date()
      })
      .where(and(...conditions))
      .returning({ id: discoveredAssets.id });

    return c.json({ approvedCount: updated.length });
  }
);

// POST /assets/bulk-dismiss — MUST be before /assets/:id routes
discoveryRoutes.post(
  '/assets/bulk-dismiss',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', bulkDismissSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const { assetIds } = c.req.valid('json');
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const authorization = await authorizeAssetSet(orgResult.orgId, assetIds, permissions);
    if (!authorization.ok) return c.json({ error: authorization.error }, authorization.status);

    const conditions: SQL[] = [inArray(discoveredAssets.id, assetIds)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const updated = await db
      .update(discoveredAssets)
      .set({
        approvalStatus: 'dismissed',
        dismissedBy: auth.user?.id ?? null,
        dismissedAt: new Date()
      })
      .where(and(...conditions))
      .returning({ id: discoveredAssets.id });

    return c.json({ dismissedCount: updated.length });
  }
);

// PATCH /assets/:id — Update label, notes, tags
discoveryRoutes.patch(
  '/assets/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', updateAssetSchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const assetId = c.req.param('id')!;
    const updates = c.req.valid('json');
    const orgResult = await resolveOrgIdForAsset(auth, assetId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    // A site move needs the current row (org + site) for its gate; a
    // site-restricted caller needs it for the source-site check.
    let current: { id: string; orgId: string; siteId: string | null } | null = null;
    if (permissions?.allowedSiteIds || updates.siteId !== undefined) {
      const authorization = await loadAuthorizedAsset(assetId, orgResult.orgId, permissions);
      if (!authorization.ok) return c.json({ error: authorization.error }, authorization.status);
      current = authorization.asset;
    }

    if (Object.keys(updates).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    // Mirrors the device PATCH gate (routes/devices/core.ts): the target site
    // must exist in the asset's org, and a site-restricted caller must also be
    // allowed to place the asset INTO the target site — the source-site check
    // above does not cover the destination.
    let siteMoveTarget: { fromSiteId: string | null; toSiteId: string } | null = null;
    if (current && updates.siteId !== undefined && updates.siteId !== current.siteId) {
      const [targetSite] = await db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, updates.siteId), eq(sites.orgId, current.orgId)))
        .limit(1);
      if (!targetSite) {
        return c.json({ error: 'Target site not found or belongs to a different organization' }, 400);
      }
      if (permissions?.allowedSiteIds && !canAccessSite(permissions, updates.siteId)) {
        return c.json({ error: 'Access to this site denied' }, 403);
      }
      siteMoveTarget = { fromSiteId: current.siteId, toSiteId: updates.siteId };
    }

    const conditions: SQL[] = [eq(discoveredAssets.id, assetId)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const setValues: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.label !== undefined) setValues.label = updates.label;
    if (updates.notes !== undefined) setValues.notes = updates.notes;
    if (updates.tags !== undefined) setValues.tags = updates.tags;
    if (updates.assetType !== undefined) {
      setValues.assetType = updates.assetType;
      setValues.typeSource = 'manual';
    }
    if (updates.resetTypeToAuto) {
      // Restore the scan's last classification; fall back to current type if
      // the asset was never auto-classified (detectedAssetType still null).
      setValues.assetType = sql`coalesce(${discoveredAssets.detectedAssetType}, ${discoveredAssets.assetType})`;
      setValues.typeSource = 'auto';
    }

    if (Object.keys(setValues).length === 1 && !siteMoveTarget) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    const applyFieldUpdate = (executor: Pick<typeof db, 'update'>) => executor
      .update(discoveredAssets)
      .set(setValues)
      .where(and(...conditions))
      .returning();

    let updated: typeof discoveredAssets.$inferSelect | undefined;
    let siteMove: { unlinkedDevice: boolean; monitorsReattached: number; topologyPoliciesDisabled: number } | null = null;
    if (siteMoveTarget && current) {
      // One transaction: the site move (asset + device link + monitors +
      // topology triggers) and the remaining field edits stand or fall together.
      const moveOrgId = current.orgId;
      const moveTarget = siteMoveTarget;
      try {
        ({ updated, siteMove } = await db.transaction(async (tx) => {
          const [moved] = await moveDiscoveredAssetsToSite({
            tx, orgId: moveOrgId, assetIds: [assetId], targetSiteId: moveTarget.toSiteId,
          });
          const [row] = await applyFieldUpdate(tx);
          return {
            updated: row,
            siteMove: {
              unlinkedDevice: moved?.unlinkedDeviceId !== null && moved?.unlinkedDeviceId !== undefined,
              monitorsReattached: moved?.monitorsReattached ?? 0,
              topologyPoliciesDisabled: moved?.topologyPoliciesDisabled ?? 0,
            },
          };
        }));
      } catch (err) {
        if (err instanceof DiscoveredAssetSiteMoveError) {
          if (err.code === 'site_not_found') return c.json({ error: err.message }, 400);
          if (err.code === 'asset_not_found') return c.json({ error: 'Asset not found' }, 404);
          return c.json({ error: 'Failed to move asset to the new site' }, 500);
        }
        throw err;
      }
    } else {
      [updated] = await applyFieldUpdate(db);
    }

    if (!updated) return c.json({ error: 'Asset not found' }, 404);

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'discovery.asset.update',
      resourceType: 'discovered_asset',
      resourceId: updated.id,
      resourceName: updated.label ?? updated.hostname ?? updated.ipAddress ?? undefined,
      details: {
        changedFields: Object.keys(updates),
        ...(siteMoveTarget && siteMove ? { siteMove: { ...siteMoveTarget, ...siteMove } } : {}),
      }
    });

    let verifiedLinkedDeviceId: string | null = null;
    if (updated.linkedDeviceId && updated.siteId) {
      const [linkedDevice] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(
          eq(devices.id, updated.linkedDeviceId),
          eq(devices.orgId, updated.orgId),
          eq(devices.siteId, updated.siteId),
        ))
        .limit(1);
      verifiedLinkedDeviceId = linkedDevice?.id ?? null;
    }

    return c.json({
      ...withVerifiedAssetLink(updated, verifiedLinkedDeviceId),
      ...(siteMove ? { siteMove } : {}),
    });
  }
);

discoveryRoutes.post(
  '/assets/:id/link',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  zValidator('json', linkAssetSchema),
  async (c) => {
    const auth = c.get('auth');
    const assetId = c.req.param('id')!;
    const body = c.req.valid('json');
    const orgResult = await resolveOrgIdForAsset(auth, assetId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveredAssets.id, assetId)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const [existing] = await db.select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      siteId: discoveredAssets.siteId
    }).from(discoveredAssets)
      .where(and(...conditions)).limit(1);
    if (!existing) return c.json({ error: 'Asset not found' }, 404);

    const [targetDevice] = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        siteId: devices.siteId
      })
      .from(devices)
      .where(eq(devices.id, body.deviceId))
      .limit(1);

    if (!targetDevice) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!canAccessRecordSite(perms, existing.siteId) || !canAccessRecordSite(perms, targetDevice.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (targetDevice.orgId !== existing.orgId) {
      return c.json({ error: 'Device does not belong to the same organization as this asset' }, 403);
    }

    if (targetDevice.siteId !== existing.siteId) {
      return c.json({ error: 'Device does not belong to the same site as this asset' }, 403);
    }

    // One physical box has one authoritative placement (spec §5.1). When both the
    // asset and the device already hold DIFFERENT placements, the operator must
    // pick which values survive before the link can be made.
    const placementConflict = await findLinkPlacementConflict(assetId, body.deviceId);
    if (placementConflict) {
      return c.json(
        {
          error: 'The asset and the device have different physical placements; resolve them before linking.',
          code: 'PLACEMENT_CONFLICT',
          conflict: placementConflict,
        },
        409,
      );
    }

    // The link write and the placement reconciliation are one unit: a savepoint
    // under the request transaction. A request handler that returns an error
    // response still commits the ambient transaction, so a placement conflict
    // that appears after the pre-check above (a concurrent placement edit) must
    // throw out of THIS callback to roll the link back instead of committing it.
    let linkResult: {
      updated: typeof discoveredAssets.$inferSelect | undefined;
      placementOutcome: Awaited<ReturnType<typeof reconcilePlacementOnLinkOrThrow>> | null;
    };
    try {
      linkResult = await db.transaction(async (tx) => {
        const [row] = await tx.update(discoveredAssets)
          .set({
            approvalStatus: 'approved',
            linkedDeviceId: body.deviceId,
            linkSource: 'manual',
            // An explicit human link outranks a past unlink — resume auto-linking
            // eligibility (spec §A2/A4).
            autoLinkSuppressedAt: null,
            updatedAt: new Date()
          })
          .where(eq(discoveredAssets.id, assetId))
          .returning();
        if (!row) return { updated: undefined, placementOutcome: null };
        const outcome = await reconcilePlacementOnLinkOrThrow({
          discoveredAssetId: assetId,
          deviceId: body.deviceId,
          mode: 'manual',
          executor: tx,
        });
        return { updated: row, placementOutcome: outcome };
      });
    } catch (err) {
      if (err instanceof PlacementLinkConflictError) {
        return c.json(
          {
            error: 'The asset and the device have different physical placements; resolve them before linking.',
            code: 'PLACEMENT_CONFLICT',
            conflict: err.conflict,
          },
          409,
        );
      }
      if (err instanceof PlacementConcurrentUpdateError) {
        // A concurrent placement PUT committed first (unique index on the
        // device's placement). The link tx rolled back; nothing was written.
        return c.json(
          {
            error: 'The device placement was changed by a concurrent update; reload and try again.',
            code: 'PLACEMENT_CONCURRENT_UPDATE',
          },
          409,
        );
      }
      throw err;
    }
    const { updated, placementOutcome } = linkResult;

    // 0-row write despite the prior access-checked SELECT => RLS rejection or a
    // race. Surface it rather than returning 200 + null (a silent failure).
    if (!updated) {
      return c.json({ error: 'Failed to link discovered asset' }, 500);
    }

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'discovery.asset.link',
      resourceType: 'discovered_asset',
      resourceId: updated.id,
      resourceName: updated.hostname ?? updated.ipAddress ?? undefined,
      details: { linkedDeviceId: body.deviceId, placement: placementOutcome }
    });

    return c.json(updated);
  }
);

discoveryRoutes.delete(
  '/assets/:id/link',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const assetId = c.req.param('id')!;
    const orgResult = await resolveOrgIdForAsset(auth, assetId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: SQL[] = [eq(discoveredAssets.id, assetId)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const [existing] = await db.select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      siteId: discoveredAssets.siteId,
      hostname: discoveredAssets.hostname,
      ipAddress: discoveredAssets.ipAddress,
      linkedDeviceId: discoveredAssets.linkedDeviceId,
      linkSource: discoveredAssets.linkSource
    }).from(discoveredAssets)
      .where(and(...conditions)).limit(1);
    if (!existing) return c.json({ error: 'Asset not found' }, 404);

    // Site-scope is an app-layer-only authz axis; RLS does not defend it.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!canAccessRecordSite(perms, existing.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Already unlinked: idempotent no-op.
    if (!existing.linkedDeviceId) {
      return c.json(existing);
    }

    // Both auto- and manual-links may be removed here (spec §A2/A4, reversing
    // the 2026-06-27 manual-only rule now that unlink is durable via
    // auto_link_suppressed_at — an unlinked auto-link no longer just gets
    // silently re-linked on the next scan).
    const previousDeviceId = existing.linkedDeviceId;
    // Scope the write to the same conditions as the read (id + org) so read- and
    // write-scope match. A 0-row result here means the row vanished or was
    // re-scoped between the select and update — treat it as not-found and
    // audit nothing, rather than recording a misleading "unlink" success.
    const [updated] = await db.update(discoveredAssets)
      .set({
        linkedDeviceId: null,
        linkSource: null,
        // Suppress auto-linking until a human explicitly re-links (cleared in
        // POST /assets/:id/link). approvalStatus is intentionally left
        // untouched (2026-06-27 decision stands).
        autoLinkSuppressedAt: new Date(),
        updatedAt: new Date()
      })
      .where(and(...conditions))
      .returning();

    if (!updated) return c.json({ error: 'Asset not found' }, 404);

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'discovery.asset.unlink',
      resourceType: 'discovered_asset',
      resourceId: updated.id,
      resourceName: updated.hostname ?? updated.ipAddress ?? undefined,
      details: { previousLinkedDeviceId: previousDeviceId }
    });

    return c.json(updated);
  }
);

// PATCH /assets/:id/approve
discoveryRoutes.patch(
  '/assets/:id/approve',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const id = c.req.param('id')!;
    const orgResult = await resolveOrgIdForAsset(auth, id);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    if (permissions?.allowedSiteIds) {
      const authorization = await loadAuthorizedAsset(id, orgResult.orgId, permissions);
      if (!authorization.ok) return c.json({ error: authorization.error }, authorization.status);
    }

    const conditions: SQL[] = [eq(discoveredAssets.id, id)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const updated = await db
      .update(discoveredAssets)
      .set({
        approvalStatus: 'approved',
        approvedBy: auth.user?.id ?? null,
        approvedAt: new Date()
      })
      .where(and(...conditions))
      .returning({ id: discoveredAssets.id });

    if (updated.length === 0) return c.json({ error: 'Not found' }, 404);
    return c.json({ success: true });
  }
);

// PATCH /assets/:id/dismiss
discoveryRoutes.patch(
  '/assets/:id/dismiss',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const id = c.req.param('id')!;
    const orgResult = await resolveOrgIdForAsset(auth, id);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    if (permissions?.allowedSiteIds) {
      const authorization = await loadAuthorizedAsset(id, orgResult.orgId, permissions);
      if (!authorization.ok) return c.json({ error: authorization.error }, authorization.status);
    }

    const conditions: SQL[] = [eq(discoveredAssets.id, id)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const updated = await db
      .update(discoveredAssets)
      .set({
        approvalStatus: 'dismissed',
        dismissedBy: auth.user?.id ?? null,
        dismissedAt: new Date()
      })
      .where(and(...conditions))
      .returning({ id: discoveredAssets.id });

    if (updated.length === 0) return c.json({ error: 'Not found' }, 404);
    return c.json({ success: true });
  }
);

discoveryRoutes.delete(
  '/assets/:id',
  requireScope('organization', 'partner', 'system'),
  requireDiscoveryWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const assetId = c.req.param('id')!;
    const orgResult = await resolveOrgIdForAsset(auth, assetId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conditions: ReturnType<typeof eq>[] = [eq(discoveredAssets.id, assetId)];
    if (orgResult.orgId) conditions.push(eq(discoveredAssets.orgId, orgResult.orgId));

    const [existing] = await db.select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      siteId: discoveredAssets.siteId,
      hostname: discoveredAssets.hostname,
      ipAddress: discoveredAssets.ipAddress
    }).from(discoveredAssets)
      .where(and(...conditions)).limit(1);
    if (!existing) return c.json({ error: 'Asset not found' }, 404);

    // Site-scope is an app-layer-only authz axis; RLS does not defend it.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!canAccessRecordSite(perms, existing.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Bound checks, including retired and unmanaged ones, retain results or ledger history.
    const retainedChecks = await db
      .select({ monitorId: networkMonitors.managedByMonitorId, checkId: networkMonitors.id })
      .from(networkMonitors)
      .where(and(eq(networkMonitors.assetId, assetId), eq(networkMonitors.orgId, existing.orgId)));
    if (retainedChecks.length > 0) {
      return c.json({
        error: 'asset_has_retained_network_checks',
        monitorIds: retainedChecks.map((check) => check.monitorId).filter((id): id is string => id !== null),
        checkIds: retainedChecks.map((check) => check.checkId)
      }, 409);
    }

    await db.transaction(async (tx) => {
      const monitoringDevices = await tx.select({ id: snmpDevices.id })
        .from(snmpDevices)
        .where(and(eq(snmpDevices.assetId, assetId), eq(snmpDevices.orgId, existing.orgId)));

      for (const monitoringDevice of monitoringDevices) {
        await tx.delete(snmpMetrics).where(eq(snmpMetrics.deviceId, monitoringDevice.id));
        await tx.delete(snmpAlertThresholds).where(eq(snmpAlertThresholds.deviceId, monitoringDevice.id));
      }

      await tx.delete(snmpDevices)
        .where(and(eq(snmpDevices.assetId, assetId), eq(snmpDevices.orgId, existing.orgId)));
      await tx.delete(networkMonitors)
        .where(and(eq(networkMonitors.assetId, assetId), eq(networkMonitors.orgId, existing.orgId)));
      // Remove any saved topology layout positions for this asset (#1728).
      await tx.delete(topologyLayout).where(
        and(
          eq(topologyLayout.orgId, existing.orgId),
          eq(topologyLayout.nodeType, 'discovered_asset'),
          eq(topologyLayout.nodeId, assetId),
        ),
      );
      await tx.delete(discoveredAssets).where(eq(discoveredAssets.id, assetId));
    });

    writeRouteAudit(c, {
      orgId: existing.orgId,
      action: 'discovery.asset.delete',
      resourceType: 'discovered_asset',
      resourceId: existing.id,
      resourceName: existing.hostname ?? existing.ipAddress ?? undefined
    });

    return c.json({ success: true });
  }
);

// Monitoring is managed via the dedicated /monitoring routes.

// ==================== TOPOLOGY ROUTE ====================

discoveryRoutes.get(
  '/topology',
  requireScope('organization', 'partner', 'system'),
  requireTopologyRead,
  zValidator('query', topologyQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');
    const orgResult = resolveOrgId(auth, query.orgId);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const assetConditions: SQL[] = [];
    if (orgResult.orgId) assetConditions.push(eq(discoveredAssets.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      if (permissions.allowedSiteIds.length === 0) {
        return c.json({ nodes: [], subnets: [], layout: [], edges: [] });
      }
      assetConditions.push(inArray(discoveredAssets.siteId, permissions.allowedSiteIds));
    }
    const orgFilter = assetConditions.length > 0 ? and(...assetConditions) : undefined;

    const assets = (await db.select().from(discoveredAssets).where(orgFilter))
      .filter((asset) => canAccessRecordSite(permissions, asset.siteId));

    const edgeConditions: SQL[] = [];
    if (orgResult.orgId) edgeConditions.push(eq(networkTopology.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      edgeConditions.push(inArray(networkTopology.siteId, permissions.allowedSiteIds));
    }
    const edges = (edgeConditions.length > 0
      ? await db.select().from(networkTopology).where(and(...edgeConditions))
      : await db.select().from(networkTopology))
      .filter((edge) => canAccessRecordSite(permissions, edge.siteId));

    // The honest topology view groups assets by the subnet they actually belong
    // to. We surface the discovery-profile CIDRs so the client can group by the
    // correct mask (e.g. a /23 or /16) instead of guessing a /24 from the IP.
    const profileRows = await db
      .select({ subnets: discoveryProfiles.subnets, siteId: discoveryProfiles.siteId })
      .from(discoveryProfiles)
      .where(and(
        ...(orgResult.orgId ? [eq(discoveryProfiles.orgId, orgResult.orgId)] : []),
        ...(permissions?.allowedSiteIds
          ? [inArray(discoveryProfiles.siteId, permissions.allowedSiteIds)]
          : []),
      ));
    const subnets = Array.from(
      new Set(
        profileRows.filter((profile) => canAccessRecordSite(permissions, profile.siteId)).flatMap((p) =>
          (p.subnets ?? []).map((s) => s.trim()).filter((s) => s.length > 0)
        )
      )
    );

    // Saved Cytoscape node positions (#1728). Org-scoped, mirroring the edges query.
    const layoutConditions: SQL[] = [];
    if (orgResult.orgId) layoutConditions.push(eq(topologyLayout.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      layoutConditions.push(inArray(topologyLayout.siteId, permissions.allowedSiteIds));
    }
    const layoutRows = (layoutConditions.length > 0
      ? await db.select().from(topologyLayout).where(and(...layoutConditions))
      : await db.select().from(topologyLayout))
      .filter((entry) => canAccessRecordSite(permissions, entry.siteId));

    // Hand-mapped placeholder nodes (#1728 phase 4). Org-scoped like the rest;
    // never touched by scan reconciliation. Surfaced alongside discovered nodes.
    const manualNodeConditions: SQL[] = [];
    if (orgResult.orgId) manualNodeConditions.push(eq(topologyManualNodes.orgId, orgResult.orgId));
    if (permissions?.allowedSiteIds) {
      manualNodeConditions.push(inArray(topologyManualNodes.siteId, permissions.allowedSiteIds));
    }
    const manualNodes = (manualNodeConditions.length > 0
      ? await db.select().from(topologyManualNodes).where(and(...manualNodeConditions))
      : await db.select().from(topologyManualNodes))
      .filter((node) => canAccessRecordSite(permissions, node.siteId));

    // W01 (spec §4.4) — the topology map is an asset-status export like any
    // other, so it takes the same derivation. 'unknown' is a real third state
    // here: the client renders it muted rather than as a red node.
    const topologyReachability = await loadReachability(assets.map((a) => a.id));

    const nodes = [
      ...assets.map((a) => ({
        id: a.id,
        type: a.assetType,
        label: a.label ?? a.hostname ?? a.ipAddress ?? a.id,
        status: reachabilityToListStatus(
          topologyReachability.get(a.id) ?? { state: 'unverified', source: null, observedAt: null, lastKnown: null, detail: {} },
        ),
        approvalStatus: a.approvalStatus,
        ipAddress: a.ipAddress,
        macAddress: a.macAddress,
        // Each node carries its own siteId so the client can scope the
        // layout PATCH per (site_id, node_type, node_id) (#1728).
        siteId: a.siteId,
        kind: 'discovered' as const,
      })),
      ...manualNodes.map((m) => ({
        id: m.id,
        type: m.role,
        label: m.label,
        siteId: m.siteId,
        kind: 'manual' as const,
      })),
    ];

    return c.json({
      nodes,
      subnets,
      layout: layoutRows.map((l) => ({
        nodeType: l.nodeType as 'discovered_asset' | 'manual_node',
        nodeId: l.nodeId,
        x: l.x,
        y: l.y,
        pinned: l.pinned,
      })),
      edges: edges.map((e) => ({
        id: e.id,
        source: e.sourceId,
        target: e.targetId,
        type: e.connectionType,
        sourceType: e.sourceType,
        targetType: e.targetType,
        bandwidth: e.bandwidth,
        latency: e.latency,
        observedAt: e.lastVerifiedAt?.toISOString() ?? null,
        method: e.method ?? null,
        confidence: e.confidence ?? null,
        interfaceName: e.interfaceName ?? null,
        vlan: e.vlan ?? null,
        createdBy: e.createdBy ?? null,
        inferred:
          e.sourceType === 'discovered_asset' &&
          e.targetType === 'discovered_asset' &&
          (e.connectionType === 'ethernet' || e.connectionType === 'routed')
      }))
    });
  }
);

// Compatibility mutations share the v2 lock/replay transaction. Their old
// request/response shapes remain valid; no revision is invented by the client.
async function legacyTopologyHandler<T>(c: Context, work: () => Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof TopologyWriteError || error instanceof TopologyError) return c.json({ error: error.message, code: error.code }, error.status);
    throw error;
  }
}

// PATCH /discovery/topology/layout — batch upsert saved node positions
// (drag-to-save, #1728). Runs on the request `db` so writes are RLS-scoped to the
// caller (org/site server-derived); never a bare/system pool (silent 0-row class).
discoveryRoutes.patch(
  '/topology/layout',
  requireScope('organization', 'partner', 'system'),
  requireTopologyWrite,
  limitTopologyMutationBody,
  zValidator('json', layoutPatchSchema),
  async (c) => legacyTopologyHandler(c, async () => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const perms = c.get('permissions') as UserPermissions | undefined;
    // fetchWithAuth auto-injects orgId as a query param; accept it as a fallback so
    // partner users spanning multiple orgs don't hit "orgId is required" on
    // drag-to-save (the body carries no orgId).
    const orgResult = resolveOrgId(auth, body.orgId ?? c.req.query('orgId'), true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    // The site axis is app-layer only (RLS scopes by org, not site), so without
    // this check a partner caller could persist layout rows against another org's
    // site — a silent cross-tenant 0-row "success" under the wrong key. Confirm
    // the site belongs to the resolved org before touching topology_layout.
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, body.siteId), eq(sites.orgId, orgResult.orgId!)))
      .limit(1);
    if (!site) return c.json({ error: 'Site not found' }, 404);

    if (perms?.allowedSiteIds && !canAccessSite(perms, body.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    let upserted = 0;
    await withLegacyTopologyWrite(auth, perms, { orgId: orgResult.orgId!, siteId: body.siteId }, async (ctx) => {
      await requireLegacyLayoutNodes(ctx, body.positions);
      await db.transaction(async (tx) => {
        for (const p of body.positions) {
          // Upsert keyed on (site_id, node_type, node_id) — onConflictDoUpdate
          // resolves the unique-key collision in-statement so a re-save is a clean
          // update, never a duplicate-key 500.
          await tx
            .insert(topologyLayout)
            .values({
              orgId: orgResult.orgId!,
              siteId: body.siteId,
              nodeType: p.nodeType,
              nodeId: p.nodeId,
              x: p.x,
              y: p.y,
              pinned: true,
              updatedBy: auth.user?.id ?? null,
            })
            .onConflictDoUpdate({
              target: [topologyLayout.siteId, topologyLayout.nodeType, topologyLayout.nodeId],
              set: { x: p.x, y: p.y, pinned: true, updatedBy: auth.user?.id ?? null, updatedAt: new Date() },
            });
          upserted += 1;
        }
      });
    });

    writeRouteAudit(c, {
      orgId: orgResult.orgId ?? undefined,
      action: 'discovery.topology.layout.upsert',
      resourceType: 'topology_layout',
      resourceId: body.siteId,
      details: { siteId: body.siteId, count: upserted },
    });

    return c.json({ upserted });
  })
);

// POST /discovery/topology/manual-node — create a hand-mapped placeholder node
// (#1728 phase 4). Runs on the request `db` so the INSERT is RLS-scoped to the
// caller (org/site server-derived); never a bare/system pool (silent 0-row class).
discoveryRoutes.post(
  '/topology/manual-node',
  requireScope('organization', 'partner', 'system'),
  requireTopologyWrite,
  limitTopologyMutationBody,
  zValidator('json', createManualNodeSchema),
  async (c) => legacyTopologyHandler(c, async () => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const orgResult = resolveOrgId(auth, body.orgId ?? c.req.query('orgId'), true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    // Site must belong to the resolved org (RLS doesn't defend the site axis).
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, body.siteId), eq(sites.orgId, orgResult.orgId!)))
      .limit(1);
    if (!site) return c.json({ error: 'Site not found' }, 404);

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && !canAccessSite(perms, body.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const node = await withLegacyTopologyWrite(auth, perms, { orgId: orgResult.orgId!, siteId: body.siteId }, async () => {
      const [created] = await db
        .insert(topologyManualNodes)
        .values({
          orgId: orgResult.orgId!,
          siteId: body.siteId,
          label: body.label,
          role: body.role,
          notes: body.notes ?? null,
          createdBy: auth.user?.id ?? null,
        })
        .returning();
      return created;
    });

    writeRouteAudit(c, {
      orgId: orgResult.orgId ?? undefined,
      action: 'discovery.topology.manual_node.create',
      resourceType: 'topology_manual_node',
      resourceId: node?.id,
      resourceName: node?.label,
    });

    return c.json(node, 201);
  })
);

// Resolve a manual-edge endpoint to confirm it is an asset/manual-node in (org, site).
// The site axis is app-layer only (RLS does not defend it), so each endpoint is
// pinned to both the resolved org and the request site.
async function manualEdgeEndpointExists(
  endpoint: { type: 'discovered_asset' | 'manual_node'; id: string },
  orgId: string,
  siteId: string,
): Promise<boolean> {
  if (endpoint.type === 'discovered_asset') {
    const [r] = await db
      .select({ id: discoveredAssets.id })
      .from(discoveredAssets)
      .where(
        and(
          eq(discoveredAssets.id, endpoint.id),
          eq(discoveredAssets.orgId, orgId),
          eq(discoveredAssets.siteId, siteId),
        ),
      )
      .limit(1);
    return !!r;
  }
  const [r] = await db
    .select({ id: topologyManualNodes.id })
    .from(topologyManualNodes)
    .where(
      and(
        eq(topologyManualNodes.id, endpoint.id),
        eq(topologyManualNodes.orgId, orgId),
        eq(topologyManualNodes.siteId, siteId),
      ),
    )
    .limit(1);
  return !!r;
}

// POST /discovery/topology/manual-edge — draw a hand-asserted edge between two
// endpoints (#1728 phase 4). Manual edges live in network_topology with
// method='manual'/confidence='asserted'; they are scan-immune (reconcile filters
// the measured method set) and the provenance unique index keeps a manual + a
// measured edge distinct on the same pair. Runs on the request `db` (RLS-scoped).
discoveryRoutes.post(
  '/topology/manual-edge',
  requireScope('organization', 'partner', 'system'),
  requireTopologyWrite,
  limitTopologyMutationBody,
  zValidator('json', createManualEdgeSchema),
  async (c) => legacyTopologyHandler(c, async () => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const orgResult = resolveOrgId(auth, body.orgId ?? c.req.query('orgId'), true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    if (body.source.type === body.target.type && body.source.id === body.target.id) {
      return c.json({ error: 'An edge cannot connect a node to itself' }, 400);
    }

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && !canAccessSite(perms, body.siteId)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const edge = await withLegacyTopologyWrite(auth, perms, { orgId: orgResult.orgId!, siteId: body.siteId }, async () => {
      // Resolve again under the shared site lock so an inventory move cannot
      // race a validated endpoint into a different site before insertion.
      const srcOk = await manualEdgeEndpointExists(body.source, orgResult.orgId!, body.siteId);
      const tgtOk = await manualEdgeEndpointExists(body.target, orgResult.orgId!, body.siteId);
      if (!srcOk || !tgtOk) throw new TopologyWriteError('topology_entity_not_found', 404, 'Edge endpoint not found in this site');
      // Pre-check the provenance unique key (org, site, src, tgt, method='manual').
      // A raw duplicate insert would trip the unique index 23505 — but the whole
      // request runs inside a single withDbAccessContext transaction, so an
      // in-statement error poisons that transaction and the COMMIT then 500s.
      // Checking first keeps the transaction clean and lets us return a 409.
      const [dupe] = await db
        .select({ id: networkTopology.id })
        .from(networkTopology)
        .where(
          and(
            eq(networkTopology.orgId, orgResult.orgId!),
            eq(networkTopology.siteId, body.siteId),
            eq(networkTopology.sourceType, body.source.type),
            eq(networkTopology.sourceId, body.source.id),
            eq(networkTopology.targetType, body.target.type),
            eq(networkTopology.targetId, body.target.id),
            eq(networkTopology.method, 'manual'),
          ),
        )
        .limit(1);
      if (dupe) {
        throw new TopologyWriteError('topology_relationship_exists', 409, 'A manual edge already connects these two nodes');
      }

      await lockLegacyTopologySourceRows({ orgId: orgResult.orgId!, siteId: body.siteId }, 'network_topology', and(
        eq(networkTopology.sourceType, body.source.type), eq(networkTopology.sourceId, body.source.id), eq(networkTopology.targetType, body.target.type), eq(networkTopology.targetId, body.target.id), eq(networkTopology.method, 'manual'))!);
      const [edge] = await db
        .insert(networkTopology)
        .values({
          orgId: orgResult.orgId!,
          siteId: body.siteId,
          sourceType: body.source.type,
          sourceId: body.source.id,
          targetType: body.target.type,
          targetId: body.target.id,
          connectionType: 'manual',
          method: 'manual',
          confidence: 'asserted',
          createdBy: auth.user?.id ?? null,
        })
        .returning();
      return edge;
    });

    writeRouteAudit(c, {
      orgId: orgResult.orgId ?? undefined,
      action: 'discovery.topology.manual_edge.create',
      resourceType: 'topology_manual_edge',
      resourceId: edge?.id,
    });

    return c.json(edge, 201);
  })
);

// DELETE /discovery/topology/manual-edge/:id — remove a hand-asserted edge
// (#1728 phase 4). Only deletes rows with method='manual'; measured edges are
// scan-owned and read-only. Runs on the request `db` (RLS-scoped); 404 when no
// manual edge with that id is visible.
discoveryRoutes.delete(
  '/topology/manual-edge/:id',
  requireScope('organization', 'partner', 'system'),
  requireTopologyWrite,
  async (c) => legacyTopologyHandler(c, async () => {
    const auth = c.get('auth');
    const id = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conds = [eq(networkTopology.id, id), eq(networkTopology.method, 'manual')];
    if (orgResult.orgId) conds.push(eq(networkTopology.orgId, orgResult.orgId));

    const [existing] = await db
      .select({
        id: networkTopology.id,
        orgId: networkTopology.orgId,
        siteId: networkTopology.siteId,
      })
      .from(networkTopology)
      .where(and(...conds))
      .limit(1);
    if (!existing) return c.json({ error: 'Manual edge not found' }, 404);

    // Site axis is app-layer only (RLS scopes by org, not site). Without this a
    // site-restricted caller could delete a manual edge in a site they cannot
    // access — a cross-site IDOR. Mirror the create-route site gate. 404 (not
    // 403) so an out-of-scope id is indistinguishable from a non-existent one.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && !canAccessSite(perms, existing.siteId)) {
      return c.json({ error: 'Manual edge not found' }, 404);
    }

    await withLegacyTopologyWrite(auth, perms, { orgId: existing.orgId, siteId: existing.siteId }, async () => {
      await lockLegacyTopologySourceRows({ orgId: existing.orgId, siteId: existing.siteId }, 'network_topology', eq(networkTopology.id, existing.id));
      await db.delete(networkTopology).where(and(eq(networkTopology.id, existing.id), eq(networkTopology.orgId, existing.orgId), eq(networkTopology.siteId, existing.siteId), eq(networkTopology.method, 'manual')));
    });

    writeRouteAudit(c, {
      orgId: existing.orgId ?? undefined,
      action: 'discovery.topology.manual_edge.delete',
      resourceType: 'topology_manual_edge',
      resourceId: existing.id,
    });

    return c.json({ success: true });
  })
);

// DELETE /discovery/topology/manual-node/:id — remove a hand-mapped placeholder
// node and everything it owns (#1728 phase 4). In ONE transaction: delete its
// method='manual' edges in network_topology where it is the source OR the target,
// delete its topology_layout row, then delete the node. Measured edges never
// reference a manual_node, so they are untouched. Runs on the request `db`
// (RLS-scoped); 404 when the node is not visible to the caller.
discoveryRoutes.delete(
  '/topology/manual-node/:id',
  requireScope('organization', 'partner', 'system'),
  requireTopologyWrite,
  async (c) => legacyTopologyHandler(c, async () => {
    const auth = c.get('auth');
    const id = c.req.param('id')!;
    const orgResult = resolveOrgId(auth, c.req.query('orgId'));
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);

    const conds = [eq(topologyManualNodes.id, id)];
    if (orgResult.orgId) conds.push(eq(topologyManualNodes.orgId, orgResult.orgId));

    const [node] = await db
      .select({
        id: topologyManualNodes.id,
        orgId: topologyManualNodes.orgId,
        siteId: topologyManualNodes.siteId,
        label: topologyManualNodes.label,
      })
      .from(topologyManualNodes)
      .where(and(...conds))
      .limit(1);
    if (!node) return c.json({ error: 'Manual node not found' }, 404);

    // Site axis is app-layer only (RLS scopes by org, not site). Without this a
    // site-restricted caller could delete a manual node (and cascade its edges)
    // in a site they cannot access — a cross-site IDOR. Mirror the create-route
    // site gate. 404 (not 403) so an out-of-scope id reads as non-existent.
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && !canAccessSite(perms, node.siteId)) {
      return c.json({ error: 'Manual node not found' }, 404);
    }

    await withLegacyTopologyWrite(auth, perms, { orgId: node.orgId, siteId: node.siteId }, async () => {
      await db.transaction(async (tx) => {
        // Manual edges that reference this placeholder as source. Only method='manual'
        // rows are removed — measured edges never carry a manual_node endpoint.
        await tx.delete(networkTopology).where(
          and(
            eq(networkTopology.method, 'manual'),
            eq(networkTopology.sourceType, 'manual_node'),
            eq(networkTopology.sourceId, node.id),
          ),
        );
        // ...and as target.
        await tx.delete(networkTopology).where(
          and(
            eq(networkTopology.method, 'manual'),
            eq(networkTopology.targetType, 'manual_node'),
            eq(networkTopology.targetId, node.id),
          ),
        );
        // Its saved Cytoscape position.
        await tx.delete(topologyLayout).where(
          and(
            eq(topologyLayout.nodeType, 'manual_node'),
            eq(topologyLayout.nodeId, node.id),
          ),
        );
        await tx.delete(topologyManualNodes).where(eq(topologyManualNodes.id, node.id));
      });
    }, node.id);

    writeRouteAudit(c, {
      orgId: node.orgId ?? undefined,
      action: 'discovery.topology.manual_node.delete',
      resourceType: 'topology_manual_node',
      resourceId: node.id,
      resourceName: node.label,
    });

    return c.json({ success: true });
  })
);
