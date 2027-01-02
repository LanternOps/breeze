/**
 * `/filters`: the ad-hoc device filter preview (`POST /preview`, permanent)
 * and the saved filter CRUD routes, which are deprecated (#13184, contract C8).
 *
 * The conversion job (`jobs/savedFilterConversion.ts`) turns each saved filter
 * into a dynamic org device group with the same id and sets `converted_at`.
 * These routes stay as a compatibility shim: a converted row is served from
 * its group (current name, rule, org), under the visibility the group routes
 * apply, and is omitted (or 404) when the group is gone or not visible; a
 * write to a converted row answers 410 with `SAVED_FILTER_CONVERTED` and the
 * group id when the caller can see that group, and 404 (as GET) otherwise.
 * Row writes match only unconverted rows (`converted_at IS NULL`), so an edit
 * never lands on a row converted under the old rule. POST and PATCH refuse a
 * rule the engine cannot run. Every CRUD route carries `Deprecation: true`
 * and `Sunset: SAVED_FILTER_SHIM_SUNSET`.
 */
import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db } from '../db';
import { deviceGroups, savedFilters } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import type { UserPermissions } from '../services/permissions';
import { groupSiteAllowed } from './groups';
import { ALL_ORGS_PREVIEW_TIMEOUT_MS, evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview, evaluateFilterWithPreviewInOrgs, FilterQueryTimeoutError, FilterValueError, FilterConditionGroup } from '../services/filterEngine';
import { checkRequestRule } from '../services/requestRule';
import { FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS, reportFilterPreviewTimeout } from '../services/filterPreviewTimeout';
import { createRunRuleJudge, runReachRule, seesWholeTarget, targetCountFields, targetOwnerProblem, targetOwnerSchema } from '../services/targetCount';
import { writeRouteAudit } from '../services/auditEvents';
import { MAX_STORED_RULE_DEPTH, storedRuleForResponse, storedRuleTooDeep } from '../services/deviceGroupFilterShape';
import { PERMISSIONS } from '../services/permissions';
import {
  filterConditionGroupSchema,
  createSavedFilterSchema,
  updateSavedFilterSchema,
  savedFilterQuerySchema
} from '@breeze/shared/validators';

export const filterRoutes = new Hono();
const requireFilterRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireFilterWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);

type SavedFilterResponse = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  conditions: unknown;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  /** True when the row is served from the device group it was converted into. */
  converted: boolean;
};

const filterIdParamSchema = z.object({
  id: z.string().guid()
});

const createFilterSchema = createSavedFilterSchema.extend({
  orgId: z.string().guid().optional()
});

const previewQuerySchema = z.object({
  limit: z.coerce.number().int().positive().max(100).optional()
});

filterRoutes.use('*', authMiddleware);

/**
 * When the saved filter CRUD routes go (RFC 8594 HTTP-date): the release that
 * drops `saved_filters` (#13184 W6b). Set in W6a (#13194) and provisional: the
 * owner has not ruled the date, so it lives here alone.
 */
export const SAVED_FILTER_SHIM_SUNSET = 'Sun, 31 Jan 2027 23:59:59 GMT';

/** The saved filter CRUD routes are deprecated and carry their `Sunset` date. */
const deprecated: MiddlewareHandler = async (c, next) => {
  await next();
  c.res.headers.set('Deprecation', 'true');
  c.res.headers.set('Sunset', SAVED_FILTER_SHIM_SUNSET);
};

function convertedResponse(c: { json(body: unknown, status: 410): Response }, id: string): Response {
  return c.json({
    error: 'This saved filter is now a device group. Edit or delete it under /groups.',
    code: ERROR_CODES.SAVED_FILTER_CONVERTED,
    groupId: id
  }, 410);
}

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  return true;
}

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

async function getFilterWithAccess(
  filterId: string,
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>
) {
  const [filter] = await db
    .select()
    .from(savedFilters)
    .where(eq(savedFilters.id, filterId))
    .limit(1);

  if (!filter) {
    return null;
  }

  const hasAccess = await ensureOrgAccess(filter.orgId, auth);
  if (!hasAccess) {
    return null;
  }

  return filter;
}

function mapFilterRow(filter: typeof savedFilters.$inferSelect): SavedFilterResponse {
  return {
    id: filter.id,
    orgId: filter.orgId,
    name: filter.name,
    description: filter.description ?? null,
    // A stored rule too deep to serialize is returned as null (#13435).
    conditions: storedRuleForResponse(filter.conditions),
    createdBy: filter.createdBy ?? null,
    createdAt: filter.createdAt.toISOString(),
    updatedAt: filter.updatedAt.toISOString(),
    converted: false
  };
}

const isConverted = (filter: { convertedAt?: Date | null }) => filter.convertedAt != null;

type ConvertedGroup = {
  id: string;
  orgId: string;
  siteId: string | null;
  name: string;
  description: string | null;
  filterConditions: unknown;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type OrgAccessAuth = Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>;

/**
 * The device groups of converted saved filters that the caller may see, by
 * id: read through the caller's own request context (RLS applies), org groups
 * only, in an organization the caller can access, and passing the group
 * routes' site gate (a site-restricted caller never sees an org-wide group).
 */
async function readVisibleConvertedGroups(
  ids: string[],
  auth: OrgAccessAuth,
  perms: UserPermissions | undefined
): Promise<Map<string, ConvertedGroup>> {
  const visible = new Map<string, ConvertedGroup>();
  if (ids.length === 0) return visible;
  const rows = await db
    .select({
      id: deviceGroups.id,
      orgId: deviceGroups.orgId,
      siteId: deviceGroups.siteId,
      name: deviceGroups.name,
      description: deviceGroups.description,
      filterConditions: deviceGroups.filterConditions,
      createdBy: deviceGroups.createdBy,
      createdAt: deviceGroups.createdAt,
      updatedAt: deviceGroups.updatedAt
    })
    .from(deviceGroups)
    .where(and(inArray(deviceGroups.id, ids), isNotNull(deviceGroups.orgId)));
  for (const row of rows) {
    const orgId = row.orgId;
    if (typeof orgId !== 'string') continue;
    if (!(await ensureOrgAccess(orgId, auth))) continue;
    if (!groupSiteAllowed(row, perms)) continue;
    visible.set(row.id, { ...row, orgId });
  }
  return visible;
}

/** A converted row as its visible group, or null (gone or not visible). */
async function readConvertedView(
  id: string,
  auth: OrgAccessAuth,
  perms: UserPermissions | undefined
): Promise<ConvertedGroup | null> {
  return (await readVisibleConvertedGroups([id], auth, perms)).get(id) ?? null;
}

function mapConvertedGroup(group: ConvertedGroup): SavedFilterResponse {
  return {
    id: group.id,
    orgId: group.orgId,
    name: group.name,
    description: group.description ?? null,
    conditions: group.filterConditions,
    createdBy: group.createdBy ?? null,
    createdAt: group.createdAt.toISOString(),
    updatedAt: group.updatedAt.toISOString(),
    converted: true
  };
}

/**
 * A write to a converted row: 410 with the group id when the caller can see
 * the group, 404 (as GET answers) when the group is gone or hidden.
 */
async function convertedWriteResponse(
  c: { json(body: unknown, status: 404 | 410): Response },
  id: string,
  auth: OrgAccessAuth,
  perms: UserPermissions | undefined
): Promise<Response> {
  if (!(await readConvertedView(id, auth, perms))) return c.json({ error: 'Saved filter not found' }, 404);
  return convertedResponse(c, id);
}

/** After a write matched no unconverted row: as a converted row when it converted meanwhile, 404 when it is gone. */
async function writeMissResponse(
  c: { json(body: unknown, status: 404 | 410 | 500): Response },
  id: string,
  failure: string,
  auth: OrgAccessAuth,
  perms: UserPermissions | undefined
): Promise<Response> {
  const [row] = await db
    .select({ id: savedFilters.id, convertedAt: savedFilters.convertedAt })
    .from(savedFilters)
    .where(eq(savedFilters.id, id))
    .limit(1);
  if (!row) return c.json({ error: 'Saved filter not found' }, 404);
  if (isConverted(row)) return convertedWriteResponse(c, id, auth, perms);
  return c.json({ error: failure }, 500);
}

// POST /preview - Ad-hoc filter preview (no saved filter required)
filterRoutes.post(
  '/preview',
  requireScope('organization', 'partner', 'system'),
  requireFilterRead,
  zValidator('json', z.object({
    conditions: filterConditionGroupSchema,
    limit: z.number().int().positive().max(100).optional(),
    // idsOnly mode returns ALL matching device ids (uncapped, ids only — no
    // per-device objects). Used by the device list/grid so an advanced filter
    // matching >100 devices doesn't silently hide rows (the preview cap is a
    // UI nicety for the filter builder footer, not a result-set bound).
    idsOnly: z.boolean().optional(),
    // Leave out removed (decommissioned) devices. The dynamic-group builder
    // sets it so its preview matches what membership evaluation will
    // materialize (#9933); the device list, whose "show removed" view needs
    // them, leaves it unset.
    excludeDecommissioned: z.boolean().optional(),
    // Whose target this is: adds `organizationCount` and `partial` to the answer.
    owner: targetOwnerSchema.optional(),
    // The rule is a target that is run: removed and quarantined devices are left
    // out, and an organization in which the run would refuse the rule counts none.
    forRun: z.boolean().optional()
  })),
  async (c) => {
    const auth = c.get('auth');
    const { conditions: sent, limit, idsOnly, owner, forRun, ...body } = c.req.valid('json');
    const excludeDecommissioned = forRun ? true : body.excludeDecommissioned;
    // The same two callers, the group builder and a target, count what a group or a
    // run would take: neither looks at a user's own programs (#15396).
    const machineSoftwareOnly = excludeDecommissioned === true;

    // Checked in full as sent, up front, so an unknown field, an over-long
    // `matches` pattern (issue #1044, item 3) or a value its column cannot
    // read (#14387) returns a clean 400; the form returned is what runs.
    const checked = checkRequestRule(sent as unknown as FilterConditionGroup);
    if (!checked.ok) {
      return c.json({ error: 'Invalid filter', details: checked.errors }, 400);
    }
    const conditions = checked.filter;

    // Honor a pinned ?orgId= (the web client injects the current org-scope
    // selection via fetchWithAuth). Without it the preview spans every
    // accessible org, which over-counts when a partner user is scoped to a
    // single org — the count then disagrees with the org-scoped device list.
    const pinnedOrgId = c.req.query('orgId');
    const ownerProblem = targetOwnerProblem(owner, pinnedOrgId, auth);
    if (ownerProblem) return c.json({ error: ownerProblem }, 400);
    let orgIds: string[] | null;
    if (pinnedOrgId) {
      if (!(await ensureOrgAccess(pinnedOrgId, auth))) {
        return c.json({ error: 'Forbidden' }, 403);
      }
      orgIds = [pinnedOrgId];
    } else {
      orgIds = await getOrgIdsForAuth(auth);
    }
    if (!orgIds || orgIds.length === 0) {
      const none = targetCountFields(owner, 0, auth, auth.allowedSiteIds);
      if (idsOnly) {
        return c.json({ data: { totalCount: 0, deviceIds: [], evaluatedAt: new Date().toISOString(), ...none } });
      }
      return c.json({ data: { totalCount: 0, devices: [], evaluatedAt: new Date().toISOString(), ...none } });
    }

    const judge = forRun ? createRunRuleJudge(conditions) : null;
    const counted = forRun ? runReachRule(conditions) : conditions;
    let refusedOrgs = 0;
    let organizationCount = 0;
    const answerFields = () => {
      // Only when no organization runs it: otherwise the number says it all.
      // A group is judged for the whole target, so it is given as the reason
      // only to a caller who sees all of it; a field is in the rule itself.
      const refused = judge && refusedOrgs === orgIds.length
        && (judge.fields.length > 0 || seesWholeTarget(owner, auth, auth.allowedSiteIds));
      return {
        ...targetCountFields(owner, organizationCount, auth, auth.allowedSiteIds),
        ...(refused ? { runRefused: { fields: judge.fields } } : {})
      };
    };

    // A run is judged org by org, so only a plain preview asks all orgs at once.
    const askAtOnce = !judge && orgIds.length > 1;

    // idsOnly: skip the preview/enrichment path entirely and return the full
    // matching id set. evaluateFilter applies no row limit, so the per-org
    // previewLimit cap never truncates this path.
    if (idsOnly) {
      let deviceIds: string[] = [];
      let evaluatingOrgId: string | null = null;
      try {
        const all = !askAtOnce ? null : await evaluateFilterInOrgs(
          counted,
          { orgIds, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned, timeoutMs: ALL_ORGS_PREVIEW_TIMEOUT_MS }
        ).catch((error: unknown) => {
          // Each org may still fit its own limit, so ask them in turn.
          if (!(error instanceof FilterQueryTimeoutError)) throw error;
          console.warn(`[filterPreview] id list over ${orgIds.length} orgs timed out; asking each org`);
          return null;
        });
        if (all) {
          organizationCount = all.organizationCount;
          deviceIds = all.deviceIds;
        }
        for (const orgId of all ? [] : orgIds) {
          evaluatingOrgId = orgId;
          if (await judge?.refusedIn(orgId)) {
            refusedOrgs += 1;
            continue;
          }
          const result = await evaluateFilter(
            counted,
            { orgId, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned, machineSoftwareOnly }
          );
          deviceIds.push(...result.deviceIds);
          if (result.deviceIds.length > 0) organizationCount += 1;
        }
      } catch (error) {
        // The engine refuses the value before any statement runs (#14387).
        if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter', details: [error.message] }, 400);
        if (!(error instanceof FilterQueryTimeoutError)) throw error;
        reportFilterPreviewTimeout(evaluatingOrgId);
        return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
      }

      writeRouteAudit(c, {
        orgId: auth.orgId ?? (orgIds.length === 1 ? orgIds[0] : null),
        action: 'filter.preview',
        resourceType: 'saved_filter',
        details: {
          orgCount: orgIds.length,
          totalCount: deviceIds.length,
          idsOnly: true
        }
      });

      return c.json({
        data: {
          totalCount: deviceIds.length,
          deviceIds,
          evaluatedAt: new Date().toISOString(),
          ...answerFields()
        }
      });
    }

    // Evaluate filter across all orgs the user has access to
    const allDevices: Array<{ id: string; hostname: string; displayName: string | null; osType: string; status: string; lastSeenAt: Date | null }> = [];
    let totalCount = 0;

    let evaluatingOrgId: string | null = null;
    try {
      const all = !askAtOnce ? null : await evaluateFilterWithPreviewInOrgs(
        counted,
        { orgIds, previewLimit: limit, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned }
      );
      if (all) {
        ({ totalCount, organizationCount } = all);
        allDevices.push(...all.devices);
      }
      for (const orgId of all ? [] : orgIds) {
        evaluatingOrgId = orgId;
        if (await judge?.refusedIn(orgId)) {
          refusedOrgs += 1;
          continue;
        }
        const preview = await evaluateFilterWithPreview(
          counted,
          { orgId, previewLimit: limit, allowedSiteIds: auth.allowedSiteIds, excludeDecommissioned, machineSoftwareOnly }
        );
        totalCount += preview.totalCount;
        if (preview.totalCount > 0) organizationCount += 1;
        allDevices.push(...preview.devices);
      }
    } catch (error) {
      // The engine refuses the value before any statement runs (#14387).
      if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter', details: [error.message] }, 400);
      if (!(error instanceof FilterQueryTimeoutError)) throw error;
      reportFilterPreviewTimeout(evaluatingOrgId);
      return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
    }

    // Trim to limit after aggregating
    const trimmedDevices = allDevices.slice(0, limit ?? 10);

    writeRouteAudit(c, {
      orgId: auth.orgId ?? (orgIds.length === 1 ? orgIds[0] : null),
      action: 'filter.preview',
      resourceType: 'saved_filter',
      details: {
        orgCount: orgIds.length,
        totalCount,
        previewCount: trimmedDevices.length
      }
    });

    return c.json({
      data: {
        totalCount,
        devices: trimmedDevices.map((device) => ({
          id: device.id,
          hostname: device.hostname,
          displayName: device.displayName,
          osType: device.osType,
          status: device.status,
          lastSeenAt: device.lastSeenAt ? device.lastSeenAt.toISOString() : null
        })),
        evaluatedAt: new Date().toISOString(),
        ...answerFields()
      }
    });
  }
);

// GET / - List saved filters
filterRoutes.get(
  '/',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterRead,
  zValidator('query', savedFilterQuerySchema.pick({ search: true })),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (auth.scope !== 'system' && (!orgIds || orgIds.length === 0)) {
      return c.json({ data: [], total: 0 });
    }

    const conditions = [] as ReturnType<typeof eq>[];
    if (orgIds) {
      conditions.push(inArray(savedFilters.orgId, orgIds));
    }

    const whereCondition = conditions.length ? and(...conditions) : undefined;

    const filters = await db
      .select()
      .from(savedFilters)
      .where(whereCondition)
      .orderBy(desc(savedFilters.createdAt));

    // A converted row is served from its group (same id), or left out when
    // the group is gone or not visible to the caller.
    const groups = await readVisibleConvertedGroups(
      filters.filter(isConverted).map((filter) => filter.id),
      auth,
      c.get('permissions') as UserPermissions | undefined
    );
    let results: SavedFilterResponse[] = [];
    for (const filter of filters) {
      if (!isConverted(filter)) {
        results.push(mapFilterRow(filter));
        continue;
      }
      const group = groups.get(filter.id);
      if (group) results.push(mapConvertedGroup(group));
    }

    if (query.search) {
      const term = query.search.toLowerCase();
      results = results.filter((filter) => {
        const inName = filter.name.toLowerCase().includes(term);
        const inDescription = filter.description?.toLowerCase().includes(term) ?? false;
        return inName || inDescription;
      });
    }

    // Newest first over the merged list: a converted row sorts by its group's createdAt.
    const data = results.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));

    return c.json({ data, total: data.length });
  }
);

// POST / - Create saved filter
filterRoutes.post(
  '/',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterWrite,
  requireMfa(),
  zValidator('json', createFilterSchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');

    let orgId = payload.orgId;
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

    // The conversion job makes this row a device group; refuse a rule the
    // engine cannot run before anything is written. Checked as sent; the form
    // returned is the one stored (#14387).
    const checked = checkRequestRule(payload.conditions as unknown as FilterConditionGroup);
    if (!checked.ok) {
      return c.json({ error: 'Invalid filter conditions', details: checked.errors }, 400);
    }

    const [filter] = await db
      .insert(savedFilters)
      .values({
        orgId: orgId!,
        name: payload.name,
        description: payload.description ?? null,
        conditions: checked.filter,
        createdBy: auth.user.id
      })
      .returning();

    if (!filter) {
      return c.json({ error: 'Failed to create saved filter' }, 500);
    }

    writeRouteAudit(c, {
      orgId: filter.orgId,
      action: 'filter.create',
      resourceType: 'saved_filter',
      resourceId: filter.id,
      resourceName: filter.name
    });

    return c.json({ data: mapFilterRow(filter) }, 201);
  }
);

// GET /:id - Get single saved filter
filterRoutes.get(
  '/:id',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterRead,
  zValidator('param', filterIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const filter = await getFilterWithAccess(id, auth);
    if (!filter) {
      return c.json({ error: 'Saved filter not found' }, 404);
    }

    if (isConverted(filter)) {
      const group = await readConvertedView(id, auth, c.get('permissions') as UserPermissions | undefined);
      if (!group) {
        return c.json({ error: 'Saved filter not found' }, 404);
      }
      return c.json({ data: mapConvertedGroup(group) });
    }

    return c.json({ data: mapFilterRow(filter) });
  }
);

// PATCH /:id - Update saved filter
filterRoutes.patch(
  '/:id',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterWrite,
  requireMfa(),
  zValidator('param', filterIdParamSchema),
  zValidator('json', updateSavedFilterSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const payload = c.req.valid('json');

    const filter = await getFilterWithAccess(id, auth);
    if (!filter) {
      return c.json({ error: 'Saved filter not found' }, 404);
    }
    if (isConverted(filter)) {
      return convertedWriteResponse(c, id, auth, perms);
    }

    // Same check as POST: the conversion job makes this row a device group.
    // The stored rule sent back unchanged (a rename) is read as it was
    // accepted; any other rule, or one replacing a stored rule too deep to
    // compare, is checked in full as sent, and the form returned is stored.
    let conditions: FilterConditionGroup | undefined;
    if (payload.conditions !== undefined) {
      const checked = checkRequestRule(payload.conditions as unknown as FilterConditionGroup, { stored: filter.conditions });
      if (!checked.ok) {
        return c.json({ error: 'Invalid filter conditions', details: checked.errors }, 400);
      }
      conditions = checked.filter;
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (payload.name !== undefined) updates.name = payload.name;
    if (payload.description !== undefined) updates.description = payload.description;
    if (conditions !== undefined) updates.conditions = conditions;

    const [updated] = await db
      .update(savedFilters)
      .set(updates)
      // Only while still unconverted: a row converted since the read above
      // keeps the rule its group was made from.
      .where(and(eq(savedFilters.id, id), isNull(savedFilters.convertedAt)))
      .returning();

    if (!updated) {
      return writeMissResponse(c, id, 'Failed to update saved filter', auth, perms);
    }

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'filter.update',
      resourceType: 'saved_filter',
      resourceId: updated.id,
      resourceName: updated.name,
      details: { changedFields: Object.keys(payload) }
    });

    return c.json({ data: mapFilterRow(updated) });
  }
);

// DELETE /:id - Delete saved filter
filterRoutes.delete(
  '/:id',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterWrite,
  requireMfa(),
  zValidator('param', filterIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');

    const filter = await getFilterWithAccess(id, auth);
    if (!filter) {
      return c.json({ error: 'Saved filter not found' }, 404);
    }
    if (isConverted(filter)) {
      return convertedWriteResponse(c, id, auth, perms);
    }

    const deleted = await db
      .delete(savedFilters)
      .where(and(eq(savedFilters.id, id), isNull(savedFilters.convertedAt)))
      .returning({ id: savedFilters.id });
    if (deleted.length === 0) {
      return writeMissResponse(c, id, 'Failed to delete saved filter', auth, perms);
    }

    writeRouteAudit(c, {
      orgId: filter.orgId,
      action: 'filter.delete',
      resourceType: 'saved_filter',
      resourceId: filter.id,
      resourceName: filter.name
    });

    return c.json({ data: mapFilterRow(filter) });
  }
);

// POST /:id/preview - Preview matching devices for saved filter
filterRoutes.post(
  '/:id/preview',
  deprecated,
  requireScope('organization', 'partner', 'system'),
  requireFilterRead,
  zValidator('param', filterIdParamSchema),
  zValidator('query', previewQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');

    const saved = await getFilterWithAccess(id, auth);
    if (!saved) {
      return c.json({ error: 'Saved filter not found' }, 404);
    }

    // A converted row previews its group's current rule, in the group's org.
    let filter: { id: string; orgId: string; name: string; conditions: unknown } = saved;
    if (isConverted(saved)) {
      const group = await readConvertedView(id, auth, c.get('permissions') as UserPermissions | undefined);
      if (!group) {
        return c.json({ error: 'Saved filter not found' }, 404);
      }
      filter = { id: group.id, orgId: group.orgId, name: group.name, conditions: group.filterConditions };
    }

    // A stored rule too deep to walk is refused before the engine walks it (#13435).
    if (storedRuleTooDeep(filter.conditions)) {
      return c.json({ error: 'Invalid filter conditions', details: [`The rule is nested more than ${MAX_STORED_RULE_DEPTH} levels deep`] }, 400);
    }

    let preview;
    try {
      preview = await evaluateFilterWithPreview(
        filter.conditions as FilterConditionGroup,
        { orgId: filter.orgId, previewLimit: query.limit, allowedSiteIds: auth.allowedSiteIds }
      );
    } catch (error) {
      // A stored rule holding a value the engine refuses (#14387).
      if (error instanceof FilterValueError) return c.json({ error: 'Invalid filter conditions', details: [error.message] }, 400);
      if (!(error instanceof FilterQueryTimeoutError)) throw error;
      reportFilterPreviewTimeout(filter.orgId);
      return c.json(FILTER_PREVIEW_TIMEOUT_BODY, FILTER_PREVIEW_TIMEOUT_STATUS);
    }

    writeRouteAudit(c, {
      orgId: filter.orgId,
      action: 'filter.saved.preview',
      resourceType: 'saved_filter',
      resourceId: filter.id,
      resourceName: filter.name,
      details: {
        totalCount: preview.totalCount,
        previewCount: preview.devices.length
      }
    });

    return c.json({
      data: {
        totalCount: preview.totalCount,
        devices: preview.devices.map((device) => ({
          id: device.id,
          hostname: device.hostname,
          displayName: device.displayName,
          osType: device.osType,
          status: device.status,
          lastSeenAt: device.lastSeenAt ? device.lastSeenAt.toISOString() : null
        })),
        evaluatedAt: preview.evaluatedAt.toISOString()
      }
    });
  }
);
