import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, isNull, isNotNull, or, sql, desc, inArray, getTableColumns, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { organizations, partners, reports, reportRuns, reportSeries } from '../../db/schema';
import type { ReportDeliveryStatus } from '../../services/reportDelivery';
import { reportScheduleZone, reportZoneColumns, reportZonePartnerJoin } from '../../services/reportScheduleZone';
import {
  authMiddleware,
  requirePermission,
  requireScope,
  type AuthContext,
} from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { ReportSeriesError } from '../../services/reportSeries/errors';
import { detachSeriesChild, seriesWriteAllowed } from '../../services/reportSeries/store';
import { seriesManagedRefusal } from '../../services/reportSeries/types';
import { seriesErrorResponse } from './seriesErrors';
import { callerMaySetEmailRecipients, RECIPIENTS_NEED_EXPORT_AND_MFA } from './recipientGate';
import { emailRecipientSetChanged, recipientChangeStamp } from './recipientRestamp';
import {
  missingReportTypePermission,
  reportAudienceCondition,
  reportTypeHiddenByPermission,
  reportTypeHiddenFromCaller,
  reportTypePermissionCondition,
  REPORT_TYPE_PERMISSION_DENIED,
  type GrantedReportPermissions,
} from '../../services/reportTypePermissions';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../../services/partnerWideAccess';
import {
  getPagination,
  decodeOwnerKey,
  ensureOrgAccess,
  getReportWithOrgCheck,
  isPortalSelfServiceLocked,
  isSystemManagedReportDefinition,
  partnerOwnedReportVisibility,
  reportConfigEmailRecipients,
  partnerWideListTarget,
  systemPartnerWideListArm,
  PORTAL_SELF_SERVICE_REPORT,
  REPORT_TENANT_INACTIVE,
  reportDefinitionMetadataProjection,
  reportOwnerCondition,
  reportOwnerOfRow,
  reportOwnerScopePredicate,
  reportOwnerScopeListFilter,
  resolveOrgReportAuthority,
  resolveReportOwnerAuthority,
  tenantAuthorizedReportCondition,
} from './helpers';
import {
  decodeSiteScope,
  intersectSiteScopes,
  isSiteScopeSubset,
  persistedSiteScopeValues,
  reportDefinitionMultiOrgScopeSqlPredicate,
  reportDefinitionScopeSqlPredicate,
  resolveRequestPartnerReportAuthority,
  resolveRequestReportAuthority,
  resolveRequestReportAuthorityMap,
  unrestrictedReportDefinitionScopeSqlPredicate,
  type LiveSiteScopeV1,
  type PersistedSiteScopeColumns,
  type ReportAction,
} from '../../services/siteScope';
import {
  listReportsSchema,
  createReportSchema,
  parseStoredReportConfig,
  updateReportSchema,
} from './schemas';
import { reportTypeDef } from '../../services/reportRegistry';
import { assertReportGroupsReadableByCaller, reportGroupIds } from '../../services/reportDeviceGroups';
import { REPORT_GROUP_UNAVAILABLE_MESSAGE, ReportDeviceGroupUnavailableError } from '../../services/reportErrors';
import { formatZodError, type ValidationErrorBody } from '../../lib/validation';

export const coreRoutes = new Hono();

coreRoutes.use('*', authMiddleware);

const REPORT_NOT_FOUND = { error: 'Report not found' } as const;
/**
 * P2-3 (#4190). A 409, not a 403: the caller's permissions are fine and the
 * report is genuinely theirs to read — it is the report's OWNERSHIP that makes
 * the mutation impossible. A 404 would be worse still, since the definition is
 * visible on `GET /reports` a line above.
 */
const SYSTEM_MANAGED_REPORT = { error: 'system_managed_report' } as const;
/** `loadLockedDefinition`'s third outcome — see its docstring. */
const SYSTEM_MANAGED = 'system_managed' as const;
/**
 * #4562 W10 — the mutation routes' fourth outcome: the definition is the
 * customer portal's while `enable_reports` is on. See
 * `isPortalSelfServiceLocked`. Not folded into `loadLockedDefinition` because
 * it needs the locked row's org and a second table; callers answer 409.
 */
const PORTAL_SELF_SERVICE = 'portal_self_service' as const;
/** #3198 W02 (ruling P8) — PUT's outcome when the caller lacks the stored
 *  type's underlying read permissions. */
const TYPE_PERMISSION_DENIED = 'type_permission_denied' as const;
/**
 * #3198 W01 — `loadLockedDefinition`'s partner-wide refusal, DEFENSE IN DEPTH.
 * Unreachable in production today: `tenantAuthorizedReportCondition` already
 * drops partner-owned rows for every caller who fails
 * `canManagePartnerWidePolicies` (org tokens, 'selected' partner users), so
 * those callers get the ordinary 404 from the metadata read. This check only
 * fires if that predicate regresses — and then it refuses with 403 instead of
 * letting the mutation reach the partner authority resolver.
 */
const PARTNER_WIDE_DENIED = 'partner_wide_denied' as const;
/**
 * #3198 W02 ruling F1 — `loadLockedDefinition`'s audience refusal, DEFENSE IN
 * DEPTH like PARTNER_WIDE_DENIED: `tenantAuthorizedReportCondition` already
 * hides msp_staff types from an org-scope caller (404). Fires only if that
 * predicate regresses; callers answer 403 `REPORT_TYPE_PERMISSION_DENIED`.
 */
const AUDIENCE_DENIED = 'audience_denied' as const;
/** #3198 W01 — PUT's refusal to re-home a partner-owned definition. */
const OWNERSHIP_IMMUTABLE = 'ownership_immutable' as const;
/** #13138 — a device group in `filters.groupIds` the caller may not use on
 *  this report (deleted, another tenant's, or outside their sites). */
const GROUP_UNAVAILABLE = 'group_unavailable' as const;
const REPORT_GROUP_UNAVAILABLE = {
  error: 'report_group_unavailable',
  message: REPORT_GROUP_UNAVAILABLE_MESSAGE,
} as const;

/**
 * #13138: the caller may use every device group the config names on a report
 * of `orgId` (`assertReportGroupsReadableByCaller`). False on the one refusal;
 * any other error is rethrown.
 */
async function reportGroupsUsableByCaller(
  orgId: string,
  config: Record<string, unknown>,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  executor?: Pick<typeof db, 'select'>,
): Promise<boolean> {
  const groupIds = reportGroupIds(config);
  if (groupIds.length === 0) return true;
  try {
    await assertReportGroupsReadableByCaller(orgId, groupIds, auth, permissions, executor);
    return true;
  } catch (error) {
    if (error instanceof ReportDeviceGroupUnavailableError) return false;
    throw error;
  }
}

function recipientExportGateFails(
  config: unknown,
  permissions: UserPermissions | undefined,
  auth: AuthContext,
): boolean {
  if (reportConfigEmailRecipients(config).length === 0) return false;
  return !callerMaySetEmailRecipients(auth, permissions);
}

type DefinitionListScopeResult =
  | { ok: true; tenantCondition?: SQL<unknown>; definitionScopePredicate: SQL<unknown> }
  | { ok: false; error: string };

function liveScopeOf(
  result: Awaited<ReturnType<typeof resolveReportOwnerAuthority>>,
): LiveSiteScopeV1 | null {
  if (!result.ok || result.authority.scope.kind === 'legacy_unscoped') {
    return null;
  }
  return result.authority.scope;
}

// Also read by routes/groupsReportUsage.ts (#14717), so a group's report count
// covers exactly the definitions this list shows the caller.
export async function resolveDefinitionListScope(
  auth: AuthContext,
  explicitOrgId: string | undefined,
  // #3198 W01: /templates passes false. The web merges templates into its
  // org-report builder, and cloning a partner-owned business definition would
  // mint a broken org-owned one, so that listing is org-owned only — without
  // the partner branch no NULL-org row can match `inArray(reports.org_id, …)`
  // or any org-axis scope branch.
  options: { includePartnerOwned: boolean },
  // Ruling P8b: the caller's resolved permissions — a type whose underlying
  // read permissions it lacks is excluded from every listing, on every scope.
  permissions: GrantedReportPermissions,
): Promise<DefinitionListScopeResult> {
  const typePermission = reportTypePermissionCondition(permissions, reports.type);
  const exactOrgId = auth.scope === 'organization'
    ? auth.orgId
    : explicitOrgId;

  if (auth.scope === 'organization' && !exactOrgId) {
    return { ok: false, error: 'Organization context required' };
  }

  if (exactOrgId) {
    // #6699 decision B: listing definitions is read-only history. #6771: an
    // explicit orgId is also the ONLY way a partner lists an out-of-service
    // org's definitions (the unfiltered listing below stays active-only);
    // resolveOrgReportAuthority serves it from the verified history reach.
    const result = await resolveOrgReportAuthority(auth, exactOrgId, 'read_history');
    const scope = liveScopeOf(result);
    if (!scope) {
      return { ok: false, error: 'Access to this organization denied' };
    }
    return {
      ok: true,
      // Ruling F1: an org-scope caller never lists an msp_staff type (a
      // partner caller's explicit orgId gets no audience predicate).
      tenantCondition: and(
        eq(reports.orgId, exactOrgId),
        reportAudienceCondition(auth, reports.type),
        typePermission,
      )!,
      definitionScopePredicate: reportDefinitionScopeSqlPredicate(reports, scope),
    };
  }

  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    const authorityMap = await resolveRequestReportAuthorityMap(
      auth,
      orgIds,
      'read_history',
    );
    const scopes: LiveSiteScopeV1[] = [];
    for (const result of authorityMap.values()) {
      const scope = liveScopeOf(result);
      if (scope) scopes.push(scope);
    }
    const orgCondition = orgIds.length > 0
      ? inArray(reports.orgId, orgIds)
      : sql<unknown>`FALSE`;
    // #3198 W01: partner-owned rows join the list only for a caller who may
    // administer partner-wide state, and only on an all-orgs listing — an
    // explicit orgId (handled above) asks for one org and excludes them.
    const partnerWide = options.includePartnerOwned
      ? partnerWideListTarget(auth)
      : undefined;
    return {
      ok: true,
      tenantCondition: and(
        partnerWide
          ? or(orgCondition, partnerOwnedReportVisibility(auth))!
          : orgCondition,
        typePermission,
      )!,
      definitionScopePredicate: reportDefinitionMultiOrgScopeSqlPredicate(
        reports.orgId,
        reports,
        scopes,
        // Spread, not a trailing `undefined`: an org-axis caller's call is
        // exactly the pre-W01 three-argument call.
        ...(partnerWide ? [partnerWide] : []),
      ),
    };
  }

  // System scope (platform admin). #3198 W02 (addendum B7, ruling P9): the
  // all-orgs listing also carries partner-owned rows with a well-formed
  // partner_wide envelope; /templates (includePartnerOwned false) stays
  // org-owned only.
  const systemPartnerArm = options.includePartnerOwned
    ? systemPartnerWideListArm(auth, reports)
    : undefined;
  return {
    ok: true,
    tenantCondition: typePermission,
    definitionScopePredicate: systemPartnerArm
      ? or(unrestrictedReportDefinitionScopeSqlPredicate(reports), systemPartnerArm)!
      : unrestrictedReportDefinitionScopeSqlPredicate(reports),
  };
}

function persistedMetadataMatches(
  left: PersistedSiteScopeColumns,
  right: PersistedSiteScopeColumns,
): boolean {
  return (
    left.executionScopeVersion === right.executionScopeVersion &&
    left.executionScopeKind === right.executionScopeKind &&
    JSON.stringify(left.executionScopeSiteIds) ===
      JSON.stringify(right.executionScopeSiteIds) &&
    left.executionScopeUserId === right.executionScopeUserId &&
    left.executionScopeFingerprint === right.executionScopeFingerprint &&
    left.executionScopeCapturedAt?.getTime() ===
      right.executionScopeCapturedAt?.getTime() &&
    (left.executionScopePrincipalKind ?? null) ===
      (right.executionScopePrincipalKind ?? null)
  );
}

/**
 * The single gate every definition MUTATION goes through (PUT, DELETE,
 * reauthorize). Three outcomes:
 *
 *  - `null` — not found, not in the caller's tenancy, or the caller's live
 *    site scope no longer contains the stored one. Callers answer 404.
 *  - `SYSTEM_MANAGED` (P2-3, #4190) — the definition belongs to the platform
 *    (the weekly AI narrative). Callers answer 409. Refused HERE, from the
 *    metadata read the function already performs, so no authority is resolved
 *    and no `FOR UPDATE` lock is taken for a mutation that cannot proceed.
 *  - the locked row + scopes, for callers to mutate.
 */
async function loadLockedDefinition(
  tx: Pick<typeof db, 'select'>,
  reportId: string,
  auth: AuthContext,
  action: Exclude<ReportAction, 'read' | 'export'>,
  // Ruling P8b: a type whose read permissions the caller lacks is HIDDEN here
  // (null → 404), as it is from every read — so PUT/reauthorize/DELETE on
  // such a row answer 404, not 403 (same posture as F1's hidden rows).
  permissions: GrantedReportPermissions,
) {
  const [metadata] = await tx
    .select(reportDefinitionMetadataProjection)
    .from(reports)
    .where(tenantAuthorizedReportCondition(reportId, auth, permissions))
    .limit(1);
  if (!metadata) return null;
  // Ruling P8b, defense in depth: the tenant condition above already
  // excludes the type.
  if (reportTypeHiddenByPermission(metadata.type, permissions)) return null;
  if (reportTypeHiddenFromCaller(metadata.type, auth)) return AUDIENCE_DENIED;
  if (isSystemManagedReportDefinition(metadata)) return SYSTEM_MANAGED;

  const owner = reportOwnerOfRow(metadata);
  if (!owner) return null;
  // #3198 W01, defense in depth (see PARTNER_WIDE_DENIED): the metadata read
  // above already excludes partner-owned rows for callers without the
  // partner-wide capability; re-assert it before any authority is resolved.
  if (owner.partnerId !== undefined && !canManagePartnerWidePolicies(auth)) {
    return PARTNER_WIDE_DENIED;
  }

  const authorityResult = await resolveReportOwnerAuthority(auth, owner, action);
  if (!authorityResult.ok) return null;
  const currentScope = liveScopeOf(authorityResult);
  if (!currentScope) return null;

  const definitionScopePredicate = reportOwnerScopePredicate(
    reports,
    owner,
    currentScope,
  );
  const [locked] = await tx
    .select(reportDefinitionMetadataProjection)
    .from(reports)
    .where(
      and(
        eq(reports.id, reportId),
        reportOwnerCondition(owner),
        definitionScopePredicate,
      ),
    )
    .limit(1)
    .for('update');
  if (!locked) return null;

  try {
    const storedScope = decodeSiteScope(
      locked as PersistedSiteScopeColumns,
      decodeOwnerKey(owner),
    );
    if (!isSiteScopeSubset(storedScope, currentScope)) return null;
    return {
      metadata,
      locked,
      owner,
      storedScope,
      currentScope,
      authority: authorityResult.authority,
      definitionScopePredicate,
    };
  } catch {
    return null;
  }
}

// GET /reports - List saved reports
coreRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action),
  zValidator('query', listReportsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);
    // #3198 W03: `?ownerScope=partner` from a caller who may not see
    // partner-owned rows (an org token, a 'selected' partner user) is an empty
    // page — answered here, without a query. The SQL filter below would reach
    // the same answer through the tenant predicate; this keeps the refusal
    // independent of it.
    if (query.ownerScope === 'partner' && auth.scope !== 'system' && !partnerWideListTarget(auth)) {
      return c.json({ data: [], pagination: { page, limit, total: 0 } });
    }
    const scopeResult = await resolveDefinitionListScope(auth, query.orgId, {
      includePartnerOwned: true,
    }, c.get('permissions') as UserPermissions | undefined);
    if (!scopeResult.ok) {
      return c.json({ error: scopeResult.error }, 403);
    }

    const definitionScopePredicate = scopeResult.definitionScopePredicate;
    const conditions: SQL<unknown>[] = [definitionScopePredicate];
    if (scopeResult.tenantCondition) {
      conditions.push(scopeResult.tenantCondition);
    }

    // Additional filters
    if (query.type) {
      conditions.push(eq(reports.type, query.type));
    }

    if (query.schedule) {
      conditions.push(eq(reports.schedule, query.schedule));
    }

    // #3198 W03: owner-axis filter. Narrowing only — see the helper.
    if (query.ownerScope) {
      conditions.push(reportOwnerScopeListFilter(query.ownerScope));
    }

    // Multi-org report series W02: narrowing filters; archived children are
    // hidden by default (spec §3.6).
    if (query.series === 'only') conditions.push(isNotNull(reports.seriesId));
    if (query.series === 'exclude') conditions.push(isNull(reports.seriesId));
    if (query.includeArchived !== 'true') conditions.push(isNull(reports.archivedAt));

    const whereCondition = and(...conditions);

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(reports)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Get reports. Multi-org series W01 (spec §3.6):
    //  - orgName — LEFT join: a partner-owned row has no org (null), and an org
    //    the caller's RLS context cannot read yields null instead of dropping
    //    the row; which rows are listed is still decided by whereCondition.
    //  - lastDeliveryStatus — the newest SCHEDULED delivery outcome (manual
    //    'not_scheduled' runs and pre-W01 NULL runs are skipped), for the list's
    //    no-recipients warning. One indexed lookup per listed row
    //    (report_runs_report_id_created_at_idx); report_runs RLS applies inside.
    const reportsList = await db
      .select({
        ...getTableColumns(reports),
        orgName: organizations.name,
        lastDeliveryStatus: sql<Exclude<ReportDeliveryStatus, 'not_scheduled'> | null>`(
          SELECT ${reportRuns.deliveryStatus}
          FROM ${reportRuns}
          WHERE ${reportRuns.reportId} = ${reports.id}
            AND ${reportRuns.deliveryStatus} IN ('sent', 'partial', 'no_recipients', 'failed')
          ORDER BY ${reportRuns.createdAt} DESC, ${reportRuns.id} DESC
          LIMIT 1
        )`,
        // Partner-axis RLS: an org token's join yields null here while
        // seriesId stays set (W03's "Managed by your MSP" badge).
        seriesName: reportSeries.name,
        ...reportZoneColumns(),
      })
      .from(reports)
      .leftJoin(organizations, eq(organizations.id, reports.orgId))
      .leftJoin(partners, reportZonePartnerJoin())
      .leftJoin(reportSeries, eq(reportSeries.id, reports.seriesId))
      .where(whereCondition)
      .orderBy(desc(reports.updatedAt), desc(reports.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: reportsList.map(({ zoneOrgId, zoneOrg, zonePartnerId, zonePartner, zonePartnerSetting, ...report }) => ({
        ...report,
        // The zone "Next" is worked out in; null when the caller cannot read it.
        scheduleTimezone: reportScheduleZone({
          orgId: report.orgId, zoneOrgId, zoneOrg, zonePartnerId, zonePartner, zonePartnerSetting,
        }),
      })),
      pagination: { page, limit, total }
    });
  }
);

// GET /reports/templates - List the org's saved reports as reusable custom
// templates. Registered BEFORE /:id so the literal "templates" isn't treated as
// a report UUID — otherwise it falls through to /:id and Postgres rejects the
// `where id = 'templates'` cast with `invalid input syntax for type uuid` (500).
// The web (ReportTemplates.tsx) merges these rows with its curated defaults.
coreRoutes.get(
  '/templates',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action),
  zValidator('query', listReportsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);
    const scopeResult = await resolveDefinitionListScope(auth, query.orgId, {
      includePartnerOwned: false,
    }, c.get('permissions') as UserPermissions | undefined);
    if (!scopeResult.ok) {
      return c.json({ error: scopeResult.error }, 403);
    }

    const definitionScopePredicate = scopeResult.definitionScopePredicate;
    const conditions: SQL<unknown>[] = [definitionScopePredicate];
    if (scopeResult.tenantCondition) {
      conditions.push(scopeResult.tenantCondition);
    }
    // #3198 W03: the same owner filter as GET /reports. Narrowing only; the
    // listing is org-owned already, so 'partner' is empty by construction.
    if (query.ownerScope) {
      conditions.push(reportOwnerScopeListFilter(query.ownerScope));
    }
    // W02: an archived series child is history, not a template.
    conditions.push(isNull(reports.archivedAt));
    // W03: a series child is one org's copy of a multi-org report, not a template.
    conditions.push(isNull(reports.seriesId));
    const whereCondition = and(...conditions);

    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(reports)
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    const templates = await db
      .select()
      .from(reports)
      .where(whereCondition)
      .orderBy(desc(reports.updatedAt), desc(reports.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: templates,
      pagination: { page, limit, total },
    });
  }
);

// GET /reports/:id - Get report config
coreRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;

    // Skip non-UUID sub-paths so they don't hit the `where id = $1` uuid cast.
    // 'templates' has its own handler above; listed here as defense-in-depth in
    // case route registration order ever changes.
    if (['runs', 'data', 'generate', 'templates', 'series'].includes(reportId)) {
      return c.notFound();
    }

    // #6699 decision B: the definition and its recent runs are read-only
    // history, still shown when the owner is out of service.
    const report = await getReportWithOrgCheck(
      reportId,
      auth,
      c.get('permissions') as UserPermissions | undefined,
      'read_history',
    );
    if (!report) {
      return c.json({ error: 'Report not found' }, 404);
    }

    const authorityResult = await resolveReportOwnerAuthority(
      auth,
      report.owner,
      'read_history',
    );
    if (!authorityResult.ok || authorityResult.authority.scope.kind === 'legacy_unscoped') {
      return c.json({ error: 'Report not found' }, 404);
    }
    const runScopePredicate = reportOwnerScopePredicate(
      reportRuns,
      report.owner,
      authorityResult.authority.scope,
    );

    const { owner, ...reportRow } = report;
    const recentRunsProjection = {
        id: reportRuns.id,
        reportId: reportRuns.reportId,
        status: reportRuns.status,
        startedAt: reportRuns.startedAt,
        completedAt: reportRuns.completedAt,
        outputUrl: reportRuns.outputUrl,
        errorMessage: reportRuns.errorMessage,
        rowCount: reportRuns.rowCount,
        createdAt: reportRuns.createdAt,
        executionScopeVersion: reportRuns.executionScopeVersion,
        executionScopeKind: reportRuns.executionScopeKind,
        executionScopeSiteIds: reportRuns.executionScopeSiteIds,
        executionScopeUserId: reportRuns.executionScopeUserId,
        executionScopeFingerprint: reportRuns.executionScopeFingerprint,
        executionScopeCapturedAt: reportRuns.executionScopeCapturedAt,
        executionScopePrincipalKind: reportRuns.executionScopePrincipalKind,
    };
    // Get recent runs for this report. A partner-owned definition's run
    // predicate binds the joined `reports.partner_id` (#3198 W01), so only
    // that branch joins; the org branch is today's query unchanged.
    const recentRuns = owner.partnerId !== undefined
      ? await db
        .select(recentRunsProjection)
        .from(reportRuns)
        .innerJoin(reports, eq(reportRuns.reportId, reports.id))
        .where(and(eq(reportRuns.reportId, reportId), runScopePredicate))
        .orderBy(desc(reportRuns.createdAt))
        .limit(5)
      : await db
        .select(recentRunsProjection)
        .from(reportRuns)
        .where(and(eq(reportRuns.reportId, reportId), runScopePredicate))
        .orderBy(desc(reportRuns.createdAt))
        .limit(5);

    return c.json({
      ...reportRow,
      recentRuns
    });
  }
);

// POST /reports - Create report definition
coreRoutes.post(
  '/',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  zValidator('json', createReportSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');
    const permissions = c.get('permissions') as UserPermissions | undefined;

    if (recipientExportGateFails(data.config, permissions, auth)) {
      return c.json(RECIPIENTS_NEED_EXPORT_AND_MFA, 403);
    }

    // #3198 W01 — a partner-owned definition. partner_id is ALWAYS the
    // caller's own token partner; `data.orgId` and any client-supplied partner
    // id are never read on this branch.
    if (data.ownerScope === 'partner') {
      if (auth.scope !== 'partner' || !auth.partnerId) {
        return c.json({ error: 'partner_scope_required' }, 403);
      }
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      // #3198 W02 (ruling P13): the registry is the one list of which types
      // can run at partner scope; W01's PARTNER_SCOPE_REPORT_TYPES is retired.
      if (!reportTypeDef(data.type).supportedScopes.includes('partner')) {
        return c.json({ error: 'unsupported_report_scope', type: data.type }, 400);
      }
      // #3198 W02 (spec §2, ruling P8): a business type also needs the
      // underlying read permissions its registry entry lists — the route's
      // reports:* grant is necessary but not sufficient. After W01's pinned
      // token gates (ruling P12), before any authority lookup or write.
      if (missingReportTypePermission(data.type, permissions)) {
        return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
      }
      const partnerAuthority = await resolveRequestPartnerReportAuthority(
        auth,
        auth.partnerId,
        'write',
      );
      if (!partnerAuthority.ok && partnerAuthority.reason === 'tenant_inactive') {
        return c.json(REPORT_TENANT_INACTIVE, 403);
      }
      if (!partnerAuthority.ok) {
        return c.json(
          { error: 'Report scope is not authorized', reason: partnerAuthority.reason },
          403,
        );
      }
      const [partnerReport] = await db
        .insert(reports)
        .values({
          orgId: null,
          partnerId: auth.partnerId,
          name: data.name,
          type: data.type,
          config: data.config,
          schedule: data.schedule,
          format: data.format,
          createdBy: auth.user.id,
          ...persistedSiteScopeValues(partnerAuthority.authority),
        })
        .returning();

      writeRouteAudit(c, {
        orgId: null,
        action: 'report.create',
        resourceType: 'report',
        resourceId: partnerReport?.id,
        resourceName: partnerReport?.name,
        details: {
          type: partnerReport?.type,
          schedule: partnerReport?.schedule,
          format: partnerReport?.format,
          ownerScope: 'partner',
          partnerId: auth.partnerId,
        },
      });

      return c.json(partnerReport, 201);
    }

    // #3198 W02 (ruling P8): same per-type permission gate on the org arm.
    // Ruling F1: an org-scope caller may never create an msp_staff type.
    if (
      reportTypeHiddenFromCaller(data.type, auth)
      || missingReportTypePermission(data.type, permissions)
    ) {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }
    // Determine orgId
    let orgId = data.orgId;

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

    const authorityResult = await resolveRequestReportAuthority(
      auth,
      orgId!,
      'write',
    );
    if (!authorityResult.ok) {
      return authorityResult.reason === 'tenant_inactive'
        ? c.json(REPORT_TENANT_INACTIVE, 403)
        : c.json({ error: 'Report scope is not authorized' }, 403);
    }
    const currentScope = liveScopeOf(authorityResult);
    if (!currentScope) {
      return c.json({ error: 'Report scope is not authorized' }, 403);
    }
    if (!(await reportGroupsUsableByCaller(orgId!, data.config, auth, permissions))) {
      return c.json(REPORT_GROUP_UNAVAILABLE, 400);
    }

    const scopeValues = persistedSiteScopeValues(authorityResult.authority);
    const [report] = await db
      .insert(reports)
      .values({
        orgId: orgId!,
        name: data.name,
        type: data.type,
        config: data.config,
        schedule: data.schedule,
        format: data.format,
        createdBy: auth.user.id,
        ...scopeValues,
      })
      .returning();

    writeRouteAudit(c, {
      orgId: report?.orgId ?? orgId ?? auth.orgId,
      action: 'report.create',
      resourceType: 'report',
      resourceId: report?.id,
      resourceName: report?.name,
      details: { type: report?.type, schedule: report?.schedule, format: report?.format }
    });

    return c.json(report, 201);
  }
);

// PUT /reports/:id - Update report
coreRoutes.put(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  zValidator('json', updateReportSchema),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;
    // `orgId` is accepted-and-ignored for an org-owned row (the web builder
    // sends it on every save) and refused on a partner-owned one below; it is
    // never an update. `ownerScope` never reaches here (schema: z.never()).
    const { orgId: bodyOrgId, ownerScope: _ownerScope, ...data } = c.req.valid('json');
    const permissions = c.get('permissions') as UserPermissions | undefined;

    if (data.config !== undefined && recipientExportGateFails(data.config, permissions, auth)) {
      return c.json(RECIPIENTS_NEED_EXPORT_AND_MFA, 403);
    }

    if (Object.keys(data).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (data.name !== undefined) updates.name = data.name;
    if (data.schedule !== undefined) updates.schedule = data.schedule;
    if (data.format !== undefined) updates.format = data.format;

    const mutation = await db.transaction(async (tx) => {
      const locked = await loadLockedDefinition(
        tx,
        reportId,
        auth,
        'write',
        permissions,
      );
      if (locked === SYSTEM_MANAGED) return SYSTEM_MANAGED;
      if (locked === PARTNER_WIDE_DENIED) return PARTNER_WIDE_DENIED;
      if (locked === AUDIENCE_DENIED) return TYPE_PERMISSION_DENIED;
      if (!locked) return null;
      // Multi-org report series W02 (spec §3.3 "Child writers"): a child's
      // shared fields belong to its series; only recipient overrides and
      // Detach change a child outside the reconciler.
      const managingSeriesId = locked.locked.seriesId;
      if (managingSeriesId) return { seriesManaged: managingSeriesId };
      // #3198 W01: ownership is immutable. The report_schedule_recipients /
      // service_deliverables composite FKs are ON UPDATE NO ACTION, so flipping
      // the axis would 23503 anyway — refuse it as what it is.
      if (locked.owner.partnerId !== undefined && bodyOrgId !== undefined) {
        return OWNERSHIP_IMMUTABLE;
      }
      // #3198 W02 (ruling P8). Any edit — a config edit can redirect
      // `emailRecipients` — needs the STORED type's underlying read
      // permissions, exactly as creating it did. After the row is authorized,
      // so the 403 never discloses a definition the caller cannot see.
      // Defense in depth since ruling P8b: loadLockedDefinition already HIDES
      // such a row (404).
      if (missingReportTypePermission(locked.locked.type, permissions)) {
        return TYPE_PERMISSION_DENIED;
      }
      if (await isPortalSelfServiceLocked(tx, locked.locked)) {
        return PORTAL_SELF_SERVICE;
      }
      // #3198 W02 (ruling P15). The body carries no `type`, so the schema layer
      // could only check the shared builder keys; the STORED row's type picks
      // the schema here. Only after the row is authorized and locked, so a
      // validation 400 never discloses a definition the caller cannot see.
      if (data.config !== undefined) {
        const typed = parseStoredReportConfig(locked.locked.type, data.config);
        if (!typed.success) {
          return {
            invalidConfig: formatZodError({
              issues: typed.error.issues.map((issue) => ({ ...issue, path: ['config', ...issue.path] })),
            }),
          };
        }
        // #13138: the caller's own read of every named device group, on the
        // locked row's organization. A partner-owned row never reaches a
        // generator with groups (the preflight refuses them).
        if (
          locked.owner.orgId !== undefined
          && !(await reportGroupsUsableByCaller(locked.owner.orgId, typed.data, auth, permissions, tx))
        ) {
          return GROUP_UNAVAILABLE;
        }
        updates.config = typed.data;
        // A change to who receives the report makes the caller its execution
        // user (recipientRestamp.ts); the row is already locked above.
        const [storedConfig] = await tx
          .select({ config: reports.config })
          .from(reports)
          .where(eq(reports.id, reportId))
          .limit(1);
        if (
          emailRecipientSetChanged(
            reportConfigEmailRecipients(storedConfig?.config),
            reportConfigEmailRecipients(typed.data),
          )
          && callerMaySetEmailRecipients(auth, permissions)
        ) {
          const stamp = recipientChangeStamp(
            locked.authority,
            locked.storedScope,
            locked.locked.executionScopePrincipalKind,
          );
          if (stamp) Object.assign(updates, stamp);
        }
      }

      const effectiveScope = intersectSiteScopes(
        locked.storedScope,
        locked.currentScope,
      );
      if (!effectiveScope) return null;

      const [updated] = await tx
        .update(reports)
        .set(updates)
        .where(
          and(
            eq(reports.id, reportId),
            reportOwnerCondition(locked.owner),
            locked.definitionScopePredicate,
          ),
        )
        .returning();
      if (!updated) return null;
      return { updated, locked: locked.locked };
    });

    if (mutation === SYSTEM_MANAGED) {
      return c.json(SYSTEM_MANAGED_REPORT, 409);
    }
    if (mutation === PARTNER_WIDE_DENIED) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (mutation === OWNERSHIP_IMMUTABLE) {
      return c.json({ error: 'report_ownership_immutable' }, 400);
    }
    if (mutation === TYPE_PERMISSION_DENIED) {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }
    if (mutation === PORTAL_SELF_SERVICE) {
      return c.json(PORTAL_SELF_SERVICE_REPORT, 409);
    }
    if (mutation === GROUP_UNAVAILABLE) {
      return c.json(REPORT_GROUP_UNAVAILABLE, 400);
    }
    if (!mutation) {
      return c.json(REPORT_NOT_FOUND, 404);
    }
    if ('seriesManaged' in mutation) {
      // Only ever set from a truthy series id (see the locked-row check).
      return c.json(seriesManagedRefusal(mutation.seriesManaged as string), 409);
    }
    if ('invalidConfig' in mutation && mutation.invalidConfig) {
      return c.json(mutation.invalidConfig satisfies ValidationErrorBody, 400);
    }
    writeRouteAudit(c, {
      orgId: mutation.locked.orgId,
      action: 'report.update',
      resourceType: 'report',
      resourceId: mutation.updated.id,
      resourceName: mutation.updated.name,
      details: mutation.locked.partnerId
        ? { changedFields: Object.keys(data), partnerId: mutation.locked.partnerId }
        : { changedFields: Object.keys(data) }
    });

    return c.json(mutation.updated);
  }
);

// POST /reports/:id/reauthorize - Explicitly replace stored scope provenance
coreRoutes.post(
  '/:id/reauthorize',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;
    const permissions = c.get('permissions') as UserPermissions | undefined;

    const result = await db.transaction(async (tx) => {
      const locked = await loadLockedDefinition(
        tx,
        reportId,
        auth,
        'write',
        permissions,
      );
      if (locked === SYSTEM_MANAGED) return { kind: 'system_managed' as const };
      if (locked === PARTNER_WIDE_DENIED) return { kind: 'partner_wide_denied' as const };
      if (locked === AUDIENCE_DENIED) return { kind: 'type_permission_denied' as const };
      if (!locked) return { kind: 'not_found' as const };
      if (locked.locked.seriesId) {
        return { kind: 'series_managed' as const, seriesId: locked.locked.seriesId };
      }
      // #3198 W02 (rulings P8, T11b). Reauthorize re-stamps the CALLER as the
      // execution user, so it needs the stored type's underlying read
      // permissions exactly as PUT does. After the row is authorized, so the
      // 403 never discloses a definition the caller cannot see. Defense in
      // depth since ruling P8b: loadLockedDefinition already hides it (404).
      if (missingReportTypePermission(locked.locked.type, permissions)) {
        return { kind: 'type_permission_denied' as const };
      }

      if (
        locked.storedScope.kind === 'legacy_unscoped' &&
        locked.currentScope.kind !== 'unrestricted'
      ) {
        return { kind: 'not_found' as const };
      }

      if (
        !persistedMetadataMatches(
          locked.metadata as PersistedSiteScopeColumns,
          locked.locked as PersistedSiteScopeColumns,
        )
      ) {
        return { kind: 'changed' as const };
      }

      const scopeValues = persistedSiteScopeValues(locked.authority);
      const [updated] = await tx
        .update(reports)
        .set({
          ...scopeValues,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(reports.id, reportId),
            reportOwnerCondition(locked.owner),
            locked.definitionScopePredicate,
          ),
        )
        .returning();

      return updated
        ? { kind: 'updated' as const, updated }
        : { kind: 'changed' as const };
    });

    if (result.kind === 'series_managed') {
      return c.json(seriesManagedRefusal(result.seriesId), 409);
    }
    if (result.kind === 'system_managed') {
      // The reason this route in particular must refuse: the update below
      // stamps `persistedSiteScopeValues`, whose principal_kind is ALWAYS
      // 'user'. Letting it through would silently convert a system-managed
      // definition into a human-owned one — and the scheduled-report worker's
      // system-principal refusal would stop protecting it.
      return c.json(SYSTEM_MANAGED_REPORT, 409);
    }
    if (result.kind === 'partner_wide_denied') {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (result.kind === 'type_permission_denied') {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }
    if (result.kind === 'not_found') {
      return c.json(REPORT_NOT_FOUND, 404);
    }
    if (result.kind === 'changed') {
      return c.json({ error: 'Report scope changed', code: 'SCOPE_CHANGED' }, 409);
    }

    writeRouteAudit(c, {
      orgId: result.updated.orgId,
      action: 'report.reauthorize',
      resourceType: 'report',
      resourceId: result.updated.id,
      resourceName: result.updated.name,
      ...(result.updated.partnerId ? { details: { partnerId: result.updated.partnerId } } : {}),
    });
    return c.json(result.updated);
  },
);

// POST /reports/:id/detach — Multi-org report series W02 (spec §3.6, D5).
// Turns a series child into a standalone org report: clears series_id (no
// series revision bump), un-targets the org so the reconciler never mints a
// replacement, and keeps its current customers receiving it (finishDetach).
coreRoutes.post(
  '/:id/detach',
  requireScope('partner'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;
    const permissions = c.get('permissions') as UserPermissions | undefined;
    try {
      if (!seriesWriteAllowed(auth)) {
        throw new ReportSeriesError('series_write_denied', 403, { message: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
      }
      const detached = await db.transaction(async (tx) => {
        // Authorization + which series, read WITHOUT a lock. Detach does not
        // read or change the child's execution scope, so it deliberately does
        // not go through loadLockedDefinition (whose scope decode 404s a
        // blocked_no_authority child with an all-NULL scope — the very child
        // an operator most needs to detach). Tenant, type-permission, audience
        // and system-managed checks are the same ones that loader applies.
        const [meta] = await tx
          .select(reportDefinitionMetadataProjection)
          .from(reports)
          .where(tenantAuthorizedReportCondition(reportId, auth, permissions))
          .limit(1);
        if (
          !meta
          || reportTypeHiddenByPermission(meta.type, permissions)
          || reportTypeHiddenFromCaller(meta.type, auth)
          || isSystemManagedReportDefinition(meta)
        ) {
          return null;
        }
        if (!meta.seriesId || !meta.orgId || meta.archivedAt !== null) {
          throw new ReportSeriesError('report_not_series_child', 409);
        }
        // Lock order: series row, THEN child row (see detachSeriesChild).
        const { row, recipients } = await detachSeriesChild(
          tx,
          { seriesId: meta.seriesId, orgId: meta.orgId, reportId },
          auth,
        );
        return { row, seriesId: meta.seriesId, orgId: meta.orgId, recipients };
      });
      if (!detached) return c.json(REPORT_NOT_FOUND, 404);
      writeRouteAudit(c, {
        orgId: detached.orgId,
        action: 'report.detach',
        resourceType: 'report',
        resourceId: detached.row.id,
        resourceName: detached.row.name,
        details: {
          seriesId: detached.seriesId,
          recipientsMaterialized: detached.recipients.added,
          removeOverridesDropped: detached.recipients.removedDropped,
        },
      });
      return c.json(detached.row);
    } catch (err) {
      return seriesErrorResponse(c, err);
    }
  },
);

// DELETE /reports/:id - Delete report
coreRoutes.delete(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_DELETE.resource, PERMISSIONS.REPORTS_DELETE.action),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;

    const deleted = await db.transaction(async (tx) => {
      const locked = await loadLockedDefinition(
        tx,
        reportId,
        auth,
        'delete',
        c.get('permissions') as UserPermissions | undefined,
      );
      if (locked === SYSTEM_MANAGED) return SYSTEM_MANAGED;
      if (locked === PARTNER_WIDE_DENIED) return PARTNER_WIDE_DENIED;
      if (locked === AUDIENCE_DENIED) return AUDIENCE_DENIED;
      if (!locked) return null;
      // Exclude the org from the series (or detach it) instead: a deleted
      // child would be re-created by the next reconcile.
      if (locked.locked.seriesId) {
        return { kind: 'series_managed' as const, seriesId: locked.locked.seriesId };
      }

      if (await isPortalSelfServiceLocked(tx, locked.locked)) {
        return { kind: PORTAL_SELF_SERVICE };
      }

      await tx
        .delete(reportRuns)
        .where(eq(reportRuns.reportId, reportId));

      const deletedRows = await tx
        .delete(reports)
        .where(
          and(
            eq(reports.id, reportId),
            reportOwnerCondition(locked.owner),
            locked.definitionScopePredicate,
          ),
        )
        .returning();
      if (deletedRows.length !== 1) {
        throw new Error('REPORT_DELETE_SCOPE_CHANGED');
      }
      return { kind: 'deleted' as const, report: deletedRows[0]! };
    }).catch((error) => {
      if (
        error instanceof Error &&
        error.message === 'REPORT_DELETE_SCOPE_CHANGED'
      ) {
        return null;
      }
      throw error;
    });

    if (deleted === SYSTEM_MANAGED) {
      return c.json(SYSTEM_MANAGED_REPORT, 409);
    }
    if (deleted === PARTNER_WIDE_DENIED) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }
    if (deleted === AUDIENCE_DENIED) {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }
    if (deleted?.kind === 'series_managed') {
      return c.json(seriesManagedRefusal(deleted.seriesId), 409);
    }
    if (deleted?.kind === PORTAL_SELF_SERVICE) {
      return c.json(PORTAL_SELF_SERVICE_REPORT, 409);
    }
    if (!deleted) {
      return c.json(REPORT_NOT_FOUND, 404);
    }
    writeRouteAudit(c, {
      orgId: deleted.report.orgId,
      action: 'report.delete',
      resourceType: 'report',
      resourceId: deleted.report.id,
      resourceName: deleted.report.name,
      ...(deleted.report.partnerId ? { details: { partnerId: deleted.report.partnerId } } : {}),
    });

    return c.json({ success: true });
  }
);
