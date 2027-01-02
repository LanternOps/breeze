import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import {
  generateReport,
  StoredArtifactOnlyReportError,
  UnexecutableReportScopeError,
  UnsupportedReportScopeError,
  type ReportResult,
} from '../../services/reportGenerationService';
import {
  organizationScope,
  reportScopeFromAuthority,
  type ReportScope,
} from '../../services/reportScope';
import { reportTypeDef } from '../../services/reportRegistry';
import { REPORT_GROUP_UNAVAILABLE_MESSAGE, ReportDeviceGroupUnavailableError, ReportTooManyRowsError } from '../../services/reportErrors';
import {
  missingReportTypePermission,
  reportTypeHiddenFromCaller,
  REPORT_TYPE_PERMISSION_DENIED,
} from '../../services/reportTypePermissions';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../../services/partnerWideAccess';
import {
  resolveRequestPartnerReportAuthority,
  resolveRequestReportAuthority,
  type PersistedSiteScopeColumns,
  type ReportExecutionAuthority,
} from '../../services/siteScope';
import {
  ensureOrgAccess,
  getReportWithOrgCheck,
  isSystemManagedReportDefinition,
  REPORT_TENANT_INACTIVE,
  savedReportAuthority,
} from './helpers';
import { generateReportSchema } from './schemas';

/**
 * The first rows of a finished report and its counts (#15373). Only `rows` is
 * cut: the summary still describes the whole report, and the types that keep
 * their table inside it send that table whole. The two counts are equal as long
 * as nothing filters the finished rows.
 */
function reportPreview(report: ReportResult, previewRows: number) {
  const rowCount = report.rowCount ?? report.rows?.length ?? 0;
  return {
    ...report,
    rows: report.rows?.slice(0, previewRows) ?? [],
    rowCount,
    rowCountBeforeFilter: rowCount,
  };
}

export const generateRoutes = new Hono();

generateRoutes.use('*', authMiddleware);

// POST /reports/generate - Generate ad-hoc report
generateRoutes.post(
  '/generate',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('json', generateReportSchema),
  async (c) => {
    const auth = c.get('auth');
    const data = c.req.valid('json');
    const permissions = c.get('permissions') as UserPermissions | undefined;

    let scope: ReportScope;
    let authority: ReportExecutionAuthority;
    let auditOrgId: string | null | undefined;
    let storedScopeDiffers: boolean | undefined;

    if (data.ownerScope === 'partner') {
      // #3198 — a partner-wide ad-hoc aggregate over every active org of the
      // caller's own token partner. Carved out AHEAD of the multi-org 400
      // below: a partner-wide report is precisely the request that legitimately
      // omits orgId (spec §3.1). W01's two 403 bodies stay (ruling P12).
      if (auth.scope !== 'partner' || !auth.partnerId) {
        return c.json({ error: 'partner_scope_required' }, 403);
      }
      if (!canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      // Before any authority lookup: an org-only type is a malformed request,
      // not an access question.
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
      const partnerResult = await resolveRequestPartnerReportAuthority(
        auth,
        auth.partnerId,
        'read',
      );
      // Condition 1: the caller's LIVE partner authority refuses (demoted,
      // selected org access, ...) — core.ts create's body (ruling T11a).
      if (!partnerResult.ok && partnerResult.reason === 'tenant_inactive') {
        return c.json(REPORT_TENANT_INACTIVE, 403);
      }
      if (!partnerResult.ok) {
        return c.json(
          { error: 'Report scope is not authorized', reason: partnerResult.reason },
          403,
        );
      }
      authority = partnerResult.authority;
      try {
        // Resolves the partner's live org list in THIS request's DB context
        // (runInReportScope, ruling P6) — never a nested system context.
        scope = await reportScopeFromAuthority({ partnerId: auth.partnerId }, authority);
      } catch (error) {
        // Condition 2 (distinct): authority granted, but THIS request's DB
        // context cannot execute it (ReportScopeMismatchError) — the body
        // runs.ts POST /:id/generate uses for the same execution failure.
        if (error instanceof UnexecutableReportScopeError) {
          return c.json({ error: 'Access to report scope denied' }, 403);
        }
        throw error;
      }
      auditOrgId = null;
    } else {
      // #3198 W02 (ruling P8): same per-type permission gate on the org arm.
      // Ruling F1: an org-scope caller may never run an msp_staff type.
      if (
        reportTypeHiddenFromCaller(data.type, auth)
        || missingReportTypePermission(data.type, permissions)
      ) {
        return c.json(REPORT_TYPE_PERMISSION_DENIED, 403);
      }
      // A preview of a saved report: loaded as the run route loads it, so one
      // that the caller may not open answers 404.
      const report = data.reportId === undefined
        ? undefined
        : await getReportWithOrgCheck(data.reportId, auth, permissions, 'read_history');
      if (report === null) {
        return c.json({ error: 'Report not found' }, 404);
      }
      if (report && isSystemManagedReportDefinition(report)) {
        return c.json({ error: 'system_managed_report' }, 409);
      }
      if (
        report
        && (report.owner.orgId === undefined
          || report.type !== data.type
          || (data.orgId !== undefined && data.orgId !== report.owner.orgId))
      ) {
        return c.json({ error: 'reportId names another type of report or organization' }, 400);
      }
      // Determine orgId
      let orgId = report?.owner.orgId ?? data.orgId;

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
        'read',
      );
      if (!authorityResult.ok) {
        return authorityResult.reason === 'tenant_inactive'
          ? c.json(REPORT_TENANT_INACTIVE, 403)
          : c.json({ error: 'Device not found or access denied' }, 403);
      }
      authority = authorityResult.authority;
      if (report) {
        const saved = savedReportAuthority(report as unknown as PersistedSiteScopeColumns, report.owner, authorityResult.authority);
        if (saved === 'denied') return c.json({ error: 'Access to report scope denied' }, 403);
        if (saved === 'undecodable') return c.json({ error: 'Report not found' }, 404);
        authority = saved.authority;
        storedScopeDiffers = saved.storedScopeDiffers;
      }
      scope = organizationScope(orgId!);
      auditOrgId = orgId ?? auth.orgId;
    }

    // Generate report data based on type
    const config = data.config || {};
    let reportData: ReportResult;
    try {
      reportData = await generateReport(
        data.type,
        scope,
        config,
        authority,
        // A person pressed Generate: see ReportRunOrigin (#12048).
        { origin: 'on_demand' },
      );
    } catch (error) {
      // Also maps ReportScopeMismatchError (a subclass, ruling P11).
      if (error instanceof UnexecutableReportScopeError) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      // P2-3 (#4190) — unreachable through this route today (the ad-hoc
      // generate schema already rejects the internal type with a 400), but
      // mapped rather than rethrown so a future type whose artifact is stored
      // surfaces as a 409 the first time it is asked for, not a 500.
      if (error instanceof StoredArtifactOnlyReportError) {
        return c.json({ error: 'stored_artifact_only' }, 409);
      }
      // #13138: a named device group is deleted, foreign or outside the
      // caller's sites (the dispatcher checks before any generator runs).
      if (error instanceof ReportDeviceGroupUnavailableError) {
        return c.json({ error: error.code, message: REPORT_GROUP_UNAVAILABLE_MESSAGE }, 409);
      }
      // #14914: refused by its row count; the message is written for the user.
      if (error instanceof ReportTooManyRowsError) {
        return c.json({ error: error.message, code: error.code }, 409);
      }
      // #3198 — the dispatcher's own supportedScopes refusal (a type whose
      // registry entry does not run under the requested owner axis).
      if (error instanceof UnsupportedReportScopeError) {
        return c.json({ error: 'unsupported_report_scope', type: data.type }, 400);
      }
      throw error;
    }

    writeRouteAudit(c, {
      orgId: auditOrgId,
      action: 'report.generate.adhoc',
      resourceType: 'report',
      details: {
        type: data.type,
        format: data.format,
        ...(scope.kind === 'partner' ? { ownerScope: 'partner', partnerId: scope.partnerId } : {}),
        ...(data.previewRows === undefined ? {} : { preview: true }),
        ...(data.reportId === undefined ? {} : { reportId: data.reportId }),
      },
    });

    return c.json({
      type: data.type,
      format: data.format,
      generatedAt: new Date().toISOString(),
      // Only for a saved report: its stored sites are not those of the caller.
      ...(storedScopeDiffers === undefined ? {} : { storedScopeDiffers }),
      data: data.previewRows === undefined ? reportData : reportPreview(reportData, data.previewRows)
    });
  }
);
