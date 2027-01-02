import { Hono } from 'hono';
import { keepReadablePolicies } from '../services/configPolicyReadable';
import { createMiddleware } from 'hono/factory';
import { acquireMembershipExportOrgLock, isPartnerOwnedGroup, PARTNER_GROUP_READ_ONLY_BODY, resolveOrgSessionPartnerId, readPartnerGroupsForOrgSession, type OrgSessionPartnerGroupRow } from '../services/deviceGroupOwnership';
import { zValidator, formatZodError } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyAssignments, configurationPolicies, deviceGroups, deviceGroupMemberships, devices, groupMembershipLog } from '../db/schema';
import { authMiddleware, isInteractiveUserSession, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { confirmReviewChangeSchema, type ReviewChangeOptions } from '../services/deviceGroupReviewChange';
import { evaluateFilterWithPreview, FilterQueryTimeoutError, FilterValueError } from '../services/filterEngine';
import { FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS, reportFilterPreviewTimeout } from '../services/filterPreviewTimeout';
import {
  addManualGroupMemberships,
  pinDeviceToGroup,
  removeManualGroupMemberships,
  validateManualMembershipDevices,
} from '../services/groupMembership';
import { groupFilterConditionGroupSchema, hasEvaluableRule } from '../services/deviceGroupFilterShape';
import {
  createOrgDeviceGroup,
  createPartnerDeviceGroup,
  updateOrgDeviceGroup,
  updatePartnerDeviceGroup,
  type GroupSaveRefusal,
} from '../services/deviceGroupSave';
import { writeRouteAudit } from '../services/auditEvents';
import type { FilterConditionGroup } from '../services/filterEngine';
import { PERMISSIONS, canAccessSite, hasPermission, type UserPermissions } from '../services/permissions';
import { PG_UUID_REGEX } from '../utils/uuid';
import { groupSiteAllowed } from '../services/groupSiteAccess';
import { schedulePeripheralPolicyDevice } from '../jobs/peripheralJobs';
import { deleteDeviceGroup, DeviceGroupDeleteError, groupDeleteAuthorityRefusal } from '../services/deviceGroupDelete';
import { codeAuthorityFor } from '../services/configPolicyCodeAuthoring';

import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { previewPartnerGroup } from '../services/partnerGroupPreview';
import { groupEvaluationState, type GroupEvaluation } from '../services/deviceGroupEvaluationState';
import { queueGroupRefresh } from '../services/groupEvaluationRequests';
import { getRedis } from '../services/redis';
import { unconvertedSavedFiltersHandler, unconvertedSavedFiltersQuerySchema } from './groupsUnconverted';
import { canReadGroup, ensureOrgAccess, memberOrgCondition, redactsPartnerGroup } from '../services/deviceGroupReadAccess';
import { groupsExecutionRoutes } from './groupsExecution';
import { groupsAdmissionsRoutes } from './groupsAdmissions';
import { BULK_GROUP_MEMBERSHIP_CAP, ERROR_CODES, withFilterBounds, type GroupExecutionSummary } from '@breeze/shared';
import { summarizeGroupExecution, UNAVAILABLE_EXECUTION } from '../services/groupExecutionSummary';

type GroupRouteEnv = { Variables: { resolvedGroup: typeof deviceGroups.$inferSelect } };
export const groupRoutes = new Hono<GroupRouteEnv>();
const requireGroupRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireGroupWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);

async function parseGroupRequestBody(request: { json(): Promise<unknown> }): Promise<
  { ok: true; body: unknown } | { ok: false; error: string }
> {
  try {
    return { ok: true, body: await request.json() };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, error: 'Malformed JSON in request body' };
  }
}

function refusalResponse(c: { json(body: unknown, status: GroupSaveRefusal['status']): Response }, refusal: GroupSaveRefusal): Response {
  return c.json(refusal.body, refusal.status);
}

/**
 * Site-scope gate: partner-scope users restricted via `allowedSiteIds` must
 * not add/remove/pin a device in a site they cannot access, even when the
 * group itself is org-scoped. RLS does not defend the site axis — mirrors
 * PR #864/#868 (SP2 launch-readiness sweep).
 * Returns true when access is granted, false when site-denied.
 */
async function canAccessDeviceSite(
  c: { get(key: 'permissions'): UserPermissions | undefined },
  deviceId: string,
  groupSiteId?: string | null,
): Promise<boolean> {
  const userPerms = c.get('permissions');
  if (!userPerms?.allowedSiteIds && !groupSiteId) return true;
  const [device] = await db
    .select({ siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (!device || typeof device.siteId !== 'string') return false;
  if (groupSiteId && device.siteId !== groupSiteId) return false;
  return !userPerms?.allowedSiteIds || canAccessSite(userPerms, device.siteId);
}

type DeviceGroup = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  siteId: string | null;
  name: string;
  description: string | null;
  type: 'static' | 'dynamic';
  rules: unknown;
  filterConditions: FilterConditionGroup | null;
  filterFieldsUsed: string[];
  parentId: string | null;
  ownerScope: 'organization' | 'partner';
  evaluation: GroupEvaluation | null;
  /** The signed-in person created the group; false for an API key, a group with no creator, and a redacted group. */
  createdByMe: boolean;
  deviceCount: number;
  createdAt: string;
  updatedAt: string;
  deviceIds?: string[];
  policy?: { id: string; name: string };
  /**
   * What an execution feature does with the group (#13824, C1): on the list,
   * the read and the save answer; null for a redacted group. Absent on the
   * create and delete answers.
   */
  execution?: GroupExecutionSummary | null;
};

type GroupMembership = {
  deviceId: string;
  groupId: string;
  isPinned: boolean;
  addedAt: string;
  addedBy: 'manual' | 'dynamic_rule' | 'policy';
};

// The rule's shape. Deliberately loose about fields, operators and values:
// validateFilter checks those in the save path (services/deviceGroupSave.ts).
// A request's rule is within the filter limits (MAX_FILTER_CONDITIONS,
// MAX_FILTER_DEPTH), checked before the recursive parse; stored rules are read
// with the unlimited shape.
const filterConditionGroupSchema = withFilterBounds(groupFilterConditionGroupSchema);

/**
 * The device ids of one membership request: at most `BULK_GROUP_MEMBERSHIP_CAP`,
 * refused above it with `TOO_MANY_DEVICES`. Group create, add and remove share it.
 */
const membershipDeviceIdsSchema = z.array(z.string().guid()).superRefine((ids, ctx) => {
  if (ids.length > BULK_GROUP_MEMBERSHIP_CAP) {
    ctx.addIssue({
      code: 'custom',
      message: `At most ${BULK_GROUP_MEMBERSHIP_CAP} devices per request`,
      params: { code: ERROR_CODES.TOO_MANY_DEVICES },
    });
  }
});

const listGroupsQuerySchema = z.object({
  ownerScope: z.enum(['organization', 'partner', 'all']).default('organization'),
  /**
   * Narrows the result to one org, for callers (e.g. the configuration-policy
   * assignments target picker) that need only the groups belonging to one
   * org they can already access — never widens access beyond what
   * `getOrgIdsForAuth` already computed from the caller's own scope; an
   * `orgId` outside that set returns an empty list rather than 403ing, so a
   * partner-scoped caller can't use this to probe org existence.
   */
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  type: z.enum(['static', 'dynamic']).optional(),
  parentId: z.string().guid().optional(),
  search: z.string().optional(),
  includeMemberships: z.enum(['true', 'false']).optional()
});

/**
 * ONE definition of the `filterConditions` field, shared by create and update.
 *
 * #3159: create declared this `.optional()` while update declared it
 * `.nullable().optional()`, so the very same dashboard payload could edit a
 * group but never create one — every static-group creation 400'd on
 * `expected object, received null`. Three accepted forms, identical on both
 * verbs: omitted, a filter object, or an explicit `null` meaning "no filter".
 *
 * `null` is not merely tolerated, it is load-bearing on update: the PATCH route
 * distinguishes `undefined` ("leave the filter alone") from `null` ("clear it"),
 * which is how a dynamic group is converted to static. Keep this as one
 * constant — the two schemas drifting apart is the defect itself, not the
 * symptom.
 */
const groupFilterConditionsField = filterConditionGroupSchema.nullable().optional();

/** A group's description; `null` on update clears it. */
const groupDescriptionField = z.string().max(1000).nullable().optional();

const createGroupSchema = z.object({
  ownerScope: z.enum(['organization', 'partner']).default('organization'),
  orgId: z.string().guid().optional(),
  siteId: z.string().guid().optional(),
  name: z.string().trim().min(1, 'Group name is required').max(255),
  description: groupDescriptionField,
  type: z.enum(['static', 'dynamic']).default('static'),
  rules: z.any().optional(),
  filterConditions: groupFilterConditionsField,
  /**
   * Initial membership for a STATIC group. The dashboard has always sent this
   * on create; the schema used to omit the key entirely, so Zod stripped it and
   * the group was created empty with a 201 — a silent failure that outlived the
   * 400 above (#3159). Validated against the group's own org and site before
   * the group row is written.
   */
  deviceIds: membershipDeviceIdsSchema.optional(),
  parentId: z.string().guid().optional()
});

const updateGroupSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required').max(255).optional(),
  description: groupDescriptionField,
  siteId: z.string().guid().nullable().optional(),
  type: z.enum(['static', 'dynamic']).optional(),
  rules: z.any().optional(),
  filterConditions: groupFilterConditionsField,
  parentId: z.string().guid().nullable().optional()
});

const addDevicesSchema = z.object({
  deviceIds: membershipDeviceIdsSchema.min(1)
});

const removeDevicesSchema = z.object({
  deviceIds: membershipDeviceIdsSchema.min(1)
});

const groupIdParamSchema = z.object({
  id: z.string().guid()
});

const deviceIdParamSchema = z.object({
  id: z.string().guid(),
  deviceId: z.string().guid()
});

groupRoutes.use('*', authMiddleware);

async function getOrgIdsForAuth(
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds'>
): Promise<string[] | null> {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return null;
    return [auth.orgId];
  }

  if (auth.scope === 'partner') {
    return auth.accessibleOrgIds ?? [];
  }

  return null;
}

async function getGroupWithAccess(
  groupId: string,
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  const [group] = await db
    .select()
    .from(deviceGroups)
    .where(and(eq(deviceGroups.id, groupId), auth.scope === 'organization' ? isNotNull(deviceGroups.orgId) : undefined))
    .limit(1);

  if (!group) {
    return null;
  }

  const hasAccess = await canReadGroup(group, auth);
  if (!hasAccess) {
    return null;
  }

  return group;
}

/** Unknown and unreadable ids have the same response, even for read-only users.
 * Permission and MFA gates still run before any mutation of a readable group. */
const requireReadableGroup = createMiddleware<GroupRouteEnv>(async (c, next) => {
  const id = c.req.param('id');
  if (!id) return c.json({ error: 'Group not found' }, 404);
  const group = await getGroupWithAccess(id, c.get('auth'));
  if (!group) return c.json({ error: 'Group not found' }, 404);
  c.set('resolvedGroup', group);
  await next();
});

/** A safe projection is expanded only with fixed redacted values. */
function orgReadRow(row: OrgSessionPartnerGroupRow): typeof deviceGroups.$inferSelect {
  return { ...row, orgId: null, siteId: null, parentId: null, rules: null, description: null, createdBy: null,
    filterConditions: null, filterFieldsUsed: [], filterRevision: 1,
    evaluatedRevision: 0, evaluatedAt: null, evaluationFailedOrgs: 0, evaluationFailedAt: null, fanOutOwedAt: null, reviewSettledRevision: null };
}

async function getGroupForReadView(groupId: string, auth: AuthContext) {
  const group = await getGroupWithAccess(groupId, auth);
  if (group || auth.scope !== 'organization' || !auth.orgId) return group;
  const partnerId = await resolveOrgSessionPartnerId(auth.orgId);
  if (!partnerId) return null;
  const [row] = await readPartnerGroupsForOrgSession(partnerId, { groupId });
  return row ? orgReadRow(row) : null;
}

// The site-axis gate for an existing group lives in services/groupSiteAccess so
// other group readers apply the same rule; re-exported for existing importers.
export { groupSiteAllowed };

async function getDeviceCountForGroup(groupId: string, auth?: AuthContext): Promise<number> {
  const [result] = await db
    .select({ count: sql<number>`count(*)` })
    .from(deviceGroupMemberships)
    .where(and(eq(deviceGroupMemberships.groupId, groupId), auth ? memberOrgCondition(auth) : undefined));

  return Number(result?.count ?? 0);
}

/**
 * True when the signed-in person created this group (#13184 W3b, the Devices
 * list "Created by me" section). Only an interactive session counts: an API
 * key carries its minter's user id, and a key is not that person. The creator's
 * id itself is never returned.
 */
function isCreatedByCaller(
  group: typeof deviceGroups.$inferSelect,
  viewer: Pick<AuthContext, 'principal' | 'user'>,
  redact: boolean,
): boolean {
  if (redact || !group.createdBy) return false;
  // Same rule as isInteractiveUserSession; written here because the route
  // tests mock the auth module whole.
  return viewer.principal?.kind === 'user_session' && viewer.user?.id === group.createdBy;
}

function mapGroupRow(
  group: typeof deviceGroups.$inferSelect,
  viewer: Pick<AuthContext, 'principal' | 'user'>,
  deviceCount: number,
  redact: boolean,
  deviceIds?: string[],
  policy?: { id: string; name: string } | null,
  execution?: Map<string, GroupExecutionSummary>,
): DeviceGroup {
  const result: DeviceGroup = {
    id: group.id,
    orgId: group.orgId,
    partnerId: group.partnerId,
    siteId: group.siteId,
    name: group.name,
    description: redact ? null : group.description ?? null,
    type: group.type,
    rules: redact ? null : group.rules,
    filterConditions: redact ? null : group.filterConditions as FilterConditionGroup | null,
    filterFieldsUsed: redact || group.type === 'static' ? [] : group.filterFieldsUsed ?? [],
    parentId: group.parentId,
    ownerScope: group.orgId === null ? 'partner' : 'organization',
    evaluation: redact ? null : groupEvaluationState(group),
    createdByMe: isCreatedByCaller(group, viewer, redact),
    deviceCount,
    createdAt: group.createdAt.toISOString(),
    updatedAt: group.updatedAt.toISOString(),
    policy: redact ? undefined : policy ?? undefined,
  };
  if (deviceIds) {
    result.deviceIds = deviceIds;
  }
  if (execution) {
    result.execution = redact ? null : execution.get(group.id.toLowerCase()) ?? UNAVAILABLE_EXECUTION;
  }
  return result;
}

/** The execution summary of each group the caller sees unredacted (one judge call). */
async function executionFor(
  groups: ReadonlyArray<typeof deviceGroups.$inferSelect>,
  auth: AuthContext,
  perms: UserPermissions | undefined,
): Promise<Map<string, GroupExecutionSummary>> {
  return summarizeGroupExecution(groups.filter((group) => !redactsPartnerGroup(group, auth)).map((group) => group.id), auth, perms);
}

// GET / - List groups for the org
groupRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('query', listGroupsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (auth.scope !== 'system' && (!orgIds || orgIds.length === 0) && !(auth.scope === 'partner' && auth.partnerOrgAccess !== 'none' && query.ownerScope !== 'organization')) {
      return c.json({ data: [], total: 0 });
    }

    // Intersect with the requested org, never widen: `orgIds` is null only for
    // system scope (unrestricted), so a system caller's `?orgId=` is used
    // as-is; every other scope already computed the exact set it may see, and
    // a requested org outside that set yields nothing rather than a 403 that
    // would confirm the org exists.
    let effectiveOrgIds = orgIds;
    if (query.orgId) {
      if (orgIds) {
        if (!orgIds.includes(query.orgId) && query.ownerScope === 'organization') {
          return c.json({ data: [], total: 0 });
        }
        effectiveOrgIds = orgIds.includes(query.orgId) ? [query.orgId] : [];
      } else {
        effectiveOrgIds = [query.orgId];
      }
    }

    if (query.siteId && perms?.allowedSiteIds && !canAccessSite(perms, query.siteId)) {
      return c.json({ error: 'Device not found or access denied' }, 403);
    }

    const conditions: SQL[] = [];
    const includePartner = query.ownerScope !== 'organization' && !query.siteId && !query.parentId && !perms?.allowedSiteIds;
    const orgCondition = effectiveOrgIds ? inArray(deviceGroups.orgId, effectiveOrgIds) : isNotNull(deviceGroups.orgId);
    const partnerCondition = includePartner && auth.scope === 'system' ? isNull(deviceGroups.orgId)
      : includePartner && auth.scope === 'partner' && auth.partnerId && auth.partnerOrgAccess !== 'none'
        ? and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, auth.partnerId)) : undefined;
    conditions.push(or(query.ownerScope !== 'partner' ? orgCondition : undefined, partnerCondition) ?? sql`false`);
    if (perms?.allowedSiteIds) {
      if (perms.allowedSiteIds.length === 0) return c.json({ data: [], total: 0 });
      conditions.push(inArray(deviceGroups.siteId, perms.allowedSiteIds));
    }
    if (query.siteId) {
      conditions.push(eq(deviceGroups.siteId, query.siteId));
    }
    if (query.type) {
      conditions.push(eq(deviceGroups.type, query.type));
    }
    if (query.parentId) {
      conditions.push(eq(deviceGroups.parentId, query.parentId));
    }

    const whereCondition = conditions.length ? and(...conditions) : undefined;

    const groups = await db
      .select()
      .from(deviceGroups)
      .where(whereCondition)
      .orderBy(desc(deviceGroups.createdAt));

    let results = groups;
    if (includePartner && auth.scope === 'organization' && auth.orgId) {
      const partnerId = await resolveOrgSessionPartnerId(auth.orgId);
      if (partnerId) results = [...results, ...(await readPartnerGroupsForOrgSession(partnerId, {}))
        .filter(row => !query.type || row.type === query.type).map(orgReadRow)]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    }
    if (perms?.allowedSiteIds) {
      results = results.filter((group) => groupSiteAllowed(group, perms));
    }
    if (query.search) {
      const term = query.search.toLowerCase();
      results = results.filter((group) => group.name.toLowerCase().includes(term));
    }

    // Get device counts for all groups. A partner-wide group spans
    // organizations, so it counts its members in every organization the caller
    // can access, as its review summary does, whatever `?orgId` the header
    // sends (#14316). An organization's group keeps the requested-org narrowing.
    const groupIds = results.map((g) => g.id);
    const partnerGroupIds = results.filter(isPartnerOwnedGroup).map((g) => g.id);
    const orgGroupIds = results.filter((g) => !isPartnerOwnedGroup(g)).map((g) => g.id);
    const countScope = or(
      orgGroupIds.length ? and(inArray(deviceGroupMemberships.groupId, orgGroupIds), memberOrgCondition(auth, query.orgId)) : undefined,
      partnerGroupIds.length ? and(inArray(deviceGroupMemberships.groupId, partnerGroupIds), memberOrgCondition(auth)) : undefined,
    );
    const countRows = groupIds.length
      ? perms?.allowedSiteIds
        ? perms.allowedSiteIds.length > 0
          ? await db
              .select({
                groupId: deviceGroupMemberships.groupId,
                count: sql<number>`count(*)`
              })
              .from(deviceGroupMemberships)
              .innerJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))
              .where(and(countScope, inArray(devices.siteId, perms.allowedSiteIds)))
              .groupBy(deviceGroupMemberships.groupId)
          : []
        : await db
            .select({
              groupId: deviceGroupMemberships.groupId,
              count: sql<number>`count(*)`
            })
            .from(deviceGroupMemberships)
            .where(countScope)
            .groupBy(deviceGroupMemberships.groupId)
      : [];

    const countMap = new Map(countRows.map((row) => [row.groupId, Number(row.count)]));

    // NOTE: Membership query is unbounded. Acceptable at current scale (<100 groups,
    // <10k devices). If group/membership counts grow significantly, consider pagination
    // or server-side filtering instead of loading all memberships into the client.

    // Optionally fetch device memberships
    let membershipMap: Map<string, string[]> | null = null;
    if (query.includeMemberships === 'true' && groupIds.length > 0) {
      const membershipRows = perms?.allowedSiteIds
        ? perms.allowedSiteIds.length > 0
          ? await db
              .select({
                groupId: deviceGroupMemberships.groupId,
                deviceId: deviceGroupMemberships.deviceId,
                siteId: devices.siteId
              })
              .from(deviceGroupMemberships)
              .innerJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))
              .where(
                and(
                  inArray(deviceGroupMemberships.groupId, groupIds),
                  memberOrgCondition(auth, query.orgId),
                  inArray(devices.siteId, perms.allowedSiteIds)
                )
              )
          : []
        : await db
            .select({
              groupId: deviceGroupMemberships.groupId,
              deviceId: deviceGroupMemberships.deviceId
            })
            .from(deviceGroupMemberships)
            .where(and(inArray(deviceGroupMemberships.groupId, groupIds), memberOrgCondition(auth, query.orgId)));

      membershipMap = new Map<string, string[]>();
      for (const row of membershipRows) {
        if (perms?.allowedSiteIds && !canAccessSite(perms, (row as { siteId?: string }).siteId ?? '')) {
          continue;
        }
        const existing = membershipMap.get(row.groupId) ?? [];
        existing.push(row.deviceId);
        membershipMap.set(row.groupId, existing);
      }
    }

    // Query policy assignments for these groups
    const groupPolicyMap = new Map<string, { id: string; name: string }>();
    const policyGroupIds = results.filter(group => !redactsPartnerGroup(group, auth)).map(group => group.id);
    if (policyGroupIds.length > 0) {
      const assignedRows = await db
        .select({
          groupId: configPolicyAssignments.targetId,
          policyId: configPolicyAssignments.configPolicyId,
          policyOrgId: configurationPolicies.orgId,
          policyName: configurationPolicies.name,
        })
        .from(configPolicyAssignments)
        .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
        .where(
          and(
            eq(configPolicyAssignments.level, 'device_group'),
            inArray(configPolicyAssignments.targetId, policyGroupIds),
            eq(configurationPolicies.status, 'active')
          )
        )
        .orderBy(configPolicyAssignments.priority, configPolicyAssignments.createdAt);
      // A partner-owned group can carry an MSP-managed policy of another
      // customer; name only the policies the caller may read (W03a).
      const policyRows = await keepReadablePolicies(auth, assignedRows, (r) => ({ id: r.policyId, orgId: r.policyOrgId }));

      for (const row of policyRows) {
        if (!groupPolicyMap.has(row.groupId)) {
          groupPolicyMap.set(row.groupId, { id: row.policyId, name: row.policyName });
        }
      }
    }

    const execution = await executionFor(results, auth, perms);
    const data = results.map((group) =>
      mapGroupRow(
        group,
        auth,
        countMap.get(group.id) ?? 0,
        redactsPartnerGroup(group, auth),
        membershipMap?.get(group.id),
        groupPolicyMap.get(group.id),
        execution,
      )
    );

    return c.json({ data, total: data.length });
  }
);

// GET /unconverted-saved-filters - saved filters the conversion leaves
// unconverted, with the reason (#13184 C10). Before `/:id`, which would take it.
groupRoutes.get(
  '/unconverted-saved-filters',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('query', unconvertedSavedFiltersQuerySchema),
  unconvertedSavedFiltersHandler,
);

// POST /execution-verdicts - what an execution feature does with each chosen
// group (feature #13824 A0a). Mounted here so this router's authMiddleware runs
// first; before `/:id`.
groupRoutes.route('/', groupsExecutionRoutes);

// GET|POST /:id/admissions - a reviewed group's review list and a person's
// decisions about its members (feature #13824 A3a).
groupRoutes.route('/', groupsAdmissionsRoutes);

// GET /:id - Get single group
groupRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    const group = await getGroupForReadView(id, auth);
    if (!group) {
      return c.json({ error: 'Group not found' }, 404);
    }

    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const deviceCount = await getDeviceCountForGroup(id, auth);

    const assignedRows = redactsPartnerGroup(group, auth) ? [] : await db
      .select({
        policyId: configPolicyAssignments.configPolicyId,
        policyOrgId: configurationPolicies.orgId,
        policyName: configurationPolicies.name,
      })
      .from(configPolicyAssignments)
      .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
      .where(
        and(
          eq(configPolicyAssignments.level, 'device_group'),
          eq(configPolicyAssignments.targetId, id),
          eq(configurationPolicies.status, 'active')
        )
      )
      .orderBy(configPolicyAssignments.priority, configPolicyAssignments.createdAt)
      // A few candidates, not one: the first may name an MSP-managed policy the
      // caller may not read (W03a), and the next readable one is the answer.
      .limit(20);
    const [assignedPolicy] = await keepReadablePolicies(auth, assignedRows, (r) => ({ id: r.policyId, orgId: r.policyOrgId }));

    return c.json({
      data: mapGroupRow(
        group,
        auth,
        deviceCount,
        redactsPartnerGroup(group, auth),
        undefined,
        assignedPolicy ? { id: assignedPolicy.policyId, name: assignedPolicy.policyName } : null,
        await executionFor([group], auth, perms),
      ),
    });
  }
);

// POST / - Create group
groupRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const body = await parseGroupRequestBody(c.req);
    if (!body.ok) return c.json({ error: body.error }, 400);
    const raw = body.body;
    if (raw && typeof raw === 'object' && 'ownerScope' in raw && raw.ownerScope === 'partner') {
      if (auth.scope === 'system') return c.json({ error: 'Partner-wide device groups must be created by a partner user' }, 400);
      if (auth.scope !== 'partner' || !canManagePartnerWidePolicies(auth) || !auth.partnerId)
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      if ((c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds)
        return c.json({ error: 'Access to this site denied' }, 403);
    }
    const parsed = createGroupSchema.safeParse(raw);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const payload = parsed.data;
    if (payload.ownerScope === 'partner') {
      if (!auth.partnerId) return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      if (payload.orgId !== undefined || payload.siteId !== undefined || payload.parentId !== undefined || payload.deviceIds !== undefined || payload.rules !== undefined || payload.type !== 'dynamic' || !payload.filterConditions)
        return c.json({ error: 'Partner-wide groups require a dynamic filter and cannot have an organization, site, parent, rules or manual devices' }, 400);
      const saved = await createPartnerDeviceGroup(auth, {
        name: payload.name, description: payload.description, filterConditions: payload.filterConditions, createdBy: auth.user.id,
      });
      if (!saved.ok) return refusalResponse(c, saved.refusal);
      const group = saved.group;
      writeRouteAudit(c, { orgId: null, action: 'device_group.create', resourceType: 'device_group', resourceId: group.id, resourceName: group.name });
      return c.json({ data: mapGroupRow(group, auth, 0, false) }, 201);
    }
    const perms = c.get('permissions') as UserPermissions | undefined;

    // The dashboard never puts orgId in this body — fetchWithAuth scopes every
    // request with an `?orgId=` query param instead. Without this fallback a
    // partner with 2+ orgs can never create a group from the UI (400 below).
    // Access is still enforced by ensureOrgAccess, same as a body-sourced org.
    const queryOrgId = c.req.query('orgId');
    let orgId = payload.orgId
      ?? (queryOrgId && PG_UUID_REGEX.test(queryOrgId) ? queryOrgId : undefined);
    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      orgId = auth.orgId;
    } else if (auth.scope === 'partner') {
      if (!orgId) {
        const singleOrg = auth.accessibleOrgIds?.[0];
        if (auth.accessibleOrgIds?.length === 1 && singleOrg) {
          orgId = singleOrg;
        } else {
          return c.json({ error: 'orgId is required when partner has multiple organizations' }, 400);
        }
      }
      const hasAccess = await ensureOrgAccess(orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system' && !orgId) {
      return c.json({ error: 'orgId is required' }, 400);
    }

    if (!orgId) return c.json({ error: 'orgId is required' }, 400);
    const groupOrgId = orgId;

    // Shared with the assistant's manage_groups create (services/deviceGroupSave.ts):
    // the rule, partner-group references, the site, initial members and the
    // membership evaluation. The checks that depend on the caller run here.
    const saved = await createOrgDeviceGroup({
      orgId: groupOrgId,
      siteId: payload.siteId,
      name: payload.name,
      description: payload.description,
      createdBy: auth.user.id,
      type: payload.type,
      rules: payload.rules,
      filterConditions: payload.filterConditions,
      parentId: payload.parentId,
      deviceIds: payload.deviceIds,
    }, {
      site: () => (perms?.allowedSiteIds && (!payload.siteId || !canAccessSite(perms, payload.siteId))
        ? { status: 403, body: { error: 'Access to this site denied' } }
        : null),
      parent: async (parentId) => {
        const parent = await getGroupWithAccess(parentId, auth);
        if (!parent) return { status: 400, body: { error: 'Parent group not found' } };
        if (parent.orgId !== groupOrgId) return { status: 400, body: { error: 'Parent group must belong to the same organization' } };
        if (!groupSiteAllowed(parent, perms)) return { status: 403, body: { error: 'Access to parent group site denied' } };
        return null;
      },
    });
    if (!saved.ok) return refusalResponse(c, saved.refusal);
    const { group, addedDeviceIds } = saved;
    if (group.orgId === null) return c.json({ error: 'Failed to create group' }, 500);

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.create',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: {
        type: group.type,
        siteId: group.siteId,
        parentId: group.parentId,
        hasFilter: Boolean(group.filterConditions)
      }
    });

    // Static groups: the selected devices were added in this request, with the
    // same validation and insert as `POST /:id/devices`.
    if (group.type === 'static' && (payload.deviceIds?.length ?? 0) > 0) {
      writeRouteAudit(c, {
        orgId: group.orgId,
        action: 'device_group.device.add',
        resourceType: 'device_group',
        resourceId: group.id,
        resourceName: group.name,
        details: {
          addedCount: addedDeviceIds.length,
          skippedCount: 0,
          deviceIds: addedDeviceIds,
          viaGroupCreate: true
        }
      });
    }

    // Membership was materialized before responding (dynamic groups are
    // evaluated in this request), so the 201 carries a count the caller can trust.
    return c.json({ data: mapGroupRow(group, auth, saved.deviceCount, redactsPartnerGroup(group, auth)) }, 201);
  }
);

// PATCH /:id - Update group
groupRoutes.patch(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (group.orgId === null && !canManagePartnerWidePolicies(auth))
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    // The site ceiling is refused before the `expectedUpdatedAt` compare below,
    // so a caller outside the group's site learns nothing from the precondition.
    if (!groupSiteAllowed(group, perms))
      return c.json({ error: 'Access to this site denied' }, 403);
    const body = await parseGroupRequestBody(c.req);
    if (!body.ok) return c.json({ error: body.error }, 400);
    const parsed = updateGroupSchema.safeParse(body.body);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const payload = parsed.data;
    // Optional precondition (#13450): the group's `updatedAt` as the client
    // last read it. Parsed apart from the payload, so it is never a stored or
    // audited field. A mismatch with the group the middleware resolved answers here; the
    // save repeats the compare in its UPDATE, so a save that commits between
    // this read and that write still refuses this one.
    const precondition = z.object({ expectedUpdatedAt: z.string().datetime({ offset: true }).optional() }).safeParse(body.body);
    if (!precondition.success) return c.json(formatZodError(precondition.error), 400);
    const expectedUpdatedAt = precondition.data.expectedUpdatedAt === undefined
      ? undefined
      : new Date(precondition.data.expectedUpdatedAt).toISOString();
    if (expectedUpdatedAt !== undefined && group.updatedAt.toISOString() !== expectedUpdatedAt) {
      return c.json({
        error: 'This group was changed after you loaded it, so nothing was saved. Reload it and make your change again.',
        code: ERROR_CODES.GROUP_CHANGED,
      }, 409);
    }
    // Review changes the save causes are confirmed per group (#13824 C7).
    const confirmation = confirmReviewChangeSchema.safeParse(body.body);
    if (!confirmation.success) return c.json(formatZodError(confirmation.error), 400);
    const review: ReviewChangeOptions = {
      confirm: confirmation.data.confirmReviewChange ?? [],
      interactive: isInteractiveUserSession(auth),
      actor: { userId: auth.user.id, email: auth.user.email, request: c, requestId: c.get('requestCorrelationId') },
      consumerReader: { auth, permissions: async () => perms },
    };
    if (group.orgId === null) {
      if (payload.siteId != null || payload.parentId != null || payload.type === 'static' || payload.filterConditions === null || payload.rules !== undefined)
        return c.json({ error: 'Partner-wide groups require a dynamic filter and cannot have a site, parent or rules' }, 400);
      const saved = await updatePartnerDeviceGroup(auth, group, {
        name: payload.name,
        description: payload.description,
        filterConditions: payload.filterConditions ?? undefined,
      }, { scope: auth.scope, partnerId: auth.partnerId }, expectedUpdatedAt, review);
      if (!saved.ok) return refusalResponse(c, saved.refusal);
      const updated = saved.group;
      writeRouteAudit(c, { orgId: null, action: 'device_group.update', resourceType: 'device_group', resourceId: id, resourceName: updated.name, details: { changedFields: Object.keys(payload) } });
      return c.json({ data: mapGroupRow(updated, auth, await getDeviceCountForGroup(id, auth), false, undefined, undefined, await executionFor([updated], auth, perms)) });
    }

    const orgGroup = { ...group, orgId: group.orgId };

    // Shared with the assistant's manage_groups update (services/deviceGroupSave.ts):
    // the rule, partner-group references, the new site, the cycle check, the
    // stored field list and the membership that follows. The membership is
    // brought in line before responding, so `deviceCount` reflects the saved
    // definition. The checks that depend on the caller run here.
    const saved = await updateOrgDeviceGroup(orgGroup, {
      name: payload.name,
      description: payload.description,
      siteId: payload.siteId,
      type: payload.type,
      rules: payload.rules,
      filterConditions: payload.filterConditions,
      parentId: payload.parentId,
    }, {
      request: async () => {
        // Repeats the handler's site check, so the callback stands on its own.
        if (!groupSiteAllowed(group, perms)) return { status: 403, body: { error: 'Access to this site denied' } };
        if (payload.parentId) {
          if (payload.parentId === id) return { status: 400, body: { error: 'Group cannot be its own parent' } };
          const parent = await getGroupWithAccess(payload.parentId, auth);
          if (!parent) return { status: 400, body: { error: 'Parent group not found' } };
          if (parent.orgId !== group.orgId) return { status: 400, body: { error: 'Parent group must belong to the same organization' } };
          if (!groupSiteAllowed(parent, perms)) return { status: 403, body: { error: 'Access to parent group site denied' } };
        }
        if (payload.siteId !== undefined && perms?.allowedSiteIds
          && (payload.siteId === null || !canAccessSite(perms, payload.siteId))) {
          return { status: 403, body: { error: 'Access to this site denied' } };
        }
        return null;
      },
      groupVisible: (referencing) => groupSiteAllowed(referencing, perms),
      expectedUpdatedAt,
      review,
    });
    if (!saved.ok) return refusalResponse(c, saved.refusal);
    const updated = saved.group;

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'device_group.update',
      resourceType: 'device_group',
      resourceId: updated.id,
      resourceName: updated.name,
      details: {
        changedFields: Object.keys(payload)
      }
    });

    // The save answer carries the summary, so a narrowed rule's admitted devices
    // it no longer matches show as `removalProposed`.
    return c.json({ data: mapGroupRow(updated, auth, saved.deviceCount, redactsPartnerGroup(updated, auth), undefined, undefined, await executionFor([updated], auth, perms)) });
  }
);

// POST /:id/evaluate - Refresh: queue an evaluation of the group's members
// (#13184 C4). The same access, permission, site and MFA checks as PATCH on the
// same group: the queued evaluation rewrites the group's membership. One request
// per group per minute (services/groupEvaluationRequests.ts, `queueGroupRefresh`).
groupRoutes.post(
  '/:id/evaluate',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const group = c.get('resolvedGroup');
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (group.orgId === null && !canManagePartnerWidePolicies(auth))
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    if (!groupSiteAllowed(group, perms)) return c.json({ error: 'Access to this site denied' }, 403);
    if (!hasEvaluableRule(group.type, group.filterConditions)) {
      return c.json({ error: 'Only a dynamic group with a rule can be refreshed' }, 400);
    }

    const outcome = await queueGroupRefresh(group, { redis: getRedis() });
    if (outcome.kind === 'unavailable') {
      return c.json({ error: 'Refresh is unavailable right now. Try again shortly.' }, 503);
    }
    if (outcome.kind === 'rate_limited') {
      c.header('Retry-After', String(outcome.retryAfterSeconds));
      return c.json({
        error: 'This group was refreshed less than a minute ago.',
        code: ERROR_CODES.GROUP_REFRESH_RATE_LIMITED,
        retryAfterSeconds: outcome.retryAfterSeconds,
      }, 429);
    }

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.refresh',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
    });
    return c.json({ data: { evaluation: { ...groupEvaluationState(group), state: 'pending' } } }, 202);
  }
);

// DELETE /:id - Delete group
groupRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null && !canManagePartnerWidePolicies(auth))
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    if (group.orgId === null && !group.partnerId) return c.json({ error: 'Group not found' }, 404);

    if (!groupSiteAllowed(group, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    let result: Awaited<ReturnType<typeof deleteDeviceGroup>>;
    try {
      const codeAuthority = codeAuthorityFor(auth, c.get('permissions') as UserPermissions | undefined);
      if (group.orgId !== null) result = await deleteDeviceGroup(id, { orgId: group.orgId }, { codeAuthority });
      else if (group.partnerId) result = await deleteDeviceGroup(id, { partnerId: group.partnerId }, { codeAuthority });
      else return c.json({ error: 'Group not found' }, 404);
    } catch (err) {
      const refusal = groupDeleteAuthorityRefusal(err);
      if (refusal) return c.json(refusal.body, refusal.status);
      if (err instanceof DeviceGroupDeleteError) {
        if (err.code === 'NOT_FOUND') return c.json({ error: 'Group not found' }, 404);
        if (err.code === 'HAS_CHILDREN') return c.json({ error: 'Cannot delete group with child groups' }, 400);
        if (err.code === 'HAS_OTHER_ASSIGNMENTS') return c.json({ error: err.message, code: 'GROUP_HAS_OTHER_ASSIGNMENTS' }, 409);
        // Contract and quote names/numbers are billing data — disclose each
        // list only to a caller with that domain's read permission.
        const perms = c.get('permissions') as UserPermissions | undefined;
        const canReadContracts = !!perms && hasPermission(perms, PERMISSIONS.CONTRACTS_READ.resource, PERMISSIONS.CONTRACTS_READ.action);
        const canReadQuotes = !!perms && hasPermission(perms, PERMISSIONS.QUOTES_READ.resource, PERMISSIONS.QUOTES_READ.action);
        return c.json({
          error: err.message,
          code: err.code === 'QUOTED_BY_QUOTES' ? 'GROUP_IN_USE_BY_QUOTES' : 'GROUP_IN_USE_BY_CONTRACTS',
          ...(err.contractCount ? { contractCount: err.contractCount } : {}),
          ...(err.quoteCount ? { quoteCount: err.quoteCount } : {}),
          ...(canReadContracts && err.contracts ? { contracts: err.contracts } : {}),
          ...(canReadQuotes && err.quotes ? { quotes: err.quotes } : {}),
        }, 409);
      }
      throw err;
    }

    let peripheralReconciliationFailed = 0;
    let firstError: unknown;
    for (let offset = 0; offset < result.affectedDeviceIds.length; offset += 100) {
      await Promise.all(result.affectedDeviceIds.slice(offset, offset + 100).map((deviceId) =>
        schedulePeripheralPolicyDevice(deviceId, 'group_deleted').catch((error: unknown) => {
          if (peripheralReconciliationFailed === 0) firstError = error;
          peripheralReconciliationFailed++;
        })
      ));
    }
    if (peripheralReconciliationFailed > 0) {
      console.error('[groups] failed to schedule peripheral reconciliation after group deletion', {
        groupId: id, partnerId: group.partnerId, orgId: group.orgId,
        failureCount: peripheralReconciliationFailed, firstError,
      });
    }

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.delete',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: { peripheralReconciliationFailed },
    });

    return c.json({ data: mapGroupRow(group, auth, 0, redactsPartnerGroup(group, auth)) });
  }
);

// GET /:id/report-usage - the reports and report series that name the group,
// counted among the ones the caller can read, for the delete confirmation
// (#14717). Deleting the group stays allowed.
groupRoutes.get(
  '/:id/report-usage',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  async (c) => {
    const group = c.get('resolvedGroup');
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    // Loaded on use: the report list predicates bring in the reports routes'
    // module graph, which the rest of this router does not need.
    const { readGroupReportUsage } = await import('./groupsReportUsage');
    return c.json({ data: await readGroupReportUsage(group, c.get('auth'), perms) });
  }
);

// GET /:id/usage - the policies assigned to the group, and the automations and
// other groups' rules that name it, for the delete confirmation (#14313).
groupRoutes.get(
  '/:id/usage',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  async (c) => {
    const group = c.get('resolvedGroup');
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    // Loaded on use, as above: the automation runtime comes with it.
    const { readGroupUsage } = await import('./groupsUsage');
    return c.json({ data: await readGroupUsage(group.id, c.get('auth'), perms) });
  }
);

// GET /:id/devices - List devices in a group
groupRoutes.get(
  '/:id/devices',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    const group = await getGroupForReadView(id, auth);
    if (!group) {
      return c.json({ error: 'Group not found' }, 404);
    }

    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (perms?.allowedSiteIds && perms.allowedSiteIds.length === 0) {
      return c.json({ data: [], total: 0 });
    }

    const conditions: SQL[] = [eq(deviceGroupMemberships.groupId, id)];
    const orgCondition = memberOrgCondition(auth);
    if (orgCondition) conditions.push(orgCondition);
    if (perms?.allowedSiteIds) {
      conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    const memberships = await db
      .select({
        deviceId: deviceGroupMemberships.deviceId,
        orgId: devices.orgId,
        isPinned: deviceGroupMemberships.isPinned,
        addedAt: deviceGroupMemberships.addedAt,
        addedBy: deviceGroupMemberships.addedBy,
        siteId: devices.siteId,
        hostname: devices.hostname,
        displayName: devices.displayName,
        status: devices.status,
        osType: devices.osType
      })
      .from(deviceGroupMemberships)
      .innerJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))
      .where(and(...conditions))
      .orderBy(desc(deviceGroupMemberships.addedAt));

    const scopedMemberships = perms?.allowedSiteIds
      ? memberships.filter((m) => typeof m.siteId === 'string' && canAccessSite(perms, m.siteId))
      : memberships;

    const data = scopedMemberships.map((m) => ({
      deviceId: m.deviceId,
      orgId: m.orgId,
      hostname: m.hostname,
      displayName: m.displayName,
      status: m.status,
      osType: m.osType,
      isPinned: m.isPinned,
      addedAt: m.addedAt.toISOString(),
      addedBy: m.addedBy
    }));

    return c.json({ data, total: data.length });
  }
);

// POST /:id/devices - Add devices to group
groupRoutes.post(
  '/:id/devices',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null) return c.json(PARTNER_GROUP_READ_ONLY_BODY, 400);
    const body = await parseGroupRequestBody(c.req);
    if (!body.ok) return c.json({ error: body.error }, 400);
    const parsed = addDevicesSchema.safeParse(body.body);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const payload = parsed.data;

    if (!groupSiteAllowed(group, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type === 'dynamic') {
      return c.json({ error: 'Cannot manually add devices to a dynamic group' }, 400);
    }

    // Verify every device exists, belongs to this org, and respects a
    // site-bound group's boundary. Shared with the create route so the
    // cross-tenant guard has exactly one implementation (#3159).
    const deviceValidation = await validateManualMembershipDevices({
      deviceIds: payload.deviceIds,
      orgId: group.orgId,
      siteId: group.siteId
    });

    if (!deviceValidation.ok) {
      const body = deviceValidation.invalidDevices
        ? { error: deviceValidation.error, invalidDevices: deviceValidation.invalidDevices }
        : { error: deviceValidation.error };
      return c.json(body, deviceValidation.status);
    }

    const { added: newDeviceIds, skipped } = await addManualGroupMemberships({
      groupId: id,
      group,
      orgId: group.orgId,
      deviceIds: payload.deviceIds
    });

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.device.add',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: {
        addedCount: newDeviceIds.length,
        skippedCount: skipped,
        deviceIds: newDeviceIds
      }
    });

    const deviceCount = await getDeviceCountForGroup(id);

    return c.json({
      data: {
        added: newDeviceIds.length,
        skipped,
        total: deviceCount
      }
    }, 201);
  }
);

// DELETE /:id/devices/:deviceId - Remove device from group
groupRoutes.delete(
  '/:id/devices/:deviceId',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', deviceIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id, deviceId } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null) return c.json(PARTNER_GROUP_READ_ONLY_BODY, 400);

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type === 'dynamic') {
      return c.json({ error: 'Cannot manually remove devices from a dynamic group' }, 400);
    }

    if (!(await canAccessDeviceSite(c, deviceId, group.siteId))) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    const [membership] = await db
      .select()
      .from(deviceGroupMemberships)
      .where(
        and(
          eq(deviceGroupMemberships.groupId, id),
          eq(deviceGroupMemberships.deviceId, deviceId)
        )
      )
      .limit(1);

    if (!membership) {
      return c.json({ error: 'Device is not a member of this group' }, 404);
    }

    // Export admission before the first membership row, the order every membership
    // writer uses (services/groupMembership.ts evaluateGroupMembership).
    await acquireMembershipExportOrgLock(membership.orgId);
    await db
      .delete(deviceGroupMemberships)
      .where(
        and(
          eq(deviceGroupMemberships.groupId, id),
          eq(deviceGroupMemberships.deviceId, deviceId)
        )
      );

    await schedulePeripheralPolicyDevice(deviceId, 'manual_membership_changed').catch((error) => {
      console.error(`[groups] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
    });

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.device.remove',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: {
        deviceId
      }
    });

    return c.json({ data: { deviceId, groupId: id, removed: true } });
  }
);

type BulkRemoveOutcome = 'removed' | 'not_member' | 'forbidden';

// POST /:id/devices/remove - Remove several devices from a static group (#9866)
//
// The bulk sibling of DELETE /:id/devices/:deviceId, with the same gates in the
// same order (org-owned, group site, static, then the per-device site check).
// A device the caller may not touch is refused PER DEVICE (`forbidden`) instead
// of failing the batch, so one restricted device does not block the rest; the
// answer is 200 with one outcome per requested id. POST, not DELETE-with-body,
// because DELETE bodies are dropped by some proxies.
groupRoutes.post(
  '/:id/devices/remove',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', groupIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const { id } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null) return c.json(PARTNER_GROUP_READ_ONLY_BODY, 400);
    const body = await parseGroupRequestBody(c.req);
    if (!body.ok) return c.json({ error: body.error }, 400);
    const parsed = removeDevicesSchema.safeParse(body.body);
    if (!parsed.success) return c.json(formatZodError(parsed.error), 400);
    const requested = [...new Set(parsed.data.deviceIds)];

    const perms = c.get('permissions') as UserPermissions | undefined;
    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type === 'dynamic') {
      return c.json({ error: 'Cannot manually remove devices from a dynamic group' }, 400);
    }

    // Same predicate as canAccessDeviceSite, batched: needed only when the
    // caller is site-restricted or the group is site-bound. A device that reads
    // back absent (deleted, or invisible under RLS) is refused, never removed.
    const forbidden = new Set<string>();
    if (perms?.allowedSiteIds || group.siteId) {
      const rows = await db
        .select({ id: devices.id, siteId: devices.siteId })
        .from(devices)
        .where(inArray(devices.id, requested));
      const siteById = new Map(rows.map((row) => [row.id, row.siteId]));
      for (const deviceId of requested) {
        const siteId = siteById.get(deviceId);
        const allowed = typeof siteId === 'string'
          && (!group.siteId || siteId === group.siteId)
          && (!perms?.allowedSiteIds || canAccessSite(perms, siteId));
        if (!allowed) forbidden.add(deviceId);
      }
    }

    const candidates = requested.filter((deviceId) => !forbidden.has(deviceId));
    const { removed } = await removeManualGroupMemberships({
      groupId: id,
      group,
      deviceIds: candidates
    });
    const removedSet = new Set(removed);

    if (removed.length > 0) {
      writeRouteAudit(c, {
        orgId: group.orgId,
        action: 'device_group.device.remove',
        resourceType: 'device_group',
        resourceId: group.id,
        resourceName: group.name,
        details: {
          removedCount: removed.length,
          deviceIds: removed
        }
      });
    }

    const results = requested.map((deviceId) => ({
      deviceId,
      outcome: (forbidden.has(deviceId) ? 'forbidden' : removedSet.has(deviceId) ? 'removed' : 'not_member') as BulkRemoveOutcome
    }));

    return c.json({
      data: {
        results,
        summary: {
          removed: removed.length,
          notMember: results.filter((r) => r.outcome === 'not_member').length,
          forbidden: forbidden.size,
          total: requested.length
        }
      }
    });
  }
);

// POST /:id/preview - Preview devices matching the group's filter
const previewQuerySchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(10)
});

groupRoutes.post(
  '/:id/preview',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  zValidator('query', previewQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { limit } = c.req.valid('query');

    const group = await getGroupWithAccess(id, auth);
    if (!group) {
      return c.json({ error: 'Group not found' }, 404);
    }

    if (!groupSiteAllowed(group, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type !== 'dynamic') {
      return c.json({ error: 'Preview is only available for dynamic groups' }, 400);
    }

    if (!group.filterConditions) {
      return c.json({ error: 'Group has no filter conditions defined' }, 400);
    }

    const filter = group.filterConditions as FilterConditionGroup;
    if (group.orgId === null) {
      if (!group.partnerId) return c.json({ error: 'Group not found' }, 404);
      let preview;
      try {
        preview = await previewPartnerGroup({ id, partnerId: group.partnerId, filterConditions: filter }, auth, { limit });
      } catch (error) {
        // A stored value its column cannot read (#14387): the rule's fault, named.
        if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter conditions', details: [error.message] }, 400);
        throw error;
      }
      if (preview.partial && preview.evaluatedOrgs === 0 && preview.partialReason === 'timeout') {
        return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
      }
      return c.json({ data: { totalCount: preview.total, devices: preview.devices,
        evaluatedAt: new Date().toISOString(), partial: preview.partial, partialReason: preview.partialReason,
        evaluatedOrgs: preview.evaluatedOrgs, totalOrgs: preview.totalOrgs } });
    }
    let preview;
    try {
      preview = await evaluateFilterWithPreview(filter, {
        orgId: group.orgId,
        allowedSiteIds: group.siteId ? [group.siteId] : null,
        previewLimit: limit,
        // Same population membership evaluation uses (#9933).
        excludeDecommissioned: true,
        machineSoftwareOnly: true
      });
    } catch (error) {
      // The fourth preview endpoint, and the one most likely to time out: a
      // dynamic group's stored filter is applied to the whole org rather than
      // being typed interactively, so nothing bounds its cost up front. Same
      // treatment as the three in routes/filters.ts (#5181) — without it this
      // endpoint would keep answering the anonymous 500 the issue is about.
      // A stored value its column cannot read (#14387): the rule's fault, named.
      if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter conditions', details: [error.message] }, 400);
      if (!(error instanceof FilterQueryTimeoutError)) throw error;
      reportFilterPreviewTimeout(group.orgId);
      return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
    }

    return c.json({
      data: {
        totalCount: preview.totalCount,
        devices: preview.devices.map((d) => ({
          id: d.id,
          hostname: d.hostname,
          displayName: d.displayName,
          osType: d.osType,
          status: d.status,
          lastSeenAt: d.lastSeenAt?.toISOString() ?? null
        })),
        evaluatedAt: preview.evaluatedAt.toISOString()
      }
    });
  }
);

// POST /:id/devices/:deviceId/pin - Pin a device to the group (prevents dynamic removal)
groupRoutes.post(
  '/:id/devices/:deviceId/pin',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', deviceIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id, deviceId } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null) return c.json(PARTNER_GROUP_READ_ONLY_BODY, 400);

    if (!groupSiteAllowed(group, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type !== 'dynamic') {
      return c.json({ error: 'Pinning is only supported for dynamic groups' }, 400);
    }

    // Verify device exists and belongs to the same org
    const [device] = await db
      .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

    if (!device || device.orgId !== group.orgId) {
      return c.json({ error: 'Device not found or belongs to a different organization' }, 404);
    }

    if (group.siteId !== null && device.siteId !== group.siteId) {
      return c.json({ error: 'Device does not belong to the group site' }, 403);
    }

    const userPerms = c.get('permissions') as UserPermissions | undefined;
    if (userPerms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(userPerms, device.siteId))) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    await pinDeviceToGroup(id, deviceId, true, group.orgId, group);

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.device.pin',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: {
        deviceId
      }
    });

    return c.json({
      data: {
        groupId: id,
        deviceId,
        isPinned: true,
        pinnedAt: new Date().toISOString()
      }
    }, 201);
  }
);

// DELETE /:id/devices/:deviceId/pin - Unpin a device from the group
groupRoutes.delete(
  '/:id/devices/:deviceId/pin',
  requireScope('organization', 'partner', 'system'),
  zValidator('param', deviceIdParamSchema),
  requireReadableGroup,
  requireGroupWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const { id, deviceId } = c.req.valid('param');

    const group = c.get('resolvedGroup');
    if (group.orgId === null) return c.json(PARTNER_GROUP_READ_ONLY_BODY, 400);

    if (!groupSiteAllowed(group, c.get('permissions') as UserPermissions | undefined)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (group.type !== 'dynamic') {
      return c.json({ error: 'Unpinning is only supported for dynamic groups' }, 400);
    }

    if (!(await canAccessDeviceSite(c, deviceId, group.siteId))) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Check if device is a member of this group
    const [membership] = await db
      .select({ deviceId: deviceGroupMemberships.deviceId, isPinned: deviceGroupMemberships.isPinned })
      .from(deviceGroupMemberships)
      .where(
        and(
          eq(deviceGroupMemberships.groupId, id),
          eq(deviceGroupMemberships.deviceId, deviceId)
        )
      )
      .limit(1);

    if (!membership) {
      return c.json({ error: 'Device is not a member of this group' }, 404);
    }

    if (!membership.isPinned) {
      return c.json({ error: 'Device is not pinned to this group' }, 400);
    }

    await pinDeviceToGroup(id, deviceId, false, group.orgId, group);

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'device_group.device.unpin',
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      details: {
        deviceId
      }
    });

    return c.json({
      data: {
        groupId: id,
        deviceId,
        isPinned: false,
        unpinnedAt: new Date().toISOString()
      }
    });
  }
);

// GET /:id/membership-log - Get audit log of membership changes
const membershipLogQuerySchema = z.object({
  deviceId: z.string().guid().optional(),
  action: z.enum(['added', 'removed']).optional(),
  limit: z.coerce.number().min(1).max(500).default(50),
  offset: z.coerce.number().min(0).default(0)
});

groupRoutes.get(
  '/:id/membership-log',
  requireScope('organization', 'partner', 'system'),
  requireGroupRead,
  zValidator('param', groupIdParamSchema),
  zValidator('query', membershipLogQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');

    const group = await getGroupWithAccess(id, auth);
    if (!group) {
      return c.json({ error: 'Group not found' }, 404);
    }

    if (!groupSiteAllowed(group, perms)) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    if (query.deviceId && perms?.allowedSiteIds && !(await canAccessDeviceSite(c, query.deviceId))) {
      return c.json({ error: 'Device not found or access denied' }, 403);
    }

    if (perms?.allowedSiteIds && perms.allowedSiteIds.length === 0) {
      return c.json({
        data: [],
        total: 0,
        limit: query.limit,
        offset: query.offset
      });
    }

    // Build conditions
    const conditions: SQL[] = [eq(groupMembershipLog.groupId, id)];
    if (group.orgId === null && auth.scope === 'partner')
      conditions.push(inArray(groupMembershipLog.orgId, auth.accessibleOrgIds ?? []));
    if (query.deviceId) {
      conditions.push(eq(groupMembershipLog.deviceId, query.deviceId));
    }
    if (query.action) {
      conditions.push(eq(groupMembershipLog.action, query.action));
    }

    // Get total count
    const [countResult] = perms?.allowedSiteIds
      ? await db
          .select({ count: sql<number>`count(*)` })
          .from(groupMembershipLog)
          .innerJoin(devices, eq(groupMembershipLog.deviceId, devices.id))
          .where(and(...conditions, inArray(devices.siteId, perms.allowedSiteIds)))
      : await db
          .select({ count: sql<number>`count(*)` })
          .from(groupMembershipLog)
          .where(and(...conditions));

    const total = Number(countResult?.count ?? 0);

    // Get log entries with device info
    const logEntries = perms?.allowedSiteIds
      ? await db
          .select({
            id: groupMembershipLog.id,
            groupId: groupMembershipLog.groupId,
            deviceId: groupMembershipLog.deviceId,
            action: groupMembershipLog.action,
            reason: groupMembershipLog.reason,
            createdAt: groupMembershipLog.createdAt,
            siteId: devices.siteId,
            hostname: devices.hostname,
            displayName: devices.displayName
          })
          .from(groupMembershipLog)
          .innerJoin(devices, eq(groupMembershipLog.deviceId, devices.id))
          .where(and(...conditions, inArray(devices.siteId, perms.allowedSiteIds)))
          .orderBy(desc(groupMembershipLog.createdAt), desc(groupMembershipLog.id))
          .limit(query.limit)
          .offset(query.offset)
      : await db
          .select({
            id: groupMembershipLog.id,
            groupId: groupMembershipLog.groupId,
            deviceId: groupMembershipLog.deviceId,
            action: groupMembershipLog.action,
            reason: groupMembershipLog.reason,
            createdAt: groupMembershipLog.createdAt,
            hostname: devices.hostname,
            displayName: devices.displayName
          })
          .from(groupMembershipLog)
          .leftJoin(devices, eq(groupMembershipLog.deviceId, devices.id))
          .where(and(...conditions))
          .orderBy(desc(groupMembershipLog.createdAt), desc(groupMembershipLog.id))
          .limit(query.limit)
          .offset(query.offset);

    const scopedLogEntries = perms?.allowedSiteIds
      ? logEntries.filter((entry) => {
          const siteId = (entry as { siteId?: string }).siteId;
          return typeof siteId === 'string' && canAccessSite(perms, siteId);
        })
      : logEntries;

    const data = scopedLogEntries.map((entry) => ({
      id: entry.id,
      groupId: entry.groupId,
      deviceId: entry.deviceId,
      hostname: entry.hostname,
      displayName: entry.displayName,
      action: entry.action,
      reason: entry.reason,
      createdAt: entry.createdAt.toISOString()
    }));

    return c.json({
      data,
      total,
      limit: query.limit,
      offset: query.offset
    });
  }
);
