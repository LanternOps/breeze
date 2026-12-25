import { Hono } from 'hono';
import { reportRunOwnerColumns } from '../../services/reportRunOwner';
import { zValidator } from '../../lib/validation';
import { and, eq, or, sql, desc, inArray, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import { organizations, reports, reportRuns, reportSeries } from '../../db/schema';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { auditSensitiveRead } from '../../services/sensitiveReadAudit';
import { loadReportBrandingForOrg } from '../../services/reportBranding';
import { PERMISSIONS } from '../../services/permissions';
import { canManagePartnerWidePolicies } from '../../services/partnerWideAccess';
import {
  assertReportExecutionPreflight,
  generateReport,
  previousBaselineFor,
  StoredArtifactOnlyReportError,
  UnexecutableReportScopeError,
  UnsupportedReportScopeError,
  type ReportResult,
} from '../../services/reportGenerationService';
import { reportScopeFromAuthority } from '../../services/reportScope';
import { reportGroupIds, resolveReportDeviceGroups } from '../../services/reportDeviceGroups';
import { REPORT_GROUP_UNAVAILABLE_MESSAGE, ReportDeviceGroupUnavailableError, ReportTooManyRowsError } from '../../services/reportErrors';
import {
  missingReportTypePermission,
  reportAudienceCondition,
  reportTypeHiddenFromCaller,
  reportTypePermissionCondition,
  REPORT_TYPE_PERMISSION_DENIED,
} from '../../services/reportTypePermissions';
import type { UserPermissions } from '../../services/permissions';
import {
  isTicketSlaPerformanceSummary,
  REPORT_NOTE_HEADER,
  REPORT_NOTE_PDF_TOO_LARGE,
  reportDeviceGroupNotes,
  reportRunRowsToCsv,
  reportTooLargeForPdf,
  rowsToXlsx,
  sheetsToXlsx,
  ticketSlaPerformanceSheets,
  XLSX_MIME_TYPE,
  XlsxLimitError,
  type XlsxSheet,
} from '@breeze/shared';
import {
  getPagination, getReportWithOrgCheck, getReportRunWithOrgCheck, isPortalSelfServiceLocked,
  isSystemManagedReportDefinition, PARTNER_OWNED_REPORT, partnerOwnedReportVisibility,
  partnerWideListTarget,
  systemPartnerWideListArm,
  PORTAL_SELF_SERVICE_REPORT,
  REPORT_TENANT_INACTIVE,
  resolveOrgReportAuthority,
} from './helpers';
import { downloadQuerySchema, listRunsSchema } from './schemas';
// Execution plane W05 (spec §6.3) — attach an analysis artifact by reference.
import { z } from 'zod';
import {
  decodeSiteScope,
  intersectSiteScopes,
  isSiteScopeSubset,
  persistedSiteScopeValues,
  reportRunMultiOrgScopeSqlPredicate,
  reportRunScopeSqlPredicate,
  resolveRequestPartnerReportAuthority,
  resolveRequestReportAuthority,
  resolveRequestReportAuthorityMap,
  siteScopeFingerprint,
  unrestrictedReportRunScopeSqlPredicate,
  type LiveSiteScopeV1,
  type PersistedSiteScopeColumns,
  type ReportExecutionAuthority,
  type ReportOwner,
} from '../../services/siteScope';

export const runsRoutes = new Hono();

runsRoutes.use('*', authMiddleware);

function asStoredReportResult(value: unknown): ReportResult | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.rows !== undefined && !Array.isArray(candidate.rows)) return null;
  if (
    candidate.summary !== undefined
    && (candidate.summary === null || typeof candidate.summary !== 'object' || Array.isArray(candidate.summary))
  ) {
    return null;
  }
  return candidate as ReportResult;
}

function hasMeaningfulReportContent(result: ReportResult): boolean {
  const hasRows = Array.isArray(result.rows) && result.rows.length > 0;
  const hasSummary = result.summary !== undefined && Object.keys(result.summary).length > 0;
  return hasRows || hasSummary;
}

// POST /reports/:id/generate - Generate report now
runsRoutes.post(
  '/:id/generate',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  async (c) => {
    const auth = c.get('auth');
    const reportId = c.req.param('id')!;
    const permissions = c.get('permissions') as UserPermissions | undefined;

    // Ruling P8b: a type whose read permissions the caller lacks is hidden by
    // the loader, so generate-by-id on it answers 404 (not the 403 below).
    // #6699 decision B: loaded as 'read_history' so an out-of-service owner
    // gets the explicit tenant_inactive 403 below; the live 'read' resolution
    // below is what refuses it.
    const report = await getReportWithOrgCheck(reportId, auth, permissions, 'read_history');
    if (!report) {
      return c.json({ error: 'Report not found' }, 404);
    }

    // P2-3 (#4190) — a system-managed definition has NO acting user to execute
    // as, and the agent scheduler owns when it runs. Refused before the
    // authority resolution below, which would otherwise resolve the CALLER as
    // the principal for a report they do not own. 409, not 403: the caller's
    // permissions are fine (they can read and download this very report) —
    // it is the report that cannot be generated on request.
    if (isSystemManagedReportDefinition(report)) {
      return c.json({ error: 'system_managed_report' }, 409);
    }

    // #3198 W02 (spec §2, ruling P8): a business type also needs the
    // underlying read permissions its registry entry lists — before any
    // authority lookup or run row. Defense in depth since ruling P8b (the
    // loader above already hid the row).
    if (missingReportTypePermission(report.type, permissions)) {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }
    // Ruling F1, defense in depth: getReportWithOrgCheck already hides an
    // msp_staff type from an org-scope caller (404 above).
    if (reportTypeHiddenFromCaller(report.type, auth)) {
      return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
    }

    // #3198 — the owner axis decides the live resolver, the scope decode,
    // the preflight and the generator's scope below.
    const owner: ReportOwner = report.owner;
    if (owner.partnerId !== undefined) {
      // Defense in depth: getReportWithOrgCheck already returns null for a
      // partner-owned row unless the caller may administer partner-wide state.
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: 'Report not found' }, 404);
      }
    } else if (await isPortalSelfServiceLocked(db, report)) {
      // #4562 W10 — the canonical customer-portal definition is generated only
      // by the customer, under a `portal_user` authority that is always
      // org-unrestricted. A run created HERE would carry this caller's
      // (possibly site-restricted) scope and still be listed by the portal as
      // the customer's own report. Refused while the portal exposes reports.
      // (A partner-owned row is never the portal's definition.)
      return c.json(PORTAL_SELF_SERVICE_REPORT, 409);
    }

    const liveResult = owner.partnerId !== undefined
      ? await resolveRequestPartnerReportAuthority(auth, owner.partnerId, 'read')
      : await resolveRequestReportAuthority(auth, owner.orgId, 'read');
    if (!liveResult.ok && liveResult.reason === 'tenant_inactive') {
      return c.json(REPORT_TENANT_INACTIVE, 403);
    }
    if (!liveResult.ok || liveResult.authority.scope.kind === 'legacy_unscoped') {
      return c.json({ error: 'Access to report scope denied' }, 403);
    }

    let executionAuthority: ReportExecutionAuthority;
    try {
      const persistedScope = decodeSiteScope(
        report as unknown as PersistedSiteScopeColumns,
        // An org owner decodes under its bare org id (the pre-W01 call); only
        // the ReportOwner form can decode a partner_wide envelope.
        owner.partnerId !== undefined ? owner : owner.orgId,
      );
      const effectiveScope = intersectSiteScopes(
        persistedScope,
        liveResult.authority.scope,
      );
      if (
        !effectiveScope
        || effectiveScope.kind === 'legacy_unscoped'
        || (effectiveScope.kind === 'restricted' && effectiveScope.siteIds.length === 0)
      ) {
        return c.json({ error: 'Access to report scope denied' }, 403);
      }
      executionAuthority = {
        principalKind: 'user',
        scope: effectiveScope,
        principalUserId: liveResult.authority.principalUserId,
        capturedAt: liveResult.authority.capturedAt,
        fingerprint: siteScopeFingerprint(effectiveScope),
      };
    } catch {
      return c.json({ error: 'Report not found' }, 404);
    }

    const config = (report.config ?? {}) as Record<string, unknown>;
    try {
      // The type rides along so a stored partner-scope config its own type
      // rejects is refused here (ruling T3e), before a run row exists.
      assertReportExecutionPreflight(owner, config, executionAuthority, report.type);
    } catch (error) {
      if (error instanceof UnexecutableReportScopeError) {
        return c.json({ error: 'Access to report scope denied' }, 403);
      }
      throw error;
    }

    // #13138: a deleted or unreadable device group is refused before a run row
    // exists (the generator checks again; this keeps the history clean). The
    // preflight above has already refused groups on a partner owner.
    const groupIds = reportGroupIds(config);
    if (groupIds.length > 0 && owner.orgId !== undefined) {
      try {
        await resolveReportDeviceGroups(owner.orgId, groupIds, executionAuthority.scope);
      } catch (error) {
        if (error instanceof ReportDeviceGroupUnavailableError) {
          return c.json({ error: error.code, message: REPORT_GROUP_UNAVAILABLE_MESSAGE }, 409);
        }
        throw error;
      }
    }

    // Create a new report run. Multi-org series W01 (spec §3.2): this route
    // never emails, so a manual run of a SCHEDULED definition is recorded as
    // 'not_scheduled' — distinct from the schedule's own deliveries, which the
    // list's latest-delivery warning reads. A one-time definition has no
    // schedule to contrast with and stays NULL.
    const deliveryStatus = report.schedule && report.schedule !== 'one_time'
      ? ('not_scheduled' as const)
      : null;
    const [run] = await db
      .insert(reportRuns)
      .values({
        reportId: report.id,
        ...reportRunOwnerColumns(report),
        status: 'pending',
        startedAt: new Date(),
        requestedByKind: 'user',
        requestedByUserId: auth.user.id,
        requestedByPortalUserId: null,
        deliveryStatus,
        ...persistedSiteScopeValues(executionAuthority),
      })
      .returning();

    if (!run) {
      return c.json({ error: 'Failed to create report run' }, 500);
    }

    // A partner-owned run has no org to attribute and must not borrow one
    // (core.ts create precedent): orgId null + details.partnerId.
    writeRouteAudit(c, {
      orgId: owner.orgId ?? null,
      action: 'report.generate',
      resourceType: 'report_run',
      resourceId: run.id,
      resourceName: report.name,
      details: owner.partnerId !== undefined
        ? { reportId: report.id, partnerId: owner.partnerId }
        : { reportId: report.id }
    });

    await db
      .update(reports)
      .set({ lastGeneratedAt: new Date(), updatedAt: new Date() })
      .where(eq(reports.id, reportId));

    try {
      // Partner owner: the org list is resolved LIVE, in this request's DB
      // context (runInReportScope, ruling P6). A mismatch between the owner
      // axis and the authority throws ReportScopeMismatchError — recorded on
      // the run below like any other failure.
      // One savepoint around generation and the completed update: if report SQL
      // fails, it rolls back so the mark-failed update in the catch can still run
      // in a live transaction (#11203).
      await withDbTransaction(async () => {
        const scope = await reportScopeFromAuthority(owner, executionAuthority);
        const result = await generateReport(
          report.type,
          scope,
          config,
          executionAuthority,
          // "Generate now" on a saved definition: see ReportRunOrigin (#12048).
          { origin: 'on_demand' },
        );
        const previous = await previousBaselineFor(
          report.id,
          executionAuthority.fingerprint,
        );
        if (previous) result.previous = previous;
        const rowCount = result.rowCount ?? (Array.isArray(result.rows) ? result.rows.length : 0);
        await db
          .update(reportRuns)
          .set({
            status: 'completed',
            completedAt: new Date(),
            outputUrl: `/api/reports/runs/${run.id}/download`,
            result,
            rowCount
          })
          .where(eq(reportRuns.id, run.id));
      });
      return c.json({ message: 'Report generated', runId: run.id, status: 'completed' });
    } catch (err) {
      await db
        .update(reportRuns)
        .set({
          status: 'failed',
          completedAt: new Date(),
          // #3198 — same stable reason the schedule worker records.
          errorMessage: err instanceof UnsupportedReportScopeError
            ? 'unsupported_report_scope'
            // #13138: the schedule worker's reason for the same refusal.
            : err instanceof ReportDeviceGroupUnavailableError
              ? 'scope_group_unavailable'
              : err instanceof Error ? err.message : 'Failed to generate report'
        })
        .where(eq(reportRuns.id, run.id));
      // P2-3 (#4190) — belt to the braces of the `isSystemManagedReportDefinition`
      // gate above, which today refuses every stored-artifact type before this
      // point (its `type` leg matches `ai_org_narrative` regardless of
      // principal). Kept so a FUTURE stored-artifact type that is not
      // system-managed surfaces as a 409 the first time someone presses
      // Generate, instead of a 500 with "Invalid report type" in the run row.
      if (err instanceof StoredArtifactOnlyReportError) {
        return c.json({ error: 'stored_artifact_only' }, 409);
      }
      // #13138: a group became unavailable between the check above and generation.
      if (err instanceof ReportDeviceGroupUnavailableError) {
        return c.json({ error: err.code, message: REPORT_GROUP_UNAVAILABLE_MESSAGE, runId: run.id }, 409);
      }
      // #14914: refused by its row count; the run row carries the same message.
      if (err instanceof ReportTooManyRowsError) {
        return c.json({ error: err.message, code: err.code, runId: run.id }, 409);
      }
      // #3198 — a definition whose type cannot run under its owner axis (an
      // org-only type stored under the partner axis). The run row records the
      // stable code; the caller gets 400.
      if (err instanceof UnsupportedReportScopeError) {
        return c.json({ error: 'unsupported_report_scope', type: report.type, runId: run.id }, 400);
      }
      // The ambient DB context or the authority cannot see the owner's scope
      // (ReportScopeMismatchError is a subclass, ruling P11): an access outcome.
      if (err instanceof UnexecutableReportScopeError) {
        return c.json({ error: 'Access to report scope denied', runId: run.id }, 403);
      }
      return c.json({ message: 'Report generation failed', runId: run.id, status: 'failed' }, 500);
    }
  }
);

// GET /reports/runs - List recent report runs
runsRoutes.get(
  '/runs',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action),
  zValidator('query', listRunsSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const conditions: SQL<unknown>[] = [];
    let runScopePredicate: SQL<unknown>;
    // Ruling P8b: every scope loses the types whose underlying read
    // permissions the caller lacks.
    const typePermission = reportTypePermissionCondition(
      c.get('permissions') as UserPermissions | undefined,
      reports.type,
    );
    if (typePermission) conditions.push(typePermission);

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      // #6771: an org token may only name its own org.
      if (query.orgId && query.orgId !== auth.orgId) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      // #6699 decision B: listing runs is read-only history.
      const result = await resolveRequestReportAuthority(auth, auth.orgId, 'read_history');
      if (!result.ok || result.authority.scope.kind === 'legacy_unscoped') {
        return c.json({ data: [], pagination: { page, limit, total: 0 } });
      }
      conditions.push(eq(reports.orgId, auth.orgId));
      // Ruling F1: an org-scope caller never lists a run of an msp_staff type.
      const audience = reportAudienceCondition(auth, reports.type);
      if (audience) conditions.push(audience);
      runScopePredicate = reportRunScopeSqlPredicate(
        reportRuns,
        result.authority.scope,
      );
    } else if (auth.scope === 'partner' && query.orgId) {
      // #6771: a single-org run listing — the ONLY way a partner lists an
      // out-of-service org's runs (served from the verified report-history
      // reach by resolveOrgReportAuthority; the unfiltered listing below stays
      // active-only). Org-owned runs only, like GET /reports?orgId=.
      const result = await resolveOrgReportAuthority(auth, query.orgId, 'read_history');
      if (!result.ok || result.authority.scope.kind === 'legacy_unscoped') {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      conditions.push(eq(reports.orgId, query.orgId));
      runScopePredicate = reportRunScopeSqlPredicate(reportRuns, result.authority.scope);
    } else if (auth.scope === 'partner') {
      const orgIds = auth.accessibleOrgIds ?? [];
      const authorityMap = await resolveRequestReportAuthorityMap(
        auth,
        orgIds,
        'read_history',
      );
      const scopes: LiveSiteScopeV1[] = [];
      for (const result of authorityMap.values()) {
        if (result.ok && result.authority.scope.kind !== 'legacy_unscoped') {
          scopes.push(result.authority.scope);
        }
      }
      const orgCondition = orgIds.length > 0
        ? inArray(reports.orgId, orgIds)
        : sql<unknown>`FALSE`;
      // #3198 W01: partner-owned runs join the list only for a caller who may
      // administer partner-wide state (same rule as the definition list).
      const partnerWide = partnerWideListTarget(auth);
      conditions.push(
        partnerWide
          ? or(orgCondition, partnerOwnedReportVisibility(auth))!
          : orgCondition,
      );
      runScopePredicate = reportRunMultiOrgScopeSqlPredicate(
        reports.orgId,
        reportRuns,
        scopes,
        // Spread, not a trailing `undefined`: an org-axis caller's call is
        // exactly the pre-W01 three-argument call.
        ...(partnerWide ? [partnerWide] : []),
      );
    } else if (query.orgId) {
      // System scope, single org (#6771 parity with GET /reports?orgId=).
      conditions.push(eq(reports.orgId, query.orgId));
      runScopePredicate = unrestrictedReportRunScopeSqlPredicate(reportRuns);
    } else {
      // System scope. #3198 W02 (addendum B7, ruling P9): partner-owned runs
      // with a well-formed partner_wide envelope list too (the run carries its
      // own envelope; the owner is the joined report's partner_id).
      const systemPartnerArm = systemPartnerWideListArm(auth, reportRuns);
      runScopePredicate = systemPartnerArm
        ? or(unrestrictedReportRunScopeSqlPredicate(reportRuns), systemPartnerArm)!
        : unrestrictedReportRunScopeSqlPredicate(reportRuns);
    }

    conditions.push(runScopePredicate);

    // Additional filters
    if (query.reportId) {
      conditions.push(eq(reportRuns.reportId, query.reportId));
    }

    if (query.status) {
      conditions.push(eq(reportRuns.status, query.status));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .where(whereCondition);
    const total = Number(countResult[0]?.count ?? 0);

    // Get runs with report info. Multi-org series W01 (spec §3.6): the owning
    // org (LEFT join — a partner-owned definition has none) and the run's
    // delivery summary.
    const runsList = await db
      .select({
        id: reportRuns.id,
        reportId: reportRuns.reportId,
        status: reportRuns.status,
        startedAt: reportRuns.startedAt,
        completedAt: reportRuns.completedAt,
        outputUrl: reportRuns.outputUrl,
        errorMessage: reportRuns.errorMessage,
        rowCount: reportRuns.rowCount,
        createdAt: reportRuns.createdAt,
        reportName: reports.name,
        reportType: reports.type,
        orgId: reports.orgId,
        orgName: organizations.name,
        seriesId: reports.seriesId,
        seriesName: reportSeries.name,
        deliveryStatus: reportRuns.deliveryStatus,
        recipientCount: reportRuns.recipientCount
      })
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .leftJoin(organizations, eq(organizations.id, reports.orgId))
      .leftJoin(reportSeries, eq(reportSeries.id, reports.seriesId))
      .where(whereCondition)
      .orderBy(desc(reportRuns.createdAt), desc(reportRuns.id))
      .limit(limit)
      .offset(offset);

    return c.json({
      data: runsList,
      pagination: { page, limit, total }
    });
  }
);

// GET /reports/runs/:id/download - Download a completed run's stored snapshot
runsRoutes.get(
  '/runs/:id/download',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', downloadQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('id')!;
    const { format: requestedFormat } = c.req.valid('query');

    const access = await getReportRunWithOrgCheck(
      runId,
      auth,
      'export',
      c.get('permissions') as UserPermissions | undefined,
    );
    if (!access) {
      return c.json({ error: 'Report run not found' }, 404);
    }

    const [row] = await db
      .select({
        id: reportRuns.id,
        reportId: reportRuns.reportId,
        orgId: reports.orgId,
        partnerId: reports.partnerId,
        status: reportRuns.status,
        result: reportRuns.result,
        reportType: reports.type,
        reportName: reports.name,
        reportFormat: reports.format,
        executionScopeVersion: reportRuns.executionScopeVersion,
        executionScopeKind: reportRuns.executionScopeKind,
        executionScopeSiteIds: reportRuns.executionScopeSiteIds,
        executionScopeUserId: reportRuns.executionScopeUserId,
        executionScopeFingerprint: reportRuns.executionScopeFingerprint,
        executionScopeCapturedAt: reportRuns.executionScopeCapturedAt,
        executionScopePrincipalKind: reportRuns.executionScopePrincipalKind,
      })
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .where(and(
        eq(reportRuns.id, runId),
        access.ownerCondition,
        access.runScopePredicate,
      ))
      .limit(1);

    if (!row || !runPayloadMatchesAuthority(row, access.owner, access.authority.scope)) {
      return c.json({ error: 'Report run not found' }, 404);
    }
    if (row.status !== 'completed') {
      return c.json({ error: 'Report run is not completed' }, 409);
    }

    const result = asStoredReportResult(row?.result);
    const rows = Array.isArray(result?.rows) ? result.rows : [];
    let format = requestedFormat ?? row?.reportFormat ?? 'csv';
    // #14914: the browser would build this PDF, so the row limit is applied
    // before the rows leave as a snapshot. The page shows a note for the header.
    if (format === 'pdf' && reportTooLargeForPdf(row.reportType, rows.length)) {
      format = 'csv';
      c.header(REPORT_NOTE_HEADER, REPORT_NOTE_PDF_TOO_LARGE);
    }
    const dateStr = new Date().toISOString().split('T')[0];
    const baseName = `${row?.reportType ?? 'report'}-report-${dateStr}`;

    // PDF / JSON: hand the snapshot to the client to render (avoids a server PDF engine).
    if (format === 'pdf' || format === 'json') {
      if (!result || !hasMeaningfulReportContent(result)) {
        return c.json({ error: 'Report run has no result data to download' }, 409);
      }
      // #12048: a browser export by org-scoped staff cannot read
      // GET /orgs/partners/me (partner scope), so its PDF came out A4 with no
      // logo. For an org-owned report, ship the branding the server-rendered
      // PDFs already use. `row.orgId` comes from the access-checked join above,
      // never from the request, and the loader hops through the caller's own
      // RLS before its partner read. PDF only: JSON is a raw snapshot export.
      const branding = format === 'pdf' && row.orgId
        ? await loadReportBrandingForOrg(row.orgId).catch((err) => {
          console.warn('[reports] branding for browser PDF export failed; exporting unbranded', { runId, err });
          return null;
        })
        : null;
      const payload = { type: row?.reportType, format, data: result, ...(branding?.name ? { branding } : {}) };
      const body = JSON.stringify(payload);
      c.header('Content-Type', 'application/json; charset=UTF-8');
      auditSensitiveRead(c, {
        action: 'report.run.download',
        orgId: row.orgId,
        ...(row.partnerId ? { partnerId: row.partnerId } : {}),
        resourceType: 'report_run',
        resourceId: runId,
        format,
        rowCount: rows.length,
        byteCount: Buffer.byteLength(body, 'utf8'),
      });
      return c.body(body);
    }

    if (rows.length === 0) {
      return c.json({ error: 'Report run has no tabular data to download' }, 409);
    }

    // As the browser's exports do: the file names the device groups it is limited to.
    const notes = reportDeviceGroupNotes(result?.deviceGroups);

    if (format === 'excel') {
      // #9956: a real .xlsx workbook (was TSV text saved as .xls, which Excel
      // opened only after a format-mismatch warning).
      // #11277: the SLA performance workbook carries the breaches and notes
      // sheets too; a priorities-only sheet would read as complete while every
      // breach is missing, so refuse rather than fall back to it.
      let sheets: XlsxSheet[] | null = null;
      if (row.reportType === 'ticket_sla_performance') {
        const summary = result?.summary;
        if (!isTicketSlaPerformanceSummary(summary)) {
          // A completed run whose stored summary fails the shape guard is a
          // data anomaly (shape drift or a corrupt row); leave a trace of it.
          console.warn('[reports] SLA performance run has an unreadable summary; Excel download refused', {
            runId,
            reportId: row.reportId,
          });
          return c.json({ error: 'This SLA performance run has no readable summary, so its breaches cannot be exported' }, 409);
        }
        sheets = ticketSlaPerformanceSheets(rows, summary);
      }
      let body: Uint8Array<ArrayBuffer>;
      try {
        body = sheets ? sheetsToXlsx(sheets) : rowsToXlsx(rows, { headLines: notes });
      } catch (err) {
        // Only the worksheet row/column limits are expected; anything else is a bug.
        if (!(err instanceof XlsxLimitError)) throw err;
        return c.json({ error: 'Report is too large for an Excel worksheet; download it as CSV instead' }, 409);
      }
      c.header('Content-Type', XLSX_MIME_TYPE);
      c.header('Content-Disposition', `attachment; filename="${baseName}.xlsx"`);
      auditSensitiveRead(c, {
        action: 'report.run.download',
        orgId: row.orgId,
        ...(row.partnerId ? { partnerId: row.partnerId } : {}),
        resourceType: 'report_run',
        resourceId: runId,
        format,
        rowCount: rows.length,
        byteCount: body.byteLength,
      });
      return c.body(body);
    }

    const body = reportRunRowsToCsv(row.reportType, rows, notes);
    c.header('Content-Type', 'text/csv;charset=utf-8;');
    c.header('Content-Disposition', `attachment; filename="${baseName}.csv"`);
    auditSensitiveRead(c, {
      action: 'report.run.download',
      orgId: row.orgId,
      ...(row.partnerId ? { partnerId: row.partnerId } : {}),
      resourceType: 'report_run',
      resourceId: runId,
      format,
      rowCount: rows.length,
      byteCount: Buffer.byteLength(body, 'utf8'),
    });
    return c.body(body);
  }
);

// GET /reports/runs/:id - Get run with download URL
runsRoutes.get(
  '/runs/:id',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_READ.resource, PERMISSIONS.REPORTS_READ.action),
  async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('id')!;

    const access = await getReportRunWithOrgCheck(
      runId,
      auth,
      // #6699 decision B: run detail/result metadata is read-only history.
      'read_history',
      c.get('permissions') as UserPermissions | undefined,
    );
    if (!access) {
      return c.json({ error: 'Report run not found' }, 404);
    }

    const [run] = await db
      .select({
        id: reportRuns.id,
        reportId: reportRuns.reportId,
        orgId: reports.orgId,
        partnerId: reports.partnerId,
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
        reportName: reports.name,
        reportType: reports.type,
        reportFormat: reports.format,
      })
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .where(and(
        eq(reportRuns.id, runId),
        access.ownerCondition,
        access.runScopePredicate,
      ))
      .limit(1);

    if (!run || !runPayloadMatchesAuthority(run, access.owner, access.authority.scope)) {
      return c.json({ error: 'Report run not found' }, 404);
    }

    return c.json({
      ...run,
      report: {
        id: run.reportId,
        name: run.reportName,
        type: run.reportType,
        format: run.reportFormat,
      },
    });
  }
);

/**
 * POST /reports/runs/:id/attachments/from-artifact — link an AI run artifact to
 * a report run (execution-plane spec §6.3).
 *
 * `report_runs` stores no file of its own today: it keeps the data snapshot in
 * `result` jsonb and renders PDF/CSV on demand. This link is therefore the FIRST
 * way a report run can carry a produced file, and it carries it by reference —
 * the artifact's own 30-day retention applies, and `ON DELETE SET NULL` means an
 * expired artifact leaves the run readable with nothing attached.
 *
 * Tenancy rides `getReportRunWithOrgCheck`, the same guard every other run route
 * here uses: `report_runs` has no `org_id` of its own, and that helper is what
 * joins to `reports`, applies the caller's org axis AND re-checks the run's
 * persisted site scope against the caller's live authority. An ad-hoc join would
 * have reproduced the org half and silently dropped the site half.
 *
 * Gated on REPORTS_WRITE, and the authority is resolved for the `write` action:
 * attaching a file to a run is a change to what that report shows a customer.
 */
runsRoutes.post(
  '/runs/:id/attachments/from-artifact',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_WRITE.resource, PERMISSIONS.REPORTS_WRITE.action),
  zValidator('json', z.object({ handle: z.string().guid() })),
  async (c) => {
    const auth = c.get('auth');
    const runId = c.req.param('id')!;
    const { handle } = c.req.valid('json');

    const access = await getReportRunWithOrgCheck(
      runId,
      auth,
      'write',
      c.get('permissions') as UserPermissions | undefined,
    );
    if (!access) {
      return c.json({ error: 'Report run not found' }, 404);
    }
    // #3198 W01 — AI run artifacts are org-scoped (`resolveArtifact` keys on
    // an org), so a partner-owned run has nothing it could attach.
    if (access.owner.partnerId !== undefined) {
      return c.json(PARTNER_OWNED_REPORT, 409);
    }
    const { metadata } = access;
    const orgId = access.owner.orgId;

    // Imported LAZILY: `artifactService` reads `aiRunArtifacts` off the
    // `db/schema` barrel, and this module is in the static graph of the whole
    // reports route surface. A top-level import puts that table into every
    // reports suite's module graph and breaks the ones whose partial
    // `vi.mock('../../db/schema')` factories do not declare it. Same reason
    // routes/tickets/attachments.ts and ticketAttachmentStorage defer it.
    //
    // OBJECT-LEVEL check (not a coarse permission) — same as the ticket
    // attachment sibling route: `findArtifactForAuth` is the canonical
    // `GET /ai/artifacts/:id` route's own authorization helper, proving the
    // CALLER may read this specific artifact under their own org-axis scoping
    // without requiring `ai_agents:read` as a standing grant. That alone is
    // not sufficient — the artifact must ALSO belong to the RUN's own org,
    // never just an org the caller happens to be able to reach, or a sibling
    // org's file could land on this report.
    const { findArtifactForAuth } = await import('../../services/artifacts/artifactService');
    const artifact = await findArtifactForAuth(handle, auth);
    if (!artifact || artifact.orgId !== orgId) {
      return c.json(
        { error: 'No such artifact is available to this organization', code: 'ARTIFACT_NOT_FOUND' },
        404,
      );
    }

    await db
      .update(reportRuns)
      .set({ artifactId: artifact.id })
      .where(eq(reportRuns.id, metadata.id));

    writeRouteAudit(c, {
      orgId,
      action: 'report_run.artifact.attach',
      resourceType: 'report_run',
      resourceId: metadata.id,
      details: { artifactId: artifact.id, runId: artifact.runId, byteSize: artifact.bytes },
    });

    return c.json({ data: { runId: metadata.id, artifactId: artifact.id } });
  },
);

function runPayloadMatchesAuthority(
  row: object,
  owner: ReportOwner,
  currentScope: LiveSiteScopeV1,
): boolean {
  try {
    return isSiteScopeSubset(
      decodeSiteScope(
        row as unknown as PersistedSiteScopeColumns,
        owner.partnerId !== undefined ? owner : owner.orgId,
      ),
      currentScope,
    );
  } catch {
    return false;
  }
}
