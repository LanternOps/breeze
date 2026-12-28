/**
 * AI CIS Benchmark Tools
 *
 * Tools for CIS benchmark compliance auditing and remediation.
 * - get_cis_compliance (Tier 1): CIS benchmark status across devices
 * - get_cis_device_report (Tier 1): Detailed CIS findings for a device
 * - apply_cis_remediation (Tier 3): Queue CIS remediation actions
 */

import { db } from '../db';
import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import {
  devices,
  cisBaselines,
  cisBaselineResults,
  cisRemediationActions,
  organizations,
} from '../db/schema';
import { eq, and, desc, sql, inArray, gte, lte, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool, PreFilingVerdict } from './aiTools';
import { inToolDbPhase } from './aiToolDbContext';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from './cisRollback';
import { scheduleCisRemediationWithResult } from '../jobs/cisJobs';
import { extractFailedCheckIds } from './cisHardening';
import { cisDeviceScore, cisMeasuredSql, cisScanFailure } from './cisScore';
import {
  deviceScopeCondition,
  resolveSiteAllowedDeviceIds,
  runFrozenDeviceIds,
  SITE_SCOPE_EMPTY_NOTE,
} from './aiToolsSiteScope';
// #6911: apply_cis_remediation writes auth.user.id into cis_remediation_actions.approved_by/requested_by, a users FK; refused on an approver-release mismatch.
import { approverReleaseMismatch } from './aiToolReleaseGuards';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

type AiToolTier = 1 | 2 | 3 | 4;

// Derived from the schema so the aliased subquery fields below cannot drift from
// the real column types (e.g. `level` and `status` are enums, not string/number).
type CisBaselineRow = typeof cisBaselines.$inferSelect;
type DeviceRow = typeof devices.$inferSelect;

async function verifyDeviceAccess(
  deviceId: string,
  auth: AuthContext,
  requireOnline = false
): Promise<{ device: typeof devices.$inferSelect } | { error: string }> {
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) {
    return { error: 'Device not found or access denied' };
  }
  const conditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) conditions.push(orgCond);
  const [device] = await db.select().from(devices).where(and(...conditions)).limit(1);
  if (!device) return { error: 'Device not found or access denied' };
  // Site axis: deny devices outside the caller's site allowlist (no-op when unrestricted).
  if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
    return { error: 'Device not found or access denied' };
  }
  if (requireOnline && device.status !== 'online')
    return {
      error: `Device ${device.hostname} is not online (status: ${device.status}). This tool needs a live connection; to run when the device reconnects use the Run Script / deployment tools instead.`,
    };
  return { device };
}

/**
 * `precheckBeforeFiling` for apply_cis_remediation (#15501): a rollback can only
 * be refused, so no person is asked to approve one. Same order as the handler:
 * the device access refusal first.
 */
async function precheckCisRollback(input: Record<string, unknown>, auth: AuthContext): Promise<PreFilingVerdict> {
  if (input.action !== 'rollback') return { ok: true };
  const access = await inToolDbPhase(auth, () => verifyDeviceAccess(input.deviceId as string, auth));
  if ('error' in access) return { ok: false, error: access.error };
  return { ok: false, error: `${CIS_ROLLBACK_NOT_AVAILABLE_CODE}: ${CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE}` };
}

export function registerCisBenchmarkTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

// ============================================
// get_cis_compliance - Tier 1 (read-only)
// ============================================

registerTool({
  tier: 1,
  domain: 'security',
  searchHint: 'CIS benchmark compliance, fleet scores, failed checks and security baselines',
  deviceArgs: ['deviceId'],
  definition: {
    name: 'get_cis_compliance',
    description: 'Retrieve CIS benchmark compliance status across devices, including latest score, failed check count, and baseline metadata.',
    input_schema: {
      type: 'object' as const,
      properties: {
        orgId: { type: 'string', description: 'Optional organization UUID (partner/system scope)' },
        baselineId: { type: 'string', description: 'Optional CIS baseline UUID' },
        deviceId: { type: 'string', description: 'Optional device UUID' },
        osType: { type: 'string', enum: ['windows', 'macos', 'linux'], description: 'Filter by operating system' },
        minScore: { type: 'number', description: 'Minimum score filter (0-100)' },
        maxScore: { type: 'number', description: 'Maximum score filter (0-100)' },
        includeSummary: { type: 'boolean', description: 'Include the per-device summary object (default false)' },
        ...pageParamSchema(12, 500),
      },
    },
  },
  handler: async (input, auth) => {
    // A-W05 (5c follow-up): the plan's default of 25 measured 12 568 raw
    // chars for realistic rows (baseline/device metadata, no per-row
    // summary) — over the 8 000 budget. 12 measured 6 516; lowered.
    const page = readPageArgs('get_cis_compliance', input, { defaultLimit: 12, maxLimit: 500 });
    if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
    const { limit, offset, fingerprint } = page;
    const includeSummary = input.includeSummary === true;
    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(cisBaselineResults.orgId);
    if (orgCondition) conditions.push(orgCondition);

    if (typeof input.orgId === 'string') {
      if (!auth.canAccessOrg(input.orgId)) {
        return JSON.stringify({ error: 'Access denied to this organization' });
      }
      conditions.push(eq(cisBaselineResults.orgId, input.orgId));
    }
    if (typeof input.baselineId === 'string') {
      conditions.push(eq(cisBaselineResults.baselineId, input.baselineId));
    }
    if (typeof input.deviceId === 'string') {
      conditions.push(eq(cisBaselineResults.deviceId, input.deviceId));
    }
    if (typeof input.osType === 'string') {
      conditions.push(eq(cisBaselines.osType, input.osType as 'windows' | 'macos' | 'linux'));
    }

    // Site axis (app-layer only; RLS does NOT enforce it). cisBaselineResults are
    // device-keyed; a site-restricted caller may only see results for devices in
    // their allowed sites. Narrow to that set (no-op for unrestricted callers).
    const emptyResult = JSON.stringify({
      count: 0,
      totalMatched: 0,
      summary: { averageScore: null, devicesAudited: 0, failingDevices: 0, compliantDevices: 0, scanFailedDevices: 0 },
      ...pageEnvelope({ key: 'results', items: [] as unknown[], limit, offset, fingerprint, total: 0 }),
      scopeNote: SITE_SCOPE_EMPTY_NOTE,
    });
    if (auth.allowedSiteIds && auth.canAccessSite) {
      const queryOrgId =
        (typeof input.orgId === 'string' ? input.orgId : null) ??
        auth.orgId ??
        auth.accessibleOrgIds?.[0] ??
        null;
      if (!queryOrgId) return emptyResult;
      const allowed = await resolveSiteAllowedDeviceIds(queryOrgId, auth);
      if (!allowed || allowed.length === 0) return emptyResult;
      if (typeof input.deviceId === 'string' && !allowed.includes(input.deviceId)) {
        return emptyResult;
      }
      conditions.push(inArray(cisBaselineResults.deviceId, allowed));
    }

    // Exact-device axis, applied independently of the site axis: a device-LESS
    // analysis run carries `allowedDeviceIds` with NO `allowedSiteIds`, so the
    // branch above no-ops for it and the tool read the whole org (#6086).
    const frozenDeviceIds = runFrozenDeviceIds(auth);
    if (frozenDeviceIds && typeof input.deviceId === 'string' && !frozenDeviceIds.includes(input.deviceId)) {
      return emptyResult;
    }
    const cisDeviceCondition = deviceScopeCondition(auth, cisBaselineResults.deviceId);
    if (cisDeviceCondition) conditions.push(cisDeviceCondition);

    const rankedResults = db
      .select({
        resultId: cisBaselineResults.id,
        orgId: cisBaselineResults.orgId,
        deviceId: cisBaselineResults.deviceId,
        baselineId: cisBaselineResults.baselineId,
        checkedAt: cisBaselineResults.checkedAt,
        totalChecks: cisBaselineResults.totalChecks,
        passedChecks: cisBaselineResults.passedChecks,
        failedChecks: cisBaselineResults.failedChecks,
        score: cisBaselineResults.score,
        summary: cisBaselineResults.summary,
        measured: cisMeasuredSql(cisBaselineResults).as('measured'),
        // Joined columns MUST carry explicit aliases. Drizzle names a subquery's
        // output columns after the underlying DB column, so selecting both
        // cis_baselines.os_type and devices.os_type emitted two columns named
        // "os_type" — and the outer SELECT then failed with
        // `column reference "os_type" is ambiguous` (42702) on EVERY call,
        // regardless of whether any CIS data existed (#2603).
        baselineName: sql<CisBaselineRow['name']>`${cisBaselines.name}`.as('baseline_name'),
        baselineBenchmarkVersion: sql<CisBaselineRow['benchmarkVersion']>`${cisBaselines.benchmarkVersion}`.as('baseline_benchmark_version'),
        baselineLevel: sql<CisBaselineRow['level']>`${cisBaselines.level}`.as('baseline_level'),
        baselineIsActive: sql<CisBaselineRow['isActive']>`${cisBaselines.isActive}`.as('baseline_is_active'),
        baselineOsType: sql<CisBaselineRow['osType']>`${cisBaselines.osType}`.as('baseline_os_type'),
        deviceHostname: sql<DeviceRow['hostname']>`${devices.hostname}`.as('device_hostname'),
        deviceStatus: sql<DeviceRow['status']>`${devices.status}`.as('device_status'),
        deviceOsType: sql<DeviceRow['osType']>`${devices.osType}`.as('device_os_type'),
        rn: sql<number>`row_number() over (partition by ${cisBaselineResults.deviceId}, ${cisBaselineResults.baselineId} order by ${cisBaselineResults.checkedAt} desc)`.as('rn'),
      })
      .from(cisBaselineResults)
      .innerJoin(cisBaselines, eq(cisBaselineResults.baselineId, cisBaselines.id))
      .innerJoin(devices, eq(cisBaselineResults.deviceId, devices.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .as('ranked_cis_tool_results');

    const latestConditions: SQL[] = [eq(rankedResults.rn, 1)];
    // A result that measured nothing has no score to compare.
    if (typeof input.minScore === 'number' || typeof input.maxScore === 'number') latestConditions.push(eq(rankedResults.measured, true));
    if (typeof input.minScore === 'number') latestConditions.push(gte(rankedResults.score, input.minScore));
    if (typeof input.maxScore === 'number') latestConditions.push(lte(rankedResults.score, input.maxScore));

    // As GET /cis/compliance: devices, not pairs of device and baseline, over the
    // active baselines and the scans that measured something.
    const counted = and(eq(rankedResults.baselineIsActive, true), eq(rankedResults.measured, true));
    const [summaryRow] = await db
      .select({
        total: sql<number>`count(*)`,
        averageScore: sql<number | null>`round(avg(${rankedResults.score}) filter (where ${counted}))`,
        devicesAudited: sql<number>`count(distinct ${rankedResults.deviceId}) filter (where ${counted})`,
        failingDevices: sql<number>`count(distinct ${rankedResults.deviceId}) filter (where ${counted} and ${rankedResults.failedChecks} > 0)`,
        scanFailedDevices: sql<number>`count(distinct ${rankedResults.deviceId}) filter (where ${rankedResults.baselineIsActive} and not ${rankedResults.measured})`,
      })
      .from(rankedResults)
      .where(and(...latestConditions));

    // A-W05 (5c): offset mode; `summary` (jsonb) is included only when
    // `includeSummary` is set.
    const rows = await db
      .select({
        orgId: rankedResults.orgId,
        baselineId: rankedResults.baselineId,
        baselineName: rankedResults.baselineName,
        baselineBenchmarkVersion: rankedResults.baselineBenchmarkVersion,
        baselineLevel: rankedResults.baselineLevel,
        baselineIsActive: rankedResults.baselineIsActive,
        baselineOsType: rankedResults.baselineOsType,
        deviceId: rankedResults.deviceId,
        deviceHostname: rankedResults.deviceHostname,
        deviceStatus: rankedResults.deviceStatus,
        deviceOsType: rankedResults.deviceOsType,
        checkedAt: rankedResults.checkedAt,
        score: rankedResults.score,
        totalChecks: rankedResults.totalChecks,
        passedChecks: rankedResults.passedChecks,
        failedChecks: rankedResults.failedChecks,
        summary: rankedResults.summary,
      })
      .from(rankedResults)
      .where(and(...latestConditions))
      .orderBy(desc(rankedResults.checkedAt), desc(rankedResults.resultId))
      .limit(limit)
      .offset(offset);

    const items = rows.map((row) => ({
      orgId: row.orgId,
      baselineId: row.baselineId,
      baseline: row.baselineName,
      benchmarkVersion: row.baselineBenchmarkVersion,
      level: row.baselineLevel,
      baselineIsActive: row.baselineIsActive,
      baselineOsType: row.baselineOsType,
      deviceId: row.deviceId,
      hostname: row.deviceHostname,
      osType: row.deviceOsType,
      deviceStatus: row.deviceStatus,
      checkedAt: row.checkedAt.toISOString(),
      score: cisDeviceScore(row),
      scanFailure: cisScanFailure(row),
      totalChecks: row.totalChecks,
      passedChecks: row.passedChecks,
      failedChecks: row.failedChecks,
      ...(includeSummary ? { summary: row.summary ?? {} } : {}),
    }));

    const totalMatched = Number(summaryRow?.total ?? 0);
    // Null when no matching scan evaluated anything: no score, never a perfect one.
    const averageScore = summaryRow?.averageScore == null ? null : Number(summaryRow.averageScore);
    const devicesAudited = Number(summaryRow?.devicesAudited ?? 0);
    const failingDevices = Number(summaryRow?.failingDevices ?? 0);

    // Graceful empty result, matching sibling tools (e.g. manage_patches) rather
    // than returning a bare zeroed summary the model may read as "0% compliant".
    if (totalMatched === 0 && items.length === 0) {
      return JSON.stringify({
        message: 'No CIS compliance data available yet',
        count: 0,
        totalMatched: 0,
        summary: { averageScore: null, devicesAudited: 0, failingDevices: 0, compliantDevices: 0, scanFailedDevices: 0 },
        ...pageEnvelope({ key: 'results', items: [] as unknown[], limit, offset, fingerprint, total: 0 }),
      });
    }

    return JSON.stringify({
      count: items.length,
      totalMatched,
      summary: {
        averageScore,
        devicesAudited,
        failingDevices,
        compliantDevices: Math.max(0, devicesAudited - failingDevices),
        scanFailedDevices: Number(summaryRow?.scanFailedDevices ?? 0),
      },
      ...pageEnvelope({ key: 'results', items, limit, offset, fingerprint, total: totalMatched }),
    });
  },
});

// ============================================
// get_cis_device_report - Tier 1 (read-only)
// ============================================

registerTool({
  tier: 1,
  domain: 'security',
  searchHint: 'CIS benchmark findings, failed checks and scan evidence for one device',
  deviceArgs: ['deviceId'],
  definition: {
    name: 'get_cis_device_report',
    description: 'Get detailed CIS findings for a specific device, including failed checks and evidence from the latest scans.',
    input_schema: {
      type: 'object' as const,
      properties: {
        deviceId: { type: 'string', description: 'Device UUID' },
        baselineId: { type: 'string', description: 'Optional baseline UUID filter' },
        limit: { type: 'number', description: 'Max recent reports (default 20, max 100)' },
      },
      required: ['deviceId'],
    },
  },
  handler: async (input, auth) => {
    const deviceId = input.deviceId as string;
    const access = await verifyDeviceAccess(deviceId, auth);
    if ('error' in access) {
      return JSON.stringify({ error: access.error });
    }

    const conditions: SQL[] = [eq(cisBaselineResults.deviceId, deviceId)];
    const orgCondition = auth.orgCondition(cisBaselineResults.orgId);
    if (orgCondition) conditions.push(orgCondition);
    if (typeof input.baselineId === 'string') {
      conditions.push(eq(cisBaselineResults.baselineId, input.baselineId));
    }

    const limit = Math.min(Math.max(1, Number(input.limit) || 20), 100);
    const rows = await db
      .select({
        result: cisBaselineResults,
        baseline: {
          id: cisBaselines.id,
          name: cisBaselines.name,
          osType: cisBaselines.osType,
          benchmarkVersion: cisBaselines.benchmarkVersion,
          level: cisBaselines.level,
        },
      })
      .from(cisBaselineResults)
      .innerJoin(cisBaselines, eq(cisBaselineResults.baselineId, cisBaselines.id))
      .where(and(...conditions))
      .orderBy(desc(cisBaselineResults.checkedAt))
      .limit(limit);

    return JSON.stringify({
      device: {
        id: access.device.id,
        hostname: access.device.hostname,
        osType: access.device.osType,
        status: access.device.status,
      },
      reports: rows.map((row) => ({
        resultId: row.result.id,
        baselineId: row.baseline.id,
        baseline: row.baseline.name,
        benchmarkVersion: row.baseline.benchmarkVersion,
        level: row.baseline.level,
        checkedAt: row.result.checkedAt.toISOString(),
        score: cisDeviceScore(row.result),
        scanFailure: cisScanFailure(row.result),
        totalChecks: row.result.totalChecks,
        passedChecks: row.result.passedChecks,
        failedChecks: row.result.failedChecks,
        findings: row.result.findings ?? [],
        summary: row.result.summary ?? {},
      })),
    });
  },
});

// ============================================
// apply_cis_remediation - Tier 3 (guardrail-gated, auto-approves remediation actions)
// ============================================

registerTool({
  tier: 3,
  domain: 'security',
  searchHint: 'CIS failed checks: apply remediation on one device',
  deviceArgs: ['deviceId'],
  definition: {
    name: 'apply_cis_remediation',
    description: 'Queue approved CIS remediation actions for one device and one or more failed checks. Actions: apply.',
    input_schema: {
      type: 'object' as const,
      properties: {
        deviceId: { type: 'string', description: 'Device UUID' },
        baselineId: { type: 'string', description: 'Optional baseline UUID (uses latest result for that baseline)' },
        baselineResultId: { type: 'string', description: 'Optional explicit baseline result UUID' },
        checkIds: { type: 'array', items: { type: 'string' }, description: 'CIS check IDs to remediate' },
        action: { type: 'string', enum: ['apply'], description: 'Remediation action type' },
        reason: { type: 'string', description: 'Optional reason/justification for audit trail' },
      },
      required: ['deviceId', 'checkIds'],
    },
  },
  precheckBeforeFiling: precheckCisRollback,
  handler: async (input, auth, context) => {
    // #6911: user-owned on release — see approverReleaseMismatch.
    if (approverReleaseMismatch(auth, context)) {
      return JSON.stringify({ error: 'approver_auth_mismatch' });
    }
    const deviceId = input.deviceId as string;
    const checkIdsRaw = Array.isArray(input.checkIds) ? input.checkIds : [];
    const checkIds = Array.from(new Set(checkIdsRaw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)));
    if (checkIds.length === 0) {
      return JSON.stringify({ error: 'checkIds must include at least one check id' });
    }

    const access = await verifyDeviceAccess(deviceId, auth);
    if ('error' in access) {
      return JSON.stringify({ error: access.error });
    }

    // #15501: an approval filed before `rollback` was withdrawn still arrives
    // here with it, and must not become an apply. Neither may any other value.
    const action = input.action ?? 'apply';
    if (action === 'rollback') {
      return JSON.stringify({ error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, code: CIS_ROLLBACK_NOT_AVAILABLE_CODE });
    }
    if (action !== 'apply') {
      return JSON.stringify({ error: 'action must be apply' });
    }

    const orgId = access.device.orgId;
    let baselineResultId = typeof input.baselineResultId === 'string' ? input.baselineResultId : null;
    let baselineId = typeof input.baselineId === 'string' ? input.baselineId : null;
    let baselineFindings: unknown = [];

    if (baselineResultId) {
      const [explicit] = await db
        .select({
          id: cisBaselineResults.id,
          baselineId: cisBaselineResults.baselineId,
          findings: cisBaselineResults.findings,
        })
        .from(cisBaselineResults)
        .where(and(
          eq(cisBaselineResults.id, baselineResultId),
          eq(cisBaselineResults.deviceId, deviceId),
          eq(cisBaselineResults.orgId, orgId),
        ))
        .limit(1);
      if (!explicit) {
        return JSON.stringify({ error: 'baselineResultId is invalid for this device/org' });
      }
      baselineId = explicit.baselineId;
      baselineFindings = explicit.findings;
    } else {
      const conditions: SQL[] = [
        eq(cisBaselineResults.deviceId, deviceId),
        eq(cisBaselineResults.orgId, orgId),
      ];
      if (baselineId) {
        conditions.push(eq(cisBaselineResults.baselineId, baselineId));
      }

      const [latest] = await db
        .select({
          id: cisBaselineResults.id,
          baselineId: cisBaselineResults.baselineId,
          findings: cisBaselineResults.findings,
        })
        .from(cisBaselineResults)
        .where(and(...conditions))
        .orderBy(desc(cisBaselineResults.checkedAt))
        .limit(1);

      if (!latest) {
        return JSON.stringify({ message: 'No CIS baseline result found for the selected device' });
      }
      baselineResultId = latest.id;
      baselineId = latest.baselineId;
      baselineFindings = latest.findings;
    }

    const failedCheckIds = extractFailedCheckIds(baselineFindings);
    if (failedCheckIds.size === 0) {
      return JSON.stringify({ error: 'Selected baseline result has no failed checks to remediate' });
    }

    const invalidCheckIds = checkIds.filter((checkId) => !failedCheckIds.has(checkId));
    if (invalidCheckIds.length > 0) {
      return JSON.stringify({
        error: 'One or more checkIds are not currently failing for the selected baseline result',
        invalidCheckIds,
      });
    }

    const [baseline] = await db
      .select({
        id: cisBaselines.id,
        name: cisBaselines.name,
        orgId: cisBaselines.orgId,
        partnerId: cisBaselines.partnerId,
        osType: cisBaselines.osType,
      })
      .from(cisBaselines)
      .where(eq(cisBaselines.id, baselineId!))
      .limit(1);
    // Parity with POST /cis/remediate: an org-owned baseline must match this
    // device's org, a partner-wide one must own the device's org's partner.
    // `baseline.orgId !== orgId` alone rejects every partner-wide baseline.
    const [deviceOrg] = baseline?.partnerId
      ? await db
          .select({ partnerId: organizations.partnerId })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1)
      : [undefined];
    const ownerMatches = !!baseline && (baseline.partnerId
      ? deviceOrg?.partnerId === baseline.partnerId
      : baseline.orgId === orgId);
    if (!baseline || !ownerMatches || baseline.osType !== access.device.osType) {
      return JSON.stringify({ error: 'Baseline is not compatible with the selected device' });
    }

    const remediationRows: Array<typeof cisRemediationActions.$inferInsert> = checkIds.map((checkId) => ({
      orgId,
      deviceId,
      baselineId,
      baselineResultId,
      checkId,
      action,
      status: 'queued',
      approvalStatus: 'approved',
      approvedBy: auth.user.id,
      approvedAt: new Date(),
      approvalNote: typeof input.reason === 'string' ? input.reason : null,
      requestedBy: auth.user.id,
      details: {
        source: 'ai_tool',
        reason: typeof input.reason === 'string' ? input.reason : null,
        requestedAt: new Date().toISOString(),
      },
    }));
    const inserted = await db
      .insert(cisRemediationActions)
      .values(remediationRows)
      .returning({
        id: cisRemediationActions.id,
        checkId: cisRemediationActions.checkId,
      });

    const actionIds = inserted.map((row) => row.id);
    const checkByActionId = new Map(inserted.map((row) => [row.id, row.checkId] as const));

    let queueResult;
    try {
      queueResult = await scheduleCisRemediationWithResult(actionIds);
    } catch (error) {
      console.error('[aiTools] Failed to enqueue CIS remediation actions:', error);
      await db
        .update(cisRemediationActions)
        .set({
          status: 'failed',
          details: {
            source: 'ai_tool',
            queueError: error instanceof Error ? error.message : 'Queue unavailable',
            queueFailedAt: new Date().toISOString(),
          },
        })
        .where(inArray(cisRemediationActions.id, actionIds));

      return JSON.stringify({
        error: 'Failed to queue CIS remediation actions',
        deviceId,
        baselineId,
        baselineResultId,
        failedActionIds: actionIds,
      });
    }

    if (queueResult.failedActionIds.length > 0) {
      await db
        .update(cisRemediationActions)
        .set({
          status: 'failed',
          details: {
            source: 'ai_tool',
            queueError: 'Failed to enqueue remediation job',
            queueFailedAt: new Date().toISOString(),
          },
        })
        .where(inArray(cisRemediationActions.id, queueResult.failedActionIds));
    }

    if (queueResult.queuedActionIds.length === 0) {
      return JSON.stringify({
        error: 'Failed to queue CIS remediation actions',
        deviceId,
        baselineId,
        baselineResultId,
        failedActionIds: queueResult.failedActionIds,
      });
    }

    return JSON.stringify({
      message: `Queued ${queueResult.queuedActionIds.length} CIS remediation action(s)`,
      deviceId,
      baselineId,
      baseline: baseline.name,
      baselineResultId,
      queued: queueResult.queuedActionIds.length,
      actionIds: queueResult.queuedActionIds,
      checks: queueResult.queuedActionIds
        .map((actionId) => checkByActionId.get(actionId))
        .filter((checkId): checkId is string => typeof checkId === 'string'),
      failedActionIds: queueResult.failedActionIds,
      failedChecks: queueResult.failedActionIds
        .map((actionId) => checkByActionId.get(actionId))
        .filter((checkId): checkId is string => typeof checkId === 'string'),
    });
  },
});

}
