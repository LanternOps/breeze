import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, sql, desc, asc, inArray, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { neverAutoPrepare } from '../db/autoPrepare';
import {
  patchPolicies,
  patchJobs,
  patches,
  devicePatches,
  devices,
} from '../db/schema';
import {
  resolveRingDeviceCountsWithWarnings,
  resolveRingDeviceIdsWithWarnings,
  resolveRingDevicesByPolicy,
} from './updateRingsHelpers';
import { getRingIdsUsedByPolicies, getRingLinkedPolicies, linkedPolicyPayload } from './updateRingLinkedPolicies';
import { getPagination, inferPatchOs } from './patches/helpers';
import {
  catalogLatestOsSql,
  catalogSelectionAnswer,
  catalogViewReadsDecisions,
  catalogViewTerms,
  inOrderOf,
  pageOfCatalogView,
  ringViewSource,
  visibleCatalogColumns,
  type CatalogView,
  type VisibleCatalogRow,
} from './patches/list';
import { catalogViewQueryShape, SELECTION_HAS_NO_PAGES, selectionHasNoPages } from './patches/schemas';
import {
  catalogEffectiveDescriptionSql,
  catalogEffectiveIdentitySql,
  catalogEffectiveRequiresRebootSql,
  catalogRowVisibleSql,
} from '../services/patchReportedAttributes';
import { loadOutstandingDeviceCounts, resolveOutstandingDeviceScope } from '../services/patchOutstandingDevices';
import { SHARED_PATCH_CATEGORY_SQL, SHARED_PATCH_SEVERITY_SQL } from '../services/patchSeverityOverlay';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import {
  cancelQueuedRingPatchWork,
  type RingQueuedWorkCancellation,
  type RingQueuedWorkCancelReason,
} from '../services/updateRingQueuedWork';
import {
  manualDecisionScope,
  resolveLatestManualDecisions,
  selectRingScopedApprovalRows,
} from '../services/patchManualDecisions';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { ringEditMovesDevices, schedulePatchComplianceMarks } from '../services/patchCompliance/marks';
import { loadRingApprovedPatchIds } from '../services/ringApprovedPatches';
import { loadRingHeldIndefinitely, type RingHeldDraft, type RingHeldIndefinitely } from '../services/ringHeldIndefinitely';
import { techFacingDeviceConditions } from '../services/deviceStats';
import { summarizeRingCompliance } from '../services/patchCompliance/ringCompliance';
import { loadDeviceRingFacts } from '../services/patchCompliance/standings';
import {
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  canManagePartnerWidePolicies,
} from '../services/partnerWideAccess';
import {
  ringAutoApproveSchema,
  ringAppRulesSchema,
  ringFeatureUpdatesSchema,
  DEFAULT_RING_FEATURE_UPDATES,
  mergeRingAutoApproveWrite,
} from '@breeze/shared/validators';

// Typed default for a ring's autoApprove JSONB (#1317). A freshly created or
// auto-provisioned ring auto-approves nothing until an operator opts in.
const DEFAULT_RING_AUTO_APPROVE = {
  enabled: false, severities: [], deferralDays: 0, thirdPartyApps: false, thirdPartyDeferralDays: null,
  autoApproveUnrated: false,
} as const;

export const updateRingRoutes = new Hono();
const requireUpdateRingRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireUpdateRingWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);

updateRingRoutes.use('*', authMiddleware);

// ============================================
// Helpers
// ============================================

// Pagination is shared with the /patches list endpoints (patches/helpers.ts):
// default 50, capped at MAX_PAGE_LIMIT (200). Previously a local copy here
// capped at 100 and the web's ring path sent no `limit`, so selecting a ring
// silently collapsed the visible patch list from the all-rings 200 down to 50.

/**
 * Update rings are partner-owned by construction — a ring drives patch
 * deferral/approval for every org under the partner. Writing one is therefore
 * partner-wide administration and needs the capability, not merely partner
 * scope (epic #2135; security review 2026-08-16 §1.1 #3). Returns a 403 body
 * for the caller to return, or null when the write may proceed.
 */
function cancelledWorkPayload(cancelled: RingQueuedWorkCancellation) {
  return {
    cancelledPatchJobCount: cancelled.cancelledJobIds.length,
    cancelledDeviceInstallCount: cancelled.cancelledInstallCount,
  };
}

function cancelledWorkAuditDetails(cancelled: RingQueuedWorkCancellation, reason: RingQueuedWorkCancelReason) {
  return {
    ...cancelledWorkPayload(cancelled),
    cancelledPatchJobIds: cancelled.cancelledJobIds,
    cancelReason: reason,
  };
}

function partnerWideRingWriteDenial(
  c: any,
  auth: { scope: 'system' | 'partner' | 'organization'; partnerOrgAccess?: 'all' | 'selected' | 'none' | null },
): { response: Response } | null {
  if (canManagePartnerWidePolicies(auth)) return null;
  return { response: c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403) };
}

function resolvePartnerId(
  auth: { scope: 'system' | 'partner' | 'organization'; partnerId: string | null },
  requestedPartnerId?: string
): { partnerId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'organization') {
    return { error: 'Update rings are managed at partner scope', status: 403 };
  }
  if (requestedPartnerId) {
    if (auth.scope === 'partner' && auth.partnerId !== requestedPartnerId) {
      return { error: 'Access denied to this partner', status: 403 };
    }
    return { partnerId: requestedPartnerId };
  }
  if (auth.partnerId) return { partnerId: auth.partnerId };
  return { error: 'partnerId is required', status: 400 };
}

function resolveListPartnerIds(
  auth: { scope: 'system' | 'partner' | 'organization'; partnerId: string | null },
  requestedPartnerId?: string
): { partnerIds: string[] | null } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'organization') {
    return { error: 'Update rings are managed at partner scope', status: 403 };
  }
  if (requestedPartnerId) {
    if (auth.scope === 'partner' && auth.partnerId !== requestedPartnerId) {
      return { error: 'Access denied to this partner', status: 403 };
    }
    return { partnerIds: [requestedPartnerId] };
  }
  if (auth.partnerId) return { partnerIds: [auth.partnerId] };
  if (auth.scope === 'system') return { partnerIds: null }; // all partners
  return { error: 'partnerId is required', status: 400 };
}

/**
 * The patches a ring holds forever, over the devices THIS caller may count: the
 * ring's devices under the caller's RLS context, narrowed to their accessible
 * organizations and site restriction (#13079). The caller has access-checked
 * the ring.
 */
async function ringHeldIndefinitely(
  c: { get(key: 'auth'): AuthContext; get(key: 'permissions'): unknown },
  ring: { id: string; partnerId: string; deferralDays: number },
  devicesByPolicy: Map<string, string[]> | undefined,
  orgId: string | undefined,
  draft?: RingHeldDraft,
): Promise<RingHeldIndefinitely> {
  const read = () => loadRingHeldIndefinitely({
    ring,
    devicesByPolicy: devicesByPolicy ?? new Map(),
    deviceScope: callerDeviceScopeOf(c, orgId),
    draft,
  });
  return devicesByPolicy?.size ? overWholeRing(read) : read();
}

/**
 * Runs a `read` that goes over all of a ring's devices, bound as one list.
 * The planner takes such a list for a single row and picks nested loops, which
 * go through the whole list again for every device; and compiling a statement
 * of this size (JIT) costs more than it saves. The two settings change how the
 * rows are found and never which. They are local to the request's transaction
 * and put back afterwards; a read that fails ends that transaction.
 */
async function overWholeRing<T>(read: () => Promise<T>): Promise<T> {
  const [prior] = (await db.execute(sql`
    SELECT current_setting('enable_nestloop') AS nestloop, current_setting('jit') AS jit,
      set_config('enable_nestloop', 'off', true) AS a, set_config('jit', 'off', true) AS b
  `)) as unknown as Array<{ nestloop: string; jit: string }>;
  if (!prior) throw new Error('overWholeRing: reading the settings returned no row');
  const result = await read();
  await db.execute(sql`SELECT set_config('enable_nestloop', ${prior.nestloop}, true), set_config('jit', ${prior.jit}, true)`);
  return result;
}

/** The caller's devices, narrowed to the header's organization (checked by the caller of this) and the site restriction. */
function callerDeviceScopeOf(c: { get(key: 'auth'): AuthContext; get(key: 'permissions'): unknown }, orgId: string | undefined) {
  return resolveOutstandingDeviceScope(c.get('auth'), {
    orgId,
    allowedSiteIds: (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds,
  });
}

// ============================================
// Schemas
// ============================================

const listRingsSchema = z.object({
  partnerId: z.string().guid().optional(),
});

export const categoryRuleSchema = z.object({
  category: z.string().max(100).refine((c) => c.trim().toLowerCase() !== 'third_party_app', {
    message: "The 'third_party_app' category rule was replaced by autoApprove.thirdPartyApps on the ring.",
  }),
  autoApprove: z.boolean(),
  autoApproveSeverities: z.array(z.enum(['critical', 'important', 'moderate', 'low'])).optional(),
  autoApproveUnrated: z.boolean().optional(),
  deferralDaysOverride: z.number().int().min(0).max(365).nullable().optional(),
});

const createRingSchema = z.object({
  partnerId: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  ringOrder: z.number().int().min(0).max(100).optional(),
  deferralDays: z.number().int().min(0).max(365).optional(),
  deadlineDays: z.number().int().min(0).max(365).nullable().optional(),
  gracePeriodHours: z.number().int().min(0).max(168).optional(),
  categories: z.array(z.string().max(100)).optional(),
  excludeCategories: z.array(z.string().max(100)).optional(),
  categoryRules: z.array(categoryRuleSchema).optional(),
  // Ring-level auto-approval gate (#1317). Typed shape replaces the old
  // free-form record so the ring owns approval rules with validated severities.
  autoApprove: ringAutoApproveSchema.optional(),
  // Per-app block/pin rules (#8184). Omitted on update leaves the column alone.
  appRules: ringAppRulesSchema.optional(),
  // Windows feature-release policy; omitted on create = block.
  featureUpdates: ringFeatureUpdatesSchema.optional(),
  // Outcome switches (#14133); omitted on create = on (the column default).
  holdFailingVersions: z.boolean().optional(),
  restorePreviousOnMissing: z.boolean().optional(),
  targets: z.record(z.string(), z.unknown()).optional(),
});

const updateRingSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  ringOrder: z.number().int().min(0).max(100).optional(),
  deferralDays: z.number().int().min(0).max(365).optional(),
  deadlineDays: z.number().int().min(0).max(365).nullable().optional(),
  gracePeriodHours: z.number().int().min(0).max(168).optional(),
  categories: z.array(z.string().max(100)).optional(),
  excludeCategories: z.array(z.string().max(100)).optional(),
  categoryRules: z.array(categoryRuleSchema).optional(),
  // Ring-level auto-approval gate (#1317). See createRingSchema.
  autoApprove: ringAutoApproveSchema.optional(),
  // Per-app block/pin rules (#8184). Omitted on update leaves the column alone.
  appRules: ringAppRulesSchema.optional(),
  // Windows feature-release policy; omitted on update leaves the column alone.
  featureUpdates: ringFeatureUpdatesSchema.optional(),
  // Outcome switches (#14133); omitted on update leaves the column alone.
  holdFailingVersions: z.boolean().optional(),
  restorePreviousOnMissing: z.boolean().optional(),
  targets: z.record(z.string(), z.unknown()).optional(),
});

// The unsaved ring settings that decide what the ring holds (#13079).
const heldIndefinitelyPreviewSchema = updateRingSchema.pick({
  deferralDays: true,
  autoApprove: true,
  categoryRules: true,
  appRules: true,
  featureUpdates: true,
});

const ringIdParamSchema = z.object({
  id: z.string().guid(),
});

const CATALOG_VIEW_KEYS: ReadonlySet<string> = new Set(Object.keys(catalogViewQueryShape));

const ringPatchesQueryFields = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
  severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
  // Only the patches this ring holds with no end date (#13079).
  held: z.literal('indefinitely').optional(),
  // The organization chosen in the header, as on GET /patches.
  orgId: z.string().guid().optional(),
  // The catalog view, as on GET /patches.
  ...catalogViewQueryShape,
});
// This route took no search, filter or order before the view: a caller that
// does not ask for it (`view=catalog`) gets its answer whatever else it sends.
const ringPatchesQuerySchema = z.preprocess(
  (sent) => (typeof sent === 'object' && sent !== null && (sent as { view?: unknown }).view !== 'catalog'
    ? Object.fromEntries(Object.entries(sent).filter(([key]) => !CATALOG_VIEW_KEYS.has(key)))
    : sent),
  ringPatchesQueryFields.refine(selectionHasNoPages, SELECTION_HAS_NO_PAGES),
);

/** `?orgId=` of the held-indefinitely counts: they name the patches the list with `held` then shows. */
const heldQuerySchema = z.object({ orgId: z.string().guid().optional() });

// ============================================
// Routes
// ============================================

// GET /update-rings — List rings sorted by ringOrder
updateRingRoutes.get(
  '/',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('query', listRingsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const listResult = resolveListPartnerIds(auth, query.partnerId);
    if ('error' in listResult) return c.json({ error: listResult.error }, listResult.status);
    const { partnerIds } = listResult;

    if (Array.isArray(partnerIds) && partnerIds.length === 0) {
      return c.json({ data: [] });
    }

    const partnerCond = partnerIds === null
      ? undefined
      : partnerIds.length === 1
        ? eq(patchPolicies.partnerId, partnerIds[0]!)
        : inArray(patchPolicies.partnerId, partnerIds);

    const conditions = [eq(patchPolicies.kind, 'ring'), eq(patchPolicies.enabled, true)];
    if (partnerCond) {
      conditions.push(partnerCond);
    }

    const rings = await db
      .select({
        id: patchPolicies.id,
        partnerId: patchPolicies.partnerId,
        name: patchPolicies.name,
        description: patchPolicies.description,
        enabled: patchPolicies.enabled,
        ringOrder: patchPolicies.ringOrder,
        deferralDays: patchPolicies.deferralDays,
        deadlineDays: patchPolicies.deadlineDays,
        gracePeriodHours: patchPolicies.gracePeriodHours,
        categories: patchPolicies.categories,
        excludeCategories: patchPolicies.excludeCategories,
        autoApprove: patchPolicies.autoApprove,
        categoryRules: patchPolicies.categoryRules,
        // Read-only until W02 adds a writer (#8184).
        appRules: patchPolicies.appRules,
        featureUpdates: patchPolicies.featureUpdates,
        holdFailingVersions: patchPolicies.holdFailingVersions,
        restorePreviousOnMissing: patchPolicies.restorePreviousOnMissing,
        targets: patchPolicies.targets,
        createdAt: patchPolicies.createdAt,
        updatedAt: patchPolicies.updatedAt,
      })
      .from(patchPolicies)
      .where(and(...conditions))
      .orderBy(asc(patchPolicies.ringOrder), asc(patchPolicies.createdAt));

    const deviceCountMap = await resolveRingDeviceCountsWithWarnings(rings.map(r => r.id));
    // Only a full-partner administrator sees every policy that could use a ring.
    const usedRingIds = canManagePartnerWidePolicies(auth) ? await getRingIdsUsedByPolicies(rings.map(r => r.id)) : null;

    const ringsWithCounts = rings.map(r => {
      const resolved = deviceCountMap.get(r.id);
      return {
        ...r,
        deviceCount: resolved?.count ?? 0,
        ...(usedRingIds ? { usedByPolicy: usedRingIds.has(r.id) } : {}),
        // Field-provenance tiering — visible alongside the audit entry when a device_group-level
        // assignment was excluded for matching agent-reported fields.
        ...(resolved?.warnings.length ? { warnings: resolved.warnings } : {}),
      };
    });

    return c.json({ data: ringsWithCounts });
  }
);

// POST /update-rings — Create ring
updateRingRoutes.post(
  '/',
  requireScope('partner', 'system'),
  requireUpdateRingWrite,
  requireMfa(),
  zValidator('json', createRingSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');

    const partnerResult = resolvePartnerId(auth, data.partnerId ?? c.req.query('partnerId'));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);
    const { partnerId } = partnerResult;

    const createDenial = partnerWideRingWriteDenial(c, auth);
    if (createDenial) return createDenial.response;

    const [ring] = await db
      .insert(patchPolicies)
      .values({
        partnerId,
        kind: 'ring',
        name: data.name,
        description: data.description ?? null,
        enabled: data.enabled ?? true,
        ringOrder: data.ringOrder ?? 0,
        deferralDays: data.deferralDays ?? 0,
        deadlineDays: data.deadlineDays ?? null,
        gracePeriodHours: data.gracePeriodHours ?? 4,
        categories: data.categories ?? [],
        excludeCategories: data.excludeCategories ?? [],
        autoApprove: data.autoApprove
          ? mergeRingAutoApproveWrite(data.autoApprove, undefined)
          : DEFAULT_RING_AUTO_APPROVE,
        categoryRules: data.categoryRules ?? [],
        appRules: data.appRules ?? [],
        featureUpdates: data.featureUpdates ?? DEFAULT_RING_FEATURE_UPDATES,
        holdFailingVersions: data.holdFailingVersions ?? true,
        restorePreviousOnMissing: data.restorePreviousOnMissing ?? true,
        targets: data.targets ?? {},
        createdBy: auth.user.id,
      })
      .returning();

    writeRouteAudit(c, {
      orgId: null,
      action: 'update_ring.create',
      resourceType: 'update_ring',
      resourceId: ring!.id,
      resourceName: data.name,
      details: { partnerId, ringOrder: ring!.ringOrder, deferralDays: ring!.deferralDays },
    });

    return c.json(ring, 201);
  }
);

// GET /update-rings/held-indefinitely — per ring, the patches its deferral
// window holds with no end date because they have no release date (#13079).
// Apart from GET / on purpose: every Patches page load reads that list, and this
// scans the rings' outstanding patches. Registered before /:id.
updateRingRoutes.get(
  '/held-indefinitely',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('query', listRingsSchema.merge(heldQuerySchema)),
  async (c) => {
    const { partnerId, orgId } = c.req.valid('query');
    if (orgId && !c.get('auth').canAccessOrg(orgId)) return c.json({ error: 'Access denied to this organization' }, 403);
    const listResult = resolveListPartnerIds(c.get('auth'), partnerId);
    if ('error' in listResult) return c.json({ error: listResult.error }, listResult.status);
    const { partnerIds } = listResult;

    const rings = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId, deferralDays: patchPolicies.deferralDays })
      .from(patchPolicies)
      .where(and(
        eq(patchPolicies.kind, 'ring'),
        eq(patchPolicies.enabled, true),
        ...(partnerIds ? [inArray(patchPolicies.partnerId, partnerIds)] : []),
      ))
      .orderBy(asc(patchPolicies.ringOrder), asc(patchPolicies.createdAt));

    const devicesByRing = await resolveRingDevicesByPolicy(rings.map((ring) => ring.id));
    const data: Array<{ ringId: string; patchCount: number; deviceCount: number }> = [];
    for (const ring of rings) {
      const held = await ringHeldIndefinitely(c, ring, devicesByRing.get(ring.id), orgId);
      data.push({ ringId: ring.id, patchCount: held.patchIds.length, deviceCount: held.deviceCount });
    }
    return c.json({ data });
  }
);

// POST /update-rings/:id/held-indefinitely/preview — the same count for ring
// settings that are not saved yet. Reads only; POST because the settings do not
// fit a query string.
updateRingRoutes.post(
  '/:id/held-indefinitely/preview',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('param', ringIdParamSchema),
  zValidator('query', heldQuerySchema),
  zValidator('json', heldIndefinitelyPreviewSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { orgId } = c.req.valid('query');
    if (orgId && !auth.canAccessOrg(orgId)) return c.json({ error: 'Access denied to this organization' }, 403);

    const [ring] = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId, deferralDays: patchPolicies.deferralDays })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!ring) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    const devicesByRing = await resolveRingDevicesByPolicy([id]);
    const held = await ringHeldIndefinitely(c, ring, devicesByRing.get(id), orgId, c.req.valid('json'));
    return c.json({ data: { patchCount: held.patchIds.length, deviceCount: held.deviceCount } });
  }
);

// GET /update-rings/:id — Ring detail + compliance summary
updateRingRoutes.get(
  '/:id',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('param', ringIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const [ring] = await db
      .select()
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!ring) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    // Approval counts for this ring. Partner-wide (ring_id NULL) rows apply to
    // every ring, so resolve latest-wins exactly like the evaluator (#9633).
    const approvalRows = await selectRingScopedApprovalRows(ring.partnerId, id);
    const { approved, declined, deferred } = resolveLatestManualDecisions(approvalRows, { ringId: id });
    const approvalSummary: Record<string, number> = {};
    if (approved.size > 0) approvalSummary.approved = approved.size;
    if (declined.size > 0) approvalSummary.rejected = declined.size;
    // Running deferrals of this ring and of all rings; one whose date has come
    // is no longer a decision.
    if (deferred.size > 0) approvalSummary.deferred = deferred.size;
    // The non-decision status (pending) is ring-specific only.
    for (const row of approvalRows) {
      if (row.ringId !== id || row.status === 'approved' || row.status === 'rejected' || row.status === 'deferred') continue;
      if (approved.has(row.patchId) || declined.has(row.patchId) || deferred.has(row.patchId)) continue;
      approvalSummary[row.status] = (approvalSummary[row.status] ?? 0) + 1;
    }

    // Get recent jobs for this ring
    const recentJobs = await db
      .select({
        id: patchJobs.id,
        name: patchJobs.name,
        status: patchJobs.status,
        devicesTotal: patchJobs.devicesTotal,
        devicesCompleted: patchJobs.devicesCompleted,
        devicesFailed: patchJobs.devicesFailed,
        createdAt: patchJobs.createdAt,
      })
      .from(patchJobs)
      .where(eq(patchJobs.ringId, id))
      .orderBy(desc(patchJobs.createdAt))
      .limit(5);

    return c.json({
      ...ring,
      approvalSummary,
      recentJobs,
    });
  }
);

// PATCH /update-rings/:id — Update ring
updateRingRoutes.patch(
  '/:id',
  requireScope('partner', 'system'),
  requireUpdateRingWrite,
  requireMfa(),
  zValidator('param', ringIdParamSchema),
  zValidator('json', updateRingSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    const [existing] = await db
      .select()
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!existing) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== existing.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    const patchDenial = partnerWideRingWriteDenial(c, auth);
    if (patchDenial) return patchDenial.response;

    const updateFields: Record<string, unknown> = { updatedAt: new Date() };
    if (data.name !== undefined) updateFields.name = data.name;
    if (data.description !== undefined) updateFields.description = data.description;
    if (data.enabled !== undefined) updateFields.enabled = data.enabled;
    if (data.ringOrder !== undefined) updateFields.ringOrder = data.ringOrder;
    if (data.deferralDays !== undefined) updateFields.deferralDays = data.deferralDays;
    if (data.deadlineDays !== undefined) updateFields.deadlineDays = data.deadlineDays;
    if (data.gracePeriodHours !== undefined) updateFields.gracePeriodHours = data.gracePeriodHours;
    if (data.categories !== undefined) updateFields.categories = data.categories;
    if (data.excludeCategories !== undefined) updateFields.excludeCategories = data.excludeCategories;
    // Merge, don't replace: absent third-party fields (old-shape writers)
    // preserve the ring's current opt-in instead of resetting it to defaults.
    if (data.autoApprove !== undefined) {
      updateFields.autoApprove = mergeRingAutoApproveWrite(data.autoApprove, existing.autoApprove);
    }
    if (data.categoryRules !== undefined) updateFields.categoryRules = data.categoryRules;
    if (data.appRules !== undefined) updateFields.appRules = data.appRules;
    if (data.featureUpdates !== undefined) updateFields.featureUpdates = data.featureUpdates;
    if (data.holdFailingVersions !== undefined) updateFields.holdFailingVersions = data.holdFailingVersions;
    if (data.restorePreviousOnMissing !== undefined) updateFields.restorePreviousOnMissing = data.restorePreviousOnMissing;
    if (data.targets !== undefined) updateFields.targets = data.targets;

    // Disabling a ring fails closed for every policy linked to it (#8909):
    // report who is affected. Read before the write so a lookup failure leaves
    // the ring untouched. The caller is a full-partner admin (gate above), so
    // RLS does not narrow the count.
    const linked = data.enabled === false ? await getRingLinkedPolicies(id) : null;

    const [updated] = await db
      .update(patchPolicies)
      .set(updateFields)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .returning();

    // Disabling also cancels the ring's not-yet-dispatched patch work (#8909).
    // AFTER the write, in this same request transaction: the write's row lock
    // is what waits out in-flight dispatches (see updateRingQueuedWork.ts).
    const cancelled = data.enabled === false
      ? await cancelQueuedRingPatchWork(id, 'ring_disabled')
      : null;
    if (ringEditMovesDevices(existing, updateFields)) schedulePatchComplianceMarks({ kind: 'ring', ringId: id });

    writeRouteAudit(c, {
      orgId: null,
      action: 'update_ring.update',
      resourceType: 'update_ring',
      resourceId: id,
      details: {
        partnerId: existing.partnerId,
        changes: Object.keys(data),
        ...(linked ? { linkedPolicyCount: linked.length, linkedPolicyIds: linked.map((p) => p.id) } : {}),
        ...(cancelled ? cancelledWorkAuditDetails(cancelled, 'ring_disabled') : {}),
      },
    });

    return c.json({
      ...updated,
      ...(linked ? linkedPolicyPayload(linked) : {}),
      ...(cancelled ? cancelledWorkPayload(cancelled) : {}),
    });
  }
);

// DELETE /update-rings/:id — Soft delete (enabled=false)
updateRingRoutes.delete(
  '/:id',
  requireScope('partner', 'system'),
  requireUpdateRingWrite,
  requireMfa(),
  zValidator('param', ringIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const [existing] = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId, name: patchPolicies.name })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!existing) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== existing.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    const deleteDenial = partnerWideRingWriteDenial(c, auth);
    if (deleteDenial) return deleteDenial.response;

    // Read before the write so a lookup failure is a clean 500 with the ring untouched.
    const linked = await getRingLinkedPolicies(id);

    await db
      .update(patchPolicies)
      .set({ enabled: false, updatedAt: new Date() })
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')));

    // Cancel the ring's not-yet-dispatched patch work (#8909) — after the
    // write, in this same transaction (see updateRingQueuedWork.ts).
    const cancelled = await cancelQueuedRingPatchWork(id, 'ring_deleted');
    schedulePatchComplianceMarks({ kind: 'ring', ringId: id });

    writeRouteAudit(c, {
      orgId: null,
      action: 'update_ring.delete',
      resourceType: 'update_ring',
      resourceId: id,
      resourceName: existing.name,
      details: {
        partnerId: existing.partnerId,
        linkedPolicyCount: linked.length,
        linkedPolicyIds: linked.map((p) => p.id),
        ...cancelledWorkAuditDetails(cancelled, 'ring_deleted'),
      },
    });

    return c.json({ success: true, ...linkedPolicyPayload(linked), ...cancelledWorkPayload(cancelled) });
  }
);

// GET /update-rings/:id/linked-policies — policies a delete/disable would strand.
// Full-partner admins only: RLS narrows org-policy visibility for restricted
// partner users, which would silently undercount (#8909).
updateRingRoutes.get(
  '/:id/linked-policies',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('param', ringIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const [ring] = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!ring) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }
    const denial = partnerWideRingWriteDenial(c, auth);
    if (denial) return denial.response;

    return c.json(linkedPolicyPayload(await getRingLinkedPolicies(id)));
  }
);

// GET /update-rings/:id/patches — Patches with ring-scoped approval status
updateRingRoutes.get(
  '/:id/patches',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('param', ringIdParamSchema),
  zValidator('query', ringPatchesQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }

    const [ring] = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId, deferralDays: patchPolicies.deferralDays })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!ring) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    const { page, limit, offset } = getPagination(query);

    // Effective per-patch severity/category for THIS ring's own assigned
    // device set (patchSeverityOverlay.ts): the trusted shared classification
    // when known, else the most recently reported value from one of the
    // ring's own devices. On microsoft/apple/linux/custom rows only the
    // devices classify, so the shared values are not read there. Reading the
    // shared columns alone used to make a severity filter here silently
    // exclude the majority of a Windows-heavy fleet's patch volume, AND made the displayed
    // severity/category disagree with what patchEligibility.ts's
    // auto-approval check actually sees for the same patch.
    //
    // This listing has no single device row (a ring's patch catalog spans
    // every device the ring is assigned to), so the fallback is a correlated
    // subquery scoped to `resolveRingDeviceIdsWithWarnings(id)` — the same device set
    // already used below for approval-status scoping — rather than the flat
    // per-row overlay fragment used where a query already joins one device's
    // `device_patches` row directly.
    //
    // A ring with no devices yet (#9930) has no device reports of its own, so
    // it reads no device-reported severity/category at all: the trusted
    // shared classification still shows, and everything else stays 'unknown'
    // (Unrated). This is deliberate. It must not borrow the partner fleet's
    // reports (that is not evidence about this ring), and it must not emit
    // `device_id IN (NULL)`, which only matched nothing by accident.
    const { deviceIds: ringDeviceIds } = await resolveRingDeviceIdsWithWarnings(id);
    const ringHasDevices = ringDeviceIds.length > 0;
    // The whole device set is one bound array parameter at each use. It is
    // read by several correlated subqueries below; one parameter per device
    // at each of them would reach PostgreSQL's 65,535 bind-parameter limit on
    // a ring of a few thousand devices.
    const ringDeviceIdArraySql = sql`${sql.param([...ringDeviceIds])}::uuid[]`;
    const deviceReportedSeveritySql = ringHasDevices
      ? sql`(
        SELECT "device_patches"."reported_severity"::text
        FROM "device_patches"
        WHERE "device_patches"."patch_id" = "patches"."id"
          AND "device_patches"."device_id" = ANY(${ringDeviceIdArraySql})
          AND "device_patches"."reported_severity" IS NOT NULL
        ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST, "device_patches"."id" DESC
        LIMIT 1
      )`
      : sql`NULL::text`;
    const effectiveSeveritySql = sql<string>`COALESCE(${SHARED_PATCH_SEVERITY_SQL}, ${deviceReportedSeveritySql}, 'unknown')::patch_severity`;
    // Provenance of the severity shown above (#9387): the reported_severity_source
    // of the very row the fallback picked — same predicate, same ORDER BY with
    // the same unique tiebreaker, so the two subqueries cannot land on
    // different rows. NULL when the trusted shared classification supplied the
    // value (it is not a device report) or nothing was reported. 'derived'
    // drives the "derived" marker in the web.
    const deviceReportedSeveritySourceSql = ringHasDevices
      ? sql`(
        SELECT "device_patches"."reported_severity_source"
        FROM "device_patches"
        WHERE "device_patches"."patch_id" = "patches"."id"
          AND "device_patches"."device_id" = ANY(${ringDeviceIdArraySql})
          AND "device_patches"."reported_severity" IS NOT NULL
        ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST, "device_patches"."id" DESC
        LIMIT 1
      )`
      : sql`NULL`;
    const effectiveSeveritySourceSql = sql<string | null>`CASE
      WHEN ${SHARED_PATCH_SEVERITY_SQL} IS NOT NULL THEN NULL
      ELSE ${deviceReportedSeveritySourceSql}
    END`;
    const deviceReportedCategorySql = ringHasDevices
      ? sql`(
        SELECT "device_patches"."reported_category"
        FROM "device_patches"
        WHERE "device_patches"."patch_id" = "patches"."id"
          AND "device_patches"."device_id" = ANY(${ringDeviceIdArraySql})
          AND "device_patches"."reported_category" IS NOT NULL
        ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST
        LIMIT 1
      )`
      : sql`NULL::text`;
    const effectiveCategorySql = sql<string | null>`COALESCE(${SHARED_PATCH_CATEGORY_SQL}, ${deviceReportedCategorySql})`;

    // Mirror GET /patches (patches/list.ts): track the source predicate
    // separately so the per-source counts ignore the source filter and the
    // chips always reflect the full breakdown of visible patches.
    const conditions: SQL[] = [];
    let sourcePredicate: SQL | undefined;
    if (query.source) {
      sourcePredicate = eq(patches.source, query.source);
      conditions.push(sourcePredicate);
    }
    if (query.severity) conditions.push(sql`${effectiveSeveritySql} = ${query.severity}`);
    // Same visibility as GET /patches (patchReportedAttributes.ts): a partner
    // sees only catalog rows a device in its own organizations reported;
    // system scope keeps the whole catalog.
    const callerDeviceScope = callerDeviceScopeOf(c, query.orgId);
    // Which rows there are at all, before any filter.
    const visibility: SQL[] = [];
    if (auth.scope !== 'system') {
      visibility.push(catalogRowVisibleSql(callerDeviceScope));
    }
    // The rows behind the ring list's "held indefinitely" count, by the same
    // judgement. One bound array: the list can exceed a page.
    let heldOnly: SQL | undefined;
    if (query.held) {
      const held = await ringHeldIndefinitely(c, ring, (await resolveRingDevicesByPolicy([id])).get(id), query.orgId);
      heldOnly = sql`${patches.id} = ANY(${sql.param(held.patchIds)}::uuid[])`;
      visibility.push(heldOnly);
    }
    conditions.push(...visibility);
    // Reboot flag and description from this ring's own devices' reports (the
    // reboot flag else the shared value, the description else none); a ring
    // with no devices borrows no reports, as above.
    const ringDeviceScope = ringHasDevices
      ? [sql`${devicePatches.deviceId} = ANY(${ringDeviceIdArraySql})`]
      : null;
    // Identity from the ring's devices, else from the caller's own devices,
    // per patch: never a label another tenant's device chose
    // (patchReportedAttributes.ts).
    const identity = catalogEffectiveIdentitySql(ringDeviceScope, callerDeviceScope);

    const selection = {
      id: patches.id,
      title: identity.title,
      description: catalogEffectiveDescriptionSql(ringDeviceScope),
      source: patches.source,
      // Catalog identity — the web's PatchList shows version/externalId as
      // the disambiguator when titles collide (#9533, #9930), same as GET /patches.
      externalId: patches.externalId,
      packageId: identity.packageId,
      version: identity.version,
      cveIds: patches.cveIds,
      severity: effectiveSeveritySql,
      severitySource: effectiveSeveritySourceSql,
      category: effectiveCategorySql,
      osTypes: patches.osTypes,
      // Same device-derived OS hint as GET /patches (list.ts): the most
      // recently checked device reporting this patch. Feeds inferPatchOs so
      // third_party/custom patches with empty osTypes can still resolve an
      // OS when a reporting device exists (otherwise inferPatchOs falls
      // back to the source mapping, then 'unknown').
      inferredOs: sql<string | null>`(
          SELECT "devices"."os_type"
          FROM "device_patches"
          INNER JOIN "devices" ON "devices"."id" = "device_patches"."device_id"
          WHERE "device_patches"."patch_id" = "patches"."id"
          ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST
          LIMIT 1
        )`,
      releaseDate: identity.releaseDate,
      requiresReboot: catalogEffectiveRequiresRebootSql(ringDeviceScope),
      downloadSizeMb: patches.downloadSizeMb,
      createdAt: patches.createdAt,
    };

    type RingDecision = { status: 'approved' | 'rejected' | 'deferred'; scope: 'ring' | 'partner'; deferUntil?: string | null };
    // Ring + partner-wide approvals of these patches, resolved latest-wins like
    // the evaluator (#9633). approvalScope says whether the winning decision is
    // this ring's own row or the partner-wide one.
    const loadDecisions = async (patchIds: string[], known?: Awaited<ReturnType<typeof selectRingScopedApprovalRows>>) => {
      const ringDecisions = new Map<string, RingDecision>();
      if (patchIds.length === 0) return ringDecisions;
      const listed = new Set(patchIds);
      const approvals = (known ?? await selectRingScopedApprovalRows(ring.partnerId, id, patchIds)).filter((row) => listed.has(row.patchId));
      const { approved, declined, deferred } = resolveLatestManualDecisions(approvals, { ringId: id });
      const rowsOf = new Map<string, typeof approvals>();
      for (const row of approvals) rowsOf.set(row.patchId, [...(rowsOf.get(row.patchId) ?? []), row]);
      const scopeOf = (patchId: string, status: RingDecision['status']) => manualDecisionScope(rowsOf.get(patchId) ?? [], id, patchId, status);
      for (const [patchId, until] of deferred) {
        ringDecisions.set(patchId, { status: 'deferred', scope: scopeOf(patchId, 'deferred'), deferUntil: until ? until.toISOString() : null });
      }
      for (const patchId of declined) ringDecisions.set(patchId, { status: 'rejected', scope: scopeOf(patchId, 'rejected') });
      for (const patchId of approved) ringDecisions.set(patchId, { status: 'approved', scope: scopeOf(patchId, 'approved') });
      return ringDecisions;
    };
    // A ring's own rules approve a patch without a decision row, so the list
    // asks the gates a patch job applies (ringApprovedPatches.ts).
    const loadApprovedByRing = async (patchIds: string[], ringDecisions: ReadonlyMap<string, RingDecision>) => {
      const undecided = patchIds.filter((patchId) => !ringDecisions.has(patchId));
      const devicesByPolicy = undecided.length > 0 && ringHasDevices ? (await resolveRingDevicesByPolicy([id])).get(id) ?? new Map() : new Map();
      return undecided.length > 0 && ringHasDevices
        ? overWholeRing(async () => loadRingApprovedPatchIds({
          ring,
          patchIds: undecided,
          devicesByPolicy,
          deviceScope: callerDeviceScope,
        }))
        : new Set<string>();
    };

    const statusOf = (patchId: string, decision: RingDecision | undefined, approvedByRing: ReadonlySet<string>) => ({
      approvalStatus: decision?.status ?? 'pending',
      approvalScope: decision?.scope ?? null,
      deferUntil: decision?.deferUntil ?? null,
      approvedByRing: approvedByRing.has(patchId),
    });

    // The catalog view (list.ts `catalogViewTerms`): search, filter, sort and
    // page over the same visible rows. A request without it is answered below
    // as before.
    const readVisible = async (forSelection: boolean) => {
      const source = ringViewSource(ringDeviceIds, callerDeviceScope);
      const view: CatalogView = query;
      let ringDecisions: Map<string, RingDecision> | null = null;
      let approvedByRing: Set<string> | null = null;
      if (forSelection || catalogViewReadsDecisions(view)) {
        const ids = (await db.select({ id: patches.id }).from(patches).where(visibility.length > 0 ? and(...visibility) : undefined)).map((row) => row.id);
        // Every decision of the ring at once: the ids may be a whole catalog.
        ringDecisions = await loadDecisions(ids, await selectRingScopedApprovalRows(ring.partnerId, id));
        approvedByRing = await loadApprovedByRing(ids, ringDecisions);
      }
      const withStatus = (status: string) => [...(ringDecisions ?? [])].filter(([, decision]) => decision.status === status).map(([patchId]) => patchId);
      const terms = catalogViewTerms(view, source.values, ringDecisions && {
        // What the ring approves by itself needs no decision: it reads as approved.
        approved: [...withStatus('approved'), ...(approvedByRing ?? [])],
        rejected: withStatus('rejected'),
        deferred: withStatus('deferred'),
      });
      const system = auth.scope === 'system';
      const visible = await db
        .select(visibleCatalogColumns(terms.matches, source.values, forSelection))
        .from(patches)
        .leftJoin(devicePatches, eq(devicePatches.patchId, patches.id))
        .leftJoin(devices, eq(devices.id, devicePatches.deviceId))
        .leftJoin(source.ringDevice, source.onRingDevice)
        .leftJoin(source.callerDevice, sql`true`)
        // System scope lists also the rows that no device reported.
        .where(and(system ? undefined : source.deviceRows, heldOnly))
        .groupBy(patches.id)
        .having(system ? undefined : source.visible)
        .orderBy(...terms.orderBy);
      return { visible: visible as VisibleCatalogRow[], sources: terms.sources, ringDecisions, approvedByRing };
    };
    const readView = () => overWholeRing(async () => {
      const { visible, sources, ringDecisions, approvedByRing } = await readVisible(false);
      const { pageIds, ...totals } = pageOfCatalogView(visible, sources, { limit, offset });
      const rows = pageIds.length === 0 ? [] : await db
        .select({ ...selection, vendor: identity.vendor, inferredOs: catalogLatestOsSql(callerDeviceScope) })
        .from(patches)
        .where(inArray(patches.id, pageIds));
      return { patchList: inOrderOf(pageIds, rows), ...totals, ringDecisions, approvedByRing };
    });

    if (query.rows) {
      const { visible, sources, ringDecisions, approvedByRing } = await neverAutoPrepare(() => overWholeRing(() => readVisible(true)));
      return c.json(catalogSelectionAnswer(visible, sources, (patchId) =>
        statusOf(patchId, ringDecisions?.get(patchId), approvedByRing ?? new Set())));
    }

    const readPlain = async () => {
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
      const rows = await db
        .select(selection)
        .from(patches)
        .where(whereClause)
        // `patches.id` is a mandatory tiebreaker — see the same note in
        // routes/patches/list.ts. `created_at` ties en masse (agent ingest runs
        // in a transaction, so `now()` is identical for a whole scan report), and
        // without a unique second key a client paging this endpoint gets some
        // rows twice and never sees others.
        .orderBy(desc(patches.createdAt), desc(patches.id))
        .limit(limit)
        .offset(offset);

      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(patches)
        .where(whereClause);

      // Per-source counts for the web's source filter chips — same shape as
      // GET /patches so the ring view doesn't render all-zero chips (#2215).
      const sourceConditions = conditions.filter((c) => c !== sourcePredicate);
      const sourceCounts = await db
        .select({ source: patches.source, count: sql<number>`count(*)::int` })
        .from(patches)
        .where(sourceConditions.length > 0 ? and(...sourceConditions) : undefined)
        .groupBy(patches.source);
      const counts: Record<string, number> = {
        microsoft: 0,
        apple: 0,
        linux: 0,
        third_party: 0,
        custom: 0,
      };
      for (const row of sourceCounts) counts[row.source] = Number(row.count);
      return { patchList: rows, counts, total: Number(countResult[0]?.count ?? 0), ringDecisions: null, approvedByRing: null };
    };

    const listed = query.view ? await neverAutoPrepare(readView) : await readPlain();
    const { patchList, counts, total } = listed;

    const patchIdsInPage = patchList.map((p) => p.id);
    const ringDecisions = listed.ringDecisions ?? await loadDecisions(patchIdsInPage);
    const approvedByRing = listed.approvedByRing ?? await loadApprovedByRing(patchIdsInPage, ringDecisions);
    // How many of the caller's devices still need each patch: the same count as on GET /patches.
    const deviceCounts = callerDeviceScope ? await loadOutstandingDeviceCounts(patchIdsInPage, callerDeviceScope) : new Map<string, number>();

    const data = patchList.map((patch) => ({
      ...patch,
      outstandingDeviceCount: deviceCounts.get(patch.id) ?? 0,
      // Derived scalar `os` — same field GET /patches returns; the web's
      // normalizePatch reads this to render the OS column (#2215).
      os: inferPatchOs(patch.osTypes, patch.source, patch.inferredOs),
      ...statusOf(patch.id, ringDecisions.get(patch.id), approvedByRing),
    }));

    return c.json({
      data,
      counts,
      pagination: { page, limit, total, ...('catalogTotal' in listed ? { catalogTotal: listed.catalogTotal } : {}) },
    });
  }
);

// GET /update-rings/:id/compliance — Ring-specific compliance
updateRingRoutes.get(
  '/:id/compliance',
  requireScope('partner', 'system'),
  requireUpdateRingRead,
  zValidator('param', ringIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');

    const [ring] = await db
      .select({ id: patchPolicies.id, partnerId: patchPolicies.partnerId, name: patchPolicies.name })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, id), eq(patchPolicies.kind, 'ring')))
      .limit(1);

    if (!ring) return c.json({ error: 'Update ring not found' }, 404);
    if (auth.scope !== 'system' && auth.partnerId !== ring.partnerId) {
      return c.json({ error: 'Access denied' }, 403);
    }

    // Resolve devices assigned to this ring via config-policy assignments.
    // A partner ring spans many orgs, so org-scoped device queries are incorrect.
    const { deviceIds, warnings } = await resolveRingDeviceIdsWithWarnings(id);
    // Field-provenance tiering — visible alongside the audit entry when a device_group-level
    // assignment was excluded for matching agent-reported fields.
    const warningsField = warnings.length ? { warnings } : {};

    // Of the caller's devices, those judged against this ring: the ring of the policy that
    // wins for each, so a device assigned to it by a policy that loses is not among them.
    const orgCondition = auth.orgCondition(devices.orgId);
    const ringCompliance = summarizeRingCompliance(await loadDeviceRingFacts([
      ...techFacingDeviceConditions(),
      ...(orgCondition ? [orgCondition] : []),
    ], id));

    if (deviceIds.length === 0) {
      return c.json({
        data: {
          ringId: id,
          ringName: ring.name,
          summary: { total: 0, pending: 0, installed: 0, failed: 0, missing: 0 },
          compliancePercent: 100,
          ringCompliance,
          ...warningsField,
        },
      });
    }

    // Ring-approved patch IDs: ring + partner-wide rows, latest-wins (#9633).
    const approvalRows = await selectRingScopedApprovalRows(ring.partnerId, id);
    const approvedPatchIds = [...resolveLatestManualDecisions(approvalRows, { ringId: id }).approved];

    if (approvedPatchIds.length === 0) {
      return c.json({
        data: {
          ringId: id,
          ringName: ring.name,
          summary: { total: 0, pending: 0, installed: 0, failed: 0, missing: 0 },
          compliancePercent: 100,
          approvedPatches: 0,
          ringCompliance,
          ...warningsField,
        },
      });
    }

    // Get device patch status for ring-approved patches
    const statusCounts = await db
      .select({
        status: devicePatches.status,
        count: sql<number>`count(*)`,
      })
      .from(devicePatches)
      .where(
        and(
          inArray(devicePatches.deviceId, deviceIds),
          inArray(devicePatches.patchId, approvedPatchIds)
        )
      )
      .groupBy(devicePatches.status);

    const summary = { total: 0, pending: 0, installed: 0, failed: 0, missing: 0, skipped: 0 };
    for (const row of statusCounts) {
      const count = Number(row.count);
      summary.total += count;
      if (row.status in summary) {
        summary[row.status as keyof typeof summary] = count;
      }
    }

    const compliancePercent =
      summary.total > 0 ? Math.round((summary.installed / summary.total) * 100) : 100;

    return c.json({
      data: {
        ringId: id,
        ringName: ring.name,
        summary,
        compliancePercent,
        approvedPatches: approvedPatchIds.length,
        totalDevices: deviceIds.length,
        ringCompliance,
        ...warningsField,
      },
    });
  }
);
