/**
 * AI Fleet Orchestration Tools
 *
 * Fleet-level MCP tools for managing deployments, patches,
 * groups, maintenance windows, automations, alert rules, service monitors, and reports.
 * Each tool wraps existing DB schema and service logic with org-scoped isolation.
 */

import { isDeepStrictEqual } from 'node:util';
import { describeFirstZodIssue } from '../lib/zodIssues';
import { createOrgDeviceGroup, isRuleLessDynamicGroup, updateOrgDeviceGroup } from './deviceGroupSave';
import { summarizeGroupExecution, UNAVAILABLE_EXECUTION } from './groupExecutionSummary';
import type { GroupAdmissionState } from '@breeze/shared';
import { assistantReviewConfirmations, assistantReviewRefusal, enteredReviewNote, PARTNER_GROUP_REVIEW_NOT_HERE_BODY, readGroupReviewState } from './aiToolsGroupReview';
import { RULE_LESS_GROUP_UPDATE_REFUSAL, STATIC_GROUP_RULE_REFUSAL } from './aiToolSchemasFleet';
import type { FilterConditionGroup } from './filterEngine';
import { acquireMembershipExportOrgLock, findPartnerOwnedGroupIds, partnerGroupTargetRefusal, PARTNER_GROUP_AI_READ_ONLY_BODY } from './deviceGroupOwnership';
import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import { reportRunOwnerColumns } from './reportRunOwner';
import type Anthropic from '@anthropic-ai/sdk';
import { db, hasDbAccessContext, withDbTransaction } from '../db';
import { pgErrorCode, pgErrorConstraint, isPgForeignKeyViolationCode } from '../utils/pgErrors';
import {
  automationPolicies,
  automationPolicyCompliance,
  automations,
  automationRuns,
} from '../db/schema/automations';
import {
  deployments,
  deploymentDevices,
} from '../db/schema/deployments';
import {
  patches,
  patchApprovals,
  patchPolicies,
  devicePatches,
  OUTSTANDING_DEVICE_PATCH_STATUSES,
  patchJobs,
  patchJobResults,
} from '../db/schema/patches';
import {
  deviceGroups,
  deviceGroupMemberships,
  groupMembershipLog,
} from '../db/schema/devices';
import {
  maintenanceWindows,
  maintenanceOccurrences,
} from '../db/schema/maintenance';
import {
  alertRules,
  alerts,
  notificationChannels,
} from '../db/schema/alerts';
import {
  listEffectiveServiceMonitors,
  SERVICE_MONITOR_LIST_DEVICE_CAP,
} from './monitors/listServiceMonitors';
import {
  AGGREGATED_EFFECTIVE_PATCH_CATEGORY_SQL,
  AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL,
  EFFECTIVE_PATCH_CATEGORY_SQL,
  EFFECTIVE_PATCH_SEVERITY_SQL,
} from './patchSeverityOverlay';
import {
  AGGREGATED_EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
  EFFECTIVE_PATCH_RELEASE_DATE_SQL,
  EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
  EFFECTIVE_PATCH_TITLE_SQL,
} from './patchReportedAttributes';
import {
  reports,
  reportRuns,
} from '../db/schema/reports';
import { devices, sites } from '../db/schema';
import { schedulePeripheralPolicyDevice } from '../jobs/peripheralJobs';
import { seriesManagedRefusal } from './reportSeries/types';
import { eq, and, desc, sql, inArray, gte, lte, isNull, isNotNull, or, SQL } from 'drizzle-orm';
import { alertSiteScopeByDeviceIds, alertSiteScopeCondition } from '../routes/alerts/helpers';
import type { AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { mfaGatedToolError } from './aiToolMfaGate';
import { inToolDbPhase } from './aiToolDbContext';
import { DEPLOYMENT_SENDING_NOT_AVAILABLE_BODY } from './deploymentSending';

async function scheduleAiGroupPeripheralReconciliation(deviceIds: readonly string[]): Promise<void> {
  await Promise.all([...new Set(deviceIds)].map((deviceId) =>
    schedulePeripheralPolicyDevice(deviceId, 'ai_group_membership_changed').catch((error) => {
      console.error(`[aiToolsFleet] failed to schedule peripheral reconciliation for ${deviceId}:`, error);
    })
  ));
}
import type { AiTool, PreFilingVerdict } from './aiTools';
import type { ToolExecutionContext } from './toolExecutionContext';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import {
  createDraftDeployment,
  BrokenTargetGroupsError,
  ForeignTargetDeviceIdsError,
  foreignTargetDeviceRefusal,
  TooManyTargetDeviceIdsError,
  FilterTooLargeError,
  filterTooLargeRefusal,
  InvalidTargetFilterError,
  tooManyTargetDeviceIdsRefusal,
} from './deploymentWrites';
import { getUserPermissions, type UserPermissions } from './permissions';
import {
  assertAutomationScriptAuthority,
  assertAutomationSoftwareDeployAuthority,
  codeAuthorityForToolCaller,
  ConfigPolicyCodeAuthoringError,
} from './configPolicyCodeAuthoring';
import { aiCallerPermissions } from './aiToolCallerPermissions';
import {
  missingReportTypePermission,
  reportAudienceCondition,
  reportTypeHiddenByPermission,
  reportTypeHiddenFromCaller,
  reportTypePermissionCondition,
  reportTypeRequiresPermissions,
} from './reportTypePermissions';
import { reportTypeDef } from './reportRegistry';
import { reportScheduleDetailSchema } from './reportConfigSchemas';
import { ScheduleTimeZoneError, triggerTimeZoneIsUnknown } from './scheduleTimeZone';
import { GENERATE_REPORT_TYPES, isBusinessReportType, type GenerateReportType } from './aiReportTypes';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import { deleteAutomation } from './automationDelete';
import { checkJobTargetFilter } from './targetFilterRefusal';
import { filterWindowsToSiteScope, scopeWindowForRead } from './maintenanceSiteScope';
import { listPolicyMaintenanceWindows } from './policyMaintenanceWindows';
import {
  deviceSiteDenied,
  deviceIdSiteDenied,
  deviceScopeCondition,
  filterToDeviceScope,
  orgIdIn,
  resolveSiteAllowedDeviceIds,
  SITE_SCOPE_EMPTY_NOTE,
} from './aiToolsSiteScope';
import {
  checkAutomationTargetsWithinSiteScope,
  resolveAutomationTargetDeviceIds,
} from './automationRuntime';
import { scanProjectedAutomationRuns } from './automationReadProjection';
import {
  AutomationTenantInactiveError,
  assertAutomationOwnerAcceptsWork,
  automationTargetsOfActiveTenants,
} from './tenantWorkEligibility';
import { assertReportExecutionPreflight } from './reportGenerationService';
import { isPortalSelfServiceLocked, isSystemManagedReportDefinition } from './reportDefinitionLocks';
import { ReportDeviceGroupUnavailableError, ReportTooManyRowsError, REPORT_GROUP_UNAVAILABLE_MESSAGE } from './reportErrors';
import { runSavedReportNow } from './reportRunNow';
import { deleteDeviceGroup, DeviceGroupDeleteError, groupDeleteAuthorityRefusal } from './deviceGroupDelete';
import { validateManualMembershipDevices } from './groupMembership';
import { aiQueueCommandForExecution } from './aiDispatch';
import { queuePatchRollbacks } from './patchRollback';
import { CommandTypes } from './commandTypes';
import { captureException } from './sentry';
import { splitByOrg, type SplitByOrg } from './aiToolSplitByOrg';
import {
  decodeSiteScope,
  intersectSiteScopes,
  isSiteScopeSubset,
  persistedSiteScopeValues,
  reportDefinitionMultiOrgScopeSqlPredicate,
  reportDefinitionScopeSqlPredicate,
  reportOwnerOf,
  reportRunScopeSqlPredicate,
  resolveRequestReportAuthority,
  resolveRequestReportAuthorityMap,
  siteScopeFingerprint,
  unrestrictedReportDefinitionScopeSqlPredicate,
  type LiveSiteScopeV1,
  type PersistedSiteScopeColumns,
  type ReportAction,
  type ReportExecutionAuthority,
  type OrgAxisUserReportExecutionAuthority,
} from './siteScope';
import { upsertPatchApproval, resolvePartnerIdForOrg, declineAllRingApprovals } from '../routes/patches/helpers';
import { visibleCatalogIds } from '../routes/patches/catalogVisibility';
import { sanitizeThrownToolError } from './aiToolErrors';
import { resolveReadableToolOrgScope, resolveWritableToolOrgId, type ToolReadOrgScope } from './aiToolWriteOrg';
import { listFleetFindings } from './fleetFindings/query';
import { techFacingDeviceConditions } from './deviceStats';
import { countPatchScannedDevices } from './patchScanEvidence';
import {
  AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE,
  MANAGED_AUTOMATION_ERROR_CODE,
  containsAiTriageAction,
  isManagedAutomation,
  managedAutomationOwnerIsLive,
} from './aiAgents/managedAutomation';
import { MANAGED_BY_MONITOR_ERROR } from './monitors/managedRowGuard';
import { conversionSummariesFor } from './flows/conversion/ledger';
import type {
  FleetFindingKind,
  FleetFindingSeverity,
  FleetFindingStatus,
} from '../db/schema/fleetFindings';

/** `manage_deployments` actions that create or drive a deployment. */
const DEPLOYMENT_CHANGE_ACTIONS = new Set(['create', 'start', 'pause', 'resume', 'cancel']);

/** The ones that would send work to devices, which nothing does yet. */
const DEPLOYMENT_SENDING_ACTIONS = new Set(['start', 'resume']);

type AiToolTier = 1 | 2 | 3 | 4;

type FleetHandler = (
  input: Record<string, unknown>,
  auth: AuthContext,
  context?: ToolExecutionContext,
) => Promise<string>;

/**
 * #6200: the shared refusal for a user-owned release (see
 * `USER_OWNED_RELEASE_ACTIONS` in `jobs/intentReleaseWorker.ts`) whose auth
 * and named approver disagree. The row this branch is about to create carries
 * a `users` FK, and who owns it is the one thing the branch must never get
 * wrong — so refuse rather than trust either side. Mirrors
 * `aiToolsTicketing.ts`'s `log_time_entry` guard exactly.
 */
function approverReleaseMismatch(auth: AuthContext, context: ToolExecutionContext | undefined): boolean {
  return !!context?.approverRelease && context.approverRelease.approverUserId !== auth.user.id;
}

/**
 * #6206: `true` when the caller is an AI-agent principal, i.e. `auth.user.id`
 * is an `aiAgents.id` (attribution only, never a `users` row — see
 * `aiAgents/agentAuthContext.ts`), not a real user id.
 *
 * Every tier-2 fleet branch that stores `auth.user.id` in a `users` FK must
 * consult this first. Tier 2 auto-executes inline under the agent's own auth,
 * so unlike the tier-3 sites fixed in #6200 there is no approver to substitute
 * and `USER_OWNED_RELEASE_ACTIONS` cannot reach them. Writing the agent id
 * anyway is a guaranteed 23503 — and a caught 23503 inside
 * `withDbAccessContext` aborts the surrounding transaction, so the fix has to
 * avoid the write, never catch it.
 */
function isAgentPrincipalCaller(auth: AuthContext): boolean {
  return isAutomationPrincipal(auth);
}

/**
 * #6206: the refusal a tier-2 fleet action returns to an agent principal when
 * the row it would write needs a real `users` owner and no agent-safe design
 * exists for it. Mirrors `aiToolsTicketing.ts`'s `refuseAgentPrincipal`
 * (#4209) exactly, including the deliberate absence of a `success` key — the
 * SDK's error classifier only flags `{ error }` payloads that carry no
 * `success`/`data`/`configured` key, so adding one would record a policy
 * refusal as an ordinary successful tool call.
 *
 * Used by `manage_patches:{approve,decline,defer,bulk_approve}`, which write
 * `patch_approvals.approved_by`. Approving a patch across a partner's fleet is
 * policy, not reporting: it is deliberately NOT given a null/system
 * attribution, because a nulled `approved_by` would leave an approval nobody
 * can be held to. Giving agents a supervised route means lifting these to
 * tier 3 so #6200's approver substitution applies — a product decision, and
 * the typed error code is what lets the agent's loop relay the limitation
 * instead of retrying into a 23503.
 */
function refuseFleetAgentPrincipal(action: string): string {
  return JSON.stringify({ error: 'agent_principal_unsupported_action', action });
}

// ============================================
// Helpers
// ============================================

function getOrgId(auth: AuthContext): string | null {
  return auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
}

/** The tool input's explicit `orgId`, if it names one. */
function inputOrgIdOf(input: Record<string, unknown>): string | undefined {
  return typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined;
}

/**
 * The `scope` a fleet read reports (#10396): the one org it read, or that it
 * covered every org the caller reaches — so the model never presents one
 * org's figures as the fleet, or the fleet's as one org's.
 */
function readScopeSummary(scope: Extract<ToolReadOrgScope, { ok: true }>): Record<string, unknown> {
  return scope.allAccessibleOrgs
    ? { allAccessibleOrgs: true, orgCount: scope.orgIds.length }
    : { orgId: scope.orgIds[0] };
}

/** #9222: refusal for a business report type run under a site-restricted
 *  authority. Tickets, time entries, invoices and the AI ledger carry no site
 *  axis, so the HTTP routes would answer with an unmeasured placeholder; a chat
 *  tool refuses instead of fabricating a figure. */
const BUSINESS_REPORT_SITE_RESTRICTED_MESSAGE =
  'Business report types are not available to site-restricted callers: tickets, time entries, invoices and AI usage have no site dimension.';

/** #9222: the HTTP create/update routes require reports:export plus a fresh-MFA
 *  session to set `config.emailRecipients` (a business report would mail MSP
 *  financials off-platform on a timer). The AI tool cannot prove fresh MFA, so
 *  it refuses recipients on a business type outright; set them in the web UI. */
const BUSINESS_REPORT_RECIPIENTS_MESSAGE =
  'Email recipients on a business report must be set in the web UI (requires the export permission and an MFA-verified session).';

function configSetsEmailRecipients(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false;
  const r = (config as Record<string, unknown>).emailRecipients;
  return Array.isArray(r) ? r.length > 0 : Boolean(r);
}

/** The tool never changes who receives a report. The recipient writers that
 *  hold a change to the export permission and an MFA-verified session are
 *  `manage_report_recipients` and the web report builder. */
const RECIPIENTS_USE_RECIPIENT_TOOL_MESSAGE =
  'generate_report does not change who receives a report. Add contact recipients with manage_report_recipients, '
  + 'or edit email recipients in the web report builder (both need the export permission and an MFA-verified session).';

function normalizedRecipientSet(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase()).filter(Boolean),
  )].sort();
}

function sameRecipientSet(a: unknown, b: unknown): boolean {
  const left = normalizedRecipientSet(a);
  const right = normalizedRecipientSet(b);
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

/** The new config with the STORED recipient list carried over at write time,
 *  so a concurrent recipient change is never reverted by this tool. */
function configKeepingStoredRecipients(config: Record<string, unknown>): SQL {
  const { emailRecipients: _ignored, ...rest } = config;
  return sql`(${JSON.stringify(rest)}::jsonb) || jsonb_strip_nulls(jsonb_build_object('emailRecipients', ${reports.config} -> 'emailRecipients'))`;
}

/**
 * A config with its `schedule` checked by the report routes' schema and in the
 * form they save (a numeric day of month as text), or the refusal, which names
 * the field. A schedule sent back as the report has it (`stored`) is kept as is.
 */
function withCheckedReportSchedule(
  config: Record<string, unknown>,
  stored?: unknown,
): { config: Record<string, unknown> } | { error: string } {
  const { schedule } = config;
  if (schedule === undefined || isDeepStrictEqual(schedule, (stored as Record<string, unknown> | null | undefined)?.schedule)) return { config };
  const parsed = reportScheduleDetailSchema.safeParse(schedule);
  if (parsed.success) return { config: { ...config, schedule: parsed.data } };
  const issues = parsed.error.issues.map((issue) => ({ ...issue, path: ['config', 'schedule', ...issue.path] }));
  return { error: `Invalid report schedule — ${describeFirstZodIssue({ issues }) ?? 'config.schedule'}` };
}

/**
 * #9222. The HTTP routes' type gates for the business report types, for the AI
 * tool: msp_staff audience (ruling F1: an org-scope caller never runs one) and
 * the per-type read permissions (ruling P8), from the caller's LIVE permission
 * set. Legacy types pay nothing (no permission lookup). Returns the refusal
 * body, or null when the caller may proceed to the site-scope check.
 */
async function businessReportTypeRefusal(
  type: unknown,
  auth: AuthContext,
): Promise<{ error: string } | null> {
  if (!isBusinessReportType(type)) return null;
  if (reportTypeHiddenFromCaller(type, auth)) return { error: 'Insufficient permissions' };
  if (reportTypeRequiresPermissions(type)) {
    if (missingReportTypePermission(type, await aiCallerPermissions(auth))) {
      return { error: 'Insufficient permissions' };
    }
  }
  return null;
}

/**
 * #7827: device-scoped actions must take the org from the device row itself.
 * `getOrgId` falls back to `accessibleOrgIds[0]`, which for a partner-scope
 * caller (null `auth.orgId`) is an arbitrary org — a device in any other org
 * was reported "not found". The lookup is bounded by `auth.orgCondition`, so
 * this never widens access; it only stops the arbitrary-org AND from denying.
 */
async function resolveDeviceOrg(
  auth: AuthContext,
  deviceId: string,
): Promise<{ id: string; siteId: string | null; orgId: string } | null> {
  const [device] = await db.select({ id: devices.id, siteId: devices.siteId, orgId: devices.orgId })
    .from(devices)
    .where(and(eq(devices.id, deviceId), orgWhere(auth, devices.orgId)))
    .limit(1);
  if (!device) return null;
  // Site axis (app-layer only; RLS does NOT enforce it).
  if (deviceSiteDenied(auth, device.siteId, device.id)) return null;
  return device;
}

function orgWhere(auth: AuthContext, orgIdCol: ReturnType<typeof sql.raw> | any): SQL | undefined {
  return auth.orgCondition(orgIdCol) ?? undefined;
}

// Deployments have no siteId column — gate site-restricted callers via
// their member devices (mirrors deniedDeploymentIdsForSiteScope in
// routes/deployments.ts). Control
// actions affect ALL member devices, so deny if the deployment includes
// ANY out-of-site device (fail closed). Unrestricted callers: always false.
// Batched form: ONE membership query for any number of deployments, so
// `list` never degenerates into an N+1 for a restricted caller. Returns
// the subset of `deploymentIds` the caller must not reach; an empty set
// (and zero queries) for an unrestricted caller.
async function deniedDeploymentIds(auth: AuthContext, deploymentIds: string[]): Promise<Set<string>> {
  if (!auth.allowedSiteIds && !auth.allowedDeviceIds) return new Set();
  if (deploymentIds.length === 0) return new Set();
  const members = await db.select({
    deploymentId: deploymentDevices.deploymentId,
    deviceId: deploymentDevices.deviceId,
    siteId: devices.siteId,
  })
    .from(deploymentDevices)
    .leftJoin(devices, eq(deploymentDevices.deviceId, devices.id))
    .where(inArray(deploymentDevices.deploymentId, deploymentIds));
  const denied = new Set<string>();
  const seen = new Set<string>();
  // Three arguments, not two (#6096): the member IS a device, so the
  // exact-device axis applies — a device-bound run shares its site with
  // every sibling, and site alone would wave them through. `?? null`
  // keeps an unresolvable member failing closed for such a run.
  for (const m of members) {
    seen.add(m.deploymentId);
    if (deviceSiteDenied(auth, m.siteId, m.deviceId ?? null)) denied.add(m.deploymentId);
  }
  // A deployment with NO member rows produced no evidence either way, so
  // the denied set stayed empty and it was visible and CONTROLLABLE by a
  // restricted caller (fail-OPEN). An unattributable resource is denied
  // to a restricted caller — the same rule the SLA and browser-policy
  // gates apply to an empty target list.
  for (const id of deploymentIds) {
    if (!seen.has(id)) denied.add(id);
  }
  return denied;
}

async function deploymentSiteDenied(auth: AuthContext, deploymentId: string): Promise<boolean> {
  return (await deniedDeploymentIds(auth, [deploymentId])).has(deploymentId);
}

/** The refusal (JSON) of an action the caller may not take on any deployment, or null. No read. */
function deploymentCallerRefusal(action: string, auth: AuthContext): string | null {
  const mfaError = mfaGatedToolError('manage_deployments', action, auth);
  if (mfaError) return mfaError;

  // Creating or driving a deployment is an organization-wide change (the
  // target resolves against the whole org), matching routes/deployments.ts.
  // Refused for a site- or device-restricted caller before any read.
  if (DEPLOYMENT_CHANGE_ACTIONS.has(action) && !canMutateOrgWideGovernance(auth)) {
    return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE, action });
  }
  return null;
}

/**
 * `start` and `resume`: whether the caller may reach the deployment, then the
 * refusal both always give (services/deploymentSending.ts). Writes nothing.
 */
async function deploymentSendingRefusal(input: Record<string, unknown>, auth: AuthContext): Promise<string> {
  if (!input.deploymentId) return JSON.stringify({ error: 'deploymentId is required' });
  const conditions: SQL[] = [eq(deployments.id, input.deploymentId as string)];
  const oc = orgWhere(auth, deployments.orgId);
  if (oc) conditions.push(oc);

  const [dep] = await db.select({ id: deployments.id }).from(deployments).where(and(...conditions)).limit(1);
  if (!dep || (await deniedDeploymentIds(auth, [dep.id])).has(dep.id)) {
    return JSON.stringify({ error: 'Deployment not found or access denied' });
  }
  return JSON.stringify(DEPLOYMENT_SENDING_NOT_AVAILABLE_BODY);
}

/**
 * `precheckBeforeFiling`: the same answer before a person is asked to approve
 * a start or resume. The gate passes on only a string, so the code leads it.
 */
async function precheckDeploymentSending(input: Record<string, unknown>, auth: AuthContext): Promise<PreFilingVerdict> {
  const action = input.action as string;
  if (!DEPLOYMENT_SENDING_ACTIONS.has(action)) return { ok: true };
  const refusal = JSON.parse(
    deploymentCallerRefusal(action, auth) ?? await inToolDbPhase(auth, () => deploymentSendingRefusal(input, auth)),
  ) as { error: string; code?: string };
  return { ok: false, error: refusal.code ? `${refusal.code}: ${refusal.error}` : refusal.error };
}

/**
 * #10431: a patch install job has one `org_id`, so a device list spanning orgs
 * can never be installed in one call. Asked only once install is about to
 * refuse: when every target device is reachable (org condition + site/device
 * axis, the scan branch's read) and they span more than one org, the answer is
 * the per-org split instead of the generic refusal. Null otherwise — the list
 * fits one org, a device is out of reach (the refusal stands and no org is
 * disclosed), or the lookup failed (the refusal is still correct).
 */
async function patchInstallSplitByOrg(auth: AuthContext, deviceIds: string[]): Promise<SplitByOrg | null> {
  const ids = [...new Set(deviceIds)];
  let rows: Array<{ id: string; siteId: string | null; orgId: string }>;
  try {
    // Own savepoint, catch outside it, so a failed read cannot poison the call's transaction.
    rows = await withDbTransaction(() => db.select({ id: devices.id, siteId: devices.siteId, orgId: devices.orgId })
      .from(devices)
      .where(and(inArray(devices.id, ids), orgWhere(auth, devices.orgId))));
  } catch (err) {
    console.warn('[manage_patches] could not resolve device orgs for split_by_org', err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'manage_patches' });
    return null;
  }
  const orgOf = new Map(rows.filter((d) => !deviceSiteDenied(auth, d.siteId, d.id)).map((d) => [d.id, d.orgId]));
  // Insertion-ordered by the caller's list: the first device's org is listed first.
  const byOrg = new Map<string, string[]>();
  for (const id of ids) {
    const orgId = orgOf.get(id);
    if (orgId === undefined) return null;
    const group = byOrg.get(orgId);
    if (group) group.push(id); else byOrg.set(orgId, [id]);
  }
  if (byOrg.size < 2) return null;
  return splitByOrg(byOrg, {
    tool: 'manage_patches',
    hint: 'A patch install job belongs to one organization. Call manage_patches install once per group, with that group\'s orgId.',
  });
}

const aiReportDefinitionMetadataProjection = {
  id: reports.id,
  orgId: reports.orgId,
  // #3198 W01: the other owner axis (siteScope.projections.test.ts).
  partnerId: reports.partnerId,
  // #3198 W02 ruling P8b: the permission belt reads the definition's type.
  type: reports.type,
  executionScopeVersion: reports.executionScopeVersion,
  executionScopeKind: reports.executionScopeKind,
  executionScopeSiteIds: reports.executionScopeSiteIds,
  executionScopeUserId: reports.executionScopeUserId,
  executionScopeFingerprint: reports.executionScopeFingerprint,
  executionScopeCapturedAt: reports.executionScopeCapturedAt,
  executionScopePrincipalKind: reports.executionScopePrincipalKind,
};

const aiReportRunMetadataProjection = {
  id: reportRuns.id,
  reportId: reportRuns.reportId,
  orgId: reports.orgId,
  // #3198 W01: the other owner axis (siteScope.projections.test.ts).
  partnerId: reports.partnerId,
  // #3198 W02 ruling F1: the audience belt reads the definition's type.
  type: reports.type,
  executionScopeVersion: reportRuns.executionScopeVersion,
  executionScopeKind: reportRuns.executionScopeKind,
  executionScopeSiteIds: reportRuns.executionScopeSiteIds,
  executionScopeUserId: reportRuns.executionScopeUserId,
  executionScopeFingerprint: reportRuns.executionScopeFingerprint,
  executionScopeCapturedAt: reportRuns.executionScopeCapturedAt,
  executionScopePrincipalKind: reportRuns.executionScopePrincipalKind,
};

export async function aiLiveReportAuthority(
  auth: AuthContext,
  orgId: string,
  action: ReportAction,
): Promise<OrgAxisUserReportExecutionAuthority | null> {
  const result = await resolveRequestReportAuthority(auth, orgId, action);
  if (!result.ok) return null;
  // #3198 W02 (addendum B5): only an ORG-axis scope is usable here — every
  // caller runs an org generator. legacy_unscoped was always refused; a
  // partner_wide scope (never produced by the org resolver) is refused too
  // rather than cast through.
  const { authority } = result;
  if (authority.scope.kind !== 'unrestricted' && authority.scope.kind !== 'restricted') return null;
  return authority as OrgAxisUserReportExecutionAuthority;
}

/**
 * #3198 W01. Fleet/AI report tools operate only on org-owned reports — every
 * caller here is org-scoped (an `orgId` tool input), and none of them know
 * how to render a partner-wide report. A partner-owned row (`orgId: null`)
 * must never reach the callers below, so refuse it explicitly rather than
 * let a bare cast smuggle `null` through as a string. Callers already treat
 * a `null` return as "not found or access denied" for the same id, so this
 * folds into that existing fail-closed path instead of throwing.
 */
export function requireOrgOwnedReportRow<T extends { orgId: string | null; partnerId: string | null }>(
  row: T,
  where: string,
): (T & { orgId: string }) | null {
  const owner = reportOwnerOf(row);
  if (owner.orgId === undefined) {
    console.warn(`[aiToolsFleet] refusing partner-owned report row in ${where}`);
    return null;
  }
  return row as T & { orgId: string };
}

/**
 * #3198 W02, ruling P8b: a stored type whose underlying read permissions the
 * caller lacks is hidden from every AI report read, exactly as from the HTTP
 * routes. Only a type that lists extra permissions pays the permission lookup.
 */
async function aiReportTypeHiddenByPermission(auth: AuthContext, type: string): Promise<boolean> {
  if (!reportTypeRequiresPermissions(type)) return false;
  return reportTypeHiddenByPermission(type, await aiCallerPermissions(auth));
}

const REPORT_GENERATE_NEEDS_SAVED_MESSAGE =
  'Only a saved report can be generated. Nothing was started. Use action data to read the figures directly, or save the report with action create and then generate it by reportId.';

/** What the assistant is told about a failed run. The run row holds the full reason. */
function reportRunFailureMessage(error: unknown): string {
  if (error instanceof ReportTooManyRowsError) return error.message;
  if (error instanceof ReportDeviceGroupUnavailableError) return REPORT_GROUP_UNAVAILABLE_MESSAGE;
  return 'Report generation failed. The run is stored as failed in the history of this report.';
}

async function aiReportDefinitionAccess(
  auth: AuthContext,
  reportId: string,
  action: ReportAction,
) {
  const metadataConditions: SQL[] = [eq(reports.id, reportId)];
  const tenantCondition = orgWhere(auth, reports.orgId);
  if (tenantCondition) metadataConditions.push(tenantCondition);
  // #3198 W02 ruling F1: an org-scope caller never reaches an msp_staff type.
  const audience = reportAudienceCondition(auth, reports.type);
  if (audience) metadataConditions.push(audience);
  const [metadataRow] = await db
    .select(aiReportDefinitionMetadataProjection)
    .from(reports)
    .where(and(...metadataConditions))
    .limit(1);
  if (!metadataRow) return null;
  const metadata = requireOrgOwnedReportRow(metadataRow, 'aiReportDefinitionAccess metadata');
  if (!metadata) return null;
  // Ruling P8b: hidden (not found) when the caller lacks the type's read permissions.
  if (await aiReportTypeHiddenByPermission(auth, metadata.type)) return null;

  const authority = await aiLiveReportAuthority(auth, metadata.orgId, action);
  if (!authority) return null;
  try {
    const storedScope = decodeSiteScope(
      metadata as unknown as PersistedSiteScopeColumns,
      metadata.orgId,
    );
    if (!isSiteScopeSubset(storedScope, authority.scope)) return null;
  } catch {
    return null;
  }

  const predicate = reportDefinitionScopeSqlPredicate(reports, authority.scope);
  const [reportRow] = await db
    .select()
    .from(reports)
    .where(and(
      eq(reports.id, reportId),
      eq(reports.orgId, metadata.orgId),
      predicate,
    ))
    .limit(1);
  if (!reportRow) return null;
  const report = requireOrgOwnedReportRow(reportRow, 'aiReportDefinitionAccess report');
  if (!report) return null;
  // Ruling F1, defense in depth (the metadata read already excludes it).
  if (reportTypeHiddenFromCaller(report.type, auth)) return null;

  try {
    const storedScope = decodeSiteScope(
      report as unknown as PersistedSiteScopeColumns,
      report.orgId,
    );
    if (!isSiteScopeSubset(storedScope, authority.scope)) return null;
  } catch {
    return null;
  }
  return { report, authority, predicate };
}

async function aiReportRunAccess(
  auth: AuthContext,
  runId: string,
  action: ReportAction,
) {
  const metadataConditions: SQL[] = [eq(reportRuns.id, runId)];
  const tenantCondition = orgWhere(auth, reports.orgId);
  if (tenantCondition) metadataConditions.push(tenantCondition);
  // #3198 W02 ruling F1: an org-scope caller never reaches an msp_staff run.
  const audience = reportAudienceCondition(auth, reports.type);
  if (audience) metadataConditions.push(audience);
  const [metadataRow] = await db
    .select(aiReportRunMetadataProjection)
    .from(reportRuns)
    .innerJoin(reports, eq(reportRuns.reportId, reports.id))
    .where(and(...metadataConditions))
    .limit(1);
  if (!metadataRow) return null;
  const metadata = requireOrgOwnedReportRow(metadataRow, 'aiReportRunAccess metadata');
  if (!metadata) return null;
  // Ruling F1, defense in depth (the metadata read already excludes it).
  if (reportTypeHiddenFromCaller(metadata.type, auth)) return null;
  // Ruling P8b: hidden (not found) when the caller lacks the type's read permissions.
  if (await aiReportTypeHiddenByPermission(auth, metadata.type)) return null;

  const authority = await aiLiveReportAuthority(auth, metadata.orgId, action);
  if (!authority) return null;
  try {
    const storedScope = decodeSiteScope(
      metadata as unknown as PersistedSiteScopeColumns,
      metadata.orgId,
    );
    if (!isSiteScopeSubset(storedScope, authority.scope)) return null;
  } catch {
    return null;
  }
  return {
    metadata,
    authority,
    predicate: reportRunScopeSqlPredicate(reportRuns, authority.scope),
  };
}

/**
 * The device ids a report READ may cover: the report authority's site scope
 * INTERSECTED with the caller's frozen device set (#6096). A report authority
 * carries sites only, so without the intersection a run pinned to one device
 * aggregates every sibling in its site — and a device-LESS analysis run, whose
 * authority resolves to `unrestricted`, aggregates the whole org.
 *
 * `null` means "no narrowing at all" (unrestricted on both axes); an empty
 * array means "restricted, nothing in scope" and must never be collapsed into
 * `null` by a caller.
 */
async function aiAuthorityDeviceIds(
  orgId: string,
  authority: ReportExecutionAuthority,
  auth: AuthContext,
): Promise<string[] | null> {
  const frozen = auth.allowedDeviceIds ? new Set(auth.allowedDeviceIds) : null;
  if (authority.scope.kind === 'unrestricted') return frozen ? [...frozen] : null;
  if (authority.scope.kind !== 'restricted' || authority.scope.siteIds.length === 0) {
    return [];
  }
  const rows = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(
      eq(devices.orgId, orgId),
      inArray(devices.siteId, authority.scope.siteIds),
      deviceScopeCondition(auth, devices.id),
    ));
  return rows.map((row) => row.id);
}

// Dual-axis access for alert_rules (#2128): org-owned rules the caller can
// reach OR partner-wide rules (org_id NULL) owned by the caller's own partner.
function alertRuleWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, alertRules.orgId);
  if (!oc) return undefined; // system scope
  // Only partner-scope callers hold the partner axis — RLS's
  // breeze_has_partner_access is false for org-scope tokens even when they
  // carry a partnerId, so adding the branch for them would be dead code.
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${alertRules.orgId} IS NULL AND ${alertRules.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// Dual-axis access for notification_channels (#2130): same shape as
// alertRuleWhere — org-owned channels the caller can reach OR partner-wide
// ones (org_id NULL) owned by the caller's own partner.
function notificationChannelWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, notificationChannels.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${notificationChannels.orgId} IS NULL AND ${notificationChannels.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// #15483 — the reads return the stored suppress fields; this says what they do.
const STANDALONE_WINDOW_NOTE =
  'Legacy standalone windows suppress nothing, whatever their suppress fields say: they are schedules for software '
  + 'deployments, AI agents that respect maintenance windows start no run in one, and the patch agent can plan a reboot in one.';
// #10409 — returned with every manage_maintenance_windows list/active_now so
// the model reads a policy window as a definition, not a per-device verdict.
const MAINTENANCE_WINDOWS_NOTE =
  'policyWindows/activePolicyWindows come from configuration policies (where windows are configured); '
  + `windows/activeWindows are legacy. ${STANDALONE_WINDOW_NOTE} `
  + 'Per device the closest policy assignment wins '
  + '(device > group > site > organization > partner), so use get_effective_configuration to see which window governs a device.';

// Dual-axis access for maintenance_windows (#2131): same shape as
// alertRuleWhere — org-owned windows the caller can reach OR partner-wide
// ones (org_id NULL) owned by the caller's own partner.
function maintenanceWindowWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, maintenanceWindows.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${maintenanceWindows.orgId} IS NULL AND ${maintenanceWindows.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// Dual-axis access for automation_policies (#2129): same shape as
// alertRuleWhere — org-owned compliance policies the caller can reach OR
// partner-wide ones (org_id NULL) owned by the caller's own partner.
function automationPolicyWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, automationPolicies.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${automationPolicies.orgId} IS NULL AND ${automationPolicies.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// Dual-axis access for automations (#2133): same shape as alertRuleWhere —
// org-owned automations the caller can reach OR partner-wide ones (org_id
// NULL) owned by the caller's own partner.
function automationWhere(auth: AuthContext): SQL | undefined {
  const oc = orgWhere(auth, automations.orgId);
  if (!oc) return undefined; // system scope
  if (auth.scope === 'partner' && auth.partnerId) {
    return sql`(${oc} OR (${automations.orgId} IS NULL AND ${automations.partnerId} = ${auth.partnerId}))`;
  }
  return oc;
}

// ============================================
// Site-axis helpers (app-layer authz — RLS does NOT enforce site)
// ============================================

/**
 * Denial for a run pinned to a frozen device set (`auth.allowedDeviceIds`)
 * that asked for something whose blast radius is the fleet — a partner-wide
 * patch approval, an automation that targets other devices, a deployment that
 * includes them. Fail CLOSED and say so: the model must be able to tell
 * "denied because of my binding" from "nothing matched".
 */
const DEVICE_SCOPE_FLEET_DENIED_MESSAGE =
  'This run is bound to a fixed set of devices and cannot act on the fleet.';

/**
 * Reports are authorized by SITE scope end to end (`siteScope.ts` persists
 * site ids onto the run row and the generator re-reads them), so there is no
 * device axis to intersect a frozen device set with. Producing one anyway
 * would hand the run every sibling device in its site.
 */
const DEVICE_SCOPE_REPORT_DENIED_MESSAGE =
  'This run is bound to a fixed set of devices; reports are scoped by site and cannot be generated or downloaded from it.';

/**
 * True when the caller is narrowed on EITHER app-layer axis. Used by fleet-wide
 * governance writes, which no narrowed caller may perform.
 * `canMutateOrgWideGovernance` alone is not enough here: it only speaks for
 * `scope === 'organization'` principals, so a partner-scope caller carrying a
 * site ceiling passes it.
 */
function isScopeNarrowedCaller(auth: AuthContext): boolean {
  return auth.allowedSiteIds !== undefined || auth.allowedDeviceIds !== undefined;
}

// Minimal UserPermissions view for the automation target helper, which reads
// only `allowedSiteIds`. Undefined lets that helper no-op for unrestricted callers.
function siteScopePerms(auth: AuthContext): UserPermissions | undefined {
  return auth.allowedSiteIds ? ({ allowedSiteIds: auth.allowedSiteIds } as UserPermissions) : undefined;
}

// Canonical alert site-scope condition (mirrors routes/alerts/alerts.ts:188-210).
// Returns null for unrestricted callers (no narrowing / no device leftJoin
// needed). For a restricted caller the query MUST leftJoin devices on
// alerts.deviceId; zero-site callers see no alerts.
function alertSiteCondition(auth: AuthContext): SQL | null {
  const parts: SQL[] = [];
  // Site axis on the alert's OWNING site: a topology policy alert follows its
  // topology site (M3-D6), never its origin device's current site.
  const siteScope = alertSiteScopeCondition(auth.allowedSiteIds);
  if (siteScope) parts.push(siteScope);
  // Exact-device axis (#6096) — ANDed on top, and independent of the site axis
  // (a device-LESS analysis run carries only this one). An org-level alert is not
  // attributable to the run's device, and `deviceId IN (…)` is false for NULL,
  // so those alerts drop out for a device-bound caller by construction.
  const deviceScope = deviceScopeCondition(auth, alerts.deviceId);
  if (deviceScope) parts.push(deviceScope);
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0]! : (and(...parts) as SQL);
}

// Whether a site-restricted caller must be denied an alert rule based on its
// target. Rules are not RLS-site-scoped, so resolve the rule's target to
// site(s) and fail closed: org/partner-wide ('all') rules and unresolvable
// targets are hidden from site-restricted callers. Always allowed (false) for
// unrestricted callers.
async function alertRuleTargetDenied(
  auth: AuthContext,
  rule: { targetType: string; targetId: string },
): Promise<boolean> {
  // Both axes, read INDEPENDENTLY (#6096 C2). The old guard was
  // `!auth.allowedSiteIds || !auth.canAccessSite`, which (a) waved a device-LESS
  // analysis run — device axis, no site axis — through as unrestricted, and
  // (b) failed OPEN when `allowedSiteIds` was set but `canAccessSite` was not.
  // `deviceSiteDenied` already denies that second shape, so only the
  // genuinely-unrestricted caller short-circuits here.
  const siteRestricted = auth.allowedSiteIds !== undefined;
  const deviceRestricted = auth.allowedDeviceIds !== undefined;
  if (!siteRestricted && !deviceRestricted) return false;
  // Site- and group-shaped targets keep their site-only check: a rule is a
  // site-shaped fleet resource, and denying those on the device axis would make
  // every one of them unreachable for a device-bound run (#6096 D2). The alert
  // DATA a rule exposes is narrowed separately by `alertSiteCondition`, which
  // carries the device axis. An org-wide ('all') target has no site to check at
  // all and is denied for every narrowed caller by the default branch.
  switch (rule.targetType) {
    case 'site':
      return deviceSiteDenied(auth, rule.targetId);
    case 'device':
      return deviceIdSiteDenied(auth, rule.targetId);
    case 'group': {
      const [group] = await db
        .select({ siteId: deviceGroups.siteId })
        .from(deviceGroups)
        .where(eq(deviceGroups.id, rule.targetId))
        .limit(1);
      // Null-site (org-wide) or missing group → fail closed.
      return deviceSiteDenied(auth, group?.siteId ?? null);
    }
    default:
      // 'all' / org-wide / unknown target → exceeds a site-restricted caller.
      return true;
  }
}

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing.
 *
 *  #6200: the third `context` argument is FORWARDED, not dropped. It used to
 *  be truncated here (the trap `services/aiTools.ts`'s `CoreAiTool.handler`
 *  doc calls out by name), which meant the user-owned-release branches below
 *  could not see `context.approverRelease` at all and so could not refuse a
 *  release whose auth and named approver disagree. */
function safeHandler(toolName: string, fn: FleetHandler): FleetHandler {
  return async (input, auth, context) => {
    try {
      // In a savepoint, or the error JSON below is lost to the commit (#11203).
      return await (hasDbAccessContext() ? withDbTransaction(() => fn(input, auth, context)) : fn(input, auth, context));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Internal error';
      const code = pgErrorCode(err);
      console.error(`[fleet:${toolName}]`, input.action, message, err);

      // Surface specific DB constraint errors instead of generic "Operation failed"
      if (isPgForeignKeyViolationCode(code)) {
        // #6206: a violated FK into `users` is a DIFFERENT failure from a
        // stale template/device/policy id, and the generic message actively
        // misdirects — it sends the reader looking for a deleted record when
        // the real cause is an actor id that is not a users row at all (an
        // `aiAgents.id` under an agent principal). Name it, so the next
        // occurrence is diagnosable from the tool output alone.
        const constraint = pgErrorConstraint(err);
        if (constraint && /users_id_fk$/.test(constraint)) {
          return JSON.stringify({
            error: 'Acting user not found — this action records an owner in a users column, and the '
              + 'current principal is not a user record. An AI agent principal cannot own this row.',
          });
        }
        return JSON.stringify({ error: `Referenced record not found — a required ID (template, device, policy, etc.) does not exist or was deleted.` });
      }
      if (code === '23505') return JSON.stringify({ error: `Duplicate entry — a record with this name or key already exists.` });
      if (code === '22P02') return JSON.stringify({ error: `Invalid ID format — expected a valid UUID.` });
      // Fail closed: anything else may embed the query/column list (#2603).
      return JSON.stringify({
        error: sanitizeThrownToolError(`fleet:${toolName}`, err, { action: input.action }),
      });
    }
  };
}

// ============================================
// get_fleet_findings helpers
// ============================================
//
// Mirrors the validation constants in routes/fleetFindings.ts (kept local
// here rather than imported — a service importing a route module would be
// the wrong dependency direction). The actual scoping/site-filtering logic
// is NOT duplicated: it lives solely in services/fleetFindings/query.ts's
// `listFleetFindings`, which this tool calls directly, per CLAUDE.md's
// warning about AI-tool/route dual-map drift. Keep these value lists in
// sync with routes/fleetFindings.ts's KIND_VALUES/SEVERITY_VALUES/STATUS_VALUES.

/**
 * Annotation for a deployment page that a site/device-restricted caller had rows
 * removed from (or that came back empty while the caller is restricted). Without
 * it an empty page is indistinguishable from "this organization runs no
 * deployments", which the model then reports as fact.
 */
const DEPLOYMENT_SITE_SCOPE_PARTIAL_NOTE =
  'Some deployments were withheld because they reach devices outside your site access — this list may be incomplete.';

const FLEET_FINDING_KIND_VALUES = ['metric_anomaly_pattern', 'log_correlation', 'reliability_offenders'] as const;
const FLEET_FINDING_SEVERITY_VALUES = ['info', 'warning', 'error', 'critical'] as const;
const FLEET_FINDING_STATUS_VALUES = ['open', 'acknowledged', 'dismissed', 'resolved'] as const;
const FLEET_FINDING_STATUS_SET = new Set<string>(FLEET_FINDING_STATUS_VALUES);
const DEFAULT_FLEET_FINDING_STATUSES: FleetFindingStatus[] = ['open', 'acknowledged'];

/** `status=open,acknowledged` CSV -> validated array, or `null` on an unknown value. */
function parseFleetFindingStatusCsv(raw: string | undefined): FleetFindingStatus[] | null {
  if (!raw) return [...DEFAULT_FLEET_FINDING_STATUSES];
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return [...DEFAULT_FLEET_FINDING_STATUSES];
  for (const item of items) {
    if (!FLEET_FINDING_STATUS_SET.has(item)) return null;
  }
  return items as FleetFindingStatus[];
}

// ============================================
// Register all fleet tools into the aiTools Map
// ============================================

export function registerFleetTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. manage_deployments — Generic deployment records
  // ============================================

  registerTool({
    tier: 1,
    domain: 'patching',
    searchHint: 'generic deployment records: list, get, device status, create draft, pause, cancel',
    definition: {
      name: 'manage_deployments',
      description: 'Generic deployment records: list, get, device_status, create (draft), pause, cancel. start and resume are not available: nothing is sent to devices. To deploy software use manage_software_deployments.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'device_status', 'create', 'start', 'pause', 'resume', 'cancel'], description: 'The action to perform' },
          deploymentId: { type: 'string', description: 'Deployment UUID (required for get/device_status/start/pause/resume/cancel)' },
          status: { type: 'string', enum: ['draft', 'pending', 'running', 'paused', 'completed', 'failed', 'cancelled'], description: 'Filter by status (for list)' },
          name: { type: 'string', description: 'Deployment name (for create)' },
          type: { type: 'string', description: 'Deployment type (for create)' },
          payload: { type: 'object', description: 'Deployment payload (for create)' },
          targetType: { type: 'string', description: 'Target type: device, group, filter, all (for create)' },
          targetConfig: { type: 'object', description: 'Target configuration (for create)' },
          rolloutConfig: { type: 'object', description: 'Rollout configuration: batch size, failure threshold (for create)' },
          schedule: { type: 'object', description: 'Schedule configuration (for create)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new deployment (create only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    precheckBeforeFiling: precheckDeploymentSending,
    handler: safeHandler('manage_deployments', async (input, auth, context) => {
      const action = input.action as string;
      const callerRefusal = deploymentCallerRefusal(action, auth);
      if (callerRefusal) return callerRefusal;
      if (DEPLOYMENT_SENDING_ACTIONS.has(action)) return deploymentSendingRefusal(input, auth);

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = orgWhere(auth, deployments.orgId);
        if (oc) conditions.push(oc);
        if (typeof input.status === 'string') conditions.push(eq(deployments.status, input.status as any));

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        // The site filter below lands AFTER the SQL LIMIT, so a restricted
        // caller whose newest deployments are all out of scope got an empty (or
        // short) page while reachable older ones existed — and the model reads
        // an empty page as "none exist". Over-scan a wider, still-bounded page
        // and slice after filtering, exactly as `manage_maintenance_windows`
        // does in this file.
        const restricted = Boolean(auth.allowedSiteIds || auth.allowedDeviceIds);
        const scanLimit = restricted ? Math.min(Math.max(limit * 5, 100), 500) : limit;
        const rows = await db.select({
          id: deployments.id,
          name: deployments.name,
          type: deployments.type,
          status: deployments.status,
          targetType: deployments.targetType,
          createdAt: deployments.createdAt,
          startedAt: deployments.startedAt,
          completedAt: deployments.completedAt,
        }).from(deployments)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(deployments.createdAt))
          .limit(scanLimit);

        // Deployments are site-attributable through their member devices, so a
        // site-restricted caller must not even see the metadata of a deployment
        // that reaches a device outside their sites (audit §1.1). Batched: one
        // extra query for a restricted caller, zero for an unrestricted one.
        const denied = await deniedDeploymentIds(auth, rows.map((r) => r.id));
        const filtered = denied.size > 0 ? rows.filter((r) => !denied.has(r.id)) : rows;
        const visible = filtered.slice(0, limit);
        // Tell the model the page was narrowed, so a short/empty result is not
        // reported back as "this organization has no deployments".
        const dropped = restricted && (denied.size > 0 || rows.length > filtered.length);

        return JSON.stringify({
          deployments: visible,
          showing: visible.length,
          ...(dropped || (restricted && visible.length === 0)
            ? { scopeNote: DEPLOYMENT_SITE_SCOPE_PARTIAL_NOTE }
            : {}),
        });
      }

      if (action === 'get') {
        if (!input.deploymentId) return JSON.stringify({ error: 'deploymentId is required' });
        const conditions: SQL[] = [eq(deployments.id, input.deploymentId as string)];
        const oc = orgWhere(auth, deployments.orgId);
        if (oc) conditions.push(oc);

        const [dep] = await db.select().from(deployments).where(and(...conditions)).limit(1);
        if (!dep) return JSON.stringify({ error: 'Deployment not found or access denied' });
        // Same gate the control actions carry: the progress counts below
        // aggregate over EVERY member device, so they are unattributable for a
        // caller who cannot reach all of them (audit §1.1).
        if (await deploymentSiteDenied(auth, dep.id)) return JSON.stringify({ error: 'Deployment not found or access denied' });

        // Get progress stats
        const stats = await db.select({
          total: sql<number>`count(*)`,
          pending: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'pending')`,
          running: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'running')`,
          completed: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'completed')`,
          failed: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'failed')`,
          skipped: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'skipped')`,
        }).from(deploymentDevices)
          .where(eq(deploymentDevices.deploymentId, dep.id));

        return JSON.stringify({ deployment: dep, progress: stats[0] });
      }

      if (action === 'device_status') {
        if (!input.deploymentId) return JSON.stringify({ error: 'deploymentId is required' });
        const conditions: SQL[] = [eq(deployments.id, input.deploymentId as string)];
        const oc = orgWhere(auth, deployments.orgId);
        if (oc) conditions.push(oc);

        const [dep] = await db.select().from(deployments).where(and(...conditions)).limit(1);
        if (!dep) return JSON.stringify({ error: 'Deployment not found or access denied' });

        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 100);
        // Site axis (app-layer only; RLS does NOT enforce it): a site-restricted
        // caller may only see per-device rows for devices in their allowed sites.
        const dsConditions: SQL[] = [eq(deploymentDevices.deploymentId, dep.id)];
        if (auth.allowedSiteIds) {
          if (auth.allowedSiteIds.length === 0) {
            return JSON.stringify({ deploymentId: dep.id, devices: [], showing: 0 });
          }
          dsConditions.push(inArray(devices.siteId, auth.allowedSiteIds));
        }
        // Exact-device axis, applied whether or not the site axis is set.
        const dsDeviceScope = deviceScopeCondition(auth, deploymentDevices.deviceId);
        if (dsDeviceScope) dsConditions.push(dsDeviceScope);
        const rows = await db.select({
          deviceId: deploymentDevices.deviceId,
          hostname: devices.hostname,
          status: deploymentDevices.status,
          batchNumber: deploymentDevices.batchNumber,
          retryCount: deploymentDevices.retryCount,
          startedAt: deploymentDevices.startedAt,
          completedAt: deploymentDevices.completedAt,
        }).from(deploymentDevices)
          .leftJoin(devices, eq(deploymentDevices.deviceId, devices.id))
          .where(and(...dsConditions))
          .limit(limit);

        return JSON.stringify({ deploymentId: dep.id, devices: rows, showing: rows.length });
      }

      if (action === 'create') {
        // #6200: `deployments.created_by` below is a `users` FK. An
        // agent-originated intent is released as the APPROVER
        // (USER_OWNED_RELEASE_ACTIONS), so the two must agree.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        const resolvedOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedOrg.orgId) return JSON.stringify({ error: resolvedOrg.error ?? 'Organization context required' });
        const orgId = resolvedOrg.orgId;
        // Same shared writer as POST /deployments: refuses a site- or
        // device-restricted caller before inserting, and refuses target
        // device ids the organization does not own before the draft is
        // persisted. The refusal is returned verbatim instead of thrown: a
        // thrown error would reach sanitizeThrownToolError, whose generic
        // message would leave the model blind to the offending ids.
        // The over-cap refusal is mapped the same way, so the model sees
        // the limit instead of a generic error, and so is a target group
        // whose definition is broken (the save rule, groupTargetSaveRule.ts).
        let created: Awaited<ReturnType<typeof createDraftDeployment>>;
        try {
          created = await createDraftDeployment(auth, {
            orgId,
            name: input.name as string,
            type: input.type as string,
            payload: input.payload as Record<string, unknown>,
            targetType: input.targetType as string,
            targetConfig: input.targetConfig as Record<string, unknown>,
            rolloutConfig: input.rolloutConfig as Record<string, unknown>,
            schedule: (input.schedule as Record<string, unknown>) ?? null,
            createdBy: auth.user.id,
          });
        } catch (err) {
          if (err instanceof ForeignTargetDeviceIdsError) {
            return JSON.stringify(foreignTargetDeviceRefusal(err.deviceIds));
          }
          if (err instanceof TooManyTargetDeviceIdsError) {
            return JSON.stringify(tooManyTargetDeviceIdsRefusal(err.limit));
          }
          if (err instanceof FilterTooLargeError) {
            return JSON.stringify(filterTooLargeRefusal(err));
          }
          if (err instanceof InvalidTargetFilterError) {
            return JSON.stringify(err.body);
          }
          if (err instanceof BrokenTargetGroupsError) {
            return JSON.stringify(err.body);
          }
          throw err;
        }

        const dep = created.deployment;
        return JSON.stringify({
          success: true,
          deploymentId: dep?.id,
          name: dep?.name,
          ...(created.warnings.length > 0 ? { warnings: created.warnings } : {}),
        });
      }

      if (action === 'pause') {
        if (!input.deploymentId) return JSON.stringify({ error: 'deploymentId is required' });
        const conditions: SQL[] = [eq(deployments.id, input.deploymentId as string)];
        const oc = orgWhere(auth, deployments.orgId);
        if (oc) conditions.push(oc);

        const [dep] = await db.select().from(deployments).where(and(...conditions)).limit(1);
        if (!dep) return JSON.stringify({ error: 'Deployment not found or access denied' });
        if (await deploymentSiteDenied(auth, dep.id)) return JSON.stringify({ error: 'Deployment not found or access denied' });
        if (dep.status !== 'running') return JSON.stringify({ error: `Cannot pause deployment in ${dep.status} status` });

        await db.update(deployments).set({ status: 'paused' }).where(eq(deployments.id, dep.id));
        return JSON.stringify({ success: true, message: `Deployment "${dep.name}" paused` });
      }

      if (action === 'cancel') {
        if (!input.deploymentId) return JSON.stringify({ error: 'deploymentId is required' });
        const conditions: SQL[] = [eq(deployments.id, input.deploymentId as string)];
        const oc = orgWhere(auth, deployments.orgId);
        if (oc) conditions.push(oc);

        const [dep] = await db.select().from(deployments).where(and(...conditions)).limit(1);
        if (!dep) return JSON.stringify({ error: 'Deployment not found or access denied' });
        if (await deploymentSiteDenied(auth, dep.id)) return JSON.stringify({ error: 'Deployment not found or access denied' });
        if (['completed', 'cancelled'].includes(dep.status)) return JSON.stringify({ error: `Cannot cancel deployment in ${dep.status} status` });

        await db.update(deployments).set({ status: 'cancelled', completedAt: new Date() }).where(eq(deployments.id, dep.id));
        return JSON.stringify({ success: true, message: `Deployment "${dep.name}" cancelled` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 3. manage_patches — Patch scanning, approval, installation
  // ============================================

  // Resolves the patchId to act on: the caller's explicit patchId if given,
  // otherwise a lookup by title/KB (external id) among patches actually
  // present on this org's fleet (mirrors action:'list' scoping, so a name
  // can't resolve to a patch this org has never seen). #5585: the AI could
  // only decline by UUID, which the model has no way to know without reading
  // page HTML — this closes that gap for approve/decline/defer.
  // An explicit patchId must be a catalog row a device the caller can see
  // reported, the same rule as the approval routes (catalogVisibility.ts).
  async function resolveManagePatchesPatchId(
    auth: AuthContext,
    orgId: string,
    input: Record<string, unknown>
  ): Promise<{ patchId: string } | { error: string }> {
    if (typeof input.patchId === 'string' && input.patchId) {
      // Postgres returns uuids lowercase; the caller may send any case.
      const patchId = input.patchId.toLowerCase();
      const visible = await visibleCatalogIds(auth, [patchId]);
      if (!visible.has(patchId)) return { error: 'Patch not found' };
      return { patchId };
    }
    const patchName = typeof input.patchName === 'string' ? input.patchName.trim() : '';
    if (!patchName) {
      return { error: 'patchId or patchName is required' };
    }

    const rows = await db
      .selectDistinct({ id: patches.id, title: patches.title, externalId: patches.externalId })
      .from(patches)
      .innerJoin(devicePatches, eq(devicePatches.patchId, patches.id))
      .where(and(
        eq(devicePatches.orgId, orgId),
        or(
          sql`${patches.title} ILIKE ${`%${patchName}%`}`,
          eq(patches.externalId, patchName),
        ),
      ))
      .orderBy(desc(patches.createdAt), desc(patches.id))
      .limit(6);

    if (rows.length === 0) {
      return { error: `No patch found matching "${patchName}" on this organization's fleet` };
    }
    if (rows.length > 1) {
      const exact = rows.filter((r) => r.title.toLowerCase() === patchName.toLowerCase() || r.externalId === patchName);
      if (exact.length === 1) return { patchId: exact[0]!.id };
      return {
        error: `Ambiguous patch name "${patchName}" (${rows.length} matches: ${rows.map((r) => r.title).join('; ')}). Use patchId instead.`,
      };
    }
    return { patchId: rows[0]!.id };
  }

  // Validates a ring UUID belongs to the resolved partner before it's used to
  // scope an approve/decline/defer. Mirrors resolvePatchApprovalPartnerIdForRing's
  // route-level check, but stays compatible with org-scoped AI callers (that
  // helper hard-rejects auth.scope === 'organization', which manage_patches
  // supports via resolvePartnerIdForOrg).
  async function resolveManagePatchesRingId(
    input: Record<string, unknown>,
    partnerId: string
  ): Promise<{ ringId: string | null } | { error: string }> {
    const ringId = typeof input.ringId === 'string' && input.ringId ? input.ringId : null;
    if (!ringId) return { ringId: null };

    const [ring] = await db
      .select({ partnerId: patchPolicies.partnerId })
      .from(patchPolicies)
      .where(eq(patchPolicies.id, ringId))
      .limit(1);
    if (!ring) return { error: 'Update ring not found' };
    if (ring.partnerId !== partnerId) return { error: 'Access denied to this update ring' };
    return { ringId };
  }

  registerTool({
    tier: 1,
    domain: 'patching',
    searchHint: 'missing patches, KB approval, not CVEs: list, compliance, scan, approve, decline, defer, bulk approve, install, rollback',
    alwaysLoad: true,
    deviceArgs: ['deviceIds', 'deviceId'],
    definition: {
      name: 'manage_patches',
      description: 'CVEs: get_vulnerability_report. Install requires BOTH patchIds and deviceIds. Approvals default partner-wide. Auto-approval: manage_policy_feature_link featureType "patch". Actions: list, compliance, scan, approve, decline, defer, bulk_approve, install, rollback, device_history.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'compliance', 'scan', 'approve', 'decline', 'defer', 'bulk_approve', 'install', 'rollback', 'device_history'], description: 'Install needs patchIds AND deviceIds; scan: deviceIds; bulk_approve: patchIds; approve/decline/defer: patchId/patchName; rollback: patchId+deviceIds' },
          patchId: { type: 'string', description: 'Patch UUID. Required for approve/decline/defer/rollback unless patchName is given (rollback always needs the UUID).' },
          patchName: { type: 'string', description: "Patch title or KB/external ID on this org's fleet (approve/decline/defer). Ambiguous matches return candidates." },
          patchIds: { type: 'array', items: { type: 'string' }, description: 'Patch UUIDs. Required for bulk_approve and install.' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'Device UUIDs. Required for scan, install, and rollback.' },
          deviceId: { type: 'string', description: "Single device UUID. list: scopes to one device w/ install status. device_history (required): scheduled+user job history, incl. jobs the audit log misses." },
          ringId: { type: 'string', description: 'Update ring UUID for approve/decline/defer. Omit for partner-wide approval; mutually exclusive with allRings.' },
          allRings: { type: 'boolean', description: "Decline only: revoke approval in every update ring for the partner. Mutually exclusive with ringId." },
          source: { type: 'string', enum: ['microsoft', 'apple', 'linux', 'third_party', 'custom'], description: 'Filter by source' },
          severity: { type: 'string', enum: ['critical', 'important', 'moderate', 'low', 'unknown'], description: 'Filter by severity' },
          status: { type: 'string', enum: ['pending', 'approved', 'rejected', 'deferred'], description: 'Filter by approval status' },
          resultStatus: { type: 'string', enum: ['pending', 'running', 'queued', 'completed', 'failed', 'skipped'], description: 'device_history only: filter by patch job result status.' },
          since: { type: 'string', description: 'device_history only: ISO timestamp, start of the window. Default: 14 days ago.' },
          until: { type: 'string', description: 'device_history only: ISO timestamp, end of the window. Default: now.' },
          deferUntil: { type: 'string', description: 'ISO date to defer until (for defer). Scheduled runs skip the patch until then; the ring rules apply after it. No date: waits until somebody decides.' },
          notes: { type: 'string', description: 'Approval/decline notes' },
          configPolicyId: { type: 'string', description: 'Configuration policy UUID to attach patch settings to (for setup_auto_approval). If omitted, creates a new policy.' },
          scheduleFrequency: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: 'Patch scan frequency (for setup_auto_approval, default: weekly)' },
          scheduleTime: { type: 'string', description: 'Time to run scans in HH:MM format (for setup_auto_approval, default: 02:00)' },
          rebootPolicy: { type: 'string', enum: ['if_required', 'always', 'never'], description: 'Reboot policy after patching (for setup_auto_approval, default: if_required)' },
          sources: { type: 'array', items: { type: 'string', enum: ['os', 'third_party', 'custom'] }, description: 'Patch sources to include (for setup_auto_approval, default: ["os"])' },
          ...pageParamSchema(25, 100),
          orgId: {
            type: 'string',
            description: 'Org UUID. install: owns the target devices (required if you can access several orgs). list/compliance: narrows to it (default: every org you can access).',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_patches', async (input, auth, context) => {
      const action = input.action as string;
      const mfaError = mfaGatedToolError('manage_patches', action, auth);
      if (mfaError) return mfaError;
      const orgId = getOrgId(auth);

      if (action === 'approve' || action === 'decline' || action === 'defer' || action === 'bulk_approve') {
        // #6206: all four write `patch_approvals.approved_by`, a `users` FK.
        // These are tier-2 actions, so an agent principal would execute them
        // inline under its own auth and store an `aiAgents.id` there — a
        // guaranteed 23503 the agent cannot interpret (the generic mapping in
        // safeHandler blames a missing template/device/policy). Refuse before
        // any partner resolution or write.
        if (isAgentPrincipalCaller(auth)) return refuseFleetAgentPrincipal(action);
        if (!canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
        }
        // A patch approval is partner-wide fleet POLICY: it decides what every
        // device under the partner may install, and carries no device or site
        // argument at all. So no caller narrowed to specific devices or sites
        // may set it — mirroring the org-wide governance ceiling applied to
        // setup_auto_approval below, but checking both axes directly because
        // `canMutateOrgWideGovernance` only speaks for org-scope principals.
        if (isScopeNarrowedCaller(auth)) {
          return JSON.stringify({
            error: auth.allowedDeviceIds
              ? DEVICE_SCOPE_FLEET_DENIED_MESSAGE
              : SITE_CEILING_WRITE_DENIED_MESSAGE,
          });
        }
      }

      if (action === 'setup_auto_approval') {
        return JSON.stringify({
          error: 'Action "setup_auto_approval" is disabled. Auto-approval and per-app block/pin rules are configured on an Update Ring with manage_update_rings. Link the ring to a configuration policy with manage_policy_feature_link (featureType "patch", featurePolicyId = the ring id).',
        });
      }

      if (action === 'list') {
        // `patches` is a global vendor catalog (no org/device columns). Always
        // scope to the caller's tenant via device_patches so the list reflects
        // patches actually present on this org's fleet — never the raw catalog,
        // which would be identical for every device/tenant (issue #2112).
        const deviceId = typeof input.deviceId === 'string' ? input.deviceId : undefined;
        // #7827: a device-scoped list takes the org from the device row.
        // #10396: an org-wide list covers the explicit `orgId`, else every org
        // the caller reaches. Never `accessibleOrgIds[0]`: for a partner login
        // that is one arbitrary customer org presented as the whole fleet.
        let listOrgIds: string[];
        let listScope: Record<string, unknown>;
        if (deviceId) {
          const listDevice = await resolveDeviceOrg(auth, deviceId);
          if (!listDevice) return JSON.stringify({ error: 'Device not found or access denied' });
          const namedOrgId = inputOrgIdOf(input);
          if (namedOrgId && namedOrgId !== listDevice.orgId) {
            return JSON.stringify({ error: `Device ${deviceId} does not belong to organization ${namedOrgId}` });
          }
          listOrgIds = [listDevice.orgId];
          listScope = { deviceId };
        } else {
          const readScope = resolveReadableToolOrgScope(auth, inputOrgIdOf(input));
          if (!readScope.ok) return JSON.stringify({ error: readScope.error });
          listOrgIds = readScope.orgIds;
          listScope = readScopeSummary(readScope);
        }
        const page = readPageArgs('manage_patches', input, { defaultLimit: 25, maxLimit: 100 });
        if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
        const { limit, offset, fingerprint } = page;

        // Effective severity/category (patchSeverityOverlay.ts): the trusted
        // shared classification when known, else this device's (or, org-wide,
        // any of this org's devices') own reported value. `patches.severity`/
        // `.category` alone stay 'unknown'/NULL forever for
        // microsoft/apple/linux/custom sources — an AI query like "list
        // critical outstanding patches" would otherwise silently omit or
        // mis-bucket most of a Windows-heavy fleet's patch volume, and would
        // disagree with what patchEligibility.ts's auto-approval check sees
        // for the same patch. Every query below is already pinned to
        // `devicePatches.orgId IN listOrgIds` — the caller's own reach — (and,
        // for the device-scoped branch, also `devicePatches.deviceId =
        // deviceId`), so this never reaches past the caller's tenants.
        const catalogConds: SQL[] = [];
        if (typeof input.source === 'string') catalogConds.push(eq(patches.source, input.source as any));
        if (typeof input.severity === 'string') catalogConds.push(sql`${EFFECTIVE_PATCH_SEVERITY_SQL} = ${input.severity}`);

        // Both axes, independent of each other: a site-restricted human sees
        // their sites' patch inventory, a device-bound or device-LESS agent run
        // only its own devices'. `null` = unrestricted (no narrowing, no query).
        const patchListAllowed = await resolveSiteAllowedDeviceIds(listOrgIds, auth);
        if (patchListAllowed && patchListAllowed.length === 0) {
          return JSON.stringify({ ...pageEnvelope({ key: 'patches', items: [], limit, offset, fingerprint }), note: SITE_SCOPE_EMPTY_NOTE });
        }
        const patchListScope: SQL[] = patchListAllowed ? [inArray(devicePatches.deviceId, patchListAllowed)] : [];

        if (deviceId) {
          // Per-device: patches on this specific device, with install status.
          // One device_patches row per patch here, so the per-row effective
          // fragment applies directly — no aggregation needed.
          const patchCols = {
            id: patches.id,
            source: patches.source,
            externalId: patches.externalId,
            title: EFFECTIVE_PATCH_TITLE_SQL,
            severity: EFFECTIVE_PATCH_SEVERITY_SQL,
            category: EFFECTIVE_PATCH_CATEGORY_SQL,
            releaseDate: EFFECTIVE_PATCH_RELEASE_DATE_SQL,
            requiresReboot: EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
          };
          const rows = await db.select({ ...patchCols, status: devicePatches.status })
            .from(devicePatches)
            .innerJoin(patches, eq(devicePatches.patchId, patches.id))
            .where(and(orgIdIn(devicePatches.orgId, listOrgIds), eq(devicePatches.deviceId, deviceId), ...patchListScope, ...catalogConds))
            .orderBy(desc(patches.createdAt), desc(patches.id))
            .limit(limit + 1)
            .offset(offset);
          return JSON.stringify({ ...pageEnvelope({ key: 'patches', items: rows, limit, offset, fingerprint }), scope: listScope });
        }

        // Org-wide: one row per catalog entry present on any in-scope device.
        // A plain per-row severity/category column can't be shown here —
        // several devices can report different values for the same shared
        // patch row — so this collapses via GROUP BY (instead of the previous
        // selectDistinct) and shows the most severe effective value seen
        // across the in-scope devices reporting this patch (worst case wins,
        // never under-reports risk). Aggregated over the caller's own orgs'
        // device_patches rows only (`devicePatches.orgId IN listOrgIds`).
        const rows = await db.select({
          id: patches.id,
          source: patches.source,
          externalId: patches.externalId,
          // One of the caller's own devices' reports, never another tenant's.
          title: sql<string>`MAX(${EFFECTIVE_PATCH_TITLE_SQL})`,
          severity: AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL,
          category: AGGREGATED_EFFECTIVE_PATCH_CATEGORY_SQL,
          releaseDate: sql<string | null>`MAX(${EFFECTIVE_PATCH_RELEASE_DATE_SQL})`,
          // The caller's own devices' reports (any of them needs a restart).
          requiresReboot: AGGREGATED_EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL,
          createdAt: patches.createdAt,
        })
          .from(patches)
          .innerJoin(devicePatches, eq(devicePatches.patchId, patches.id))
          .where(and(orgIdIn(devicePatches.orgId, listOrgIds), ...patchListScope, ...catalogConds))
          .groupBy(patches.id, patches.source, patches.externalId, patches.createdAt)
          .orderBy(desc(patches.createdAt), desc(patches.id))
          .limit(limit + 1)
          .offset(offset);

        return JSON.stringify({ ...pageEnvelope({ key: 'patches', items: rows, limit, offset, fingerprint }), scope: listScope });
      }

      if (action === 'compliance') {
        // #10396: the explicit `orgId`, else every org the caller reaches —
        // never `accessibleOrgIds[0]` (one arbitrary org shown as the fleet).
        const readScope = resolveReadableToolOrgScope(auth, inputOrgIdOf(input));
        if (!readScope.ok) return JSON.stringify({ error: readScope.error });
        const complianceOrgIds = readScope.orgIds;
        const complianceScope = readScopeSummary(readScope);

        // Approvals are partner-scoped: derive partner from org for the approval
        // stats query. A multi-org reach is a partner caller's, so it carries
        // `auth.partnerId`; only a single org can be resolved to its partner.
        const compliancePartnerId = auth.partnerId
          ?? (complianceOrgIds.length === 1 ? await resolvePartnerIdForOrg(complianceOrgIds[0]!) : null);
        if (!compliancePartnerId) return JSON.stringify({ error: 'Could not resolve partner for organization' });

        // `patch_approvals` has no org column — a bare partner-id count tells an
        // org-scoped caller how many approvals exist across every SIBLING org
        // under the partner. Narrow to patches actually present on the in-scope
        // orgs' fleets (an EXISTS over device_patches, so the count stays one
        // query and the site/device narrowing below keeps its own call order).
        // A deferral whose date has come no longer decides anything: it counts as pending.
        const approvalStats = await db.select({
          total: sql<number>`count(*)`,
          pending: sql<number>`count(*) filter (where ${patchApprovals.status} = 'pending' or (${patchApprovals.status} = 'deferred' and not (${patchApprovals.deferUntil} is null or ${patchApprovals.deferUntil} > (now() at time zone 'UTC'))))`,
          approved: sql<number>`count(*) filter (where ${patchApprovals.status} = 'approved')`,
          rejected: sql<number>`count(*) filter (where ${patchApprovals.status} = 'rejected')`,
          deferred: sql<number>`count(*) filter (where ${patchApprovals.status} = 'deferred' and (${patchApprovals.deferUntil} is null or ${patchApprovals.deferUntil} > (now() at time zone 'UTC')))`,
        }).from(patchApprovals)
          .where(and(
            eq(patchApprovals.partnerId, compliancePartnerId),
            sql`EXISTS (SELECT 1 FROM ${devicePatches} WHERE ${devicePatches.patchId} = ${patchApprovals.patchId} AND ${orgIdIn(devicePatches.orgId, complianceOrgIds)})`,
          ));

        // Computed live from device_patches for every caller. The precomputed
        // `patch_compliance_snapshots` table this used to read for unrestricted
        // callers had no writer, so that path always answered "No compliance
        // data available yet" (#10396); the table is now dropped (#11593).
        //
        // Site AND exact-device axes (app-layer only; RLS does NOT enforce
        // either): a narrowed caller is counted over its in-scope devices only
        // (mirrors routes/patches/compliance.ts, which zeroes the response for
        // a zero-site caller). `resolveSiteAllowedDeviceIds` intersects both
        // axes and returns null only when NEITHER is set, so a device-LESS
        // analysis run is narrowed too (#6096 C2).
        const allowed = await resolveSiteAllowedDeviceIds(complianceOrgIds, auth);
        const siteScoped = allowed !== null;
        if (allowed && allowed.length === 0) {
          return JSON.stringify({
            snapshot: { totalDevices: 0, scannedDevices: 0, notScannedDevices: 0, compliantDevices: 0, nonCompliantDevices: 0, pendingPatches: 0, installedPatches: 0, failedPatches: 0, missingPatches: 0, siteScoped: true },
            approvals: approvalStats[0],
            scope: complianceScope,
          });
        }
        // The counted population is the tech-facing one GET /patches/compliance
        // and the device KPIs use (#9611): decommissioned, ephemeral Quick
        // Support and parked devices are excluded from the total AND from the
        // patch counts, so the figures match the Patches page.
        const populationConds: SQL[] = [
          orgIdIn(devices.orgId, complianceOrgIds),
          ...techFacingDeviceConditions(),
          ...(allowed ? [inArray(devices.id, allowed)] : []),
        ];
        const [patchStats] = await db.select({
          pending: sql<number>`count(*) filter (where ${devicePatches.status} = 'pending')`,
          installed: sql<number>`count(*) filter (where ${devicePatches.status} = 'installed')`,
          failed: sql<number>`count(*) filter (where ${devicePatches.status} = 'failed')`,
          missing: sql<number>`count(*) filter (where ${devicePatches.status} = 'missing')`,
          // As on the Patches page: 'missing' is a tombstone, not an outstanding patch.
          devicesNeedingPatches: sql<number>`count(distinct ${devicePatches.deviceId}) filter (where ${inArray(devicePatches.status, [...OUTSTANDING_DEVICE_PATCH_STATUSES])})`,
        }).from(devicePatches)
          .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
          .where(and(orgIdIn(devicePatches.orgId, complianceOrgIds), ...populationConds));

        // A device that was never scanned is neither compliant nor not.
        const { scanned: scannedDevices, notScanned } = await countPatchScannedDevices(populationConds);
        const nonCompliant = Number(patchStats?.devicesNeedingPatches ?? 0);
        return JSON.stringify({
          snapshot: {
            totalDevices: scannedDevices + notScanned,
            scannedDevices,
            notScannedDevices: notScanned,
            compliantDevices: Math.max(0, scannedDevices - nonCompliant),
            nonCompliantDevices: nonCompliant,
            pendingPatches: Number(patchStats?.pending ?? 0),
            installedPatches: Number(patchStats?.installed ?? 0),
            failedPatches: Number(patchStats?.failed ?? 0),
            missingPatches: Number(patchStats?.missing ?? 0),
            ...(siteScoped ? { siteScoped: true } : {}),
          },
          approvals: approvalStats[0],
          scope: complianceScope,
        });
      }

      if (action === 'scan') {
        // #10383: this branch used to validate deviceIds and return
        // `success: true` without dispatching anything — the technician
        // approved a Tier-2 card for a no-op. It now queues the same
        // `patch_scan` command as POST /patches/scan (routes/patches/
        // operations.ts), one per device, and reports each outcome honestly.
        if (!Array.isArray(input.deviceIds) || input.deviceIds.length === 0) return JSON.stringify({ error: 'deviceIds is required' });
        const scanDeviceIds = [...new Set(input.deviceIds as string[])];

        // Every device must be in the caller's org AND site/device scope
        // (#7827: each device's own org is authoritative). All-or-nothing,
        // before any dispatch: the approval card named exactly this set, so a
        // partial scan would act on something other than what was approved.
        const scanDevices = await db.select({ id: devices.id, siteId: devices.siteId, orgId: devices.orgId })
          .from(devices)
          .where(and(inArray(devices.id, scanDeviceIds), orgWhere(auth, devices.orgId)));
        const accessibleScanDevices = new Map(
          scanDevices
            .filter((d) => !deviceSiteDenied(auth, d.siteId, d.id))
            .map((d) => [d.id, d] as const),
        );
        const deniedScanIds = scanDeviceIds.filter((id) => !accessibleScanDevices.has(id));
        if (deniedScanIds.length > 0) {
          return JSON.stringify({
            error: `${deniedScanIds.length} device(s) not found or access denied — no scan was queued`,
            deviceIds: deniedScanIds,
          });
        }

        const queued: Array<{ deviceId: string; commandId: string; delivery: string }> = [];
        const failed: Array<{ deviceId: string; error: string }> = [];
        // Sequential, and deliberately NOT wrapped per device in try/catch:
        // the handler runs inside one per-call transaction, so a thrown DB
        // error aborts it and rolls back every row queued earlier in this
        // loop. Catching it would report those rolled-back commands as
        // queued. A throw fails the whole call through safeHandler instead;
        // per-device refusals come back as `error` results, not throws.
        for (const deviceId of scanDeviceIds) {
          const device = accessibleScanDevices.get(deviceId)!;
          const result = await aiQueueCommandForExecution(
            auth,
            'manage_patches',
            deviceId,
            CommandTypes.PATCH_SCAN,
            {},
            { userId: auth.user?.id, expectedOrgId: device.orgId },
          );
          // A `cancelled` result carries both a command row and an error:
          // the row exists but will never run, so it is a failure.
          if (result.error || !result.command) {
            failed.push({ deviceId, error: result.error ?? 'Patch scan was not queued' });
            continue;
          }
          queued.push({ deviceId, commandId: result.command.id, delivery: result.delivery ?? result.command.status });
        }

        if (queued.length === 0) {
          return JSON.stringify({
            success: false,
            error: `No patch scan was queued — all ${failed.length} device(s) refused it (see failed[]).`,
            queued,
            failed,
          });
        }
        return JSON.stringify({
          success: failed.length === 0,
          message: `Patch scan queued for ${queued.length} of ${scanDeviceIds.length} device(s)`
            + (failed.length > 0 ? `; ${failed.length} refused it (see failed[])` : '')
            + '. An online device runs it now; an offline one runs it when it next checks in. The scan updates the device\'s patch inventory when it finishes (usually a few minutes) — check with manage_patches action "list" and that deviceId.',
          queued,
          failed,
        });
      }

      if (action === 'approve' || action === 'decline') {
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });

        const resolvedPatch = await resolveManagePatchesPatchId(auth, orgId, input);
        if ('error' in resolvedPatch) return JSON.stringify({ error: resolvedPatch.error });
        const patchId = resolvedPatch.patchId;

        const approveDeclinePartnerId = auth.partnerId ?? await resolvePartnerIdForOrg(orgId);
        if (!approveDeclinePartnerId) return JSON.stringify({ error: 'Could not resolve partner for organization' });

        // #5585: allRings clears every ring-specific approval for the patch,
        // not just the blanket/current-ring one — a blanket-only decline
        // leaves previously-approved ring rows live (patchApprovalEvaluator
        // matches either row). Only meaningful for decline.
        if (action === 'decline' && input.allRings === true) {
          const { ringIds, failedRingIds } = await declineAllRingApprovals(
            approveDeclinePartnerId,
            patchId,
            (input.notes as string) ?? null,
            auth,
          );
          const success = failedRingIds.length === 0;
          return JSON.stringify({
            success,
            message: success
              ? `Patch declined across all ${ringIds.length} approval scope(s) for this partner`
              : `Patch declined for ${ringIds.length} of ${ringIds.length + failedRingIds.length} approval scope(s); ${failedRingIds.length} failed — retry to finish clearing the rest`,
            patchId,
            declinedRingIds: ringIds,
            failedRingIds,
          });
        }

        const resolvedRing = await resolveManagePatchesRingId(input, approveDeclinePartnerId);
        if ('error' in resolvedRing) return JSON.stringify({ error: resolvedRing.error });

        const status = action === 'approve' ? 'approved' : 'rejected';
        await upsertPatchApproval({
          partnerId: approveDeclinePartnerId,
          patchId,
          ringId: resolvedRing.ringId,
          status,
          approvedBy: auth.user.id,
          approvedAt: new Date(),
          notes: (input.notes as string) ?? null,
        }, auth);

        return JSON.stringify({ success: true, message: `Patch ${action}d`, patchId });
      }

      if (action === 'defer') {
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });

        const resolvedPatch = await resolveManagePatchesPatchId(auth, orgId, input);
        if ('error' in resolvedPatch) return JSON.stringify({ error: resolvedPatch.error });
        const patchId = resolvedPatch.patchId;

        const deferPartnerId = auth.partnerId ?? await resolvePartnerIdForOrg(orgId);
        if (!deferPartnerId) return JSON.stringify({ error: 'Could not resolve partner for organization' });

        const resolvedRing = await resolveManagePatchesRingId(input, deferPartnerId);
        if ('error' in resolvedRing) return JSON.stringify({ error: resolvedRing.error });

        const deferUntil = input.deferUntil ? new Date(input.deferUntil as string) : null;
        await upsertPatchApproval({
          partnerId: deferPartnerId,
          patchId,
          ringId: resolvedRing.ringId,
          status: 'deferred',
          approvedBy: auth.user.id,
          deferUntil,
          notes: (input.notes as string) ?? null,
        }, auth);

        return JSON.stringify({ success: true, message: `Patch deferred${deferUntil ? ` until ${deferUntil.toISOString()}` : ' until somebody decides'}`, patchId });
      }

      if (action === 'bulk_approve') {
        if (!Array.isArray(input.patchIds) || input.patchIds.length === 0) return JSON.stringify({ error: 'patchIds is required' });
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });

        const bulkPartnerId = auth.partnerId ?? await resolvePartnerIdForOrg(orgId);
        if (!bulkPartnerId) return JSON.stringify({ error: 'Could not resolve partner for organization' });

        let approved = 0;
        const failed: string[] = [];
        // Postgres returns uuids lowercase; the caller may send any case.
        const requestedPatchIds = [...new Set((input.patchIds as string[]).slice(0, 50).map((id) => id.toLowerCase()))];
        const visible = await visibleCatalogIds(auth, requestedPatchIds);
        for (const patchId of requestedPatchIds) {
          if (!visible.has(patchId)) {
            failed.push(patchId);
            continue;
          }
          try {
            await upsertPatchApproval({
              partnerId: bulkPartnerId,
              patchId,
              ringId: null,
              status: 'approved',
              approvedBy: auth.user.id,
              approvedAt: new Date(),
              notes: (input.notes as string) ?? null,
            }, auth);
            approved++;
          } catch (err) {
            console.error(`[fleet:manage_patches] bulk_approve failed for ${patchId}:`, err);
            failed.push(patchId);
          }
        }

        return JSON.stringify({
          success: failed.length === 0,
          message: `${approved} patch(es) approved${failed.length > 0 ? `, ${failed.length} failed` : ''}`,
          approved,
          failed: failed.length > 0 ? failed : undefined,
        });
      }

      if (action === 'install') {
        // #6200: `patch_jobs.created_by` below is a `users` FK. An
        // agent-originated intent is released as the APPROVER
        // (USER_OWNED_RELEASE_ACTIONS), so the two must agree.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!Array.isArray(input.patchIds) || !Array.isArray(input.deviceIds)) return JSON.stringify({ error: 'patchIds and deviceIds are required' });
        const resolvedInstallOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedInstallOrg.orgId) {
          const split = await patchInstallSplitByOrg(auth, input.deviceIds as string[]);
          return JSON.stringify(split ?? { error: resolvedInstallOrg.error ?? 'Organization context required' });
        }
        const installOrgId = resolvedInstallOrg.orgId;

        // Validate devices belong to this org AND the caller's site scope. Site
        // is an app-layer axis (RLS does NOT enforce it), so a site-restricted
        // caller installing patches must be denied for out-of-site devices.
        const ownedDevices = await db.select({ id: devices.id, siteId: devices.siteId })
          .from(devices)
          .where(and(
            eq(devices.orgId, installOrgId),
            inArray(devices.id, input.deviceIds as string[]),
          ));
        const ownedIds = new Set(
          ownedDevices.filter((d) => !deviceSiteDenied(auth, d.siteId, d.id)).map((d) => d.id),
        );
        const unauthorizedIds = (input.deviceIds as string[]).filter((id) => !ownedIds.has(id));
        if (unauthorizedIds.length > 0) {
          const split = await patchInstallSplitByOrg(auth, input.deviceIds as string[]);
          return JSON.stringify(split ?? { error: `Access denied: ${unauthorizedIds.length} device(s) not in your organization or site scope` });
        }

        const [job] = await db.insert(patchJobs).values({
          orgId: installOrgId,
          name: `AI-initiated patch install - ${new Date().toISOString()}`,
          patches: { patchIds: input.patchIds },
          targets: { deviceIds: input.deviceIds },
          status: 'scheduled',
          scheduledAt: new Date(),
          devicesTotal: (input.deviceIds as string[]).length,
          devicesPending: (input.deviceIds as string[]).length,
          createdBy: auth.user.id,
        }).returning();

        return JSON.stringify({ success: true, jobId: job?.id, patchCount: (input.patchIds as string[]).length, deviceCount: (input.deviceIds as string[]).length });
      }

      if (action === 'rollback') {
        // #6200: `patch_rollbacks.initiated_by` below is a `users` FK.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!input.patchId) return JSON.stringify({ error: 'patchId is required' });
        if (!Array.isArray(input.deviceIds) || input.deviceIds.length === 0) return JSON.stringify({ error: 'deviceIds is required for rollback' });
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });

        // #12492: the same rollback as POST /patches/:id/rollback, for every
        // listed device. Each device's own org is authoritative (#7827), and
        // the site axis is app-layer only (RLS does NOT enforce it).
        const rollback = await queuePatchRollbacks({
          patchId: input.patchId as string,
          deviceIds: input.deviceIds as string[],
          reason: (input.notes as string) ?? 'Initiated via AI assistant',
          initiatedBy: auth.user.id,
          canAccess: (d) => auth.canAccessOrg(d.orgId) && !deviceSiteDenied(auth, d.siteId, d.id),
          queue: (d, type, payload) =>
            aiQueueCommandForExecution(auth, 'manage_patches', d.id, type, payload, { userId: auth.user.id, expectedOrgId: d.orgId }),
        });
        if (!rollback) return JSON.stringify({ error: 'Patch not found' });
        const { queued, failed, skipped } = rollback;
        if (rollback.accessibleDevices.length === 0) {
          return JSON.stringify({
            error: 'No rollback was queued: each device was not found or access denied, or does not have this patch installed (see skipped).',
            skipped,
          });
        }
        if (queued.length === 0) {
          return JSON.stringify({
            success: false,
            error: `No rollback was queued: all ${failed.length} device(s) refused it (see failed[]).`,
            queued,
            failed,
            skipped,
          });
        }
        return JSON.stringify({
          success: failed.length === 0,
          message: `Rollback queued for ${queued.length} device(s)` + (failed.length > 0 ? `; ${failed.length} refused it (see failed[])` : '') + '.',
          queued,
          failed,
          skipped,
        });
      }

      if (action === 'device_history') {
        // #6665: scheduled patch jobs (`patch_jobs.created_by IS NULL`) write no
        // `audit_logs` row for the device, so `query_audit_log` is blind to them.
        // This is the read path that closes that gap — join patch_job_results
        // (one row per patch per device per job) back to the parent job and the
        // vendor catalog, scoped to one device.
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });
        const deviceId = typeof input.deviceId === 'string' ? input.deviceId : undefined;
        if (!deviceId) return JSON.stringify({ error: 'deviceId is required for device_history' });

        const device = await resolveDeviceOrg(auth, deviceId);
        if (!device) return JSON.stringify({ error: 'Device not found or access denied' });
        const now = new Date();
        const DEFAULT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
        const since = typeof input.since === 'string' && !Number.isNaN(Date.parse(input.since))
          ? new Date(input.since)
          : new Date(now.getTime() - DEFAULT_WINDOW_MS);
        const until = typeof input.until === 'string' && !Number.isNaN(Date.parse(input.until))
          ? new Date(input.until)
          : now;
        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);

        const historyConds: SQL[] = [
          eq(patchJobs.orgId, device.orgId),
          eq(patchJobResults.deviceId, deviceId),
          gte(patchJobResults.createdAt, since),
          lte(patchJobResults.createdAt, until),
        ];
        if (typeof input.resultStatus === 'string') {
          historyConds.push(eq(patchJobResults.status, input.resultStatus as any));
        }

        const rows = await db.select({
          jobId: patchJobs.id,
          jobName: patchJobs.name,
          createdBy: patchJobs.createdBy,
          scheduledAt: patchJobs.scheduledAt,
          jobStartedAt: patchJobs.startedAt,
          jobCompletedAt: patchJobs.completedAt,
          patchTitle: patches.title,
          patchSource: patches.source,
          patchExternalId: patches.externalId,
          resultStatus: patchJobResults.status,
          exitCode: patchJobResults.exitCode,
          errorMessage: patchJobResults.errorMessage,
          resultStartedAt: patchJobResults.startedAt,
          resultCompletedAt: patchJobResults.completedAt,
        })
          .from(patchJobResults)
          .innerJoin(patchJobs, eq(patchJobResults.jobId, patchJobs.id))
          .leftJoin(patches, eq(patchJobResults.patchId, patches.id))
          .where(and(...historyConds))
          .orderBy(desc(patchJobResults.createdAt))
          .limit(limit);

        // Never echo the raw `output` column here — it duplicates the whole
        // batch's stdout/stderr JSON per row. errorMessage is the targeted
        // failure signal; truncate it too so one giant installer log can't
        // blow the tool result budget.
        const ERROR_MESSAGE_TRUNCATE_LEN = 300;
        const history = rows.map((r) => ({
          jobId: r.jobId,
          jobName: r.jobName,
          initiator: r.createdBy ? 'user' : 'scheduled',
          scheduledAt: r.scheduledAt,
          jobStartedAt: r.jobStartedAt,
          jobCompletedAt: r.jobCompletedAt,
          patchTitle: r.patchTitle,
          patchSource: r.patchSource,
          patchExternalId: r.patchExternalId,
          resultStatus: r.resultStatus,
          exitCode: r.exitCode,
          errorMessage: r.errorMessage
            ? (r.errorMessage.length > ERROR_MESSAGE_TRUNCATE_LEN
              ? `${r.errorMessage.slice(0, ERROR_MESSAGE_TRUNCATE_LEN)}… (truncated)`
              : r.errorMessage)
            : null,
          startedAt: r.resultStartedAt,
          completedAt: r.resultCompletedAt,
        }));

        return JSON.stringify({
          deviceId,
          since: since.toISOString(),
          until: until.toISOString(),
          history,
          showing: history.length,
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 4. manage_groups — Device group lifecycle
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'device groups: list, get, preview, membership log, review state, create, update, delete, add/remove devices',
    deviceArgs: ['deviceIds'],
    definition: {
      name: 'manage_groups',
      description: 'Manage device groups: list, get with members, preview a dynamic filter, membership log, a reviewed group\'s review list (review_state), create/update/delete, add/remove devices. Actions: list, get, preview, membership_log, review_state, create, update, delete, add_devices, remove_devices.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'preview', 'membership_log', 'review_state', 'create', 'update', 'delete', 'add_devices', 'remove_devices'], description: 'The action to perform' },
          groupId: { type: 'string', description: 'Group UUID (required for get/membership_log/review_state/update/delete/add_devices/remove_devices)' },
          name: { type: 'string', description: 'Group name (for create/update)' },
          description: { type: ['string', 'null'], description: 'Group description, up to 1000 characters (for create/update); null on update clears it' },
          type: { type: 'string', enum: ['static', 'dynamic'], description: 'Group type (for create/list filter)' },
          siteId: { type: 'string', description: 'Site UUID filter (for list) or scope (for create)' },
          filterConditions: { type: ['object', 'null'], description: 'Dynamic filter conditions (create/update/preview). Update: null clears the rule; required for a dynamic group with no rule; refused for a static group' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'Device UUIDs (for add_devices/remove_devices)' },
          limit: { type: 'number', description: 'Max results (default 25, max 200)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new group (create only). Required unless you can access exactly one organization.',
          },
          admissionState: { type: 'string', enum: ['admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched'], description: 'review_state filter' },
          cursor: { type: 'string', description: 'review_state: previous nextCursor (limit max 40)' },
          confirmReviewChange: {
            type: 'array',
            items: { type: 'object', properties: { groupId: { type: 'string' }, direction: { type: 'string', enum: ['enter'] }, revision: { type: 'number' } }, required: ['groupId', 'direction', 'revision'] },
            description: 'update: the confirmReviewChange a 409 answer gave',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_groups', async (input, auth, context) => {
      const action = input.action as string;
      // The input schema only checks; it does not rewrite the value. Store the
      // trimmed name and refuse one that is blank after trimming.
      if (typeof input.name === 'string') {
        input = { ...input, name: input.name.trim() };
        if (!input.name && (action === 'create' || action === 'update')) {
          return JSON.stringify({ error: 'Group name is required' });
        }
      }
      const orgId = getOrgId(auth);
      const canReadPartnerGroups = auth.scope === 'partner' && !!auth.partnerId && auth.partnerOrgAccess !== 'none';
      const groupReadCondition = auth.scope === 'system' ? undefined : or(
        and(isNotNull(deviceGroups.orgId), orgWhere(auth, deviceGroups.orgId)),
        canReadPartnerGroups && auth.partnerId
          ? and(isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, auth.partnerId))
          : undefined,
      );
      const groupReadable = (group: { orgId: string | null; partnerId: string | null }): boolean =>
        group.orgId !== null || auth.scope === 'system'
        || (canReadPartnerGroups && group.partnerId === auth.partnerId);

      // Device groups are SITE-shaped, so read paths gate on the group's site.
      // update and delete are not read paths: delete removes every member's
      // membership and reconciles peripheral policy for all of them, and update
      // can rewrite the dynamic `filterConditions` that decide who is in the
      // group. Both therefore reach DEVICES, and a device-bound run shares its
      // site with every sibling (#6096 I2). Mirrors `deploymentSiteDenied`:
      // deny when ANY member is outside the frozen set, fail closed on an
      // unresolvable member, and never query for a caller with no device
      // ceiling (site-restricted humans are unaffected).
      const groupMembershipDeviceDenied = async (groupId: string): Promise<boolean> => {
        if (!auth.allowedDeviceIds) return false;
        const allowed = new Set(auth.allowedDeviceIds);
        const members = await db.select({ deviceId: deviceGroupMemberships.deviceId })
          .from(deviceGroupMemberships)
          .where(eq(deviceGroupMemberships.groupId, groupId));
        return members.some((m) => !m.deviceId || !allowed.has(m.deviceId));
      };

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);
        if (typeof input.type === 'string') conditions.push(eq(deviceGroups.type, input.type as 'static' | 'dynamic'));
        if (typeof input.siteId === 'string') conditions.push(eq(deviceGroups.siteId, input.siteId as string));
        // Site axis (app-layer only; RLS does NOT enforce it): a site-restricted
        // caller only sees groups scoped to a site they can access. Null-site
        // (org-wide) groups are treated as out-of-scope (fail closed), matching
        // deviceSiteDenied semantics used by get/update/delete below.
        if (auth.allowedSiteIds) {
          if (auth.allowedSiteIds.length === 0) {
            return JSON.stringify({ groups: [], showing: 0 });
          }
          conditions.push(inArray(deviceGroups.siteId, auth.allowedSiteIds));
        }

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 200);
        const rows = await db.select({
          id: deviceGroups.id,
          orgId: deviceGroups.orgId,
          partnerId: deviceGroups.partnerId,
          name: deviceGroups.name,
          type: deviceGroups.type,
          siteId: deviceGroups.siteId,
          createdAt: deviceGroups.createdAt,
        }).from(deviceGroups)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(deviceGroups.createdAt))
          .limit(limit);

        return JSON.stringify({ groups: rows, showing: rows.length });
      }

      if (action === 'get') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [group] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!group || !groupReadable(group)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, group.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });

        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
        const members = await db.select({
          deviceId: deviceGroupMemberships.deviceId,
          orgId: deviceGroupMemberships.orgId,
          hostname: devices.hostname,
          status: devices.status,
          osType: devices.osType,
          isPinned: deviceGroupMemberships.isPinned,
          addedAt: deviceGroupMemberships.addedAt,
        }).from(deviceGroupMemberships)
          .leftJoin(devices, eq(deviceGroupMemberships.deviceId, devices.id))
          .where(and(eq(deviceGroupMemberships.groupId, group.id),
            group.orgId === null && auth.scope !== 'system'
              ? inArray(deviceGroupMemberships.orgId, auth.accessibleOrgIds ?? []) : undefined,
          ))
          .limit(limit);

        // Exact-device axis (#6096): the GROUP may be in the caller's site, but
        // its membership is a list of devices — a device-bound run must not read
        // its siblings out of it. No-op without `allowedDeviceIds`.
        const visibleMembers = filterToDeviceScope(auth, members, (m) => m.deviceId);

        // What a job on the group runs on (#13824): a reviewed group runs only on
        // its admitted devices, so its stored count is labelled. A device-bound
        // run gets the source only, no group-wide count.
        const summary = (await summarizeGroupExecution([group.id], auth, undefined)).get(group.id.toLowerCase());
        const shownSummary = summary ?? UNAVAILABLE_EXECUTION;
        const execution = auth.allowedDeviceIds ? { source: shownSummary.source } : {
          source: shownSummary.source,
          ...(shownSummary.reason ? { reason: shownSummary.reason } : {}),
          memberCount: shownSummary.memberCount,
          ...(shownSummary.source === 'admissions'
            ? { admitted: shownSummary.admitted, proposed: shownSummary.proposed, removalProposed: shownSummary.removalProposed }
            : {}),
        };
        const countsNote = execution.source === 'admissions' && !auth.allowedDeviceIds
          ? 'memberCount counts the members listed here; execution.memberCount counts every stored member, proposals included. '
            + 'Jobs on this group run only on the devices a person admitted (execution.admitted).'
          : undefined;

        return JSON.stringify({ group, members: visibleMembers, memberCount: visibleMembers.length, execution, ...(countsNote ? { countsNote } : {}) });
      }

      if (action === 'preview') {
        if (!input.filterConditions) return JSON.stringify({ error: 'filterConditions is required' });
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });
        // Checked as sent, the same check a saved rule gets; the form the
        // check returns is the one previewed (#14387).
        const { checkRequestRule } = await import('./requestRule');
        const checked = checkRequestRule(input.filterConditions as never);
        if (!checked.ok) return JSON.stringify({ error: 'Invalid filter conditions', details: checked.errors });
        try {
          const { evaluateFilterWithPreview } = await import('./filterEngine');
          const result = await evaluateFilterWithPreview(
            checked.filter,
            // Site axis (app-layer only; RLS does NOT enforce it): narrow the
            // preview to the caller's allowed sites. filterEngine short-circuits
            // to empty for a zero-site restricted caller.
            // Both axes: site narrows the preview to the caller's sites, and
            // the exact-device allowlist narrows it further (a device-bound run
            // would otherwise preview every sibling in its own site, and a
            // device-LESS analysis run has no site axis to narrow on at all).
            {
              orgId,
              limit: Number(input.limit) || 25,
              allowedSiteIds: auth.allowedSiteIds,
              allowedDeviceIds: auth.allowedDeviceIds, excludeDecommissioned: true, // #9933: same population as membership
            },
          );
          return JSON.stringify({ preview: result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unknown error';
          console.error('[fleet:manage_groups] preview filter error:', msg, err);
          // Distinguish module-not-found from runtime errors
          if (msg.includes('Cannot find module') || msg.includes('MODULE_NOT_FOUND')) {
            return JSON.stringify({ error: 'Filter engine not available' });
          }
          return JSON.stringify({ error: `Filter preview failed: ${msg}` });
        }
      }

      if (action === 'membership_log') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [group] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!group || !groupReadable(group)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, group.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });

        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
        const rows = await db.select({
          deviceId: groupMembershipLog.deviceId,
          orgId: groupMembershipLog.orgId,
          hostname: devices.hostname,
          action: groupMembershipLog.action,
          reason: groupMembershipLog.reason,
          createdAt: groupMembershipLog.createdAt,
        }).from(groupMembershipLog)
          .leftJoin(devices, eq(groupMembershipLog.deviceId, devices.id))
          .where(and(eq(groupMembershipLog.groupId, group.id),
            group.orgId === null && auth.scope !== 'system'
              ? inArray(groupMembershipLog.orgId, auth.accessibleOrgIds ?? []) : undefined,
          ))
          .orderBy(desc(groupMembershipLog.createdAt))
          .limit(limit);

        // Exact-device axis (#6096): same reasoning as `get` — the log is a
        // per-device history, so it discloses sibling devices by name.
        const visibleLog = filterToDeviceScope(auth, rows, (r) => r.deviceId);

        return JSON.stringify({ groupId: group.id, log: visibleLog, showing: visibleLog.length });
      }

      if (action === 'review_state') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [group] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!group || !groupReadable(group)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, group.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Exact-device axis (#6096): the review list and its counts are group-wide.
        if (auth.allowedDeviceIds) return JSON.stringify({ error: DEVICE_SCOPE_FLEET_DENIED_MESSAGE });
        // Partner operators can read partner-wide reviews through the route only.
        const { id, orgId, siteId, name, type, filterConditions, filterRevision } = group;
        if (orgId === null) return JSON.stringify(PARTNER_GROUP_REVIEW_NOT_HERE_BODY);

        return JSON.stringify(await readGroupReviewState({ id, orgId, siteId, name, type, filterConditions, filterRevision }, {
          admissionState: input.admissionState as GroupAdmissionState | undefined,
          cursor: typeof input.cursor === 'string' ? input.cursor : undefined,
          limit: input.limit as number | undefined,
        }, auth));
      }

      if (action === 'create') {
        // `device_groups.created_by` below is a `users` FK. An agent-originated
        // intent is released as the APPROVER (USER_OWNED_RELEASE_ACTIONS), so
        // the two must agree.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        const resolvedGroupOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedGroupOrg.orgId) return JSON.stringify({ error: resolvedGroupOrg.error ?? 'Organization context required' });
        const groupOrgId = resolvedGroupOrg.orgId;
        // Site axis (app-layer only; RLS does NOT enforce it): a site-restricted
        // caller may only create a group scoped to a site they can access. A
        // null/omitted siteId (org-wide group) fails closed for restricted callers.
        if (deviceSiteDenied(auth, (input.siteId as string) ?? null)) {
          return JSON.stringify({ error: 'Access denied: cannot create a group in a site outside your access' });
        }
        // Exact-device axis (#6096 I2), as on update: a rule decides FUTURE
        // membership, so a device-restricted caller cannot write one.
        if (auth.allowedDeviceIds && input.filterConditions !== undefined && input.filterConditions !== null) {
          return JSON.stringify({ error: DEVICE_SCOPE_FLEET_DENIED_MESSAGE });
        }
        // The API's save path: the rule is checked, its field list stored and
        // membership evaluated exactly as `POST /groups` does.
        const saved = await createOrgDeviceGroup({
          orgId: groupOrgId,
          name: input.name as string,
          description: typeof input.description === 'string' ? input.description : null,
          createdBy: auth.user.id,
          type: (input.type as 'static' | 'dynamic' | undefined) ?? 'static',
          siteId: typeof input.siteId === 'string' ? input.siteId : undefined,
          filterConditions: (input.filterConditions as FilterConditionGroup | null | undefined) ?? null,
        });
        if (!saved.ok) return JSON.stringify(saved.refusal.body);

        return JSON.stringify({ success: true, groupId: saved.group.id, name: saved.group.name, deviceCount: saved.deviceCount });
      }

      if (action === 'update') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!existing || !groupReadable(existing)) return JSON.stringify({ error: 'Group not found or access denied' });
        if (existing.orgId === null) return JSON.stringify(PARTNER_GROUP_AI_READ_ONLY_BODY);
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, existing.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Exact-device axis, beside the site check and never inside it (#6096 I2).
        // A filterConditions rewrite is denied outright for a device-restricted
        // caller: the new predicate decides FUTURE membership, so the current
        // member list says nothing about its reach.
        if (auth.allowedDeviceIds
          && (input.filterConditions !== undefined || await groupMembershipDeviceDenied(existing.id))) {
          return JSON.stringify({ error: DEVICE_SCOPE_FLEET_DENIED_MESSAGE });
        }

        // The assistant does not change a group's type, so a rule for a static
        // group would never be in effect, and null would remove nothing that
        // its approval text says leaves: any filterConditions is refused.
        if (existing.type !== 'dynamic' && input.filterConditions !== undefined) {
          return JSON.stringify({ error: STATIC_GROUP_RULE_REFUSAL });
        }
        // Every save of a dynamic group with no rule removes the rows a former
        // rule added, so an update that leaves the rule out would do more than
        // its approval text says: the assistant must send filterConditions.
        if (input.filterConditions === undefined && isRuleLessDynamicGroup(existing.type, existing.filterConditions)) {
          return JSON.stringify({ error: RULE_LESS_GROUP_UPDATE_REFUSAL });
        }

        // The API's save path: `filterConditions: null` clears the rule, and the
        // field list and membership follow the saved rule as `PATCH /groups/:id`.
        const saved = await updateOrgDeviceGroup({ ...existing, orgId: existing.orgId }, {
          ...(typeof input.name === 'string' ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description as string | null } : {}),
          ...(input.filterConditions !== undefined
            ? { filterConditions: input.filterConditions as FilterConditionGroup | null }
            : {}),
        }, {
          groupVisible: (group) => !deviceSiteDenied(auth, group.siteId),
          // The assistant confirms entering review with the confirmations its
          // approver saw (the approval text names each group), never leaving
          // it: not interactive, so the save refuses an exit. A 409 names the
          // consumers this user could read, as the routes' answer does.
          review: {
            confirm: assistantReviewConfirmations(input.confirmReviewChange),
            interactive: false,
            consumerReader: {
              auth,
              permissions: () => getUserPermissions(auth.user.id, {
                partnerId: auth.partnerId || undefined, orgId: auth.orgId || undefined, scope: auth.scope,
              }),
            },
          },
        });
        if (!saved.ok) return JSON.stringify(assistantReviewRefusal(saved.refusal.body));
        return JSON.stringify({
          success: true, message: `Group "${existing.name}" updated`, deviceCount: saved.deviceCount, ...enteredReviewNote(saved.reviewChanges),
        });
      }

      if (action === 'delete') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!existing || !groupReadable(existing)) return JSON.stringify({ error: 'Group not found or access denied' });
        if (existing.orgId === null) return JSON.stringify(PARTNER_GROUP_AI_READ_ONLY_BODY);
        // Site axis (app-layer only; RLS does NOT enforce it).
        if (deviceSiteDenied(auth, existing.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });
        // Exact-device axis (#6096 I2): the delete unmembers every device in the
        // group and reconciles peripheral policy for each one.
        if (await groupMembershipDeviceDenied(existing.id)) {
          return JSON.stringify({ error: DEVICE_SCOPE_FLEET_DENIED_MESSAGE });
        }

        let result: Awaited<ReturnType<typeof deleteDeviceGroup>>;
        try {
          result = await deleteDeviceGroup(existing.id, { orgId: existing.orgId }, { codeAuthority: await codeAuthorityForToolCaller(auth) });
        } catch (err) {
          const refusal = groupDeleteAuthorityRefusal(err);
          if (refusal) return JSON.stringify(refusal.body);
          if (err instanceof DeviceGroupDeleteError) return JSON.stringify({ error: err.message, code: err.code });
          throw err;
        }
        await scheduleAiGroupPeripheralReconciliation(result.affectedDeviceIds);
        return JSON.stringify({ success: true, message: `Group "${existing.name}" deleted` });
      }

      if (action === 'add_devices' || action === 'remove_devices') {
        if (!input.groupId) return JSON.stringify({ error: 'groupId is required' });
        if (!Array.isArray(input.deviceIds) || input.deviceIds.length === 0) return JSON.stringify({ error: 'deviceIds is required' });
        // The schema caps deviceIds at 100; refuse rather than truncate if a
        // caller reaches the handler without it.
        if (input.deviceIds.length > 100) return JSON.stringify({ error: 'At most 100 deviceIds per call' });
        const conditions: SQL[] = [eq(deviceGroups.id, input.groupId as string)];
        const oc = groupReadCondition;
        if (oc) conditions.push(oc);

        const [group] = await db.select().from(deviceGroups).where(and(...conditions)).limit(1);
        if (!group || !groupReadable(group)) return JSON.stringify({ error: 'Group not found or access denied' });
        if (group.orgId === null) return JSON.stringify(PARTNER_GROUP_AI_READ_ONLY_BODY);
        const groupOrgId = group.orgId;

        // #10149 (QW9) scope guards. Every one REFUSES the whole call and
        // writes nothing: a membership write that quietly drops some ids would
        // tell the approver (this action is supervised) one thing and do
        // another. Same rules, same order, as REST POST /:id/devices and
        // DELETE /:id/devices/:deviceId (routes/groups.ts).
        //
        // 1. The caller must be able to see the group's site. An org-wide
        //    group (siteId null) fails closed for a site-restricted caller,
        //    as REST groupSiteAllowed does. Checked before the dynamic-group
        //    refusal so an out-of-site caller learns nothing about the group.
        if (deviceSiteDenied(auth, group.siteId)) return JSON.stringify({ error: 'Group not found or access denied' });
        // 2. Dynamic membership is rule-driven; a manual row would be rewritten
        //    or orphaned by the next evaluation.
        if (group.type === 'dynamic') {
          return JSON.stringify({ error: `Cannot manually ${action === 'add_devices' ? 'add devices to' : 'remove devices from'} a dynamic group` });
        }
        const requestedIds = [...new Set(input.deviceIds as string[])];
        // 3. Every device exists, belongs to the GROUP's org (cross-org ids and
        //    ids RLS hides both land in invalidDevices), and sits in a
        //    site-bound group's own site. The one shared tenancy guard (#3159).
        const validation = await validateManualMembershipDevices({ deviceIds: requestedIds, orgId: groupOrgId, siteId: group.siteId });
        if (!validation.ok) {
          return JSON.stringify({ error: validation.error, ...(validation.invalidDevices ? { invalidDevices: validation.invalidDevices } : {}) });
        }
        // 4. Every device is inside the CALLER's own site / exact-device scope.
        //    Site is an app-layer axis (RLS does NOT enforce it).
        const deviceRows = await db.select({ id: devices.id, siteId: devices.siteId })
          .from(devices)
          .where(and(eq(devices.orgId, groupOrgId), inArray(devices.id, requestedIds)));
        const siteById = new Map(deviceRows.map((d) => [d.id, d.siteId]));
        const deniedDevices = requestedIds.filter((id) => !siteById.has(id) || deviceSiteDenied(auth, siteById.get(id) ?? null, id));
        if (deniedDevices.length > 0) {
          return JSON.stringify({ error: 'Access denied: some devices are outside your access', deniedDevices });
        }

        // Export admission before the first membership row, the order every membership
        // writer uses (services/groupMembership.ts evaluateGroupMembership).
        await acquireMembershipExportOrgLock(groupOrgId);
        if (action === 'add_devices') {
          const results = await db.insert(deviceGroupMemberships)
            .values(requestedIds.map((deviceId) => ({
              groupId: group.id,
              deviceId,
              orgId: groupOrgId,
              addedBy: 'manual' as const,
            })))
            .onConflictDoNothing()
            .returning({ deviceId: deviceGroupMemberships.deviceId });

          await scheduleAiGroupPeripheralReconciliation(results.map(({ deviceId }) => deviceId));

          const alreadyMembers = requestedIds.length - results.length;
          return JSON.stringify({ success: true, added: results.length, ...(alreadyMembers > 0 ? { alreadyMembers } : {}), message: `${results.length} device(s) added to group "${group.name}"${alreadyMembers > 0 ? ` (${alreadyMembers} already a member)` : ''}` });
        }

        const removedMemberships = await db.delete(deviceGroupMemberships)
          .where(and(
            eq(deviceGroupMemberships.groupId, group.id),
            inArray(deviceGroupMemberships.deviceId, requestedIds),
          ))
          .returning({ deviceId: deviceGroupMemberships.deviceId });

        await scheduleAiGroupPeripheralReconciliation(removedMemberships.map(({ deviceId }) => deviceId));

        const notMembers = requestedIds.length - removedMemberships.length;
        return JSON.stringify({ success: true, removed: removedMemberships.length, ...(notMembers > 0 ? { notMembers } : {}), message: `${removedMemberships.length} device(s) removed from group "${group.name}"${notMembers > 0 ? ` (${notMembers} not a member)` : ''}` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 5. manage_maintenance_windows — Policy windows and legacy standalone ones
  // ============================================

  registerTool({
    tier: 1,
    // Spec's Domains table (2026-09-17-agent-tool-efficiency-and-mcp-modernization-design.md)
    // lists maintenance windows under `patching`, alongside patches, update
    // rings and deployments — a patch-cadence construct, not monitoring.
    domain: 'patching',
    searchHint: 'maintenance windows: list, get, check active now',
    deviceArgs: ['deviceIds'],
    definition: {
      name: 'manage_maintenance_windows',
      description: 'Read maintenance windows. list/active_now: configuration-policy windows (schedule, levels) + legacy standalone ones, which suppress nothing; get: one legacy window. create/update/delete disabled: use manage_policy_feature_link featureType "maintenance". Per device: get_effective_configuration.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'active_now'], description: 'The action to perform. This tool is read-only — to create/modify maintenance windows, use manage_policy_feature_link with featureType "maintenance".' },
          windowId: { type: 'string', description: 'Maintenance window UUID (required for get/update/delete)' },
          name: { type: 'string', description: 'Window name (for create/update)' },
          description: { type: 'string', description: 'Window description' },
          startTime: { type: 'string', description: 'ISO start time' },
          endTime: { type: 'string', description: 'ISO end time' },
          timezone: { type: 'string', description: 'Timezone (default UTC)' },
          recurrence: { type: 'string', enum: ['once', 'daily', 'weekly', 'monthly', 'custom'], description: 'Recurrence pattern' },
          recurrenceRule: { type: 'object', description: 'Custom recurrence rule' },
          targetType: { type: 'string', description: 'Target type: site, group, device' },
          siteIds: { type: 'array', items: { type: 'string' }, description: 'Target site UUIDs' },
          groupIds: { type: 'array', items: { type: 'string' }, description: 'Target group UUIDs' },
          deviceIds: { type: 'array', items: { type: 'string' }, description: 'Target device UUIDs' },
          suppressAlerts: { type: 'boolean', description: 'Unused: writes are disabled' },
          suppressPatching: { type: 'boolean', description: 'Unused: writes are disabled' },
          suppressAutomations: { type: 'boolean', description: 'Unused: writes are disabled' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_maintenance_windows', async (input, auth) => {
      const action = input.action as string;
      const orgId = getOrgId(auth);

      if (action === 'create' || action === 'update') {
        const partnerGroupIds = await findPartnerOwnedGroupIds((input.groupIds as string[] | undefined) ?? []);
        if (partnerGroupIds.length > 0) return JSON.stringify(partnerGroupTargetRefusal(partnerGroupIds));
      }

      // NOTE (#3654): the create/update/delete blocks further down are dead —
      // this guard and the `action` enum both exclude them. If they are ever
      // re-enabled they MUST route through
      // `checkMaintenanceTargetsWithinSiteScope` (services/maintenanceSiteScope),
      // exactly as routes/maintenance.ts does: `maintenanceWindowWhere` below is
      // org/partner only and does not defend the site axis.
      if (action === 'create' || action === 'update' || action === 'delete') {
        return JSON.stringify({
          error: `Action "${action}" is disabled. Maintenance windows must be managed through configuration policies. Use manage_policy_feature_link with featureType "maintenance" to configure maintenance windows on a policy.`,
        });
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = maintenanceWindowWhere(auth);
        if (oc) conditions.push(oc);

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        // The SQL limit lands before the site filter, so a site-restricted
        // caller scans a wider (still bounded) page and the result is sliced to
        // `limit` after filtering — otherwise other sites' windows crowd out the
        // ones that cover this caller's own fleet (#3654).
        const scanLimit = auth.allowedSiteIds ? Math.min(Math.max(limit * 5, 100), 500) : limit;
        const rows = await db.select({
          id: maintenanceWindows.id,
          name: maintenanceWindows.name,
          startTime: maintenanceWindows.startTime,
          endTime: maintenanceWindows.endTime,
          recurrence: maintenanceWindows.recurrence,
          targetType: maintenanceWindows.targetType,
          status: maintenanceWindows.status,
          suppressAlerts: maintenanceWindows.suppressAlerts,
          suppressPatching: maintenanceWindows.suppressPatching,
          // Site-axis inputs (#3654) — stripped from the reply below.
          orgId: maintenanceWindows.orgId,
          siteIds: maintenanceWindows.siteIds,
          groupIds: maintenanceWindows.groupIds,
          deviceIds: maintenanceWindows.deviceIds,
        }).from(maintenanceWindows)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(maintenanceWindows.startTime))
          .limit(scanLimit);

        // `maintenanceWindowWhere` is org/partner only; narrow to the caller's
        // sites the same way GET /maintenance/windows does (#3654).
        const visibleRows = (await filterWindowsToSiteScope(rows, { allowedSiteIds: auth.allowedSiteIds })).slice(0, limit);
        const windows = visibleRows.map(({ orgId: _orgId, siteIds: _siteIds, groupIds: _groupIds, deviceIds: _deviceIds, ...rest }) => rest);

        // #10409: windows are authored on configuration policies now; the
        // legacy table above is empty for most fleets. Same caller visibility
        // (policyAccessCondition) and site-axis intersection as the rows above.
        const policy = await listPolicyMaintenanceWindows(auth, { limit });

        return JSON.stringify({
          policyWindows: policy.windows,
          ...(policy.truncated ? { policyWindowsTruncated: true } : {}),
          windows,
          showing: policy.windows.length + windows.length,
          note: MAINTENANCE_WINDOWS_NOTE,
        });
      }

      if (action === 'get') {
        if (!input.windowId) return JSON.stringify({ error: 'windowId is required' });
        const conditions: SQL[] = [eq(maintenanceWindows.id, input.windowId as string)];
        const oc = maintenanceWindowWhere(auth);
        if (oc) conditions.push(oc);

        const [win] = await db.select().from(maintenanceWindows).where(and(...conditions)).limit(1);
        if (!win) return JSON.stringify({ error: 'Maintenance window not found or access denied' });

        // Site axis (#3654): a window reaching none of the caller's sites is not
        // theirs to read, and its occurrences would disclose it too. A visible
        // one comes back with its target arrays narrowed to the caller's scope.
        const scopedWin = await scopeWindowForRead(win, { allowedSiteIds: auth.allowedSiteIds });
        if (!scopedWin) return JSON.stringify({ error: 'Maintenance window not found or access denied' });

        // Exact-device axis (#6096): `scopeWindowForRead` redacts the target
        // arrays on the SITE axis only, so a window in the run's own site still
        // hands back every sibling device id it targets. `list`/`active_now`
        // strip the arrays entirely; `get` returns them, so narrow them here.
        // Null/absent stays null — never turn "no device targets" into "[]".
        const visibleWin = scopedWin.deviceIds
          ? { ...scopedWin, deviceIds: filterToDeviceScope(auth, scopedWin.deviceIds, (id) => id) }
          : scopedWin;

        const occurrences = await db.select()
          .from(maintenanceOccurrences)
          .where(eq(maintenanceOccurrences.windowId, win.id))
          .orderBy(desc(maintenanceOccurrences.startTime))
          .limit(10);

        return JSON.stringify({ window: visibleWin, occurrences, note: STANDALONE_WINDOW_NOTE });
      }

      if (action === 'active_now') {
        const now = new Date();
        const conditions: SQL[] = [
          lte(maintenanceWindows.startTime, now),
          gte(maintenanceWindows.endTime, now),
          eq(maintenanceWindows.status, 'active'),
        ];
        const oc = maintenanceWindowWhere(auth);
        if (oc) conditions.push(oc);

        const active = await db.select({
          id: maintenanceWindows.id,
          name: maintenanceWindows.name,
          startTime: maintenanceWindows.startTime,
          endTime: maintenanceWindows.endTime,
          targetType: maintenanceWindows.targetType,
          suppressAlerts: maintenanceWindows.suppressAlerts,
          suppressPatching: maintenanceWindows.suppressPatching,
          // Site-axis inputs (#3654) — stripped from the reply below.
          orgId: maintenanceWindows.orgId,
          siteIds: maintenanceWindows.siteIds,
          groupIds: maintenanceWindows.groupIds,
          deviceIds: maintenanceWindows.deviceIds,
        }).from(maintenanceWindows)
          .where(and(...conditions));

        // Also check scheduled windows that should be active
        const scheduledConditions: SQL[] = [
          lte(maintenanceWindows.startTime, now),
          gte(maintenanceWindows.endTime, now),
          eq(maintenanceWindows.status, 'scheduled'),
        ];
        const oc2 = maintenanceWindowWhere(auth);
        if (oc2) scheduledConditions.push(oc2);

        const scheduled = await db.select({
          id: maintenanceWindows.id,
          name: maintenanceWindows.name,
          startTime: maintenanceWindows.startTime,
          endTime: maintenanceWindows.endTime,
          targetType: maintenanceWindows.targetType,
          suppressAlerts: maintenanceWindows.suppressAlerts,
          suppressPatching: maintenanceWindows.suppressPatching,
          // Site-axis inputs (#3654) — stripped from the reply below.
          orgId: maintenanceWindows.orgId,
          siteIds: maintenanceWindows.siteIds,
          groupIds: maintenanceWindows.groupIds,
          deviceIds: maintenanceWindows.deviceIds,
        }).from(maintenanceWindows)
          .where(and(...scheduledConditions));

        // `maintenanceWindowWhere` is org/partner only; narrow to the caller's
        // sites (#3654) before reporting what covers their fleet.
        const visibleActive = await filterWindowsToSiteScope(
          [...active, ...scheduled],
          { allowedSiteIds: auth.allowedSiteIds },
        );
        const activeWindows = visibleActive.map(
          ({ orgId: _orgId, siteIds: _siteIds, groupIds: _groupIds, deviceIds: _deviceIds, ...rest }) => rest,
        );

        // #10409: configuration-policy windows open right now.
        const policy = await listPolicyMaintenanceWindows(auth, { limit: 100, now, activeOnly: true });

        return JSON.stringify({
          activePolicyWindows: policy.windows,
          ...(policy.truncated ? { policyWindowsTruncated: true } : {}),
          activeWindows,
          count: policy.windows.length + activeWindows.length,
          note: MAINTENANCE_WINDOWS_NOTE,
        });
      }

      if (action === 'create') {
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });
        const [win] = await db.insert(maintenanceWindows).values({
          orgId,
          name: input.name as string,
          description: (input.description as string) ?? null,
          startTime: new Date(input.startTime as string),
          endTime: new Date(input.endTime as string),
          timezone: (input.timezone as string) ?? 'UTC',
          recurrence: (input.recurrence as 'once' | 'daily' | 'weekly' | 'monthly' | 'custom') ?? 'once',
          recurrenceRule: (input.recurrenceRule as Record<string, unknown>) ?? null,
          targetType: input.targetType as string,
          siteIds: (input.siteIds as string[]) ?? null,
          groupIds: (input.groupIds as string[]) ?? null,
          deviceIds: (input.deviceIds as string[]) ?? null,
          suppressAlerts: (input.suppressAlerts as boolean) ?? false,
          suppressPatching: (input.suppressPatching as boolean) ?? false,
          suppressAutomations: (input.suppressAutomations as boolean) ?? false,
          status: 'scheduled',
          createdBy: auth.user.id,
        }).returning();

        return JSON.stringify({ success: true, windowId: win?.id, name: win?.name });
      }

      if (action === 'update') {
        if (!input.windowId) return JSON.stringify({ error: 'windowId is required' });
        const windowId = input.windowId as string;
        const conditions: SQL[] = [eq(maintenanceWindows.id, windowId)];
        const oc = maintenanceWindowWhere(auth);
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(maintenanceWindows).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Maintenance window not found or access denied' });

        // Partner-wide windows are administrable only with the partner-wide
        // capability (same gate as the HTTP route, #2131).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide maintenance window requires full partner org access (orgAccess must be "all")' });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.description === 'string') updates.description = input.description;
        if (typeof input.startTime === 'string') updates.startTime = new Date(input.startTime as string);
        if (typeof input.endTime === 'string') updates.endTime = new Date(input.endTime as string);
        if (typeof input.timezone === 'string') updates.timezone = input.timezone;
        if (typeof input.recurrence === 'string') updates.recurrence = input.recurrence;
        if (typeof input.suppressAlerts === 'boolean') updates.suppressAlerts = input.suppressAlerts;
        if (typeof input.suppressPatching === 'boolean') updates.suppressPatching = input.suppressPatching;
        if (typeof input.suppressAutomations === 'boolean') updates.suppressAutomations = input.suppressAutomations;

        await db.update(maintenanceWindows).set(updates).where(eq(maintenanceWindows.id, existing.id));
        return JSON.stringify({ success: true, message: `Maintenance window "${existing.name}" updated` });
      }

      if (action === 'delete') {
        if (!input.windowId) return JSON.stringify({ error: 'windowId is required' });
        const windowId = input.windowId as string;
        const conditions: SQL[] = [eq(maintenanceWindows.id, windowId)];
        const oc = maintenanceWindowWhere(auth);
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(maintenanceWindows).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Maintenance window not found or access denied' });

        // Partner-wide windows are administrable only with the partner-wide
        // capability (same gate as the HTTP route, #2131).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide maintenance window requires full partner org access (orgAccess must be "all")' });
        }

        await db.transaction(async (tx) => {
          await tx.delete(maintenanceOccurrences).where(eq(maintenanceOccurrences.windowId, existing.id));
          await tx.delete(maintenanceWindows).where(eq(maintenanceWindows.id, existing.id));
        });
        return JSON.stringify({ success: true, message: `Maintenance window "${existing.name}" deleted` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 6. manage_automations — Full automation lifecycle
  // ============================================

  registerTool({
    tier: 1,
    domain: 'scripts',
    searchHint: 'automations: list, get, history, enable, disable, run',
    definition: {
      name: 'manage_automations',
      description: 'Query and operate on automations: list, get details, view run history, enable/disable, or manually trigger a run. To create, update, or delete automations, use manage_policy_feature_link with featureType "automation".',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'history', 'enable', 'disable', 'run'], description: 'The action to perform. To create/update/delete automations, use manage_policy_feature_link with featureType "automation".' },
          automationId: { type: 'string', description: 'Automation UUID (required for get/history/update/delete/enable/disable/run)' },
          name: { type: 'string', description: 'Automation name (for create/update)' },
          description: { type: 'string', description: 'Automation description' },
          trigger: { type: 'object', description: 'Trigger config (for create/update)' },
          conditions: { type: 'object', description: 'Conditions (for create/update)' },
          actions: { type: 'array', items: { type: 'object' }, description: 'Action list (for create/update)' },
          onFailure: { type: 'string', enum: ['stop', 'continue', 'notify'], description: 'Failure behavior' },
          enabled: { type: 'boolean', description: 'Enable state' },
          triggerType: { type: 'string', enum: ['schedule', 'event', 'webhook', 'manual'], description: 'Filter by trigger type (for list)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_automations', async (input, auth) => {
      const action = input.action as string;
      const mfaError = mfaGatedToolError('manage_automations', action, auth);
      if (mfaError) return mfaError;
      const orgId = getOrgId(auth);

      // Site axis (app-layer only; RLS does NOT enforce it): an automation may
      // target devices/sites outside a restricted caller's allowlist. Reuse the
      // runtime target-scope check the REST route wires via enforceAutomationSiteScope
      // (routes/automations.ts:807/815). Returns a denial message or null (allow).
      const automationSiteDenied = async (
        auto: { orgId: string | null; partnerId: string | null; trigger: unknown; conditions: unknown; id: string },
      ): Promise<string | null> => {
        // Exact-device axis first (#6096). The site check below is blind to it:
        // a device-bound run shares its site with every sibling device, and a
        // device-LESS analysis run has no site axis at all, so an automation
        // that fans out to other devices would pass. `resolveAutomationTargetDeviceIds`
        // resolves an UNBOUNDED (org-wide) automation to every org device, so
        // that shape is denied here by construction; an empty/unresolvable
        // target set fails closed rather than reading as "targets nothing".
        if (auth.allowedDeviceIds) {
          const allowed = new Set(auth.allowedDeviceIds);
          const targets = await resolveAutomationTargetDeviceIds(auto as any);
          if (targets.length === 0 || targets.some((id) => !allowed.has(id))) {
            return DEVICE_SCOPE_FLEET_DENIED_MESSAGE;
          }
        }
        const check = await checkAutomationTargetsWithinSiteScope(auto as any, siteScopePerms(auth));
        if (check.ok) return null;
        return check.unbounded
          ? 'Site-restricted users cannot operate on automations that target all devices in the organization'
          : 'Access to one or more target sites denied';
      };

      if (action === 'create' || action === 'update' || action === 'delete') {
        return JSON.stringify({
          error: `Action "${action}" is disabled. Automations must be managed through configuration policies. Use manage_policy_feature_link with featureType "automation" to configure automations on a policy.`,
        });
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);
        if (typeof input.triggerType === 'string') {
          conditions.push(sql`${automations.trigger}->>'type' = ${input.triggerType}`);
        }

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const selectRows = () => db.select({
          id: automations.id,
          name: automations.name,
          description: automations.description,
          enabled: automations.enabled,
          trigger: automations.trigger,
          onFailure: automations.onFailure,
          lastRunAt: automations.lastRunAt,
          runCount: automations.runCount,
          createdAt: automations.createdAt,
          // Needed to resolve target site-scope below; also harmless in output.
          orgId: automations.orgId,
          partnerId: automations.partnerId,
          conditions: automations.conditions,
          // #5289 — lets the caller render a compiled automation read-only.
          managedByMonitorId: automations.managedByMonitorId,
        }).from(automations)
          .where(conditions.length > 0 ? and(...conditions) : undefined);

        // Site axis: omit automations whose resolvable target set escapes the
        // caller's site allowlist (only queries the DB for restricted callers).
        let visible: any[];
        if (isScopeNarrowedCaller(auth)) {
          visible = [];
          const scanSize = 100;
          let databaseOffset = 0;
          while (visible.length < limit) {
            const batch = await selectRows()
              .orderBy(desc(automations.createdAt), desc(automations.id))
              .limit(scanSize).offset(databaseOffset);
            if (batch.length === 0) break;
            for (const row of batch) {
              // Both axes, via the same helper the by-id actions use (#6096 C2):
              // the site-only check no-ops for a device-LESS analysis run, which
              // then received every automation in the org.
              if ((await automationSiteDenied(row as any)) === null) {
                visible.push(row);
                if (visible.length === limit) break;
              }
            }
            databaseOffset += batch.length;
            if (batch.length < scanSize) break;
          }
          visible = visible.map((automation: any) => {
            const { lastRunAt: _lastRunAt, runCount: _runCount, ...row } = automation;
            return row;
          });
        } else {
          visible = await selectRows()
            .orderBy(desc(automations.createdAt), desc(automations.id))
            .limit(limit);
        }

        // W06 (#5221, Decision 9): each row carries its conversion ({ id, state, flowId } | null).
        const conversions = await conversionSummariesFor(visible.map((a: { id: string }) => a.id));
        visible = visible.map((a: { id: string }) => ({ ...a, conversion: conversions.get(a.id) ?? null }));
        return JSON.stringify({ automations: visible, showing: visible.length });
      }

      if (action === 'get') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        const [auto] = await db.select().from(automations).where(and(...conditions)).limit(1);
        if (!auto) return JSON.stringify({ error: 'Automation not found or access denied' });

        const getDenied = await automationSiteDenied(auto);
        if (getDenied) return JSON.stringify({ error: getDenied });

        const conversion = (await conversionSummariesFor([auto.id])).get(auto.id) ?? null;
        if (isScopeNarrowedCaller(auth)) {
          const { lastRunAt: _lastRunAt, runCount: _runCount, ...restricted } = auto;
          return JSON.stringify({ automation: { ...restricted, conversion } });
        }
        return JSON.stringify({ automation: { ...auto, conversion } });
      }

      if (action === 'history') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        const [auto] = await db.select().from(automations).where(and(...conditions)).limit(1);
        if (!auto) return JSON.stringify({ error: 'Automation not found or access denied' });

        const historyDenied = await automationSiteDenied(auto);
        if (historyDenied) return JSON.stringify({ error: historyDenied });

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const page = auth.allowedSiteIds === undefined
          ? await db.select()
            .from(automationRuns)
            .where(eq(automationRuns.automationId, auto.id))
            .orderBy(desc(automationRuns.startedAt))
            .limit(limit)
          : (await scanProjectedAutomationRuns({
            automationId: auto.id,
            allowedSiteIds: auth.allowedSiteIds,
            limit,
          })).rows;

        const conversion = (await conversionSummariesFor([auto.id])).get(auto.id) ?? null;
        return JSON.stringify({ automationId: auto.id, conversion, runs: page, showing: page.length });
      }

      if (action === 'create') {
        // Defence behind the disabled-action gate in case create is re-enabled.
        if (containsAiTriageAction(input.actions)) {
          return JSON.stringify({ error: AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE });
        }
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });
        const [auto] = await db.insert(automations).values({
          orgId,
          name: input.name as string,
          description: (input.description as string) ?? null,
          enabled: (input.enabled as boolean) ?? false,
          trigger: input.trigger as Record<string, unknown>,
          conditions: (input.conditions as Record<string, unknown>) ?? null,
          actions: input.actions as Record<string, unknown>[],
          onFailure: (input.onFailure as 'stop' | 'continue' | 'notify') ?? 'stop',
          createdBy: auth.user.id,
        }).returning();

        return JSON.stringify({ success: true, automationId: auto?.id, name: auto?.name });
      }

      if (action === 'update') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(automations).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Automation not found or access denied' });
        if (isManagedAutomation(existing)) {
          return JSON.stringify({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: existing.managedByAgentId });
        }
        // Mirrors the create branch: an ai_triage action is seeded per agent,
        // never authored onto an existing row.
        if (containsAiTriageAction(input.actions)) {
          return JSON.stringify({ error: AI_TRIAGE_SYSTEM_MANAGED_ERROR_CODE });
        }

        // Defense-in-depth (#2133): this action is disabled by the early
        // return above, but if it is ever re-enabled, mutating a partner-wide
        // automation must require the partner-wide capability.
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide automation requires full partner org access' });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updates.name = input.name;
        if (typeof input.description === 'string') updates.description = input.description;
        if (input.trigger) updates.trigger = input.trigger;
        if (input.conditions) updates.conditions = input.conditions;
        if (Array.isArray(input.actions)) updates.actions = input.actions;
        if (typeof input.onFailure === 'string') updates.onFailure = input.onFailure;
        if (typeof input.enabled === 'boolean') updates.enabled = input.enabled;

        await db.update(automations).set(updates).where(eq(automations.id, existing.id));
        return JSON.stringify({ success: true, message: `Automation "${existing.name}" updated` });
      }

      if (action === 'delete') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        const [existing] = await db.select().from(automations).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Automation not found or access denied' });
        // Mirrors the REST delete route: a managed row becomes deletable once
        // its agent is soft-disabled, because nothing else can ever remove it.
        if (isManagedAutomation(existing)
          && await managedAutomationOwnerIsLive(existing.managedByAgentId as string)) {
          return JSON.stringify({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: existing.managedByAgentId });
        }

        // Defense-in-depth (#2133): see the update-action gate above.
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Deleting a partner-wide automation requires full partner org access' });
        }

        // The REST delete route's transaction. A Job that still runs as a flow is frozen here too.
        const deletion = await deleteAutomation(auth, existing.id);
        if (!deletion.deleted) {
          const [now] = await db.select({ flowId: automations.convertedToFlowId }).from(automations).where(eq(automations.id, existing.id)).limit(1);
          return JSON.stringify(now?.flowId ? { error: 'automation_converted', flowId: now.flowId } : { error: 'Automation not found or access denied' });
        }
        const flowsOff = deletion.disabledFlows.map((flow) => `"${flow.name}"`).join(', ');
        return JSON.stringify({
          success: true,
          message: `Automation "${existing.name}" deleted${flowsOff ? `. The flow it was moved back from is disabled too: ${flowsOff}` : ''}`,
          disabledFlows: deletion.disabledFlows,
        });
      }

      if (action === 'enable' || action === 'disable') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        // Locked for the rest of the tool call: the software-deploy check
        // below judges these exact actions, so an action saved concurrently
        // either is seen here or waits until the switch has committed.
        const [existing] = await db.select().from(automations).where(and(...conditions)).limit(1).for('update');
        if (!existing) return JSON.stringify({ error: 'Automation not found or access denied' });
        // W06 (#5221, Decision 9): a switched Job is frozen; its flow runs it now.
        if (existing.convertedToFlowId) {
          return JSON.stringify({ error: 'automation_converted', flowId: existing.convertedToFlowId });
        }
        if (isManagedAutomation(existing)) {
          return JSON.stringify({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: existing.managedByAgentId });
        }
        // #5289 — a row compiled from a monitor definition must be edited
        // only by the compiler; a side edit here would silently drift from
        // the definition until the next compile pass overwrote it.
        if (existing.managedByMonitorId) {
          return JSON.stringify({ error: MANAGED_BY_MONITOR_ERROR.automations, monitorId: existing.managedByMonitorId });
        }

        // Toggling a partner-wide automation mutates behavior across every
        // org under the partner (#2133) — requires the partner-wide capability.
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide automation requires full partner org access' });
        }

        const toggleDenied = await automationSiteDenied(existing);
        if (toggleDenied) return JSON.stringify({ error: toggleDenied });

        const enabled = action === 'enable';
        // The REST routes' rule (routes/automations.ts): turning on an
        // automation that installs software needs the caller's devices:execute
        // and MFA, one that runs a script or a command needs their
        // scripts:execute and access to every script named; turning one off
        // needs nothing more.
        let callerAuthority: ReturnType<typeof codeAuthorityForToolCaller> | undefined;
        const resolveAuthority = () => (callerAuthority ??= codeAuthorityForToolCaller(auth));
        const change = { actions: existing.actions, turnsOffOnly: !enabled, storedActions: existing.actions };
        try {
          await assertAutomationSoftwareDeployAuthority(resolveAuthority, change);
          await assertAutomationScriptAuthority(db, resolveAuthority, change);
        } catch (error) {
          if (error instanceof ConfigPolicyCodeAuthoringError) return JSON.stringify(error.body);
          throw error;
        }
        // The REST routes' other rules for turning one on.
        const turnsOn = enabled && !existing.enabled;
        if (turnsOn && triggerTimeZoneIsUnknown(existing.trigger)) {
          return JSON.stringify({ error: new ScheduleTimeZoneError(['trigger', 'timezone']).message });
        }
        const filterCheck = checkJobTargetFilter({ sent: undefined, stored: existing.conditions, turnsOn });
        if (!filterCheck.ok) return JSON.stringify({ error: filterCheck.error, code: filterCheck.code, fields: filterCheck.fields });
        // Re-checked after any lock wait: a switch that committed since the read above wins (#10685).
        const toggled = await db.update(automations)
          .set({ enabled, updatedAt: new Date() })
          .where(and(eq(automations.id, existing.id), isNull(automations.convertedToFlowId)))
          .returning({ id: automations.id });
        if (toggled.length === 0) {
          const [now] = await db.select({ flowId: automations.convertedToFlowId }).from(automations).where(eq(automations.id, existing.id)).limit(1);
          return JSON.stringify(now?.flowId ? { error: 'automation_converted', flowId: now.flowId } : { error: 'Automation not found or access denied' });
        }

        return JSON.stringify({ success: true, message: `Automation "${existing.name}" ${enabled ? 'enabled' : 'disabled'}` });
      }

      if (action === 'run') {
        if (!input.automationId) return JSON.stringify({ error: 'automationId is required' });
        const conditions: SQL[] = [eq(automations.id, input.automationId as string)];
        const oc = automationWhere(auth);
        if (oc) conditions.push(oc);

        const [auto] = await db.select().from(automations).where(and(...conditions)).limit(1);
        if (!auto) return JSON.stringify({ error: 'Automation not found or access denied' });
        // W06 (#5221, Decision 9): see the enable/disable branch above.
        if (auto.convertedToFlowId) {
          return JSON.stringify({ error: 'automation_converted', flowId: auto.convertedToFlowId });
        }
        if (isManagedAutomation(auto)) {
          return JSON.stringify({ error: MANAGED_AUTOMATION_ERROR_CODE, agentId: auto.managedByAgentId });
        }
        // #5289 — see the guard in the enable/disable branch above.
        if (auto.managedByMonitorId) {
          return JSON.stringify({ error: MANAGED_BY_MONITOR_ERROR.automations, monitorId: auto.managedByMonitorId });
        }

        // Running a partner-wide automation fans actions out across every org
        // under the partner (#2133) — requires the partner-wide capability.
        if (auto.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Running a partner-wide automation requires full partner org access' });
        }

        // Re-validate against the CURRENT resolved target set (mirrors the REST
        // run path, routes/automations.ts:815) in case devices/sites drifted.
        const runDenied = await automationSiteDenied(auto);
        if (runDenied) return JSON.stringify({ error: runDenied });

        // An automation runs only for a tenant that is active: no run record
        // for an organization or partner that is not, nor for a partner-wide
        // automation none of whose target organizations is.
        try {
          const owner = { orgId: auto.orgId, partnerId: auto.partnerId };
          await assertAutomationOwnerAcceptsWork(owner);
          if (!auto.orgId) {
            await automationTargetsOfActiveTenants(owner, await resolveAutomationTargetDeviceIds(auto));
          }
        } catch (err) {
          if (!(err instanceof AutomationTenantInactiveError)) throw err;
          return JSON.stringify({ error: err.message, code: err.code });
        }

        const [run] = await db.insert(automationRuns).values({
          automationId: auto.id,
          triggeredBy: `ai-user:${auth.user.id}`,
          status: 'running',
        }).returning();

        await db.update(automations)
          .set({ lastRunAt: new Date(), runCount: sql`${automations.runCount} + 1` })
          .where(eq(automations.id, auto.id));

        return JSON.stringify({ success: true, runId: run?.id, message: `Automation "${auto.name}" triggered` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 7. manage_alert_rules — Alert rule + escalation management
  // ============================================

  registerTool({
    tier: 1,
    domain: 'monitoring',
    searchHint: 'alert rules: list rules, get rule, test rule, list channels, alert summary',
    definition: {
      name: 'manage_alert_rules',
      description: 'Read compiled alert rules and channels. list_rules returns monitorId. Author conditions with manage_monitor_definitions. Actions: list_rules, get_rule, test_rule, list_channels, alert_summary.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list_rules', 'get_rule', 'test_rule', 'list_channels', 'alert_summary'], description: 'The action to perform. This tool is read-only — to create/modify alert conditions, use manage_monitor_definitions.' },
          ruleId: { type: 'string', description: 'Alert rule UUID (required for get_rule/test_rule)' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'], description: 'Filter by severity (for alert_summary)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_alert_rules', async (input, auth) => {
      const action = input.action as string;
      const orgId = getOrgId(auth);

      if (action === 'list_rules') {
        const conditions: SQL[] = [isNotNull(alertRules.managedByMonitorId)];
        const oc = alertRuleWhere(auth);
        if (oc) conditions.push(oc);

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: alertRules.id,
          monitorId: alertRules.managedByMonitorId,
          name: alertRules.name,
          templateId: alertRules.templateId,
          targetType: alertRules.targetType,
          targetId: alertRules.targetId,
          isActive: alertRules.isActive,
          createdAt: alertRules.createdAt,
        }).from(alertRules)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(alertRules.createdAt))
          .limit(limit);

        // Site axis (app-layer only; RLS does NOT enforce it): omit rules whose
        // target resolves to a site outside the caller's allowlist (only queries
        // for restricted callers).
        let visibleRules = rows;
        if (auth.allowedSiteIds || auth.allowedDeviceIds) {
          const denied = await Promise.all(rows.map((r) => alertRuleTargetDenied(auth, r)));
          visibleRules = rows.filter((_, i) => !denied[i]);
        }

        return JSON.stringify({
          rules: visibleRules,
          showing: visibleRules.length,
          note: 'Only monitor-managed rules are listed. Feature-engine rules (patch, compliance/policy bridge, automation) are not listed; use get_rule with an alert\'s ruleId to read them.',
        });
      }

      if (action === 'get_rule') {
        if (!input.ruleId) return JSON.stringify({ error: 'ruleId is required' });
        const conditions: SQL[] = [eq(alertRules.id, input.ruleId as string)];
        const oc = alertRuleWhere(auth);
        if (oc) conditions.push(oc);

        const [rule] = await db.select().from(alertRules).where(and(...conditions)).limit(1);
        if (!rule) return JSON.stringify({ error: 'Alert rule not found or access denied' });
        // Site axis: hide a rule whose target is outside the caller's sites.
        if (await alertRuleTargetDenied(auth, rule)) return JSON.stringify({ error: 'Alert rule not found or access denied' });

        // Get recent alerts for this rule. Org condition (previously absent) plus
        // the canonical alert site predicate (device leftJoin + isNull escape
        // hatch, mirrors routes/alerts/alerts.ts:188-210).
        const recentAlertConds: SQL[] = [eq(alerts.ruleId, rule.id)];
        const recentOrg = orgWhere(auth, alerts.orgId);
        if (recentOrg) recentAlertConds.push(recentOrg);
        const recentSite = alertSiteCondition(auth);
        if (recentSite) recentAlertConds.push(recentSite);
        const recentAlertsCols = {
          id: alerts.id,
          severity: alerts.severity,
          status: alerts.status,
          title: alerts.title,
          triggeredAt: alerts.triggeredAt,
        };
        const recentAlertsBase = db.select(recentAlertsCols).from(alerts);
        const recentAlerts = await (recentSite
          ? recentAlertsBase.leftJoin(devices, eq(alerts.deviceId, devices.id)).where(and(...recentAlertConds))
          : recentAlertsBase.where(and(...recentAlertConds)))
          .orderBy(desc(alerts.triggeredAt))
          .limit(5);

        return JSON.stringify({ rule, recentAlerts });
      }

      if (action === 'test_rule') {
        if (!input.ruleId) return JSON.stringify({ error: 'ruleId is required' });
        const conditions: SQL[] = [eq(alertRules.id, input.ruleId as string)];
        const oc = alertRuleWhere(auth);
        if (oc) conditions.push(oc);

        const [rule] = await db.select().from(alertRules).where(and(...conditions)).limit(1);
        if (!rule) return JSON.stringify({ error: 'Alert rule not found or access denied' });
        // Site axis: hide a rule whose target is outside the caller's sites.
        if (await alertRuleTargetDenied(auth, rule)) return JSON.stringify({ error: 'Alert rule not found or access denied' });

        // Count current matching alerts. Org condition (previously absent) plus
        // the canonical alert site predicate (device leftJoin + isNull escape).
        const testConds: SQL[] = [eq(alerts.ruleId, rule.id)];
        const testOrg = orgWhere(auth, alerts.orgId);
        if (testOrg) testConds.push(testOrg);
        const testSite = alertSiteCondition(auth);
        if (testSite) testConds.push(testSite);
        const testCountCols = {
          total: sql<number>`count(*)`,
          active: sql<number>`count(*) filter (where ${alerts.status} = 'active')`,
        };
        const testCountBase = db.select(testCountCols).from(alerts);
        const [alertCount] = await (testSite
          ? testCountBase.leftJoin(devices, eq(alerts.deviceId, devices.id)).where(and(...testConds))
          : testCountBase.where(and(...testConds)));

        return JSON.stringify({
          ruleId: rule.id,
          name: rule.name,
          isActive: rule.isActive,
          currentAlerts: alertCount,
          message: 'Rule test completed — showing current alert state',
        });
      }

      if (action === 'list_channels') {
        const conditions: SQL[] = [];
        const oc = notificationChannelWhere(auth);
        if (oc) conditions.push(oc);

        const rows = await db.select({
          id: notificationChannels.id,
          name: notificationChannels.name,
          type: notificationChannels.type,
          enabled: notificationChannels.enabled,
          createdAt: notificationChannels.createdAt,
        }).from(notificationChannels)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(notificationChannels.createdAt));

        return JSON.stringify({ channels: rows, showing: rows.length });
      }

      if (action === 'alert_summary') {
        const conditions: SQL[] = [];
        const oc = orgWhere(auth, alerts.orgId);
        if (oc) conditions.push(oc);
        if (typeof input.severity === 'string') conditions.push(eq(alerts.severity, input.severity as any));
        // Site axis: narrow the summary to alerts on in-scope devices (canonical
        // predicate — device leftJoin, topology ownership, and no org-level escape).
        const summarySite = alertSiteCondition(auth);
        if (summarySite) conditions.push(summarySite);

        const summaryCols = {
          total: sql<number>`count(*)`,
          active: sql<number>`count(*) filter (where ${alerts.status} = 'active')`,
          acknowledged: sql<number>`count(*) filter (where ${alerts.status} = 'acknowledged')`,
          resolved: sql<number>`count(*) filter (where ${alerts.status} = 'resolved')`,
          suppressed: sql<number>`count(*) filter (where ${alerts.status} = 'suppressed')`,
          dismissed: sql<number>`count(*) filter (where ${alerts.status} = 'dismissed')`,
          critical: sql<number>`count(*) filter (where ${alerts.severity} = 'critical' and ${alerts.status} = 'active')`,
          high: sql<number>`count(*) filter (where ${alerts.severity} = 'high' and ${alerts.status} = 'active')`,
          medium: sql<number>`count(*) filter (where ${alerts.severity} = 'medium' and ${alerts.status} = 'active')`,
          low: sql<number>`count(*) filter (where ${alerts.severity} = 'low' and ${alerts.status} = 'active')`,
          info: sql<number>`count(*) filter (where ${alerts.severity} = 'info' and ${alerts.status} = 'active')`,
        };
        const summaryBase = db.select(summaryCols).from(alerts);
        const [summary] = await (summarySite
          ? summaryBase.leftJoin(devices, eq(alerts.deviceId, devices.id)).where(conditions.length > 0 ? and(...conditions) : undefined)
          : summaryBase.where(conditions.length > 0 ? and(...conditions) : undefined));

        return JSON.stringify({ summary });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 8. generate_report — On-demand and scheduled reports
  // ============================================

  registerTool({
    tier: 1,
    domain: 'admin',
    searchHint: 'reports: list, generate, data, create, update, delete, history, download',
    definition: {
      name: 'generate_report',
      description: 'Manage reports: list saved definitions, generate a saved report now and wait for the result, get report data directly, download a completed report run, create/update/delete report definitions, or view generation history.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'generate', 'data', 'create', 'update', 'delete', 'history', 'download'], description: 'The action to perform' },
          reportId: { type: 'string', description: 'Report UUID (required for generate/update/delete/history)' },
          reportRunId: { type: 'string', description: 'Report run UUID (required for download)' },
          reportType: { type: 'string', enum: [...GENERATE_REPORT_TYPES], description: 'Report type (for data/create). Business types are MSP-staff only and refused for site-restricted callers.' },
          name: { type: 'string', description: 'Report name (for create/update)' },
          config: { type: 'object', description: 'Report configuration (filters, options)' },
          schedule: { type: 'string', enum: ['one_time', 'daily', 'weekly', 'monthly'], description: 'Schedule (for create/update)' },
          format: { type: 'string', enum: ['csv', 'pdf', 'excel'], description: 'Output format (for create/update)' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new report definition (create only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('generate_report', async (input, auth) => {
      const action = input.action as string;
      const orgId = getOrgId(auth);

      // #6206: `create` writes `reports.created_by` and `generate` writes
      // `report_runs.requested_by_user_id` — both `users` FKs fed from
      // `auth.user.id`, which under an agent principal is an `aiAgents.id`.
      //
      // Today these two never reach their insert: the scope gate resolves
      // `auth.user.id` against `users` (siteScope.ts's
      // `resolveExactReportAuthorityInSystemContext`) and denies an agent id as
      // `user_inactive`, so the agent gets a scope-denied message for a reason
      // that has nothing to do with the real limitation. That is incidental
      // protection from an unrelated lookup, one refactor away from becoming
      // the 23503 — so refuse explicitly, with the same typed code as the
      // patch-approval actions above.
      //
      // Writing NULL/system attribution instead was considered and rejected:
      // `persistedSiteScopeValues` would still record the run's authority as
      // `principalKind: 'user'` with the agent id in `execution_scope_user_id`,
      // and `reportScheduleWorker.ts` refuses a non-user principal when it
      // re-authorizes a recurring definition. An agent-owned report identity is
      // a real design (a principal kind the scope columns and the scheduler
      // both understand), not a nullable column — tracked as follow-up.
      if ((action === 'create' || action === 'generate') && isAgentPrincipalCaller(auth)) {
        return refuseFleetAgentPrincipal(action);
      }

      if (action === 'list') {
        const conditions: SQL[] = [];
        let definitionPredicate: SQL;
        // #3198 W02 ruling P8b: never list a type whose underlying read
        // permissions the caller lacks, on any scope.
        const typePermission = reportTypePermissionCondition(
          await aiCallerPermissions(auth),
          reports.type,
        );
        if (typePermission) conditions.push(typePermission);
        if (auth.scope === 'organization') {
          if (!auth.orgId) return JSON.stringify({ error: 'Organization context required' });
          const authority = await aiLiveReportAuthority(auth, auth.orgId, 'read');
          if (!authority) {
            return JSON.stringify({ reports: [], showing: 0 });
          }
          conditions.push(eq(reports.orgId, auth.orgId));
          // #3198 W02 ruling F1: never list an msp_staff type to an org caller.
          const audience = reportAudienceCondition(auth, reports.type);
          if (audience) conditions.push(audience);
          definitionPredicate = reportDefinitionScopeSqlPredicate(
            reports,
            authority.scope,
          );
        } else if (auth.scope === 'partner') {
          const orgIds = auth.accessibleOrgIds ?? [];
          const authorityMap = await resolveRequestReportAuthorityMap(
            auth,
            orgIds,
            'read',
          );
          const scopes: LiveSiteScopeV1[] = [];
          for (const result of authorityMap.values()) {
            if (result.ok && result.authority.scope.kind !== 'legacy_unscoped') {
              scopes.push(result.authority.scope);
            }
          }
          if (orgIds.length > 0) conditions.push(inArray(reports.orgId, orgIds));
          definitionPredicate = reportDefinitionMultiOrgScopeSqlPredicate(
            reports.orgId,
            reports,
            scopes,
          );
        } else {
          definitionPredicate = unrestrictedReportDefinitionScopeSqlPredicate(reports);
        }
        conditions.push(definitionPredicate);

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const rows = await db.select({
          id: reports.id,
          name: reports.name,
          type: reports.type,
          schedule: reports.schedule,
          format: reports.format,
          lastGeneratedAt: reports.lastGeneratedAt,
          createdAt: reports.createdAt,
        }).from(reports)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(reports.createdAt))
          .limit(limit);

        return JSON.stringify({ reports: rows, showing: rows.length });
      }

      if (action === 'generate') {
        // A report run is authorized end to end by SITE scope: `generate`
        // persists site ids onto the run row and the generator re-reads them,
        // with no device axis anywhere. A run pinned to a frozen device set
        // therefore cannot mint one without covering every sibling device in
        // its site — deny with a reason instead of leaking (#6096).
        if (auth.allowedDeviceIds) return JSON.stringify({ error: DEVICE_SCOPE_REPORT_DENIED_MESSAGE });
        if (!input.reportId && !input.reportType) return JSON.stringify({ error: 'reportId or reportType is required' });
        // #15334: a run row, and with it a file to download, needs a saved definition.
        if (!input.reportId) {
          const refusal = await businessReportTypeRefusal(input.reportType, auth);
          if (refusal) return JSON.stringify(refusal);
          return JSON.stringify({ error: REPORT_GENERATE_NEEDS_SAVED_MESSAGE });
        }

        const access = await aiReportDefinitionAccess(
          auth,
          input.reportId as string,
          'read',
        );
        if (!access) return JSON.stringify({ error: 'Report not found or access denied' });
        const reportDef = access.report;
        // The two refusals of the page's Generate now (routes/reports/runs.ts).
        if (isSystemManagedReportDefinition(reportDef)) {
          return JSON.stringify({ error: 'This report is generated by Breeze on its own schedule and cannot be started here.' });
        }
        if (await isPortalSelfServiceLocked(db, reportDef)) {
          return JSON.stringify({ error: 'This is the report the customer generates in the portal. It cannot be started here while the portal shows reports.' });
        }
        // #3198 W02 (ruling P8 + F1): the stored type's underlying read
        // permissions, from the caller's LIVE permission set, before any run
        // row — the HTTP generate route's gate. Only a type that lists extra
        // permissions pays the lookup. (Org-scope callers never get here with
        // an msp_staff type, and since ruling P8b nobody gets here without
        // the type's permissions: aiReportDefinitionAccess hid it. Kept as
        // defense in depth.)
        if (reportTypeDef(reportDef.type).requiredPermissions.length > 0) {
          const permissions = await aiCallerPermissions(auth);
          if (
            reportTypeHiddenFromCaller(reportDef.type, auth)
            || missingReportTypePermission(reportDef.type, permissions)
          ) {
            return JSON.stringify({ error: 'Insufficient permissions' });
          }
        }
        let executionAuthority: ReportExecutionAuthority;
        try {
          const persistedScope = decodeSiteScope(
            reportDef as unknown as PersistedSiteScopeColumns,
            reportDef.orgId,
          );
          const effectiveScope = intersectSiteScopes(
            persistedScope,
            access.authority.scope,
          );
          if (
            !effectiveScope
            || effectiveScope.kind === 'legacy_unscoped'
            || (effectiveScope.kind === 'restricted' && effectiveScope.siteIds.length === 0)
          ) {
            return JSON.stringify({ error: 'Report not found or access denied' });
          }
          executionAuthority = {
            principalKind: 'user',
            scope: effectiveScope,
            principalUserId: access.authority.principalUserId,
            capturedAt: access.authority.capturedAt,
            fingerprint: siteScopeFingerprint(effectiveScope),
          };
        } catch {
          return JSON.stringify({ error: 'Report not found or access denied' });
        }

        // #9222: a business type has no site axis — refuse a site-restricted run
        // rather than mint an unmeasured placeholder.
        if (isBusinessReportType(reportDef.type) && executionAuthority.scope.kind === 'restricted') {
          return JSON.stringify({ error: BUSINESS_REPORT_SITE_RESTRICTED_MESSAGE });
        }

        const reportConfig = (reportDef.config ?? {}) as Record<string, unknown>;
        try {
          assertReportExecutionPreflight(reportDef.orgId, reportConfig, executionAuthority);
        } catch {
          return JSON.stringify({ error: 'Report not found or access denied' });
        }

        const outcome = await runSavedReportNow({
          report: reportDef,
          owner: reportOwnerOf(reportDef),
          config: reportConfig,
          authority: executionAuthority,
          requestedByUserId: auth.user.id,
        });
        if (!outcome) return JSON.stringify({ error: 'Failed to create report run' });
        if (outcome.status === 'failed') {
          return JSON.stringify({
            error: reportRunFailureMessage(outcome.error),
            runId: outcome.runId,
            status: 'failed',
            reportType: reportDef.type,
          });
        }
        return JSON.stringify({
          success: true,
          runId: outcome.runId,
          status: 'completed',
          rowCount: outcome.rowCount,
          reportType: reportDef.type,
          message: 'Report generated and stored in the history of this report. Action download with this runId as reportRunId gives a link for the user, not the content.',
        });
      }

      if (action === 'data') {
        if (!input.reportType) return JSON.stringify({ error: 'reportType is required' });
        if (!orgId) return JSON.stringify({ error: 'Organization context required' });
        const dataRefusal = await businessReportTypeRefusal(input.reportType, auth);
        if (dataRefusal) return JSON.stringify(dataRefusal);
        const executionAuthority = await aiLiveReportAuthority(auth, orgId, 'read');
        if (!executionAuthority) {
          return JSON.stringify({ error: 'Access to report scope denied' });
        }
        if (isBusinessReportType(input.reportType) && executionAuthority.scope.kind === 'restricted') {
          return JSON.stringify({ error: BUSINESS_REPORT_SITE_RESTRICTED_MESSAGE });
        }

        const limit = Math.min(Math.max(1, Number(input.limit) || 50), 100);
        const reportType = input.reportType as string;

        if (reportType === 'device_inventory') {
          const inventoryConditions: SQL[] = [eq(devices.orgId, orgId)];
          // Site axis: a site-restricted caller may only enumerate devices in
          // their allowed sites (RLS does NOT enforce site).
          if (executionAuthority.scope.kind === 'restricted') {
            if (executionAuthority.scope.siteIds.length === 0) {
              return JSON.stringify({ reportType, data: [], showing: 0 });
            }
            inventoryConditions.push(
              inArray(devices.siteId, executionAuthority.scope.siteIds),
            );
          }
          // Exact-device axis, applied whether or not the authority is site
          // restricted (a device-LESS analysis run resolves to `unrestricted`).
          const inventoryDeviceScope = deviceScopeCondition(auth, devices.id);
          if (inventoryDeviceScope) inventoryConditions.push(inventoryDeviceScope);
          const rows = await db.select({
            id: devices.id,
            hostname: devices.hostname,
            osType: devices.osType,
            osVersion: devices.osVersion,
            status: devices.status,
            agentVersion: devices.agentVersion,
            lastSeenAt: devices.lastSeenAt,
            siteName: sites.name,
          }).from(devices)
            .leftJoin(sites, eq(devices.siteId, sites.id))
            .where(and(...inventoryConditions))
            .orderBy(desc(devices.lastSeenAt))
            .limit(limit);

          return JSON.stringify({ reportType, data: rows, showing: rows.length });
        }

        if (reportType === 'alert_summary') {
          const summaryConditions: SQL[] = [eq(alerts.orgId, orgId)];
          // Site AND exact-device axes: mirror device_inventory — narrow to the
          // devices this caller may actually aggregate over. `null` means
          // unrestricted on both axes; `[]` means restricted with nothing in
          // scope, which must zero the response rather than widen it.
          {
            const allowed = await aiAuthorityDeviceIds(orgId, executionAuthority, auth);
            const allowedSites = executionAuthority.scope.kind === 'restricted' ? executionAuthority.scope.siteIds : undefined;
            if (allowed && allowed.length === 0 && (allowedSites === undefined || allowedSites.length === 0)) {
              return JSON.stringify({ reportType, data: { total: 0, active: 0, critical: 0, high: 0, resolved24h: 0 } });
            }
            // Device alerts by in-scope device; a site-owned topology alert by
            // its OWNING topology site (M3-D6) — and, for a device-bound run,
            // also bound to its allowlisted device.
            if (allowed) {
              summaryConditions.push(alertSiteScopeByDeviceIds({
                allowedSiteIds: allowedSites, allowedDeviceIds: allowed, deviceAxis: auth.allowedDeviceIds !== undefined,
              })!);
            }
          }
          const [summary] = await db.select({
            total: sql<number>`count(*)`,
            active: sql<number>`count(*) filter (where ${alerts.status} = 'active')`,
            critical: sql<number>`count(*) filter (where ${alerts.severity} = 'critical' and ${alerts.status} = 'active')`,
            high: sql<number>`count(*) filter (where ${alerts.severity} = 'high' and ${alerts.status} = 'active')`,
            resolved24h: sql<number>`count(*) filter (where ${alerts.status} = 'resolved' and ${alerts.resolvedAt} > now() - interval '24 hours')`,
          }).from(alerts)
            .where(and(...summaryConditions));

          return JSON.stringify({ reportType, data: summary });
        }

        if (reportType === 'compliance') {
          // Get policy compliance summary (dual-axis, #2129)
          const oc = automationPolicyWhere(auth);
          const conditions: SQL[] = [];
          if (oc) conditions.push(oc);

          // Site axis: narrow the per-device compliance rows to the caller's
          // in-scope devices. Added to the JOIN condition (not WHERE) so policies
          // still appear with in-scope counts rather than being dropped entirely.
          let complianceJoin: SQL = eq(automationPolicies.id, automationPolicyCompliance.policyId);
          {
            const allowed = await aiAuthorityDeviceIds(orgId, executionAuthority, auth);
            if (allowed && allowed.length === 0) {
              return JSON.stringify({ reportType, data: [] });
            }
            if (allowed) {
              complianceJoin = and(complianceJoin, inArray(automationPolicyCompliance.deviceId, allowed))!;
            }
          }

          const rows = await db.select({
            policyId: automationPolicies.id,
            policyName: automationPolicies.name,
            enforcement: automationPolicies.enforcement,
            total: sql<number>`count(${automationPolicyCompliance.id})`,
            compliant: sql<number>`count(*) filter (where ${automationPolicyCompliance.status} = 'compliant')`,
            nonCompliant: sql<number>`count(*) filter (where ${automationPolicyCompliance.status} = 'non_compliant')`,
          }).from(automationPolicies)
            .leftJoin(automationPolicyCompliance, complianceJoin)
            .where(conditions.length > 0 ? and(...conditions) : undefined)
            .groupBy(automationPolicies.id);

          return JSON.stringify({ reportType, data: rows });
        }

        return JSON.stringify({ reportType, data: [], message: `Report type "${reportType}" is not available as data: save the report with action create, then use action generate` });
      }

      if (action === 'create') {
        const resolvedReportOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedReportOrg.orgId) return JSON.stringify({ error: resolvedReportOrg.error ?? 'Organization context required' });
        const reportOrgId = resolvedReportOrg.orgId;
        const createRefusal = await businessReportTypeRefusal(input.reportType, auth);
        if (createRefusal) return JSON.stringify(createRefusal);
        if (isBusinessReportType(input.reportType) && configSetsEmailRecipients(input.config)) {
          return JSON.stringify({ error: BUSINESS_REPORT_RECIPIENTS_MESSAGE });
        }
        if (configSetsEmailRecipients(input.config)) {
          return JSON.stringify({ error: RECIPIENTS_USE_RECIPIENT_TOOL_MESSAGE });
        }
        const authority = await aiLiveReportAuthority(auth, reportOrgId, 'write');
        if (
          !authority
          || (authority.scope.kind === 'restricted' && authority.scope.siteIds.length === 0)
        ) {
          return JSON.stringify({ error: 'Access to report scope denied' });
        }
        if (isBusinessReportType(input.reportType) && authority.scope.kind === 'restricted') {
          return JSON.stringify({ error: BUSINESS_REPORT_SITE_RESTRICTED_MESSAGE });
        }
        const checked = withCheckedReportSchedule((input.config as Record<string, unknown>) ?? {});
        if ('error' in checked) return JSON.stringify(checked);
        const [report] = await db.insert(reports).values({
          orgId: reportOrgId,
          name: input.name as string,
          type: input.reportType as GenerateReportType,
          config: checked.config,
          schedule: (input.schedule as 'one_time' | 'daily' | 'weekly' | 'monthly') ?? 'one_time',
          format: (input.format as 'csv' | 'pdf' | 'excel') ?? 'csv',
          createdBy: auth.user.id,
          ...persistedSiteScopeValues(authority),
        }).returning();

        return JSON.stringify({ success: true, reportId: report?.id, name: report?.name });
      }

      if (action === 'update') {
        if (!input.reportId) return JSON.stringify({ error: 'reportId is required' });
        const access = await aiReportDefinitionAccess(
          auth,
          input.reportId as string,
          'write',
        );
        if (!access) return JSON.stringify({ error: 'Report not found or access denied' });
        const existing = access.report;
        // Multi-org report series W02: a child's shared fields belong to its
        // series (spec §3.3 "Child writers").
        if (existing.seriesId) return JSON.stringify(seriesManagedRefusal(existing.seriesId));
        if (isBusinessReportType(existing.type) && configSetsEmailRecipients(input.config)) {
          return JSON.stringify({ error: BUSINESS_REPORT_RECIPIENTS_MESSAGE });
        }
        const nextConfig = input.config && typeof input.config === 'object'
          ? input.config as Record<string, unknown>
          : undefined;
        if (
          nextConfig
          && 'emailRecipients' in nextConfig
          && !sameRecipientSet(nextConfig.emailRecipients, (existing.config as Record<string, unknown> | null)?.emailRecipients)
        ) {
          return JSON.stringify({ error: RECIPIENTS_USE_RECIPIENT_TOOL_MESSAGE });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updates.name = input.name;
        if (nextConfig) {
          const checked = withCheckedReportSchedule(nextConfig, existing.config);
          if ('error' in checked) return JSON.stringify(checked);
          updates.config = configKeepingStoredRecipients(checked.config);
        }
        if (typeof input.schedule === 'string') updates.schedule = input.schedule;
        if (typeof input.format === 'string') updates.format = input.format;

        const updated = await db.update(reports).set(updates).where(and(
          eq(reports.id, existing.id),
          eq(reports.orgId, existing.orgId),
          isNull(reports.seriesId),
          access.predicate,
        )).returning({ id: reports.id });
        if (updated.length !== 1) {
          return JSON.stringify({ error: 'Report not found or access denied' });
        }
        return JSON.stringify({ success: true, message: `Report "${existing.name}" updated` });
      }

      if (action === 'delete') {
        if (!input.reportId) return JSON.stringify({ error: 'reportId is required' });
        const access = await aiReportDefinitionAccess(
          auth,
          input.reportId as string,
          'delete',
        );
        if (!access) return JSON.stringify({ error: 'Report not found or access denied' });
        const existing = access.report;
        if (existing.seriesId) return JSON.stringify(seriesManagedRefusal(existing.seriesId));

        const deleted = await db.transaction(async (tx) => {
          await tx.delete(reportRuns).where(eq(reportRuns.reportId, existing.id));
          const deletedRows = await tx.delete(reports).where(and(
            eq(reports.id, existing.id),
            eq(reports.orgId, existing.orgId),
            isNull(reports.seriesId),
            access.predicate,
          )).returning({ id: reports.id });
          if (deletedRows.length !== 1) {
            throw new Error('AI_REPORT_DELETE_SCOPE_CHANGED');
          }
          return deletedRows[0];
        }).catch((error) => {
          if (error instanceof Error && error.message === 'AI_REPORT_DELETE_SCOPE_CHANGED') {
            return null;
          }
          throw error;
        });
        if (!deleted) {
          return JSON.stringify({ error: 'Report not found or access denied' });
        }
        return JSON.stringify({ success: true, message: `Report "${existing.name}" deleted` });
      }

      if (action === 'history') {
        if (!input.reportId) return JSON.stringify({ error: 'reportId is required' });
        const access = await aiReportDefinitionAccess(
          auth,
          input.reportId as string,
          'read',
        );
        if (!access) return JSON.stringify({ error: 'Report not found or access denied' });
        const report = access.report;
        const runPredicate = reportRunScopeSqlPredicate(
          reportRuns,
          access.authority.scope,
        );

        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 100);
        const runs = await db.select({
          id: reportRuns.id,
          reportId: reportRuns.reportId,
          status: reportRuns.status,
          startedAt: reportRuns.startedAt,
          completedAt: reportRuns.completedAt,
          outputUrl: reportRuns.outputUrl,
          errorMessage: reportRuns.errorMessage,
          rowCount: reportRuns.rowCount,
          createdAt: reportRuns.createdAt,
        })
          .from(reportRuns)
          .where(and(eq(reportRuns.reportId, report.id), runPredicate))
          .orderBy(desc(reportRuns.createdAt))
          .limit(limit);

        return JSON.stringify({ reportId: report.id, runs, showing: runs.length });
      }

      if (action === 'download') {
        // Same reasoning as `generate`: the artifact behind the run was built
        // from a site scope, so handing it to a device-bound run discloses
        // every other device in that scope.
        if (auth.allowedDeviceIds) return JSON.stringify({ error: DEVICE_SCOPE_REPORT_DENIED_MESSAGE });
        if (!input.reportRunId) return JSON.stringify({ error: 'reportRunId is required' });
        const access = await aiReportRunAccess(
          auth,
          input.reportRunId as string,
          'export',
        );
        if (!access) return JSON.stringify({ error: 'Report run not found' });

        const [run] = await db.select({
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
          reportFormat: reports.format,
          reportOrgId: reports.orgId,
          executionScopeVersion: reportRuns.executionScopeVersion,
          executionScopeKind: reportRuns.executionScopeKind,
          executionScopeSiteIds: reportRuns.executionScopeSiteIds,
          executionScopeUserId: reportRuns.executionScopeUserId,
          executionScopeFingerprint: reportRuns.executionScopeFingerprint,
          executionScopeCapturedAt: reportRuns.executionScopeCapturedAt,
          executionScopePrincipalKind: reportRuns.executionScopePrincipalKind,
        }).from(reportRuns)
          .innerJoin(reports, eq(reportRuns.reportId, reports.id))
          .where(and(
            eq(reportRuns.id, input.reportRunId as string),
            eq(reports.orgId, access.metadata.orgId),
            access.predicate,
          ))
          .limit(1);

        if (!run) return JSON.stringify({ error: 'Report run not found' });
        try {
          // `run.reportOrgId` is `reports.orgId` selected fresh, so Drizzle
          // still types it nullable — but the WHERE above already pins this
          // query to `eq(reports.orgId, access.metadata.orgId)`, a value
          // `requireOrgOwnedReportRow` already proved non-null, so use that
          // instead of re-widening back to `string | null`.
          const storedScope = decodeSiteScope(
            run as unknown as PersistedSiteScopeColumns,
            access.metadata.orgId,
          );
          if (!isSiteScopeSubset(storedScope, access.authority.scope)) {
            return JSON.stringify({ error: 'Report run not found' });
          }
        } catch {
          return JSON.stringify({ error: 'Report run not found' });
        }

        if (run.status !== 'completed') {
          return JSON.stringify({
            error: `Report run is not completed (status: ${run.status})`,
            runId: run.id,
            status: run.status,
            errorMessage: run.errorMessage
          });
        }

        return JSON.stringify({
          runId: run.id,
          reportName: run.reportName,
          reportType: run.reportType,
          format: run.reportFormat,
          outputUrl: run.outputUrl,
          rowCount: run.rowCount,
          completedAt: run.completedAt
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });

  // ============================================
  // 9. manage_service_monitors — Service/process monitoring setup
  // ============================================

  registerTool({
    tier: 1,
    domain: 'monitoring',
    searchHint: 'effective service and process monitors per device: list',
    definition: {
      name: 'manage_service_monitors',
      description: 'Read effective service/process monitors per accessible device via the monitor resolver. Actions: list. Optional configPolicyId filters the winning source policy. Use manage_monitor_definitions to author monitors, then attach them with manage_policy_feature_link featureType "monitors".',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list'], description: 'The action to perform. Read-only: author monitors with manage_monitor_definitions.' },
          configPolicyId: { type: 'string', description: 'Configuration policy UUID. Keeps only monitors whose winning attachment comes from this policy.' },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('manage_service_monitors', async (input, auth) => {
      const action = input.action as string;

      if (action === 'list') {
        // W05c2 (#6371): effective per-device monitors from the resolver, not
        // the legacy watch rows. Device reach (org, site, exact-device axes) is
        // enforced per device inside listEffectiveServiceMonitors.
        const { monitors, truncated } = await listEffectiveServiceMonitors(
          auth,
          typeof input.configPolicyId === 'string' ? input.configPolicyId : undefined,
        );
        return JSON.stringify({
          monitors,
          showing: monitors.length,
          ...(truncated ? {
            truncated: true,
            note: `Resolved the first ${SERVICE_MONITOR_LIST_DEVICE_CAP} accessible devices only; results for other devices are not included.`,
          } : {}),
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}. Only "list" is supported. Use manage_monitor_definitions to author monitors.` });
    }),
  });

  // ============================================
  // 10. get_fleet_findings — Fleet hygiene findings feed (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'fleet hygiene findings, metric anomaly patterns, log correlations and reliability offenders',
    definition: {
      name: 'get_fleet_findings',
      description: 'List fleet hygiene findings: deduplicated, aggregate issues detected across the fleet (metric anomaly patterns, log correlations, reliability offenders). Read-only — use manage_deployments/manage_patches/run_script etc. to act on a finding\'s remediation.',
      input_schema: {
        type: 'object' as const,
        properties: {
          kind: { type: 'string', enum: [...FLEET_FINDING_KIND_VALUES], description: 'Filter by finding kind' },
          severity: { type: 'string', enum: [...FLEET_FINDING_SEVERITY_VALUES], description: 'Filter by severity' },
          status: { type: 'string', description: `Comma-separated statuses to include, e.g. "open,acknowledged". Allowed values: ${FLEET_FINDING_STATUS_VALUES.join(', ')}. Default: open,acknowledged.` },
          orgId: { type: 'string', description: 'Organization UUID to scope to (must be accessible to the caller). Omit to use the caller\'s own org/partner scope.' },
          limit: { type: 'number', description: 'Max findings to return (default 25, max 50)' },
        },
      },
    },
    handler: safeHandler('get_fleet_findings', async (input, auth) => {
      const orgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (orgId && !auth.canAccessOrg(orgId)) {
        return JSON.stringify({ error: 'Access to this organization denied' });
      }

      const kind = typeof input.kind === 'string' ? (input.kind as FleetFindingKind) : undefined;
      if (kind && !(FLEET_FINDING_KIND_VALUES as readonly string[]).includes(kind)) {
        return JSON.stringify({ error: `Invalid kind. Allowed values: ${FLEET_FINDING_KIND_VALUES.join(', ')}` });
      }

      const severity = typeof input.severity === 'string' ? (input.severity as FleetFindingSeverity) : undefined;
      if (severity && !(FLEET_FINDING_SEVERITY_VALUES as readonly string[]).includes(severity)) {
        return JSON.stringify({ error: `Invalid severity. Allowed values: ${FLEET_FINDING_SEVERITY_VALUES.join(', ')}` });
      }

      const statuses = parseFleetFindingStatusCsv(typeof input.status === 'string' ? input.status : undefined);
      if (!statuses) {
        return JSON.stringify({ error: `Invalid status filter. Allowed values: ${FLEET_FINDING_STATUS_VALUES.join(', ')}` });
      }

      const limit = Math.min(Math.max(1, Number(input.limit) || 25), 50);

      // listFleetFindings owns ALL scoping: org (RLS/orgCondition or the
      // access-checked orgId above) and site-axis narrowing (app-layer,
      // recomputes deviceCount and omits zero-in-scope-member findings for a
      // site-restricted caller). Not re-derived here — see CLAUDE.md's
      // AI-tool/route dual-map drift warning.
      const result = await listFleetFindings(auth, {
        orgId,
        kind,
        severity,
        statuses,
        limit,
        offset: 0,
      });

      return JSON.stringify({
        findings: result.findings.map((f) => ({
          id: f.id,
          title: f.title,
          kind: f.kind,
          severity: f.severity,
          status: f.status,
          deviceCount: f.deviceCount,
          orgName: f.orgName,
          lastSeenAt: f.lastSeenAt,
        })),
        total: result.total,
        showing: result.findings.length,
      });
    }),
  });
}
