/**
 * AI MCP Tool Registry — Hub File
 *
 * Thin hub: shared types, helper functions, and registration of all domain tool modules.
 * Tool implementations live in per-domain aiTools*.ts files.
 */

import type Anthropic from '@anthropic-ai/sdk';
import type { AiToolDomain } from '@breeze/shared';
import { db, hasDbAccessContext, withDbAccessContext } from '../db';
import { devices } from '../db/schema';
import { eq, and, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { dbAccessContextFromAuth } from '../middleware/auth';
import { validateToolInput } from './aiToolSchemas';
import { applyDevicePathPolicy } from './aiDevicePathPolicy';
import { setToolPaginationHintResolver } from './aiToolOutput';
import type { CaptureScope } from './artifacts/toolResultCapture';
import { captureContextFrom, captureLargeToolResult } from './artifacts/toolResultCapture';
import { captureException } from './sentry';
import {
  extensionContributionRegistry,
  type ExtensionContributionRegistry,
  type RegistryAiTool,
} from '../extensions/contributionRegistry';
import {
  createExtensionStateStore,
  type ExtensionStateStore,
} from '../extensions/stateStore';
// Type-only, deliberately: `toolExecutionContext.ts` names a type from
// `actionIntents/runScriptSnapshot.ts`, and sibling `actionIntents/*` modules
// (intentService, revalidateRelease) already import back into this hub. Keeping
// the edge type-only means it is erased at build time and no import cycle can
// form.
import type { ToolExecutionContext } from './toolExecutionContext';
import type { DeviceCommandReport } from './commandQueue';
import { withDeviceCommandReports } from './deviceCommandReports';

/**
 * #12956 W02 (R2): how a tool handler tells the intent release worker what
 * became of the device command it ran. Called synchronously by the handler,
 * on every path, BEFORE it returns — so the worker holds the report before
 * artifact capture, the 64 KiB truncation and the returned-error heuristic
 * ever see the tool's string. Supplied only by the release worker, for a Wisp
 * attempt (`ExecuteToolOptions.reportDeviceCommand`); absent everywhere else.
 */
export type ReportDeviceCommand = (report: DeviceCommandReport) => void;

/**
 * The third argument a CORE handler receives: the verified release material
 * (`ToolExecutionContext`), plus the device-command report callback when the
 * caller supplied one. Kept beside, not inside, `ToolExecutionContext`, which
 * documents itself as verified-release material only.
 */
export type ToolHandlerContext = ToolExecutionContext & { reportDeviceCommand?: ReportDeviceCommand };

// Pre-existing domain modules
import { registerAgentLogTools } from './aiToolsAgentLogs';
import { registerVulnerabilityTools } from './aiToolsVulnerability';
import { registerWorkspaceTools } from './workspace/workspaceTools';
import { registerBackupTools } from './aiToolsBackup';
import { registerBackupVmTools } from './aiToolsBackupVm';
import { registerConfigPolicyTools } from './aiToolsConfigPolicy';
import { registerEventLogTools } from './aiToolsEventLogs';
import { registerAnalyticsTools } from './aiToolsAnalytics';
import { registerFleetTools } from './aiToolsFleet';
import { registerPolicyPrereqTools } from './aiToolsPolicyPrereqs';
import { registerIntegrationTools } from './aiToolsIntegrations';
import { registerMonitoringTools } from './aiToolsMonitoring';
import { registerMonitorTools } from './aiToolsMonitors';
import { registerMssqlTools } from './aiToolsMssql';
import { registerHypervTools } from './aiToolsHyperv';
import { registerVaultTools } from './aiToolsVault';
import { registerC2CTools } from './aiToolsC2C';
import { registerSLABackupTools } from './aiToolsSLABackup';
import { registerDRTools } from './aiToolsDR';

// New domain modules
import { registerDeviceTools } from './aiToolsDevice';
import { registerRestorePointTools } from './aiToolsRestorePoints';
import { registerNetworkTools } from './aiToolsNetwork';
import { registerTopologyTools } from './aiToolsTopology';
import { registerSentinelOneTools } from './aiToolsSentinelOne';
import { registerHuntressTools } from './aiToolsHuntress';
import { registerEdrTools } from './aiToolsEdr';
import { registerSecurityTools } from './aiToolsSecurity';
import { registerIocHuntTools } from './aiToolsIocHunt';
import { registerDnsTools } from './aiToolsDns';
import { registerPeripheralTools } from './aiToolsPeripherals';
import { registerBrowserTools } from './aiToolsBrowser';
import { registerScriptTools } from './aiToolsScripts';
import { registerScriptProposalTools } from './aiToolsScriptProposals';
import { registerCisBenchmarkTools } from './aiToolsCisBenchmark';
import { registerComplianceTools } from './aiToolsCompliance';
import { registerPlaybookTools } from './aiToolsPlaybooks';
import { registerAlertTools } from './aiToolsAlerts';
import { registerDeliveryTools } from './aiToolsDelivery';
import { registerRemediationTools } from './aiToolsRemediation';
import { registerFixMemoryTools } from './aiToolsFixMemory';
import { registerIncidentTools } from './aiToolsIncident';
import { registerPerformanceTools } from './aiToolsPerformance';
import { registerUserRiskTools } from './aiToolsUserRisk';
import { registerFleetStatusTools } from './aiToolsFleetStatus';
import { registerDeleteTenantTool } from './deleteTenant';
import { registerFilesystemTools } from './aiToolsFilesystem';
import { registerAuditTools } from './aiToolsAudit';
import { registerDocsTools } from './aiToolsDocs';
import { registerRemoteTools } from './aiToolsRemote';
import { registerAgentMgmtTools } from './aiToolsAgentMgmt';
// AI-agent GOVERNANCE (P2-5, #4192) — distinct from aiToolsAgentMgmt above,
// which manages the Go endpoint agent. See that module's header.
import { registerAiAgentGovernanceTools } from './aiToolsAiAgentGovernance';
import { registerAiOperatorTools } from './aiToolsAiOperator';
import { registerTicketingTools } from './aiToolsTicketing';
import { registerAlertCorrelationTools } from './aiToolsAlertCorrelations';
import { registerAnomalyTools } from './aiToolsAnomalies';
import { registerReliabilityTriageTools } from './aiToolsReliabilityTriage';
import { registerTopologyGraphTools } from './aiToolsTopologyGraph';
import { registerTopologyDiagnosticTools } from './aiToolsTopologyDiagnostics';
import { registerTopologyManualTools } from './aiToolsTopologyManual';
import { registerTopologyMonitoringTools } from './aiToolsTopologyMonitoring';
import { registerTopologyTemplateTools } from './aiToolsTopologyTemplates';
import { registerTopologyApplyTools } from './aiToolsTopologyApply';
import { registerSnmpTemplateTools } from './aiToolsSnmpTemplates';
import { registerSnmpMetricsTools } from './aiToolsSnmpMetrics';
import { registerNetworkProbeTools } from './aiToolsNetworkProbe';
import { registerKnownGuestTools } from './aiToolsKnownGuests';
import { registerUnifiTools } from './aiToolsUnifi';
import { registerAiActivityTools } from './aiToolsAiActivity';
import { registerOperatorTaskReadTools } from './aiToolsOperatorTasksRead';
import { registerFleetDesignReadTools } from './aiToolsFleetDesignsRead';
import { registerSecurityComplianceTools } from './aiToolsSecurityCompliance';
import { registerSecurityRecommendationTools } from './aiToolsSecurityRecommendations';
import { registerAccessReviewTools } from './aiToolsAccessReviews';
import { registerAuditBaselineTools } from './aiToolsAuditBaselines';
import { registerSecurityPolicyTools } from './aiToolsSecurityPolicies';
import { registerRecoveryKeyTools } from './aiToolsRecoveryKeys';
import { registerPamRuleTools } from './aiToolsPamRules';
import { registerSoftwareCatalogTools } from './aiToolsSoftwareCatalog';
import { registerPackageSearchTools } from './aiToolsPackageSearch';
import { registerSoftwareDeploymentTools } from './aiToolsSoftwareDeployments';
import { registerDeviceSoftwareTools } from './aiToolsDeviceSoftware';
import { registerSoftwareInventoryTools } from './aiToolsSoftwareInventory';
import { registerFleetFindingTools } from './aiToolsFleetFindings';
import { registerCustomFieldTools } from './aiToolsCustomFields';
import { registerDeviceInventoryTools } from './aiToolsDeviceInventory';
import { registerDeviceLinkTools } from './aiToolsDeviceLinks';
import { registerManualAssetTools } from './aiToolsManualAssets';
import { registerDeviceEventLogTools } from './aiToolsDeviceEventLog';
import { registerTenantVariableTools } from './aiToolsTenantVariables';
import { registerSupportSessionTools } from './aiToolsSupportSessions';
import { registerPax8Tools } from './aiToolsPax8';
import { registerPax8OrderTools } from './aiToolsPax8Orders';
import { registerBackupVerificationTools } from './aiToolsBackupVerification';
import { registerBackupRecoveryReadTools } from './aiToolsBackupRecoveryReads';
import { registerC2CConfigTools } from './aiToolsC2CConfigs';
import { registerOrgAdminReadTools } from './aiToolsOrgAdminReads';
import { registerIdentityReadTools } from './aiToolsIdentityReads';
import { registerOrgPortalSettingsTool } from './aiToolsOrgPortalSettings';
import { registerReportRecipientsTool } from './aiToolsReportRecipients';
import { registerAiAgentLaunchTools } from './aiToolsAiAgentLaunch';
import { registerAiAgentScheduleTool } from './aiToolsAiAgentSchedules';
import { registerFleetDesignTool } from './aiToolsFleetDesigns';
import { registerBillingProfileTools } from './aiToolsBillingProfiles';
import { registerBillingSettingsTools } from './aiToolsBillingSettings';
import { registerContractTemplateTools } from './aiToolsContractTemplates';
import { registerDeviceBillingTools } from './aiToolsDeviceBilling';
import { registerAccountingSyncTools } from './aiToolsAccountingSync';
import { registerTicketConfigTools } from './aiToolsTicketConfig';
import { registerTicketChecklistTemplateTools } from './aiToolsTicketChecklistTemplates';
import { registerTicketInboxTools } from './aiToolsTicketInbox';
import { registerTicketAttachmentTools } from './aiToolsTicketAttachments';
import { registerTicketFormTools } from './aiToolsTicketForms';
import { registerTicketResponseTemplateTools } from './aiToolsTicketResponseTemplates';
import { registerTimeSuggestionTools } from './aiToolsTimeSuggestions';
import { registerMessagingTools } from './aiToolsMessaging';
import { registerCatalogTools } from './aiToolsCatalog';
import { registerBillingTools } from './aiToolsBilling';
import { registerContractTools } from './aiToolsContracts';
import { registerDeliverableTools } from './aiToolsDeliverables';
import { registerQuoteTools } from './aiToolsQuotes';
import { registerOrgTools } from './aiToolsOrgs';
import { registerPamTools } from './aiToolsPam';
import { registerDiagnosticAccessTools } from './aiToolsDiagnosticAccess';
import { registerExportTools } from './aiToolsExport';
import { registerArtifactTools } from './aiToolsArtifacts';
import { registerTrustPageTools } from './aiToolsTrustPage';
import { registerPartnerSettingsInheritanceTools } from './aiToolsPartnerSettingsInheritance';
import { registerFlowTools } from './aiToolsFlows';
import { registerBusinessCalendarTools } from './aiToolsBusinessCalendars';
import { registerTicketRoutingTools } from './aiToolsTicketRouting';
import { registerWispMemoryTools } from './wisp/memoryTools';
import { registerWispConcernTools } from './wisp/concernTools';
import { registerWispLinkTools } from './wisp/linkTools';
import { registerWispCheckInTools } from './wisp/checkInTools';
import { registerWispTools } from './aiToolsWisp';
import { registerTicketReplyTools } from './aiToolsTicketReply';
// M365 helpdesk tools are session-aware (handler signature includes a sessionId)
// so they are NOT registered in the `aiTools` execution registry — they run via
// makeSessionAwareHandler in the SDK server. Their tiers still must be visible to
// getToolTier so checkGuardrails can gate them; import the tier tables for fallback.
import { m365ToolSearchHints, m365ToolTiers, registerM365Tools } from './aiToolsM365';
import { googleToolSearchHints, googleToolTiers } from './aiToolsGoogle';
import { authorizeTopologyAiToolCall, isTopologyAiToolName, topologyAiAliasScope, type TopologyToolBinding } from './topology/aiToolGate';
import { applyHelperDeviceScope } from './helperToolFilter';
import { COMPACT_TOOL_DESCRIPTIONS } from './aiToolCompactDescriptions';
// ============================================
// Shared Types
// ============================================

export type AiToolTier = 1 | 2 | 3 | 4;

/** What `AiTool.validateBeforeFiling` returns: the call may be filed, or the handler's own refusal. */
export type PreFilingVerdict = { ok: true } | { ok: false; error: string };

export interface AiTool {
  definition: Anthropic.Tool;
  tier: AiToolTier;
  /** Exactly one closed domain (spec 2026-09-17). Drives the prompt index, tool search grouping, MCP _meta, and per-grant domains. */
  domain: AiToolDomain;
  /** ≤ 120 chars, one line. What a user would say when they need this tool — synonyms, not workflow. Forwarded to the Agent SDK as `_meta['anthropic/searchHint']`. */
  searchHint: string;
  /** Never deferred behind tool search. Only `core` tools may set this; A-W04 owns the final set. */
  alwaysLoad?: boolean;
  /**
   * `context` carries material a release path already verified against the
   * approval's pinned effect digest (see `toolExecutionContext.ts`). It is
   * OPTIONAL and trailing, so every handler declared `(input, auth)` — which
   * is nearly all of them — is unaffected; only a handler that has a re-query
   * worth skipping declares it,
   * and it must behave identically when it is absent (direct chat, MCP and
   * script-builder callers never supply one).
   *
   * TRAP — WRAPPERS SILENTLY TRUNCATE IT. A handler produced by a wrapper that
   * returns `async (input, auth) => …` drops the third argument with NO compile
   * error, because a two-parameter function is always assignable here. The
   * `safeHandler` wrappers in `aiToolsBackupVm.ts`, `aiToolsC2C.ts` and
   * `aiToolsConfigPolicy.ts` are all shaped that way (#6911 widened
   * `aiToolsPolicyPrereqs.ts`'s wrapper to accept and forward `context`, so it
   * no longer belongs on this list). If a
   * tool registered through one of those ever needs the context, the WRAPPER
   * must accept and forward a third argument too — widening the inner handler
   * alone will read `undefined` forever. (No current consumer is wrapped:
   * `run_script` is a bare inline arrow in `aiToolsScripts.ts`.)
   */
  handler: (
    input: Record<string, unknown>,
    auth: AuthContext,
    context?: ToolHandlerContext,
  ) => Promise<string>;
  /**
   * #11432: the refusal this tool's handler would return for `input` under
   * `auth`, judged BEFORE an approval card or action intent is filed, so a
   * person is never asked to approve a call that can only fail (an approved
   * create that then ended "orgId is required"). The chat pre-tool gate
   * (`createGatedSessionPreToolUse`, after RBAC and the rate limit) calls it
   * under the auth the handler will run with: the session's tool auth, cut to
   * the Wisp ceiling under a grant.
   *
   * Pure and synchronous: input and auth only, no I/O. Return `{ ok: true }`
   * for anything it cannot judge from those alone (a row named by id, an input
   * the schema refuses) and leave that to the handler. The handler keeps its
   * own check as the backstop, so share one helper between them rather than
   * restating the rule.
   */
  validateBeforeFiling?: (input: Record<string, unknown>, auth: AuthContext) => PreFilingVerdict;
  /**
   * #11287: the same question as `validateBeforeFiling` for a refusal that
   * needs a READ (disk_cleanup execute: is there a preview run, and does it
   * list these paths?). The chat gate asks it last, after every other gate and
   * only for a call that would raise an approval, under the auth the handler
   * will run with. It is called with no DB context held, so it opens its own.
   *
   * It can only REFUSE. `{ ok: true }` grants nothing: the call goes on to the
   * approval it would have had without this check. Read only: no write, claim
   * or device command. A throw is reported and also goes on to that approval,
   * so let a failed read throw rather than guess. State can change while a
   * card waits, so the handler keeps every check of its own.
   */
  precheckBeforeFiling?: (input: Record<string, unknown>, auth: AuthContext) => Promise<PreFilingVerdict>;
  /**
   * Names of the tool's input properties that carry a device id (each a string
   * or string[]). When set, the central dispatch gates every supplied id
   * through the org+site `verifyDeviceAccess` BEFORE the handler runs — so a
   * tool author can no longer forget the per-device tenant check (the root
   * cause of the cross-org incident-tool bug). Tools that resolve the device
   * indirectly (via a VM/snapshot/alert record) or return a device LIST are
   * NOT covered by this and must still narrow results themselves.
   */
  deviceArgs?: readonly string[];
  /**
   * Opt this tool OUT of large-result artifact capture (execution-plane spec
   * §5.2). Default false: an oversized result is persisted and replaced with
   * `{ artifact, compacted }`. Set it only for a tool whose value IS its
   * structure — the workspace tools (W03) and `export_dataset` (W04), which
   * already return a handle and would otherwise be captured recursively.
   * A tool that returns bulk DATA must never set this: that is the case the
   * capture exists for.
   */
  captureExempt?: boolean;
  /**
   * The handler opens its OWN short DB contexts and must not run inside a
   * caller-opened per-call transaction (#7128). Set it only for a handler
   * that performs external I/O or hands work to another process and WAITS — `propose_script`
   * commits a proposal, enqueues its review, and polls up to 45 s for the
   * worker's verdict.
   *
   * Under the default per-call transaction such a handler is broken twice:
   * the other process cannot see the uncommitted row it was handed, and the
   * pooled connection sits idle-in-transaction for the whole wait (#1105).
   * `runOutsideDbContext` inside the handler cannot fix either — it re-routes
   * new queries but cannot release the caller's transaction.
   *
   * Honoured by the SDK tool wrapper (`aiAgentSdkTools.ts` `makeToolHandler`,
   * i.e. chat and agent runs), which then opens no transaction around
   * `executeTool`; `executeTool` runs its own DB-touching phases (the
   * `deviceArgs` gate, result capture) in a short caller-scoped context when
   * none is held. MCP auth uses the same predicate before opening its ambient
   * context. Other callers must likewise avoid a held request transaction;
   * handlers still check that boundary before external I/O.
   */
  // An action list opts out only those actions (e.g. Stripe pay-link creation).
  selfManagedDbContext?: true | readonly string[];
}

/** Shared by both dispatch layers so their transaction ownership agrees. */
export function toolManagesDbContext(tool: AiTool | undefined, input: Record<string, unknown>): boolean {
  const ownership = tool?.selfManagedDbContext;
  return ownership === true || (Array.isArray(ownership) && ownership.includes(input.action));
}

// ============================================
// Shared Helpers (exported for domain modules)
// ============================================

export async function verifyDeviceAccess(
  deviceId: string,
  auth: AuthContext,
  requireOnline = false
): Promise<{ device: typeof devices.$inferSelect } | { error: string }> {
  // Helper device lock (finding A, defense-in-depth): a Helper context may only
  // ever resolve its own device. Return before any DB access.
  if (auth.helperDeviceId && deviceId !== auth.helperDeviceId) {
    return { error: 'Device not found or access denied' };
  }
  // Device-exact axis (device-bound agent runs): tighter than canAccessSite
  // below, which admits every sibling device in the same site.
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) {
    return { error: 'Device not found or access denied' };
  }
  // Never a device parked in a holding org, whatever the caller's scope.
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

/** Decision returned by {@link enforceDeviceArgs}: allow (with the device rows
 *  it verified, in `deviceArgs` order then array order), or deny with a reason. The caller
 *  (`executeTool`) owns serialization to the wire format. */
export type DeviceGateResult =
  | { ok: true; devices: Array<typeof devices.$inferSelect> }
  | { ok: false; error: string };

/**
 * Central declarative device-access gate. For each input property a tool names
 * in `deviceArgs`, runs the org+site `verifyDeviceAccess` check on every id it
 * carries (string or string[]). Returns `{ ok: false }` on the first denial,
 * else `{ ok: true }`.
 *
 * Fail-closed: a tool with no `deviceArgs`, or an optional arg the caller did
 * not supply, is allowed (nothing to gate); but a declared arg that IS present
 * must be a non-empty string id (or array of them) — anything else is DENIED
 * rather than skipped, so the gate does not depend on an upstream validator it
 * cannot see. For a truly unrestricted caller `verifyDeviceAccess` returns the
 * row, so the gate degrades to a plain existence check. This is the structural
 * backstop that makes the per-handler check impossible to forget — see
 * `executeTool`.
 */
export async function enforceDeviceArgs(
  tool: Pick<AiTool, 'deviceArgs'>,
  input: Record<string, unknown>,
  auth: AuthContext
): Promise<DeviceGateResult> {
  if (!tool.deviceArgs || tool.deviceArgs.length === 0) return { ok: true, devices: [] };
  const denied: DeviceGateResult = { ok: false, error: 'Device not found or access denied' };
  const verified: Array<typeof devices.$inferSelect> = [];
  for (const argName of tool.deviceArgs) {
    const raw = input[argName];
    if (raw == null) continue; // optional arg not supplied — nothing to gate
    const ids = Array.isArray(raw) ? raw : [raw];
    for (const id of ids) {
      // A declared device arg that is present must be a non-empty string.
      // Fail closed on anything else instead of trusting upstream validation.
      if (typeof id !== 'string' || id.length === 0) return denied;
      const access = await verifyDeviceAccess(id, auth);
      if ('error' in access) return { ok: false, error: access.error };
      verified.push(access.device);
    }
  }
  return { ok: true, devices: verified };
}

/**
 * Resolve one alert the caller may actually reach, on ALL THREE axes (org,
 * exact-device, site).
 *
 * RE-EXPORT, not a second body (#6096 I6 follow-up). This module and
 * `aiToolsAlerts.ts` each carried a byte-identical copy with their own
 * callers — exactly the shape that drifted once already. The implementation
 * lives in `aiToolsAlerts.ts` and is re-exported here because THIS is the
 * import direction that already exists at runtime (this module imports
 * `registerAlertTools` from that one); pointing the new edge the other way
 * would close a genuine ESM cycle between the tool hub and one of its domain
 * modules. Both public paths — `services/aiTools` and `services/aiToolsAlerts`
 * (which `aiToolsTicketing.ts` imports) — keep working and now resolve to the
 * SAME function object, pinned by `aiTools.findAlertWithAccess.test.ts`.
 */
export { findAlertWithAccess } from './aiToolsAlerts';

// Moved to a leaf module so domain tool files this hub imports can use it
// without an ESM cycle (#6667); re-exported so existing importers keep working.
export { resolveWritableToolOrgId } from './aiToolWriteOrg';

// ============================================
// Tool Registry
// ============================================

// The map instance and the reserved-name predicate/registration live in
// aiToolNames.ts now (a leaf module with no domain-tool imports) — see that
// file's header for why. Re-exported below for the many domain/consumer
// modules that still import `aiTools/hasCoreAiToolName` from here.
export { aiTools, hasCoreAiToolName } from './aiToolNames';
import { aiTools, hasCoreAiToolName, isAlwaysLoadedToolName, registerReservedAiToolNamePredicate } from './aiToolNames';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { isToolMaturityHidden, toolMaturityFeature } from './aiToolEnvGates';

// Register all domain modules
registerAgentLogTools(aiTools);
registerBackupTools(aiTools);
registerBackupVmTools(aiTools);
registerMssqlTools(aiTools);
registerHypervTools(aiTools);
registerVaultTools(aiTools);
registerC2CTools(aiTools);
registerSLABackupTools(aiTools);
registerDRTools(aiTools);
registerConfigPolicyTools(aiTools);
registerEventLogTools(aiTools);
registerAnalyticsTools(aiTools);
registerFleetTools(aiTools);
registerPolicyPrereqTools(aiTools);
registerIntegrationTools(aiTools);
registerMonitoringTools(aiTools);
registerMonitorTools(aiTools);
registerDeviceTools(aiTools);
registerRestorePointTools(aiTools);
registerNetworkTools(aiTools);
registerTopologyTools(aiTools);
registerSentinelOneTools(aiTools);
registerHuntressTools(aiTools);
registerEdrTools(aiTools);
registerSecurityTools(aiTools);
registerIocHuntTools(aiTools);
registerDnsTools(aiTools);
registerPeripheralTools(aiTools);
registerBrowserTools(aiTools);
registerScriptTools(aiTools);
registerScriptProposalTools(aiTools);
registerCisBenchmarkTools(aiTools);
registerComplianceTools(aiTools);
registerPlaybookTools(aiTools);
registerAlertTools(aiTools);
registerDeliveryTools(aiTools);
registerTicketingTools(aiTools);
// Full-control W06 (#6776): PSA configuration + ticket operations.
registerTicketConfigTools(aiTools);
registerTicketChecklistTemplateTools(aiTools);
registerTicketInboxTools(aiTools);
registerTicketAttachmentTools(aiTools);
registerTicketFormTools(aiTools);
registerTicketResponseTemplateTools(aiTools);
registerTimeSuggestionTools(aiTools);
// Full-control W07 (#6777): alert correlation + signal triage.
registerAlertCorrelationTools(aiTools);
registerAnomalyTools(aiTools);
registerReliabilityTriageTools(aiTools);
// Full-control W08 (#6778): network topology tools.
registerTopologyGraphTools(aiTools);
registerTopologyDiagnosticTools(aiTools);
registerTopologyManualTools(aiTools);
registerTopologyMonitoringTools(aiTools);
registerTopologyTemplateTools(aiTools);
registerTopologyApplyTools(aiTools);
// Full-control W09 (#6779): SNMP templates + metrics, asset probe, known guests, UniFi.
registerSnmpTemplateTools(aiTools);
registerSnmpMetricsTools(aiTools);
registerNetworkProbeTools(aiTools);
registerKnownGuestTools(aiTools);
registerUnifiTools(aiTools);
// Full-control W10 (#6780): AI-agent read tools.
registerAiActivityTools(aiTools);
registerOperatorTaskReadTools(aiTools);
registerFleetDesignReadTools(aiTools);
// Full-control W11 (#6781): security policy tools.
registerSecurityComplianceTools(aiTools);
registerSecurityRecommendationTools(aiTools);
registerAccessReviewTools(aiTools);
registerAuditBaselineTools(aiTools);
registerSecurityPolicyTools(aiTools);
registerRecoveryKeyTools(aiTools);
registerPamRuleTools(aiTools);
// Full-control W12 (#6782): software, fleet-finding and custom-field tools.
registerSoftwareCatalogTools(aiTools);
registerPackageSearchTools(aiTools);
registerSoftwareDeploymentTools(aiTools);
registerDeviceSoftwareTools(aiTools);
registerSoftwareInventoryTools(aiTools);
registerFleetFindingTools(aiTools);
registerCustomFieldTools(aiTools);
// Full-control W13 (#6783, PR A): device inventory reads and per-device records.
registerDeviceInventoryTools(aiTools);
registerDeviceLinkTools(aiTools);
registerManualAssetTools(aiTools);
// Full-control W13 (#6783, PR B): live event-log browse, tenant variables, Quick Support sessions.
registerDeviceEventLogTools(aiTools);
registerTenantVariableTools(aiTools);
registerSupportSessionTools(aiTools);
// Full-control W14 (#6784, PR A): billing lifecycle — rate cards, billing settings, agreement templates, signed
// agreements, device billing (the contract / invoice read selectors live in aiToolsContracts / aiToolsBilling).
registerBillingProfileTools(aiTools);
registerPax8Tools(aiTools);
registerPax8OrderTools(aiTools);
// Full-control W17 (#6788): backup verification, VSS, recovery reads and C2C configs.
registerBackupVerificationTools(aiTools);
registerBackupRecoveryReadTools(aiTools);
registerC2CConfigTools(aiTools);
// Full-control W18 PR A (#6789): org admin reads (summary, readiness, audit retention, portal users) and the
// read-only identity directory (Breeze logins, roles). No identity write is a tool (W18-1).
registerOrgAdminReadTools(aiTools);
registerIdentityReadTools(aiTools);
// Full-control W18 PR B (#6789): the two supervised org-admin writers (portal settings with a four-eyes sensitive
// action, report recipients).
registerOrgPortalSettingsTool(aiTools);
registerReportRecipientsTool(aiTools);
// Full-control W16 PR A (#6786): the two supervised launch tools (patch-plan run, service-recovery operator task).
registerAiAgentLaunchTools(aiTools);
// Full-control W16 PR B (#6786): the schedule and Fleet Design multiplexers, each with four-eyes actions.
registerAiAgentScheduleTool(aiTools);
registerFleetDesignTool(aiTools);
registerBillingSettingsTools(aiTools);
registerContractTemplateTools(aiTools);
registerDeviceBillingTools(aiTools);
// Full-control W14 PR B (#6784): QuickBooks / Xero sync (generate_invoice lives on manage_contracts).
registerAccountingSyncTools(aiTools);
registerMessagingTools(aiTools);
registerCatalogTools(aiTools);
registerBillingTools(aiTools);
registerContractTools(aiTools);
registerDeliverableTools(aiTools);
registerQuoteTools(aiTools);
registerOrgTools(aiTools);
registerRemediationTools(aiTools);
registerFixMemoryTools(aiTools);
registerIncidentTools(aiTools);
registerPerformanceTools(aiTools);
registerUserRiskTools(aiTools);
registerFleetStatusTools(aiTools);
registerDeleteTenantTool(aiTools);
registerFilesystemTools(aiTools);
registerAuditTools(aiTools);
registerDocsTools(aiTools);
registerRemoteTools(aiTools);
registerAgentMgmtTools(aiTools);
registerAiAgentGovernanceTools(aiTools);
registerAiOperatorTools(aiTools);
registerPamTools(aiTools);
registerDiagnosticAccessTools(aiTools);
registerVulnerabilityTools(aiTools);
// Execution plane W04 — sandbox workspace tools (services/workspace/).
registerWorkspaceTools(aiTools);
registerM365Tools(aiTools);
registerExportTools(aiTools);
registerArtifactTools(aiTools);
registerTrustPageTools(aiTools);
// #9763: partner settings inheritance read (twin of the two inheritance routes).
registerPartnerSettingsInheritanceTools(aiTools);
// Tool Catalog W03 (#5218): flow authoring tools, behind FLOWS_ENABLED.
registerFlowTools(aiTools);
registerBusinessCalendarTools(aiTools);
registerTicketRoutingTools(aiTools);
// Wisp W03 memory tools: inert until W04/W05 attach auth.wispGrant.
registerWispMemoryTools(aiTools);
// Wisp W05a concern/watch tools: same posture — inert without auth.wispGrant.
registerWispConcernTools(aiTools);
// Wisp W08 thread links: same posture — inert without auth.wispGrant.
registerWispLinkTools(aiTools);
// Wisp check-in timers (#10991 W03): same posture — inert without auth.wispGrant.
registerWispCheckInTools(aiTools);
// Wisp W07 specialists: launch_specialist (inert without auth.wispGrant) and
// the human-only approval carrier wisp_specialist_request.
registerWispTools(aiTools);
// AI-run helpdesk loop W06: the human-only reply approval carrier ticket_ai_reply
// (inert release until W07).
registerTicketReplyTools(aiTools);

// A-W05 (D12): the compactor's truncation guidance follows the tool's real
// paging shape. Covers extension-contributed tools too — they live in the
// contribution registry, not this map.
setToolPaginationHintResolver((name) => {
  const core = aiTools.get(name)?.definition.input_schema as { properties?: Record<string, unknown> } | undefined;
  const ext = core ? undefined : (resolveExtensionTool(name, extensionContributionRegistry)?.definition.input_schema as { properties?: Record<string, unknown> } | undefined);
  const props = (core ?? ext)?.properties ?? {};
  return 'cursor' in props ? 'cursor' : 'limit' in props ? 'limit' : 'none';
});

// ============================================
// Exports
// ============================================

// M365/Google tools are session-aware and never added to the `aiTools` map
// (see the comment above the `registerM365Tools` import), so their tier
// tables are registered as an additional reserved-name source. This — plus
// the map population above — is what makes hasCoreAiToolName's actual
// behavior identical to the pre-extraction version; see aiToolNames.ts's
// header and aiToolNames.test.ts.
registerReservedAiToolNamePredicate(
  (toolName) => m365ToolTiers[toolName] !== undefined
    || googleToolTiers[toolName] !== undefined,
);

/** The state-store surface the extension AI-tool gate needs (injectable for tests). */
export type AiToolEnabledStore = Pick<ExtensionStateStore, 'isEnabled'>;

/**
 * The shared, lazily-built store backing the extension AI-tool enable gate.
 *
 * Built once and memoized. `executeTool` resolves it as
 * `opts?.store ?? defaultExtensionEnabledStore()` INSIDE the extension branch,
 * so a core-tool call never constructs one. (It used to be a default parameter,
 * which is evaluated on every call — harmless, since construction is a bare
 * `new` around the shared `db` pool with no I/O and every later call is a memo
 * read, but pointless on the critical path of every AI tool call.) No database
 * work happens until `isEnabled` runs, which only that branch reaches.
 */
let extensionEnabledStore: AiToolEnabledStore | null = null;
function defaultExtensionEnabledStore(): AiToolEnabledStore {
  extensionEnabledStore ??= createExtensionStateStore();
  return extensionEnabledStore;
}

function resolveExtensionTool(
  toolName: string,
  registry: ExtensionContributionRegistry,
): RegistryAiTool | undefined {
  const extensionTool = registry.getAiTool(toolName);
  if (extensionTool && hasCoreAiToolName(toolName)) {
    throw new Error(`AI tool name collision with core registry: ${toolName}`);
  }
  return extensionTool;
}

export function getToolDefinitions(
  registry: ExtensionContributionRegistry = extensionContributionRegistry,
): Anthropic.Tool[] {
  const extensionDefinitions = registry.listAiTools().map((tool) => {
    if (hasCoreAiToolName(tool.definition.name)) {
      throw new Error(`AI tool name collision with core registry: ${tool.definition.name}`);
    }
    return tool.definition as Anthropic.Tool;
  });
  return [
    ...Array.from(aiTools.values(), (tool) => tool.definition),
    ...extensionDefinitions,
  ];
}

export function getToolTier(
  toolName: string,
  registry: ExtensionContributionRegistry = extensionContributionRegistry,
): AiToolTier | undefined {
  const coreTier = aiTools.get(toolName)?.tier
    ?? m365ToolTiers[toolName]
    ?? googleToolTiers[toolName];
  const extensionTool = registry.getAiTool(toolName);
  if (coreTier !== undefined && extensionTool) {
    throw new Error(`AI tool name collision with core registry: ${toolName}`);
  }
  return coreTier ?? extensionTool?.tier;
}

/**
 * All CORE (non-extension) registered tool names this deployment exposes — the
 * same three sources `getToolTier` reads: the headless `aiTools` execution
 * registry plus the two session-aware M365/Google tier maps (those tools
 * dispatch outside `aiTools` but still have a real tier) — minus every tool a
 * maturity-hidden, un-previewed feature owns (`isToolMaturityHidden`), so a
 * caller-visible enumeration never reveals one (no existence oracle). Read at
 * call time: do not cache the result across a BREEZE_PREVIEW_FEATURES change.
 * Extension tools are per-tenant/dynamic and deliberately excluded.
 *
 * The default accessor. Registry-parity and classification contract tests,
 * which must cover hidden tools too, use
 * `getAllRegisteredToolNamesIncludingHidden`.
 */
export function getAllRegisteredToolNames(): string[] {
  return getAllRegisteredToolNamesIncludingHidden().filter((name) => !isToolMaturityHidden(name));
}

/**
 * Every CORE registered tool name, INCLUDING maturity-hidden ones. Never feed
 * this to a caller-visible surface: it is for registry-parity / classification
 * contract tests and for internal lookups that apply `isToolMaturityHidden`
 * themselves (pamRuleTierDrift's case-insensitive index).
 */
export function getAllRegisteredToolNamesIncludingHidden(): string[] {
  return [
    ...aiTools.keys(),
    ...Object.keys(m365ToolTiers),
    ...Object.keys(googleToolTiers),
  ];
}

const SESSION_AWARE_DOMAIN: AiToolDomain = 'integrations';

export function getToolDomain(toolName: string): AiToolDomain | undefined {
  const registered = aiTools.get(toolName);
  if (registered) return registered.domain;
  if (toolName in m365ToolTiers || toolName in googleToolTiers) return SESSION_AWARE_DOMAIN;
  return undefined;
}

export function getToolSearchHint(toolName: string): string | undefined {
  // This chat-only tool executes inline in the SDK bridge, outside aiTools.
  if (toolName === 'propose_action_plan') {
    return 'Propose a multi-step action plan for user approval before execution';
  }
  return aiTools.get(toolName)?.searchHint
    ?? m365ToolSearchHints[toolName]
    ?? googleToolSearchHints[toolName];
}

/** #11395: the curated compact description a constrained tool profile advertises, if the tool has one. */
export function getToolCompactDescription(toolName: string): string | undefined {
  return Object.hasOwn(COMPACT_TOOL_DESCRIPTIONS, toolName) ? COMPACT_TOOL_DESCRIPTIONS[toolName] : undefined;
}

const COMPACT_DESCRIPTION_MAX = 200;

/**
 * #11395: what a constrained profile advertises for a registry tool: its
 * curated compact description, else `shortenToolDescription` of the full one
 * (a `custom` pick has no curated entry).
 */
export function compactDescriptionFor(toolName: string, fullDescription: string): string {
  return getToolCompactDescription(toolName) ?? shortenToolDescription(fullDescription);
}

/**
 * #11395: a description that already fits in 200 chars is kept whole (so no
 * approval or consent note is cut from it); a longer one becomes its first
 * sentence, capped at 200. Used directly by servers whose tools are not the
 * registry's (the script builder), which must never borrow a chat entry.
 */
export function shortenToolDescription(fullDescription: string): string {
  if (fullDescription.length <= COMPACT_DESCRIPTION_MAX) return fullDescription;
  const first = fullDescription.match(/^.*?[.!?](?=\s|$)/s)?.[0] ?? fullDescription;
  return first.length <= COMPACT_DESCRIPTION_MAX ? first : `${first.slice(0, COMPACT_DESCRIPTION_MAX - 1).trimEnd()}…`;
}

export function getToolAlwaysLoad(toolName: string): boolean {
  return isAlwaysLoadedToolName(toolName);
}

/**
 * True iff a tool is recognized (getToolTier defined) but NOT executable by the
 * headless `executeTool` path — i.e. it only runs via the inline chat path's
 * makeSessionAwareHandler, which threads a live SSE session id to reach the
 * per-tenant M365/Google OAuth connection. Covers the M365 mutation helpdesk
 * tools (m365_disable_user, m365_reset_password and the M1 identity write tools) and ALL Google tools (there is
 * no registerGoogleTools into the core map). The durable release worker uses
 * this to fail such intents with `session_required` instead of `Unknown tool`.
 * Phase 2 (headless dispatch) would make these executable and flip this to false.
 */
export function requiresLiveSession(
  toolName: string,
  registry: ExtensionContributionRegistry = extensionContributionRegistry,
): boolean {
  const executableHeadless = aiTools.has(toolName) || registry.getAiTool(toolName) !== undefined;
  return !executableHeadless && getToolTier(toolName, registry) !== undefined;
}

// HELPER_TOOL_SCOPING + applyHelperDeviceScope live in helperToolFilter.ts
// (#9854: the chat pre-tool-use gate needs them without loading this module).
export { HELPER_TOOL_SCOPING, applyHelperDeviceScope } from './helperToolFilter';

/**
 * Everything `executeTool` accepts beyond the three arguments every caller
 * passes. A NAMED BAG, not trailing positionals: the members are unrelated to
 * each other, and getting them in the wrong order used to fail SILENTLY — a
 * context handed to the `registry` slot would break extension tool resolution
 * and skip the enabled-store gate with no error anywhere. Named members make
 * that same mistake a compile error.
 */
export type ExecuteToolOptions = {
  /** Extension contribution snapshot to resolve extension-contributed tools from. */
  registry?: ExtensionContributionRegistry;
  /** Durable enabled-flag store for the extension gate (injectable for tests). */
  store?: AiToolEnabledStore;
  /**
   * Pre-verified release material for THIS invocation. Supplied only by a
   * release path that has already checked the approval's pinned effect digest;
   * every other caller omits it and the handler sees `undefined`.
   */
  context?: ToolExecutionContext;
  /**
   * Where an oversized result should be attributed if it has to be captured
   * (execution-plane spec §5.2). Supplied by the CHAT path only, from its
   * active session: `auth.orgId` is null for a partner-scope login, and a chat
   * call has no run to anchor to. The AGENT RUN path supplies nothing — its
   * auth context is built from the run row and already carries both the org and
   * the run id (services/aiAgents/agentAuthContext.ts).
   *
   * OPTIONAL AND ABSENT BY DEFAULT: a caller that omits it gets today's
   * behaviour with no branch taken. It rides here rather than on
   * `ToolExecutionContext` (documented as deliberately narrow, verified-release
   * material) or on `AuthContext` (a caller identity read by every tenancy
   * gate) — this bag is what toolExecutionContext.ts's own argument points at
   * for unrelated per-invocation inputs.
   */
  capture?: CaptureScope;
  /**
   * Topology M4-D1 (#6000): where a topology tool call comes from — a pointer
   * to server state (the active chat session, or the MCP key's own site
   * restriction), never a site. The gate resolves and authorizes the pinned
   * site; topology tools refuse when this is absent. Ignored by every other tool.
   */
  topologyBinding?: TopologyToolBinding;
  /**
   * #12956 W02 (R2): the intent release worker's device-command report
   * callback, for a Wisp attempt. Handed to a CORE handler on its context
   * (`ToolHandlerContext.reportDeviceCommand`). When this function returns a
   * refusal BEFORE the handler runs (unknown helper scope, input validation,
   * the device gate, the topology gate), it reports `refused_before_send`
   * itself: the handler, the only thing that can send, never ran. Absent for
   * every other caller, which then sees exactly today's behaviour.
   */
  reportDeviceCommand?: ReportDeviceCommand;
};

export async function executeTool(
  toolName: string,
  input: Record<string, unknown>,
  auth: AuthContext,
  opts?: ExecuteToolOptions,
): Promise<string> {
  const registry = opts?.registry ?? extensionContributionRegistry;
  const coreTool = aiTools.get(toolName);
  const extensionTool = resolveExtensionTool(toolName, registry);
  const tool = coreTool ?? extensionTool;
  if (!tool) throw new Error(`Unknown tool: ${toolName}`);
  // Feature maturity registry: a hidden, un-previewed feature's tool answers exactly like an
  // unregistered one (no existence oracle), before the scope gate and the handler. Upstream
  // surfaces (MCP tools/call, the chat template) drop the tool before any approval; an approval
  // released after the feature became hidden is refused here.
  // Logged server-side so a refusal after BREEZE_PREVIEW_FEATURES changes is not mistaken for a typo.
  if (isToolMaturityHidden(toolName)) {
    console.warn(`[featureMaturity] refused ${toolName}: ${toolMaturityFeature(toolName)} is hidden (not in BREEZE_PREVIEW_FEATURES)`);
    throw new Error(`Unknown tool: ${toolName}`);
  }

  // Cross-replica ENABLED gate for extension-contributed tools, mirroring the
  // HTTP gateway's per-request check (enabledGate.ts). The registry's
  // in-memory `enabled` flag is
  // REPLICA-LOCAL: an operator disabling an extension through the admin API on
  // replica A never invalidates replica B's snapshot, so B would keep running
  // the extension's handlers indefinitely. Re-reading the durable flag here —
  // uncached, exactly like the gateway — makes the shutoff fleet-wide for the
  // extension-CODE-EXECUTION surface too. A now-disabled tool is reported as
  // unresolvable, the same as a withdrawn one. Core tools never reach this
  // branch, so the core path takes no extra database read.
  if (!coreTool && extensionTool) {
    // Resolved HERE, not up front: a core-tool call must not construct a store.
    const store = opts?.store ?? defaultExtensionEnabledStore();
    const owner = registry.findAiToolOwner(toolName);
    if (!owner || !(await store.isEnabled(owner))) {
      throw new Error(`Unknown tool: ${toolName}`);
    }
  }

  // Helper device-scope gate (finding A): force the tool onto the Helper's own
  // device, or deny org-wide tools, before anything else runs.
  // A refusal returned before the handler ran: nothing was sent.
  const refusedBeforeHandler = (body: Record<string, unknown>): string => {
    opts?.reportDeviceCommand?.({ provenance: 'refused_before_send', status: 'failed' });
    return JSON.stringify(body);
  };

  let effectiveInput = input;
  if (auth.helperDeviceId) {
    const scoped = applyHelperDeviceScope(toolName, input, auth.helperDeviceId);
    if ('error' in scoped) return refusedBeforeHandler({ error: scoped.error });
    effectiveInput = scoped.input;
  }

  // Core tools retain their Zod table; extension tools carry the Ajv validator
  // compiled into the same immutable contribution snapshot as their handler.
  const validation = extensionTool
    ? extensionTool.validateInput(effectiveInput)
    : validateToolInput(toolName, effectiveInput);
  if (!validation.success) {
    return refusedBeforeHandler({ error: validation.error });
  }

  // A self-managed tool (#7128) may arrive with no DB context at all — the SDK
  // wrapper deliberately opens none for it. This dispatcher's own DB phases
  // then each run in a SHORT context built from the caller's auth (the same
  // builder the wrapper would have used), so they are never contextless
  // (RLS-denied) and never held across the handler. Every other tool, and any
  // call that already holds a context, is untouched: the check short-circuits
  // on the flag before it ever consults the context store.
  const ownContext = toolManagesDbContext(coreTool, effectiveInput) && !hasDbAccessContext();
  const inDispatchContext = <T>(fn: () => Promise<T>): Promise<T> =>
    ownContext ? withDbAccessContext(dbAccessContextFromAuth(auth), fn) : fn();

  // Structural device-tenant gate: any id named in `tool.deviceArgs` is
  // org+site-checked before the handler runs, so a tool can't reach a device
  // outside the caller's scope even if its handler forgets to check.
  //
  // Then the tenant AI data policy (spec 2026-10-15 §2): the device file read
  // level, resolved from the DEVICE org(s) the gate just verified — never the
  // session org — and refused closed when that org's partner cannot be
  // established. Here, so it holds for every principal (chat, agent runs, MCP,
  // helper, script builder, durable approval releases re-entering this
  // function). Same dispatch context as the device gate. Cost: a context that
  // cannot see its partner's ceiling row in place (an organization session,
  // currentPartnerId null) reads it through the pinned system escape in
  // readOwnPartnerAxisRows, a short second connection; only policy-relevant
  // calls pay it.
  const gate = await inDispatchContext(async () => {
    const devices = await enforceDeviceArgs(tool, effectiveInput, auth);
    if (!devices.ok) return devices;
    return applyDevicePathPolicy(toolName, effectiveInput, devices.devices);
  });
  if (!gate.ok) {
    const { ok: _ok, ...denial } = gate; // { error } or { error, condition, policy }
    return refusedBeforeHandler(denial);
  }

  // A-W05 (D13a/Q4): `read_artifact` must read with the SAME anchor capture
  // would write with — the exact org/run/session this call is attributed to,
  // never "any session belonging to this user". Computed here, BEFORE the
  // handler runs (capture's own computation below runs AFTER, for a
  // different purpose), and threaded through `context.captureAnchor`.
  //
  // Name-gated to `read_artifact` rather than folded into every call's
  // context: every other core handler's `context` argument must keep its
  // existing identity — `aiTools.executeToolGate.test.ts` asserts a
  // caller-supplied context is passed through with `toBe` (reference)
  // equality, and a context rebuilt for every call would break that.
  //
  // Wisp W04 (w00 A24): a chat session attached to a thread also reads that
  // thread's attachments — the key is added ONLY when the capture scope
  // carries one, so every other anchor keeps its exact shape.
  //
  // #11845: a Wisp chat session's grant pin rides on the `read_artifact`
  // anchor only (never `run_flow`'s); the handler turns it into the
  // analysis-output read scope against the live ceiling.
  const writeAnchor = toolName === 'read_artifact' || toolName === 'run_flow' ? captureContextFrom(auth, opts, toolName) : null;
  const wispThreadId = opts?.capture?.wispThreadId;
  const wispGrant = toolName === 'read_artifact' ? opts?.capture?.wispGrant : undefined;
  const captureAnchor = writeAnchor
    ? { ...writeAnchor, ...(wispThreadId ? { wispThreadId } : {}), ...(wispGrant ? { wispGrant } : {}) }
    : null;
  let handlerContext = captureAnchor ? { ...opts?.context, captureAnchor } : opts?.context;
  // `run_flow` and `read_artifact` trust the anchor's session id, so a
  // caller-supplied anchor is dropped when the server computed none (no chat
  // session => both refuse).
  if ((toolName === 'run_flow' || toolName === 'read_artifact') && !captureAnchor && handlerContext?.captureAnchor) {
    const { captureAnchor: _dropped, ...rest } = handlerContext;
    handlerContext = rest;
  }

  // Topology M4-D1 (#6000): every topology tool runs only against the site a
  // server-owned context pins — the active topology session, or a one-site
  // MCP key. The gate issues the handler's site context; any caller-supplied
  // `topologyRequest` is discarded (overwritten below, or the call refused).
  // Name-gated like `read_artifact` above so every other tool's context keeps
  // its reference identity.
  if (coreTool && isTopologyAiToolName(toolName)) {
    const gate = await authorizeTopologyAiToolCall(effectiveInput, auth, opts?.topologyBinding);
    if (!gate.ok) return refusedBeforeHandler({ error: gate.error, code: gate.code });
    handlerContext = { ...handlerContext, topologyRequest: gate.ctx, topologyAliasScope: topologyAiAliasScope(gate.sessionId) };
  }

  // #12956 W02: the release worker's report callback rides on the handler
  // context only when supplied, so every other call keeps its context's
  // reference identity (aiTools.executeToolGate.test.ts).
  const coreHandlerContext: ToolHandlerContext | undefined = opts?.reportDeviceCommand
    ? { ...handlerContext, reportDeviceCommand: opts.reportDeviceCommand }
    : handlerContext;

  // Only CORE handlers receive the execution context. Extension handlers are
  // third-party code and are called with exactly two arguments — not merely
  // typed without a third one, since a handler written `(input, auth, ...rest)`
  // or reading `arguments` would otherwise capture pre-verified release
  // material the host never intended to hand out.
  //
  // #12956 W02: a core handler runs inside the release worker's device-command
  // report scope, so every command it sends through the shared command path
  // (`aiExecuteCommand`, `waitForCommandResult`) is reported without a call of
  // its own (deviceCommandReports.ts). No callback → no scope.
  const rawResult = coreTool
    ? await withDeviceCommandReports(opts?.reportDeviceCommand, () => coreTool.handler(effectiveInput, auth, coreHandlerContext))
    : await (tool as RegistryAiTool).handler(effectiveInput, auth);

  // Large-result capture (execution-plane spec §5.2). HERE, after the handler
  // and BEFORE any compaction — the callers all compact immediately after this
  // await, and by then the oversized bytes are gone. Deliberately NOT applied
  // to the tool-error envelopes returned above: they are short by construction
  // and an artifact of an error string is nonsense.
  //
  // A captureExempt tool and an unattributable call take the SAME null-context
  // path, so there is exactly one passthrough branch. `captureLargeToolResult`
  // returns the raw string unchanged for a null context, below the threshold,
  // and with the workspace flag off, and turns a STORE failure into a typed
  // tool error (§9) rather than the raw result inline. This catch is only for
  // the genuinely unexpected: capture is an enhancement, never a reason a tool
  // call fails.
  const captureCtx = (tool as { captureExempt?: boolean }).captureExempt
    ? null
    : captureContextFrom(auth, opts, toolName);
  try {
    return await inDispatchContext(() => captureLargeToolResult(rawResult, captureCtx));
  } catch (err) {
    captureException(err);
    console.error(`[aiTools] artifact capture failed for ${toolName}; returning the raw result`, err);
    return rawResult;
  }
}
