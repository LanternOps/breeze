import type { createProposeRequestTool } from './assistRequests/proposeTool';
import { AI_AGENT_RUN_STATUSES, CATALOG_TAB_KEYS, TOPOLOGY_INTERFACE_METRIC_SERIES, type AiToolDomain } from '@breeze/shared';
/**
 * AI Agent SDK Tool Definitions
 *
 * Defines all Breeze tools for use with the Claude Agent SDK's MCP server.
 * Each tool delegates to executeTool() from aiTools.ts, which validates input
 * via Zod schemas and calls the existing handler with org-scoped auth context.
 */

import { GENERATE_REPORT_TYPES } from './aiReportTypes';
import { z } from 'zod';
import { fixProblemSchema } from './fixMemory/problemSignature';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { createArgCheckedSdkMcpServer } from './aiSdkToolArgGuard';
import type { AuthContext } from '../middleware/auth';
import { dbAccessContextFromAuth } from '../middleware/auth';
import { db, withDbAccessContext, runOutsideDbContext } from '../db';
import type { DbAccessContext } from '../db';
import { and, eq } from 'drizzle-orm';
import { executeTool, aiTools, toolManagesDbContext, getAllRegisteredToolNames, getToolAlwaysLoad, getToolDomain, getToolSearchHint, compactDescriptionFor, type ExecuteToolOptions } from './aiTools';
import type { ToolExposure } from './aiModels/toolExposure';
import type { ToolExamplesMode } from './aiToolExamples';
import { isTopologyAiToolName, loadTopologyAiPreconditions, withTopologyAiPreconditions, type TopologyToolBinding } from './topology/aiToolGate';
import { WORKSPACE_MCP_SHAPES } from './workspace/workspaceTools';
import type { CaptureScope } from './artifacts/toolResultCapture';
import type { ToolExecutionContext } from './toolExecutionContext';
import type { AiToolTier, ActionPlanStep } from '@breeze/shared/types/ai';
import { compactToolResultForChat } from './aiToolOutput';
import { bareToolName, normaliseDispatchResult } from './wisp/dispatchEvidence';
import { incWispDispatchUnverified } from './wispMetrics';
import { sanitizeUntrustedToolValue } from './aiInputSanitizer';
import { sanitizeThrownToolError } from './aiToolErrors';
import { callerRefusal, type CallerRefusalPayload } from './callerVerification/refusal';
import { buildToolHandoffResult, handoffIsError, type ToolHandoffStatus } from './aiToolHandoff';
import type { ActiveSession } from './streamingSessionManager';
import type { SdkTool } from './aiAgents/outcomeTools';
import { waitForPlanApproval } from './aiAgent';
import {
  PLAN_APPROVAL_TIMEOUT_MS,
  PLAN_APPROVAL_TOOL_NAME,
  classifyPlanSteps,
  openPlanApproval,
  planApprovalRiskTier,
} from './approvals/chatPlanApproval';
import { planCardKey, publishPendingCard, resolvePendingCard } from './sessionPendingCards';
import {
  aiActionPlans,
  aiMessages,
  aiToolExecutions,
  peripheralDeviceClassEnum,
  peripheralPolicyActionEnum,
} from '../db/schema';
import { CONFIG_FEATURE_TYPES } from './configFeatureTypes';
import { CONTACT_ROLES } from './contacts/types';
import { ACTOR_TYPES, AI_AGENT_ACTING_KINDS, INVOICE_STATUSES, monitorKindSchema } from '@breeze/shared';
import { scriptVerificationClaimSchema } from '@breeze/shared/validators';
import { getToolTimeout, withToolTimeout } from './toolTimeouts';
import { aiRunContextInputShape } from './scriptRunRequest';
import { cancelCheckInShape, configPolicyOwnerShape, createWatchShape, deliveryToolShape, launchSpecialistShapeFor, diagnosticAccessShapes, executeCommandShape, linkEntityShape, listCheckInsShape, listConcernsShape, listLinksShape, raiseConcernShape, scheduleCheckInShape, recallShape, rememberShape, resolveConcernShape, setDeviceContextShape, snoozeConcernShape, ticketRoutingManageShape, iocHuntShape, toolInputSchemas, PARTNER_SETTINGS_INHERITANCE_BUCKETS, PARTNER_SETTINGS_INHERITANCE_MAX_LIMIT } from './aiToolSchemas';
import { sendEndpointMessageShape } from './aiToolSchemasMessaging';
import { EXPORT_DATASETS, EXPORT_DATASET_PARAM_DESCRIPTION, EXPORT_FILTERS_PARAM_DESCRIPTION } from './aiToolsExportDatasetNames';
import { pax8ToolSchemas } from './aiToolSchemasPax8';
import { orgAdminToolSchemas } from './aiToolSchemasOrgAdmin';
import { orgAdminWriteToolSchemas } from './aiToolSchemasOrgAdminWrites';
import { aiAgentLaunchToolSchemas } from './aiToolSchemasAiAgentLaunch';
import { aiAgentScheduleToolSchemas } from './aiToolSchemasAiAgentSchedules';
import { fleetDesignToolSchemas } from './aiToolSchemasFleetDesigns';
import { TOOL_SDK_INPUT_SHAPES } from './aiToolSchemasBackup';
import { aiScriptAuthoringEnabled, aiWorkspaceEnabled, flowsEnabled, wispEnabled } from '../config/env';
import { keysetZodShape, pageZodShape } from './aiToolPagination';
import { FLEET_SAMPLE_PAGE, fleetFilterZodShape } from './fleetFilter';
import { fleetHealthActionShape } from './aiToolSchemasAlertTriage';
import { captureException, captureMessage } from './sentry';
import { claimToolUseId, postToolUseForCall, sdkToolUseIdFromExtra } from './aiToolUseCorrelation';
import { recordToolOutcomeForAutoFlag } from './aiSessionAutoFlag';
import {
  m365LookupUserHandler, m365RecentSigninsHandler, m365ListGroupMembershipsHandler,
  m365DisableUserHandler, m365ResetPasswordHandler,
  m365RevokeSessionsHandler, m365RemoveLicenseHandler, m365AssignLicenseHandler,
  m365RemoveFromGroupHandler, m365AddToGroupHandler, m365RetireIntuneDeviceHandler,
  m365CreateUserHandler, m365SetAutoReplyHandler,
} from './aiToolsM365';
import {
  googleLookupUserHandler, googleResetPasswordHandler, googleSuspendUserHandler,
  googleRestoreUserHandler, googleSignOutHandler, googleSetForwardingHandler,
  googleDisableForwardingHandler,
  googleSetVacationHandler, googleUpdateUserHandler, googleShareCalendarHandler,
  googleOffboardUserHandler, googleWipeMobileDeviceHandler, googleAccountWipeMobileDeviceHandler,
  googleSecurityDriftHandler, googleEmailReportHandler,
  googleListUserGroupsHandler, googleAddToGroupHandler, googleRemoveFromGroupHandler,
  googleMoveOuHandler, googleRenameUserHandler,
  googleResetTwoSvHandler, googleAddMailDelegateHandler, googleRemoveMailDelegateHandler,
  googleListLicensesHandler, googleAssignLicenseHandler, googleRemoveLicenseHandler,
} from './aiToolsGoogle';
import {
  sealToolSecrets,
  isSecretBearingTool,
  SECRET_UNAVAILABLE_TEXT,
  type SecretToolResult,
} from './actionIntents/secretBearingTools';
import { isToolMaturityHidden, toolMaturityFeature, toolMaturityGateKey } from './aiToolEnvGates';

/**
 * Shown when a secret-bearing tool call is refused BEFORE execution because
 * there is no action intent available to seal the resulting credential into.
 *
 * Deliberately distinct wording from SECRET_UNAVAILABLE_TEXT: that message
 * reports a reset that ALREADY HAPPENED with the credential subsequently
 * lost; this one reports that the action was NOT performed at all. Confusing
 * the two would tell an operator a reset succeeded when it didn't (or vice
 * versa) — never conflate them.
 */
const SECRET_ACTION_REFUSED_TEXT =
  'This action was not performed: no durable approval record was available to store the '
  + 'resulting credential securely. Retry once the approval workflow is available.';

/**
 * What a `PreToolUseCallback` decides for one call. ONE named type: both
 * registry handlers (`makeToolHandler` and `makeSessionAwareHandler`) consume
 * it as-is, so a field added here (e.g. Wisp's `toolAuth`) cannot be dropped
 * by a drifted inline copy.
 */
export type PreToolUseResult =
  /**
   * `toolAuth`: Wisp W04 — the auth THIS call executes under, cut to the
   * session's delegation ceiling for this call's org and permissions
   * (services/wisp/chatCeiling.ts). Per call, never written to the shared
   * session: the SDK runs calls concurrently and two calls need different
   * reach. Set for every allowed call of a Wisp session; absent otherwise,
   * and the handler then reads `getAuth()` as before. A Wisp session's call
   * that arrives WITHOUT it is denied (`wispMissingToolAuthDenial`).
   *
   * `approvalWaitMs` (#10416): how long the call waited on its approval card.
   * Set only for Wisp sessions; the handler adds it to the result through
   * `withApprovalWait` so the model can tell the user the step was waiting.
   */
  | { allowed: true; intentId?: string; context?: ToolExecutionContext; toolAuth?: AuthContext; onSuccess?: (input: Record<string, unknown>) => Promise<void>; approvalWaitMs?: number }
  /**
   * Not run by THIS session. Two different things wear this shape:
   *
   *  - a real denial/failure (`handoff` absent) — published as `isError: true`
   *    with `{ error }`, as it always was; and
   *  - an approval HANDOFF (`handoff` set) — the human approved and the action
   *    is executing under the durable release worker, so this session declines
   *    to run it. Published as `isError: false` with `{ status, message }`.
   *
   * `error` carries the model-facing text in both cases; when `handoff` is set
   * it is a status message, not a failure, and it never reaches an `error`
   * field on the wire. See services/aiToolHandoff.ts (#5107).
   *
   * `detail`: an optional model-actionable elaboration of a denial, published
   * beside `error` as `{ error, detail }` — the same shape the tool's own
   * handler returns (#10144, the launch_specialist pre-approval refusal).
   *
   * `message`: an optional person-facing sentence for the refusal, published
   * as `{ error, detail, message }` — again the handler's own shape (#10193).
   */
  | { allowed: false; error: string; detail?: string; message?: string; handoff?: ToolHandoffStatus; requiresCallerVerification?: CallerRefusalPayload };

/**
 * A Wisp call reached a registry handler with no per-call `toolAuth`: denied,
 * never ungated. The user sees the same copy as aiAgentSdk.ts's
 * WISP_GATE_UNAVAILABLE_MESSAGE (kept separate: ~50 suites replace this module
 * with a factory mock, so aiAgentSdk.ts cannot read its copy from here).
 */
export const WISP_UNGATED_CALL_MESSAGE =
  "Wisp couldn't verify your grant for this action, so it wasn't run. Try again in a moment.";

/**
 * Wisp defence in depth (W04a T2), run by BOTH registry handlers after the
 * gate: a call of a Wisp session must execute under the per-call `toolAuth`
 * the gate cut to the ceiling. One that arrives without it (no gate, or a gate
 * exit that forgot to narrow) is a wiring bug — deny it rather than fall back
 * to the session's shared `getAuth()`. Returns the denial, or null to proceed.
 */
function wispMissingToolAuthDenial(
  toolName: string,
  session: ActiveSession | undefined,
  callToolAuth: AuthContext | undefined,
): { allowed: false; error: string } | null {
  if (!session?.wispGrant || callToolAuth) return null;
  const err = new Error(`Wisp session ${session.breezeSessionId} reached '${toolName}' without a per-call toolAuth; denying`);
  console.error(`[AI-SDK] ${err.message}`);
  captureException(err);
  return { allowed: false, error: WISP_UNGATED_CALL_MESSAGE };
}

/** #10427 (W08): normalise a Wisp dispatch result that carries no evidence, and count it. */
function wispDispatchResult(toolName: string, args: Record<string, unknown>, result: string): string {
  const normalised = normaliseDispatchResult(toolName, args, result);
  if (normalised.unverified) incWispDispatchUnverified(bareToolName(toolName));
  return normalised.output;
}

/** #10416: a wait at least this long is worth mentioning in the reply. */
export const APPROVAL_WAIT_NOTE_MIN_MS = 30_000;

/** #10416: the wait in whole seconds when it is worth mentioning, else null. */
function approvalWaitSeconds(waitMs: number | undefined): number | null {
  return waitMs !== undefined && waitMs >= APPROVAL_WAIT_NOTE_MIN_MS ? Math.round(waitMs / 1000) : null;
}

function isJsonObjectText(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * #10416: put a long approval wait on the tool result the model reads, as
 * `approvalWaitSeconds`, so its reply can say the step was waiting (a user
 * waited 290 s and asked "stuck?"). Only a JSON object result is changed, and
 * only when `waitMs` is at least APPROVAL_WAIT_NOTE_MIN_MS; anything else is
 * returned unchanged, and `approvalWaitBlock` carries the wait instead. The
 * pre-hook sets the wait for Wisp sessions only.
 */
export function withApprovalWait(output: string, waitMs: number | undefined): string {
  const seconds = approvalWaitSeconds(waitMs);
  if (seconds === null || !isJsonObjectText(output)) return output;
  return JSON.stringify({ ...(JSON.parse(output) as Record<string, unknown>), approvalWaitSeconds: seconds });
}

/**
 * #10416: the wait as its own text block, for a result `withApprovalWait`
 * cannot merge into (plain text, an array, a screenshot's image blocks).
 * Null when there is nothing to say, or when `output` is a JSON object that
 * already carries it.
 */
export function approvalWaitBlock(
  waitMs: number | undefined,
  output?: string,
): { type: 'text'; text: string } | null {
  const seconds = approvalWaitSeconds(waitMs);
  if (seconds === null || (output !== undefined && isJsonObjectText(output))) return null;
  return { type: 'text', text: JSON.stringify({ approvalWaitSeconds: seconds }) };
}

/**
 * Callback invoked before tool execution to enforce guardrails, RBAC,
 * rate limits, and approval gates. Blocks execution until resolved.
 *
 * `intentId` (Task 6) is set only when the tool call has a durable action
 * intent row it can seal a secret into. Secret-bearing tools use its absence
 * to fail closed (see makeSessionAwareHandler) rather than mint a credential
 * with nowhere safe to store it.
 *
 * `context` (#3409 PR4c-1) is the same idea one step further: the inline chat
 * RELEASE path verifies an approved intent's pinned effect digest inside this
 * callback (aiAgentSdk.ts's createSessionPreToolUse), but the tool itself runs
 * later, from makeHandler below. This return value is the only channel between
 * the two, so the material the verification already resolved rides it across
 * and the handler executes from it instead of reading the same rows again.
 * Absent for every other caller, and the handler must behave identically then.
 */
export type PreToolUseCallback = (
  toolName: string,
  input: Record<string, unknown>,
  /**
   * The `mcp__<server>__<tool>` name this call was EXPOSED to the model as,
   * when it differs from the `executeTool` handler `toolName` above. Used for
   * one thing only: the session-allowlist check, which compares against the
   * names the caller put in `allowedTools` — i.e. exposed names, not handler
   * names. Everything downstream (tier, RBAC, rate limit, approval, audit)
   * stays on `toolName`, because that is where the capability actually lives.
   *
   * Pass the FULLY-QUALIFIED, non-empty `mcp__<server>__<tool>` string, not a
   * bare name. Omit it whenever the two identities coincide — as of writing
   * that is every tool this file's `breeze` server registers, and every
   * script-builder tool except `execute_script_on_device` -> `run_script`.
   * Only script builder's registrations are pinned against drift (see
   * `scriptBuilderTools.guard.test.ts`); a NEW tool registered here under a
   * name that differs from its handler must wire this argument, or the
   * session allowlist will refuse it the way it refused every Script Builder
   * test run with "Tool 'run_script' is not allowed for this session" (#4883).
   */
  mcpToolName?: string,
  /**
   * The model's tool_use id for this call, as the SDK sent it to our MCP
   * handler (`extra._meta['claudecode/toolUseId']`) — the SAME id the handler
   * binds into this call's postToolUse (`postToolUseForCall`). A hook that
   * keeps per-call state between pre and post keys it by this id, because the
   * SDK runs calls concurrently and they can finish out of order (#8163).
   * Absent only when the SDK sent none.
   */
  toolUseId?: string,
) => Promise<PreToolUseResult>;

/**
 * Callback invoked after each tool execution (success or failure).
 * Used by aiAgentSdk.ts to persist tool_result messages, execution records,
 * audit logs, and SSE events.
 */
export type PostToolUseCallback = (
  toolName: string,
  input: Record<string, unknown>,
  output: string,
  isError: boolean,
  durationMs: number,
  /** Present only for secret-bearing tools that sealed a credential. Carries
   *  the blob destined for action_intents.result, which must never appear in
   *  `output`. */
  sealed?: { intentId: string; sealedResult: Record<string, unknown> },
  /**
   * Set ONLY when the pre-tool-use gate itself reported an approval handoff
   * (#5107) — never inferred from `output`. The same value also appears as
   * `output.status`, but a tool controls its own output: without this trusted
   * channel, any tool could stamp its own audit row and repaint its own
   * failure as an approved, in-flight action.
   */
  handoff?: ToolHandoffStatus,
  /**
   * The model's tool_use id for this call, as the SDK sent it to our MCP
   * handler (`extra._meta['claudecode/toolUseId']`). The result is paired with
   * its tool_use by this id (#7931); absent only when the SDK sent none.
   */
  toolUseId?: string,
) => Promise<void>;

// ============================================
// Tool Tier Map (used by guardrails checks)
// ============================================

export const TOOL_TIERS = {
  // #8742. Base tier 3: `send` is always human-approved; list/get downgrade to 1 in aiGuardrails.
  send_endpoint_message: 3,
  list_time_entries: 1,
  get_running_timer: 1,
  get_timesheet: 1,
  get_ticket_approval_status: 1,
  // #6930. Base tier; the mutating actions are Tier 2 in aiGuardrails.
  manage_ticket_checklist: 1,

  query_devices: 1,
  search_documentation: 1,
  get_device_details: 1,
  get_device_hardware_health: 1,
  get_device_time_status: 1,
  list_device_restore_point_attempts: 1,
  query_device_workloads: 1,
  list_time_sync_issues: 1,
  analyze_metrics: 1,
  get_active_users: 1,
  get_user_experience_metrics: 1,
  manage_alerts: 1, // Base tier; action-level escalation handled in guardrails
  manage_delivery: 1,
  get_dns_security: 1,
  get_huntress_status: 1,
  get_huntress_incidents: 1,
  get_huntress_agents: 1,
  manage_dns_policy: 2,
  get_s1_status: 1,
  get_s1_threats: 1,
  get_edr_status: 1,
  list_edr_detections: 1,
  s1_isolate_device: 3,
  edr_endpoint_action: 3,
  sync_edr_data: 2,
  s1_threat_action: 3,
  sync_huntress_data: 2,
  execute_command: 3,
  run_script: 3,
  // AI script authoring: a proposal is inert until run_script consumes it.
  propose_script: 1,
  get_script_proposal: 1,
  // #3525 — the de-escalation that undoes run_script; same tier, same gate.
  cancel_script_execution: 3,
  // Script library (read-only) — used by the script-builder assistant to
  // reference existing scripts. Absent here, createSessionPreToolUse rejects
  // them as "Unknown tool" before execution (the script-builder could not
  // search/read the library). Keep in sync with TOOL_PERMISSIONS in aiGuardrails.
  list_scripts: 1,
  get_script_details: 1,
  list_script_templates: 1,
  get_script_execution_history: 1,
  get_script_execution: 1,
  // Spec 2026-09-23 W01 (#6755): read-only, previously registered but untiered.
  // Devices, integrations and scripts reads.
  list_remote_sessions: 1,
  query_agent_versions: 1,
  query_webhooks: 1,
  search_script_library: 1,
  manage_services: 3,
  security_scan: 3,
  ioc_hunt: 1,               // Action-level escalation in guardrails (sweep/import_iocs Tier 3, cancel_sweep Tier 2)
  get_security_posture: 1,
  get_cis_compliance: 1,
  get_cis_device_report: 1,
  apply_cis_remediation: 3,
  get_fleet_health: 1,
  get_fleet_device_stats: 1,
  // Fleet hygiene (Task 8) — read-only fleet-wide aggregation.
  get_fleet_findings: 1,
  analyze_fleet_metrics: 1,
  get_invite_funnel: 1,
  delete_tenant: 3,
  file_operations: 1, // Base tier; write/delete/mkdir/rename escalated to 3 in guardrails
  analyze_disk_usage: 1,
  disk_cleanup: 1, // Base tier; execute escalated to 3 in guardrails
  system_cleanup: 1, // Base tier; run escalated to 3 in guardrails
  query_audit_log: 1,
  query_change_log: 1,
  network_discovery: 3,
  // Screen-capture tools are Tier 3 (sensitive: may expose credentials,
  // customer data on display, etc.). See aiToolsRemote.ts.
  take_screenshot: 3,
  analyze_screen: 3,
  computer_control: 3,
  // Fleet orchestration tools
  manage_deployments: 1,     // Action-level escalation in guardrails
  manage_patches: 1,         // Action-level escalation in guardrails
  get_vulnerability_report: 1, // BE-16
  get_device_vulnerabilities: 1, // BE-16
  remediate_vulnerability: 3, // BE-16 (approval-gated)
  manage_groups: 1,          // Action-level escalation in guardrails
  manage_maintenance_windows: 1, // Action-level escalation in guardrails
  manage_automations: 1,     // Action-level escalation in guardrails
  manage_alert_rules: 1,     // Action-level escalation in guardrails
  manage_service_monitors: 1, // Action-level escalation in guardrails
  generate_report: 1,        // Action-level escalation in guardrails
  // Brain device context tools
  get_device_context: 1,
  set_device_context: 2,
  resolve_device_context: 2,
  // Administrator-approved read-only diagnostic access
  request_diagnostic_access: 2,
  list_diagnostic_access_grants: 1,
  revoke_diagnostic_access: 2,
  diagnostic_list_directory: 2,
  diagnostic_read_file: 2,
  // Boot performance & startup tools
  analyze_boot_performance: 1,
  manage_startup_items: 3,
  // Agent log tools
  search_agent_logs: 1,
  set_agent_log_level: 2,
  capture_agent_pprof: 2,
  // Event log tools
  search_logs: 1,
  get_log_trends: 1,
  detect_log_correlations: 2,
  // Execution plane (spec §5.7) — reads nothing the caller cannot already read;
  // it just refuses to throw the result away. Tier 1 like its source tools.
  export_dataset: 1,
  // A-W05 (D13a): reads only the caller's own already-captured artifacts.
  read_artifact: 1,
  // Trust Center W2 (Ruling 15): read-only page status; publish/edit stay human-attested.
  get_trust_page_status: 1,
  // #9763: read-only partner settings inheritance (counts + org drill-down).
  get_partner_settings_inheritance: 1,
  // Tool Catalog W03 (#5218, Decision 6): draft_flow writes a row, so Tier 2
  // (ai:write over MCP, Tier-2 audit row); the reads are Tier 1. Declared to
  // chat only when FLOWS_ENABLED (flowToolDefinitions).
  draft_flow: 2,
  validate_flow: 1,
  get_flow: 1,
  list_flows: 1,
  // Tool Catalog W04 (#5219, Decision 11): run_flow takes the upper bound
  // (Tier 3, supervised) until W05 resolves a per-flow tier.
  run_flow: 3,
  list_flow_runs: 1,
  get_flow_run: 1,
  cancel_flow_run: 2,
  // #8973 W4: read-only business-hours calendars (writes human-only, spec §5.7).
  list_business_calendars: 1,
  // #8883 W5: ticket routing rules. Reads Tier 1; the manage tool is Tier 3 (supervised).
  list_ticket_routing_rules: 1,
  test_ticket_routing_rule: 1,
  manage_ticket_routing_rules: 3,
  // Execution plane W04 — sandbox workspace tools. Tier 1: they execute
  // nothing on the fleet. NOT read-only (see TIER1_NON_READONLY_TOOLS in
  // aiGuardrails.ts) — the allowlist is what gates them. A tool absent from
  // this map is invisible to chat AND to every run profile even when it is
  // registered in `aiTools`.
  workspace_stage: 1,
  workspace_run: 1,
  workspace_collect: 1,
  workspace_cancel: 1,
  // Configuration policy tools
  list_configuration_policies: 1,
  get_configuration_policy: 1,
  manage_configuration_policy: 1, // Action-level escalation in guardrails
  configuration_policy_compliance: 1,
  get_effective_configuration: 1,
  preview_configuration_change: 1,
  apply_configuration_policy: 2,
  remove_configuration_policy_assignment: 2,
  manage_policy_feature_link: 2,
  // Policy prerequisite tools (standalone policies linked via featurePolicyId)
  manage_update_rings: 1,          // Action-level escalation in guardrails
  manage_software_policies: 1,     // Action-level escalation in guardrails
  manage_peripheral_policies: 1,   // Action-level escalation in guardrails
  manage_backup_configs: 1,        // Action-level escalation in guardrails
  // Spec 2026-09-23 W01 (#6755): read-only, previously registered but untiered.
  // Security and compliance reads.
  get_software_compliance: 1,
  query_compliance_policies: 1,
  get_elevation_history: 1,
  get_peripheral_activity: 1,
  get_user_risk_scores: 1,
  get_user_risk_detail: 1,
  // Spec 2026-09-23 W01 (#6755): read-only, previously registered but untiered.
  // Backup, Hyper-V, MSSQL, vault, SLA and C2C reads.
  get_backup_status: 1,
  browse_snapshots: 1,
  get_vm_restore_estimate: 1,
  query_mssql_instances: 1,
  get_mssql_backup_status: 1,
  query_hyperv_vms: 1,
  get_hyperv_vm_details: 1,
  get_vault_status: 1,
  query_backup_sla: 1,
  get_sla_breaches: 1,
  get_sla_compliance_report: 1,
  query_c2c_jobs: 1,
  search_c2c_items: 1,
  // Spec 2026-09-23 W01 (#6755) follow-up: read-only, previously registered
  // but untiered. Held until their route-permission parity fixes landed.
  query_custom_fields: 1,
  get_sensitive_data_overview: 1,
  query_vaults: 1,
  query_backups: 1,
  get_executive_summary: 1,
  query_c2c_connections: 1,
  query_dr_plans: 1,
  get_dr_plan_details: 1,
  get_dr_execution_status: 1,
  get_incident_timeline: 1,
  generate_incident_report: 1,
  query_psa_status: 1,
  get_compliance_status: 1,
  // Playbook tools
  list_playbooks: 1,
  execute_playbook: 3,
  get_playbook_history: 1,
  propose_action_plan: 1,
  // Monitoring tools
  query_monitors: 1,
  manage_monitors: 1,           // Read-only; retired mutations return guidance
  get_service_monitoring_status: 1,
  // W01 (spec §4.4) — read-only reachability for a discovered network asset,
  // with the source and age of the evidence. Wired with a tier (the registry
  // ⊆ TOOL_TIERS ∪ HUMAN_ONLY_TOOLS contract): without one, createSessionPreToolUse rejects
  // it as "Unknown tool" and the chat tells the user the capability does not
  // exist.
  list_network_assets: 1,
  get_network_asset: 1,
  get_network_asset_reachability: 1,
  // M3 Task 6 (M3-D12) — thin bounded topology reads; tier and tool() both
  // wired so they are callable (#2605).
  get_interface_history: 1,
  get_link_health: 1,
  // M3 Task 10 — cautious impact and topology change history (read-only).
  get_topology_impact: 1,
  get_recent_network_changes: 1,
  // M3-D12 (#5999): read-only topology monitoring status for one site.
  get_topology_monitoring_status: 1,
  // M4 Task 1 (#6000): bounded topology graph, link evidence and diagnostic
  // run reads. Like every topology tool they run only under the M4-D1
  // site-pinned gate in executeTool.
  get_topology: 1,
  get_link_evidence: 1,
  get_diagnostic_run: 1,
  // M4 Task 4 (#6000): the one topology action — approval-gated (supervised,
  // fresh second factor, pinned effect digest); runs only as a release.
  diagnose_connectivity: 3,
  // Monitor definition activity/escalation tools (#5290 W03), wired directly.
  // (The frozen KNOWN_MISSING_TOOL_TIERS baseline they avoided widening was
  // emptied and deleted in full-control W04, #6758.)
  get_monitor_activity: 2,
  reset_monitor_escalation: 2,
  // #6669: the only chat path to author a monitor (e.g. software_presence
  // "alert me when <app> is removed"). Tier 3 = approval-gated, matching its
  // registered tier; the handler's site-ceiling gate (canMutateOrgWideGovernance)
  // and the alerts:write RBAC map in aiGuardrails.ts were already in place.
  manage_monitor_definitions: 3,
  // Org lifecycle tools (issue #2366) — new-customer intake (org → site → quote)
  list_remediation_suggestions: 1,
  find_proven_fixes: 1,
  list_incidents: 1,
  // Wisp W03 memory (services/wisp/memoryTools.ts). Declared to chat only
  // when wispEnabled() (wispMemoryToolDefinitions). confirm_memory /
  // retract_memory are HUMAN_ONLY_TOOLS and therefore never tiered here.
  recall: 1,
  remember: 2,
  // Wisp W05a concerns/watches (services/wisp/concernTools.ts). Declared to
  // chat only when wispEnabled() (wispConcernToolDefinitions). The W05b
  // assessment outcome tools (record_concern, update_concern, nudge,
  // propose_action, request_specialist) must never be tiered here:
  // createBreezeMcpServer throws on an extra tool that collides with a key.
  list_concerns: 1,
  raise_concern: 2,
  snooze_concern: 2,
  resolve_concern: 2,
  create_watch: 2,
  // Wisp W08 thread links (services/wisp/linkTools.ts). Declared to chat only
  // when wispEnabled() (wispLinkToolDefinitions). link_entity is Tier 2 like
  // raise_concern: auto-executes with an audit row, no approval card, and is
  // not a plain Tier-1 read (which would bypass agent allowlists).
  link_entity: 2,
  list_links: 1,
  // Wisp check-in timers (services/wisp/checkInTools.ts, #10991 W03). Declared
  // to chat only when wispEnabled() (wispCheckInToolDefinitions). schedule /
  // cancel are Tier 2 like link_entity (audit row; no per_step card via
  // WISP_SELF_STATE_TOOLS); list is a plain Tier-1 read.
  schedule_check_in: 2,
  list_check_ins: 1,
  cancel_check_in: 2,
  // Wisp W07 (services/aiToolsWisp.ts). Declared to chat only when
  // wispEnabled() (wispSpecialistToolDefinitions); asks-first kinds escalate
  // to Tier 3 (TIER3_ACTIONS keyed on `kind`). wisp_specialist_request is
  // HUMAN_ONLY_TOOLS and therefore never tiered here.
  launch_specialist: 2,
  // Spec 2026-09-23 W01 (#6755): read-only, previously registered but untiered.
  // Monitoring, analytics and network reads.
  query_analytics: 1,
  list_monitors: 1,
  get_monitor: 1,
  get_ip_history: 1,
  get_network_changes: 1,
  list_ai_agents: 1,
  list_ai_agent_runs: 1,
  get_ai_agent_run: 1,
  list_sites: 1,
  get_site: 1,
  list_org_contacts: 1,
  list_organizations: 1,
  manage_organizations: 2,      // create_org/update_org/create_site escalate to 3 in guardrails
  // AI agent governance (P2-5, #4192). Base tier 3 — there is no lower-tier
  // action on this tool, and its single action is four_eyes in guardrails.
  manage_ai_agents: 3,
  // Billing / quoting / catalog / contracts (#3156). Same #2605 failure mode as
  // the vulnerability tools: registered in the aiTools execution registry (all
  // Tier 2 there) and reachable by external MCP clients, but never listed here
  // — so BREEZE_MCP_TOOL_NAMES omitted them and the chat answered "I have no
  // invoicing tool". Tier 2 mirrors the registry tier exactly; the nine reads
  // additionally sit in TIER2_READONLY_TOOLS (#3130) so they auto-execute with
  // an audit row instead of prompting per list call, while the two `manage_*`
  // mutators stay prompt-on-every-action (no TIER2_ACTIONS entry) and escalate
  // to Tier 3 for the financially-final actions via TIER3_ACTIONS.
  list_invoices: 2,
  get_invoice: 2,
  manage_invoices: 2,           // issue/void/record_payment/void_payment escalate to 3 in guardrails
  list_quotes: 2,
  get_quote: 2,
  list_contracts: 2,
  get_contract: 2,
  manage_contracts: 2,          // activate/pause/resume/cancel escalate to 3 in guardrails
  list_deliverable_templates: 2,
  list_deliverables: 2,
  manage_deliverables: 2,       // apply_template escalates to 3 in guardrails (W05)
  manage_key_dates: 2,
  list_org_documents: 2,
  manage_org_documents: 2,
  search_catalog: 2,
  get_catalog_item: 2,
  lookup_distributor_product: 2,
  // M365 helpdesk tools (Delegant-backed)
  m365_lookup_user: 1,
  m365_recent_signins: 1,
  m365_list_group_memberships: 1,
  m365_disable_user: 3,
  m365_reset_password: 3,
  // M365 control-plane identity writes (Operator Recipe Library M1) — session-only
  m365_revoke_sessions: 3,
  m365_remove_license: 3,
  m365_assign_license: 3,
  m365_remove_from_group: 3,
  m365_add_to_group: 3,
  m365_retire_intune_device: 3,
  m365_create_user: 3,
  m365_set_auto_reply: 3,
  // M365 typed Graph read-query tools (Task 9) — registered in the shared
  // `aiTools` map (see aiToolsM365.ts's registerM365Tools) and executed via
  // makeHandler/executeTool like list_organizations, not session-aware.
  m365_query_users: 1,
  m365_query_signins: 1,
  m365_query_intune_devices: 1,
  m365_query_groups: 1,
  m365_query_org: 1,
  m365_query_sites: 1,
  // CIPP deep-data read tools (aiToolsCipp.ts's registerCippTools). Same shape
  // as the m365_query_* family: registered in the shared `aiTools` map, tier 1,
  // and NOT in m365ToolTiers, so they are agent-reachable rather than
  // session-only. Tier 1 implies read-only in aiGuardrails, so an agent calls
  // them without an allowlist entry — the allowlist gates mutations only.
  cipp_query_groups: 1,
  cipp_query_licenses: 1,
  cipp_query_devices: 1,
  cipp_query_mfa: 1,
  // Google Workspace helpdesk tools (DWD service-account-backed)
  google_lookup_user: 1,
  google_reset_password: 3,
  google_suspend_user: 3,
  google_restore_user: 3,
  google_signout: 3,
  google_set_forwarding: 3,
  google_disable_forwarding: 3,
  google_set_vacation: 3,
  google_update_user: 3,
  google_share_calendar: 3,
  google_offboard_user: 3,
  google_wipe_mobile_device: 3,
  google_account_wipe_mobile_device: 3,
  google_security_drift: 1,
  google_email_report: 1,
  google_list_user_groups: 1,
  google_add_to_group: 3,
  google_remove_from_group: 3,
  google_move_ou: 3,
  google_rename_user: 3,
  google_reset_2sv: 3,
  google_add_mail_delegate: 3,
  google_remove_mail_delegate: 3,
  google_list_licenses: 1,
  google_assign_license: 3,
  google_remove_license: 3,
  // Spec 2026-09-23 W04 (#6758): security, incident and device-operation writes.
  // Per-action classes live in aiGuardrails (W04 class review: containment,
  // agent maintenance and device writes supervised; remote sessions and PAM
  // elevation requests four-eyes; collect_evidence screenshot input-aware).
  execute_containment: 3,
  // Network-isolation W13 (#10101): four-eyes (aiGuardrails TIER3_FOUR_EYES_TOOLS).
  release_containment: 3,
  create_incident: 2,
  collect_evidence: 2,
  request_elevation: 3,
  revoke_elevation: 2,
  create_remote_session: 3,
  manage_processes: 1,
  manage_scheduled_tasks: 1,
  registry_operations: 2,
  trigger_agent_restart: 3,
  trigger_agent_upgrade: 3,
  manage_software_policy: 3,
  manage_peripheral_policy: 3,
  remediate_sensitive_data: 3,
  remediate_software_violation: 3,
  assign_security_training: 2,
  configure_network_baseline: 3,
  acknowledge_network_device: 2,
  // Spec 2026-09-23 W06 (#6776): PSA configuration + ticket ops. Registry tier 1 for all seven
  // multiplexers (like manage_backup_profiles); the real per-action classes live in aiGuardrails
  // (partner-wide config and customer-visible forms supervised, hard deletes four-eyes, inbox
  // convert/dismiss supervised, org checklist-template create and the ticket-ops writes tier 2).
  manage_ticket_config: 1,
  manage_ticket_checklist_templates: 1,
  manage_ticket_inbox: 1,
  manage_ticket_attachments: 1,
  manage_ticket_forms: 1,
  manage_ticket_response_templates: 1,
  manage_time_suggestions: 1,
  // Spec 2026-09-23 W07 (#6777): alert correlation + signal triage. Reads are tier 1; the correlation
  // writes and the reliability label are tier 2 (a status or ML label on tenant-internal rows);
  // manage_device_anomalies is a tier-1 multiplexer whose `promote` is supervised (aiGuardrails).
  get_alert_correlations: 1,
  manage_alert_correlations: 2,
  manage_device_anomalies: 1,
  reliability_feedback: 2,
  // Spec 2026-09-23 W08 (#6778): network topology. Reads are tier 1; the multiplexers keep tier 1 as
  // their base with per-action tier 2 / supervised classes in aiGuardrails; manage_topology_manual is
  // tier 2 throughout (a manual assertion is a tenant-internal row).
  get_topology_graph: 1,
  run_topology_diagnostic: 1,
  manage_topology_manual: 2,
  manage_topology_monitoring: 1,
  manage_topology_templates: 1,
  apply_topology_template: 1,
  // Spec 2026-09-23 W09 (#6779): SNMP + network monitoring. The multiplexers keep tier 1 as their base with
  // per-action tier 2 writes in aiGuardrails; the probe (dispatches a ping from a site agent) and the UniFi sync
  // (queues a vendor pull) are tier 2 throughout.
  manage_snmp_templates: 1,
  get_snmp_metrics: 1,
  probe_network_asset: 2,
  manage_known_guests: 1,
  get_unifi_status: 1,
  trigger_unifi_sync: 2,
  // Spec 2026-09-23 W10 (#6780): AI-agent reads.
  get_device_ai_activity: 1,
  list_operator_tasks: 1,
  get_operator_task: 1,
  list_ai_agent_schedules: 1,
  list_fleet_designs: 1,
  get_fleet_design: 1,
  // Spec 2026-09-23 W11 (#6781): security policy. Per-action classes live in aiGuardrails (W11 class review);
  // access-review complete, apply-request decision and recovery-key reveal are human-only and absent from the tools.
  get_security_compliance: 1,
  manage_security_recommendations: 1,
  manage_access_reviews: 1,
  manage_audit_baselines: 1,
  manage_compliance_policies: 3,
  manage_security_policies: 1,
  manage_recovery_keys: 1,
  manage_pam_rules: 1,
  // Spec 2026-09-23 W12 (#6782): software + fleet findings + custom fields. Per-action classes live in aiGuardrails
  // (W12 class review); bootstrap_homebrew and manage_device_software are tier 3 as whole tools.
  manage_software_catalog: 1,
  search_packages: 1,
  manage_software_deployments: 1,
  get_device_software: 1,
  manage_device_software: 3,
  manage_software_inventory: 1,
  bootstrap_homebrew: 3,
  manage_fleet_findings: 2,
  manage_custom_fields: 2,
  // Spec 2026-09-23 W13 (#6783): device inventory + ops. Per-action classes live in aiGuardrails (W13 class
  // review); every tool is tier 1 at the registry and its writes are classed per action.
  get_device_events: 1,
  get_device_health: 1,
  get_process_samples: 1,
  get_management_posture: 1,
  manage_device_function: 1,
  manage_device_links: 1,
  manage_manual_assets: 1,
  manage_device_warranty: 1,
  // W13 PR B (#6783): live event-log browse, tenant variables, Quick Support sessions (classed per action).
  browse_device_event_log: 1,
  manage_tenant_variables: 1,
  manage_support_sessions: 1,
  // Spec 2026-09-23 W14 (#6784): billing lifecycle. Every tool is tier 1 at the registry; per-action classes live in
  // aiGuardrails (W14 class review: billing writes supervised, org-owned template drafts tier 2).
  manage_billing_profiles: 1,
  manage_billing_settings: 1,
  manage_contract_templates: 1,
  manage_contract_documents: 1,
  get_device_billing: 1,
  // W14 PR B (#6784): accounting sync. Reads tier 1; link / unlink / sync supervised, push four-eyes (aiGuardrails).
  manage_accounting_sync: 1,
  // W15 PR A (#6785): per-action Pax8 classes are resolved in aiGuardrails.
  get_pax8_status: 1,
  search_pax8_products: 1,
  manage_pax8_subscriptions: 1,
  manage_pax8_orders: 1,
  // W18 PR A (#6789): org admin and identity reads, all tier 1. list_roles' four actions are TIER1_READ_ACTIONS.
  get_org_summary: 1,
  get_account_readiness: 1,
  get_audit_retention: 1,
  list_portal_users: 1,
  list_users: 1,
  get_user: 1,
  list_roles: 1,
  // W18 PR B (#6789): tier 1 at the tool level; per-action classes (supervised update / add / remove / convert,
  // four-eyes set_sensitive_access) live in aiGuardrails.
  manage_org_portal_settings: 1,
  manage_report_recipients: 1,
  // W16 PR A (#6786): the two launch tools, Tier 3 supervised as a whole (aiGuardrails TIER3_SUPERVISED_TOOLS).
  run_patch_plan: 3,
  create_operator_task: 3,
  // W16 PR B (#6786): tier 1 at the tool level; per-action classes (supervised create / update / run / document,
  // four-eyes delete / apply / rollback) live in aiGuardrails.
  manage_ai_agent_schedules: 1,
  manage_fleet_designs: 1,
  // Spec 2026-09-23 W02 (#6756): PSA/billing writes. Per-action classes live
  // in aiGuardrails (input-aware public comment / resolve / requester edit,
  // supervised price and channel writes, AGENT_HUMAN_ONLY_ACTIONS for tags).
  manage_tickets: 1,
  manage_quotes: 2,
  manage_billing_catalog: 2,
  manage_tags: 2,
  manage_notification_channels: 1,
  test_webhook: 3,
  // Spec 2026-09-23 W03 (#6757): backup, DR and virtualization writes.
  // Per-action classes live in aiGuardrails (W03 class review: restores and
  // DR execution four-eyes, triggers and Hyper-V power supervised, partner-
  // wide backup profiles input-aware).
  trigger_backup: 3,
  trigger_hyperv_backup: 3,
  trigger_mssql_backup: 3,
  trigger_vault_sync: 3,
  trigger_c2c_sync: 3,
  verify_mssql_backup: 3,
  restore_snapshot: 3,
  restore_as_vm: 3,
  restore_hyperv_vm: 3,
  restore_mssql_database: 3,
  restore_c2c_items: 3,
  instant_boot_vm: 3,
  manage_hyperv_vm: 3,
  manage_hyperv_checkpoints: 2,
  manage_dr_plan: 2,
  execute_dr_plan: 3,
  manage_backup_profiles: 1,
  // Full-control W17 (#6788). The multiplexers' real per-action classes live in aiGuardrails.
  manage_backup_verification: 1,
  list_bmr_recoveries: 1,
  get_backup_health: 1,
  manage_c2c_configs: 1,
  get_vss_status: 2,
  configure_backup_sla: 2,
  configure_vault: 2,
} as const satisfies Readonly<Record<string, AiToolTier>> as Readonly<Record<string, AiToolTier>>;

/**
 * Names the chat/Helper Agent SDK server ACTUALLY declares right now: the
 * names `buildBreezeSdkTools` returns under the current process env (so
 * env-gated tools — M365, Google Workspace, AI script authoring — drop out
 * when their flag is off), intersected with the registry (so a chat-only
 * SDK-bridge tool with no `aiTools`/tier-map entry, e.g.
 * `propose_action_plan`, stays out). Read from the per-process tool template
 * (#11004), which is keyed on the env exposure gates — so it still tracks env
 * at session time, not at module-load time, without re-declaring ~340 tools
 * per system prompt. No handler is built or run. Returns a fresh array. Lives
 * here to avoid a reverse import cycle from aiTools.ts and a CommonJS require
 * in the ESM source runtime.
 */
export function listChatSurfaceToolNames(): string[] {
  const registered = new Set(getAllRegisteredToolNames());
  const declared = breezeToolTemplate().declarations;
  const names = new Set(declared.map((t) => t.name).filter((name) => registered.has(name)));
  return [...names].sort();
}

/** #11393: a registry tool's domain, for a `custom` tool profile's domain allow-list. */
export function chatToolDomain(name: string): AiToolDomain | undefined {
  return getToolDomain(name);
}

// All tool names, prefixed for SDK MCP format
export const BREEZE_MCP_TOOL_NAMES = Object.keys(TOOL_TIERS).map(
  name => `mcp__breeze__${name}`
);

// ============================================
// Helper: Create tool handler that delegates to executeTool
// ============================================

// Exported so callers that schedule I/O INSIDE a postToolUse hook (e.g. the
// headless agent run loop's act-mode verification read, actVerify.ts) can
// size their own budget with headroom under this cap instead of picking an
// unrelated number — see the wave-4b review fix.
export const POST_TOOL_USE_TIMEOUT_MS = 10_000; // 10s for postToolUse DB writes

/**
 * Fire postToolUse with a timeout — if DB writes hang, don't block the conversation.
 * The postToolUse callback already emits SSE events synchronously before DB writes,
 * so even on timeout the UI receives the tool_result event.
 */
/**
 * Turns a `allowed: false` pre-tool-use decision into the SDK result shape,
 * and says whether it is a failure.
 *
 * The ONE place that decides `isError` for a blocked call. Three call sites
 * (registry handler, session-aware handler, extra-tool wrapper) previously
 * hard-coded `true` at each, which is how the approval handoff (#5107) reached
 * the phone as `MANAGE_SERVICES · FAILED` right after the user approved it: an
 * approved action executing under the durable worker is not an error. The
 * handoff payload carries `status` (machine-readable, what the clients switch
 * on) and never an `error` field, so nothing downstream can mistake it for a
 * failure by shape either.
 *
 * `isError` is derived from the handoff STATUS, not from "a handoff marker is
 * present" (#6022). The read-back added there rides this same channel, and
 * `approved_failed` — an action the worker ran and that did NOT take effect —
 * is a genuine failure. Treating the marker itself as "not an error" would
 * paint a guardrail refusal as "Approved · running", which is the bug.
 */
function preToolUseDenialResult(
  toolName: string,
  check: { error: string; detail?: string; message?: string; handoff?: ToolHandoffStatus; requiresCallerVerification?: CallerRefusalPayload },
  maxChars?: number,
): { text: string; isError: boolean } {
  const payload = check.handoff
    ? buildToolHandoffResult(check.handoff, check.error)
    : {
        error: check.error,
        ...(check.detail ? { detail: check.detail } : {}),
        ...(check.message ? { message: check.message } : {}),
        ...(check.requiresCallerVerification
          ? { requiresCallerVerification: check.requiresCallerVerification }
          : {}),
      };
  return {
    text: compactToolResultForChat(toolName, JSON.stringify(payload), maxChars),
    isError: check.handoff ? handoffIsError(check.handoff) : true,
  };
}

/**
 * The chat result budget for the live session (#11394): a constrained tool
 * profile gets smaller results. `undefined` (no session, no `toolExposure`, a
 * throwing accessor) lets `compactToolResultForChat` apply its own default
 * (MAX_TOOL_RESULT_CHARS, 8,000), so `full` sessions are byte-identical.
 */
export function sessionResultCharBudget(getActiveSession?: () => ActiveSession | undefined): number | undefined {
  try {
    return getActiveSession?.()?.toolExposure?.resultCharBudget;
  } catch {
    return undefined;
  }
}

async function safePostToolUse(
  onPostToolUse: PostToolUseCallback | undefined,
  toolName: string,
  args: Record<string, unknown>,
  output: string,
  isError: boolean,
  durationMs: number,
  sealed?: { intentId: string; sealedResult: Record<string, unknown> },
  handoff?: ToolHandoffStatus,
): Promise<void> {
  if (!onPostToolUse) return;
  try {
    await withToolTimeout(
      onPostToolUse(toolName, args, output, isError, durationMs, sealed, handoff),
      POST_TOOL_USE_TIMEOUT_MS,
      `postToolUse:${toolName}`,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[AI-SDK] PostToolUse failed for ${toolName} (${durationMs}ms): ${reason}`);
  }
}

// The MCP CallToolResult shape that the SDK's `tool()` handler must return.
// Derived from `tool` itself so we don't take a direct dependency on
// @modelcontextprotocol/sdk's type entrypoint. As of claude-agent-sdk 0.3 the
// handler signature is strictly `(args, extra) => Promise<CallToolResult>`,
// so the per-handler return type below is now checked against this.
type SdkToolResult = Awaited<ReturnType<Parameters<typeof tool>[3]>>;

/** Canonical descriptions for tools whose execution requires an active session. */
export const SESSION_TOOL_DESCRIPTIONS = {
  m365_lookup_user: 'Look up a Microsoft 365 user (profile, account status, assigned licenses) on the customer tenant selected for this session.',
  m365_recent_signins: "Read recent sign-in activity for a Microsoft 365 user on the customer tenant selected for this session. Useful for can't-log-in and lockout triage.",
  m365_list_group_memberships: 'List the groups in the customer tenant selected for this session.',
  m365_disable_user: 'Disable (block sign-in for) a Microsoft 365 user on the customer tenant selected for this session. Requires approval.',
  m365_reset_password: 'Reset the password for a Microsoft 365 user on the customer tenant selected for this session. Returns a temporary password the user must change at next sign-in. Requires approval.',
  m365_revoke_sessions: 'Revoke all sign-in sessions and refresh tokens for a Microsoft 365 user. Requires approval.',
  m365_remove_license: 'Remove one or more Microsoft 365 licenses (SKU ids) from a user. Requires approval.',
  m365_assign_license: 'Assign one or more Microsoft 365 licenses (SKU ids) to a user. Refuses when no seat is available. Requires approval.',
  m365_remove_from_group: 'Remove a Microsoft 365 user from a group. Does not work on dynamic-membership or role-assignable groups, which Microsoft manages. Requires approval.',
  m365_add_to_group: 'Add a Microsoft 365 user to a group. Does not work on dynamic-membership or role-assignable groups, which Microsoft manages. Requires approval.',
  m365_retire_intune_device: 'Retires the device (removes company data and unenrols it). This is not a full wipe and Breeze cannot perform one. Requires approval.',
  m365_create_user: 'Create a Microsoft 365 user. Returns a temporary password the user must change at first sign-in. Requires approval.',
  m365_set_auto_reply: 'Set, schedule or disable the automatic reply (out of office) on a Microsoft 365 mailbox. Requires approval.',
  google_lookup_user: "Look up a Google Workspace user (profile, suspended/admin status, 2-step enrollment, last login, OU, aliases) for this organization's connected Workspace domain.",
  google_reset_password: 'Reset a Google Workspace user\'s password (forces change at next sign-in). Returns a temporary password. Requires approval.',
  google_suspend_user: 'Suspend (block sign-in for) a Google Workspace user. Requires approval.',
  google_restore_user: 'Restore (un-suspend) a Google Workspace user. Requires approval.',
  google_signout: 'Sign a Google Workspace user out of all sessions (the supported substitute for "turn off login challenge", which has no API). Useful for lockout/offboarding. Requires approval.',
  google_list_user_groups: "List the Google Workspace groups a user belongs to (email, name, id) in this organization's connected domain.",
  google_add_to_group: 'Add a Google Workspace user to a group. role is one of MEMBER, MANAGER, OWNER (default MEMBER). Requires approval.',
  google_remove_from_group: 'Remove a Google Workspace user from a group. Requires approval.',
  google_move_ou: 'Move a Google Workspace user into a different organizational unit (orgUnitPath, e.g. "/Sales" or "/"). Requires approval.',
  google_rename_user: 'Rename a Google Workspace user by changing their primary email (the old address is retained as an alias). Requires approval.',
  google_list_licenses: 'List Google Workspace license assignments for a product (e.g. productId "Google-Apps") in this organization. Returns who holds which SKU.',
  google_assign_license: 'Assign a Google Workspace license (productId + skuId) to a user. Requires approval.',
  google_remove_license: 'Remove a Google Workspace license (productId + skuId) from a user. Requires approval.',
  google_reset_2sv: 'Turn off 2-step verification for a Google Workspace user so they can re-enroll (use when a user lost their second factor / is locked out). Requires approval.',
  google_add_mail_delegate: "Grant another user delegated access to a Google Workspace mailbox (read/send/manage). Requires approval.",
  google_remove_mail_delegate: 'Remove a delegate from a Google Workspace mailbox. Requires approval.',
  google_set_forwarding: 'Enable Gmail forwarding from one user to another, optionally keeping a copy in the original mailbox. Requires approval.',
  google_disable_forwarding: "Turn OFF Gmail auto-forwarding for a user's mailbox. Optionally also remove the forwarding address (pass removeAddress=true and the forwardTo address). Requires approval.",
  google_set_vacation: 'Set or clear a Google Workspace user\'s out-of-office / vacation responder. Requires approval.',
  google_update_user: 'Update a Google Workspace user\'s profile (given/family name, recovery email/phone) and/or add or remove an email alias. Requires approval.',
  google_share_calendar: "Share a Google Workspace user's calendar with another user. Inserts an ACL rule on the owner's calendar (default: their primary calendar). role is one of freeBusyReader, reader, writer, owner (default reader). Requires approval.",
  google_offboard_user: 'Offboard a Google Workspace user: optional out-of-office, forwarding (no copy kept), revoke OAuth tokens, remove all groups, selective mobile account wipe (corporate data only, never full device wipe), sign-out, suspend. Steps are independent and reported; best-effort. Requires approval.',
  google_wipe_mobile_device: 'STOLEN/LOST DEVICE ONLY: issue a FULL factory reset (admin_remote_wipe) to every mobile device enrolled to a user. This erases the ENTIRE device, not just corporate data. This is NOT for offboarding — offboard uses a selective account wipe. Requires approval.',
  google_account_wipe_mobile_device: 'Offboarding: remove the work account and its data (mail, Drive) from every mobile device enrolled to a user. The device itself is NOT erased. Requires approval.',
  google_security_drift: 'Read-only Google Workspace security posture for the connected domain: counts and lists of users with no 2-step verification, super-admins, suspended accounts, never-logged-in accounts, and accounts stale beyond staleDays (default 90). No changes are made.',
  google_email_report: "Run the Google Workspace security-drift report and email it to the connection's own admin address (recipient is fixed to the admin, not arbitrary). Use when asked to email a Workspace report. staleDays optional (default 90).",
  propose_action_plan: 'Propose a multi-step action plan for user approval. Use this when the approval mode requires it and you need to execute multiple operations. The user will review all steps before any are executed.',
} as const satisfies Readonly<Record<string, string>>;

/** Read the registry description; unknown names fail at server construction. */
function registryDescription(toolName: string): string {
  const description = aiTools.get(toolName)?.definition.description;
  if (!description) {
    throw new Error(`No aiTools registry description for tool "${toolName}"`);
  }
  return description;
}

/** The topology investigation's one approval-gated action (aiInvestigation.ts). */
const TOPOLOGY_PROPOSAL_TOOL = 'diagnose_connectivity';

/**
 * The SDK Zod shape IS the validated shape: derived from `toolInputSchemas`
 * so the model is never told a key `validateToolInput` refuses (W01-D7,
 * spec 2026-09-23). Declarations themselves stay literal `tool(` calls with
 * a quoted name rather than a `.map()` loop: `aiAgentSdkTools.mcpCoverage.test.ts`
 * greps the source text for each quoted name, and a loop would silently empty
 * that static scan.
 */
function inputShape(toolName: string): z.ZodRawShape {
  // W03-D4 (#6757): a tool whose validator is a pipe/union (restore_as_vm)
  // exposes a flat envelope built from its arms in the schema module.
  const envelope = TOOL_SDK_INPUT_SHAPES[toolName];
  if (envelope) return envelope;
  const shape = (toolInputSchemas as Record<string, { shape?: z.ZodRawShape }>)[toolName]?.shape;
  if (!shape) {
    throw new Error(`toolInputSchemas.${toolName} is not a plain z.object — hand-mirror its shape instead`);
  }
  return shape;
}


/**
 * Text blocks that ride alongside a vision tool's image. Built from the RAW
 * handler result (the image branch skips compactToolResultForChat), so the
 * device-reported strings in them — the agent's screenshot error, device
 * fields, the action echo — are fenced here (#8852 W04).
 */
export function visionMetadataTextBlocks(
  toolName: string,
  parsed: Record<string, unknown>,
): Array<{ type: 'text'; text: string }> {
  const blocks: Array<{ type: 'text'; text: string }> = [];
  // For analyze_screen, include device context as text
  if (toolName === 'analyze_screen' && parsed.device) {
    blocks.push({
      type: 'text',
      text: JSON.stringify(sanitizeUntrustedToolValue({
        analysisContext: parsed.analysisContext,
        device: parsed.device,
        capturedAt: parsed.capturedAt,
        resolution: `${parsed.width}x${parsed.height}`,
      })),
    });
  }
  // For computer_control, include action metadata as text
  if (toolName === 'computer_control') {
    const meta: Record<string, unknown> = {
      actionExecuted: parsed.actionExecuted,
      capturedAt: parsed.capturedAt,
      resolution: `${parsed.width}x${parsed.height}`,
    };
    if (parsed.screenshotError) meta.screenshotError = parsed.screenshotError;
    blocks.push({ type: 'text', text: JSON.stringify(sanitizeUntrustedToolValue(meta)) });
  }
  return blocks;
}

/** Best-effort side effect: never changes output, error flags, or compaction budgets. */
function notifyToolSuccess(
  onSuccess: ((input: Record<string, unknown>) => Promise<void>) | undefined,
  toolName: string,
  input: Record<string, unknown>,
  rawResult: string,
  isToolError: boolean,
): void {
  if (!onSuccess || isToolError) return;
  // Inspect the un-compacted payload: compaction must not erase a refusal.
  // Some tools wrap their JSON in the standard untrusted-data fence.
  // Focal tools must emit a JSON {error}/{refused} envelope on failure:
  // plain-text refusals count as success and would trigger auto-linking.
  let payload = rawResult;
  if (payload.startsWith('<untrusted_data ')) {
    const first = payload.indexOf('{');
    const last = payload.lastIndexOf('}');
    if (first >= 0 && last >= first) payload = payload.slice(first, last + 1);
  }
  try {
    const parsed: unknown = JSON.parse(payload);
    if (parsed && typeof parsed === 'object') {
      if ('refused' in parsed) return;
      if ('error' in parsed && !('success' in parsed) && !('data' in parsed) && !('configured' in parsed)) return;
    }
  } catch { /* Plain text successes have no JSON envelope. */ }
  const logAndCapture = (err: unknown) => {
    console.error(`[AI-SDK] onSuccess failed for ${toolName}:`, err);
    captureException(err, undefined, { op: 'wisp.auto_link', toolName });
  };
  try {
    void onSuccess(input).catch(logAndCapture);
  } catch (err) {
    logAndCapture(err);
  }
}

/**
 * #10973: what the tool runs on. A call a gate classified as an unattended read
 * runs on the classified copy, never the model's arguments; a pin for any other
 * tool is a wiring bug and refuses the call.
 */
function dispatchArgs(
  toolName: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
): Record<string, unknown> {
  const read = context?.pinnedWispUnattendedRead;
  if (!read) return args;
  if (read.tool !== toolName) throw new Error(`Unattended-read pin for ${read.tool} reached ${toolName}`);
  return { ...read.pinned };
}

function makeToolHandler(
  toolName: string,
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
) {
  const toolTimeout = getToolTimeout(toolName);

  return async (args: Record<string, unknown>, extra?: unknown) => {
    const postToolUse = postToolUseForCall(onPostToolUse, extra);
    // CRITICAL: Escape any inherited AsyncLocalStorage DB context from the SDK's
    // MCP callback chain. Without this, dbContextStorage.getStore() may return a
    // stale/committed transaction from a prior withDbAccessContext call,
    // causing subsequent withDbAccessContext calls to skip creating a new transaction
    // and execute on the dead connection — which hangs until the PostgreSQL idle timeout.
    //
    // This wraps the ENTIRE handler (preToolUse, executeTool, postToolUse) so all
    // DB operations start with a clean context. Previously only executeTool was
    // wrapped, leaving preToolUse (approval DB writes) and postToolUse (tool_result
    // persistence) vulnerable to stale context hangs.
    return runOutsideDbContext(async (): Promise<SdkToolResult> => {
    const startTime = Date.now();

    // Material the preToolUse gate already verified against an approved
    // intent's pinned effect digest (#3409 PR4c-1). Declared out here because
    // the check happens in this block and the tool runs further down; stays
    // `undefined` for every caller that verified nothing, which is what keeps
    // the executeTool call three arguments wide.
    let verifiedContext: ToolExecutionContext | undefined;
    // Wisp W04: the per-call auth the gate cut to the delegation ceiling.
    let callToolAuth: AuthContext | undefined;
    let onSuccess: ((input: Record<string, unknown>) => Promise<void>) | undefined;
    // #10416: how long the call waited on its approval (Wisp sessions only).
    let approvalWaitMs: number | undefined;

    // Pre-execution check (guardrails, RBAC, rate limits, approval)
    if (onPreToolUse) {
      let check: PreToolUseResult;
      try {
        check = await onPreToolUse(toolName, args, undefined, sdkToolUseIdFromExtra(extra));
      } catch (err) {
        // The guardrail path also touches the DB (approval records, rate limits),
        // so `reason` can be a raw driver message — sanitize before embedding it
        // in a string that is streamed to the chat (#2603).
        const reason = sanitizeThrownToolError(`${toolName}:preToolUse`, err);
        check = { allowed: false, error: `Guardrails check failed: ${reason}` };
      }
      // P2-5 (#4192): `intentId` is set by createSessionPreToolUse ONLY after
      // it won the approved -> executing CAS on a durable intent, i.e. this
      // invocation IS that intent's inline release — the same fact the durable
      // worker carries as `intent.id`. Carried on the context (not on args,
      // not on auth — see toolExecutionContext.ts) so a handler that may only
      // run as an approved release can name the approval it is executing.
      // Left entirely absent for an ordinary chat call, which keeps the
      // three-argument executeTool call below unchanged for every tool that
      // neither verified anything nor went through an intent.
      if (check.allowed) {
        verifiedContext = check.intentId
          ? { ...check.context, actionIntentId: check.intentId }
          : check.context;
        callToolAuth = check.toolAuth;
        onSuccess = check.onSuccess;
        approvalWaitMs = check.approvalWaitMs;
      }
      if (!check.allowed) {
        const denial = preToolUseDenialResult(toolName, check, sessionResultCharBudget(getActiveSession));
        await safePostToolUse(postToolUse, toolName, args, denial.text, denial.isError, 0, undefined, check.handoff);
        return {
          content: [{ type: 'text' as const, text: denial.text }],
          isError: denial.isError,
        };
      }
    }
    const missingWispAuth = wispMissingToolAuthDenial(toolName, getActiveSession?.(), callToolAuth);
    if (missingWispAuth) {
      const denial = preToolUseDenialResult(toolName, missingWispAuth, sessionResultCharBudget(getActiveSession));
      await safePostToolUse(postToolUse, toolName, args, denial.text, denial.isError, 0);
      return { content: [{ type: 'text' as const, text: denial.text }], isError: denial.isError };
    }
    try {
      const auth = callToolAuth ?? getAuth();
      const callArgs = dispatchArgs(toolName, args, verifiedContext);
      // Use the user's actual auth scope instead of system context so that
      // RLS policies and DB-level tenant isolation are enforced.
      //
      // Built via the canonical `dbAccessContextFromAuth` (#2822). The literal
      // this replaced omitted `accessiblePartnerIds`, `currentPartnerId` and
      // `userId`; `serializeAccessibleIds` maps an absent list to '' →
      // `ARRAY[]::uuid[]` for any non-system scope, so `breeze_has_partner_access`
      // was FALSE and `breeze_current_partner_id()` NULL for EVERY AI tool call —
      // including a partner-scope MSP admin's, who is entitled to the rows. And
      // because `makeHandler` deliberately calls `runOutsideDbContext` first,
      // there was no ambient context to fall back on: this literal was the only
      // context Postgres saw. Result was a silent partner-axis blackout (scripts,
      // alert templates, catalog, update rings, integrations all reported empty
      // with a 200) across the whole chat surface. Same builder the request path
      // and `jobs/intentReleaseWorker.ts` use, so the re-entered context is
      // identical to the one authMiddleware opened — not wider.
      const dbContext: DbAccessContext = dbAccessContextFromAuth(auth);
      // W01: attribute an oversized result to this session's org and session.
      // `session.orgId` is the canonical org — `auth.orgId` is null for a
      // partner-scope login — and `session.breezeSessionId` IS the
      // ai_sessions.id the artifact row's session_id FK points at.
      const captureSession = getActiveSession?.();
      // W04 T6b reach: a Wisp session's thread lets `read_artifact` open the
      // thread's attachments. The key is added ONLY when set, so an ordinary
      // session's capture scope is byte-identical (verifiedContext.test pins it).
      const capture: CaptureScope | undefined = captureSession
        ? {
          orgId: captureSession.orgId,
          sessionId: captureSession.breezeSessionId,
          ...(captureSession.wispGrant
            ? {
              wispThreadId: captureSession.wispGrant.threadId,
              // #11845: the grant pin from the ai_sessions row (trusted
              // session context, never tool input) for read_artifact's
              // analysis-output arm.
              wispGrant: { grantId: captureSession.wispGrant.grantId, revisionId: captureSession.wispGrant.revisionId },
            }
            : {}),
        }
        : undefined;
      // An absent member means no KEY at all, and an empty bag means no FOURTH
      // ARGUMENT at all — both are behaviour changes for an ordinary chat tool
      // call, and `aiAgentSdkTools.verifiedContext.test.ts` pins the arity.
      // Topology M4-D1 (#6000): a topology tool names the ACTIVE session as
      // its binding — a pointer to the server-owned ai_sessions row, whose
      // pinned site the gate re-reads on every call. Name-gated so every other
      // tool's options bag is unchanged.
      const topologyBinding: TopologyToolBinding | undefined = captureSession && isTopologyAiToolName(toolName)
        ? { kind: 'ai_session', sessionId: captureSession.breezeSessionId }
        : undefined;
      const execOptions: ExecuteToolOptions = {
        ...(verifiedContext ? { context: verifiedContext } : {}),
        ...(capture ? { capture } : {}),
        ...(topologyBinding ? { topologyBinding } : {}),
      };
      const runTool = () =>
        Object.keys(execOptions).length > 0
          ? executeTool(toolName, callArgs, auth, execOptions)
          : executeTool(toolName, callArgs, auth);
      // A self-managed tool (#7128) gets NO per-call transaction: it hands work
      // to another process and waits on it, which under this wrapper meant an
      // uncommitted row the other process could not see and a pooled
      // connection idle-in-transaction for the whole wait. `executeTool` and
      // the handler open their own short contexts built from the same `auth`.
      // This whole handler already runs under `runOutsideDbContext`, so there
      // is no ambient context for the tool to join by accident.
      const runInToolContext = () =>
        toolManagesDbContext(aiTools.get(toolName), args)
          ? runTool()
          : withDbAccessContext(dbContext, runTool);
      // Review R1 (#6671 shape): a topology tool's gate needs the org's
      // topology flags and AI readiness — partner-axis reads the tool's
      // org-scoped transaction cannot see. Resolve them HERE, outside any held
      // context, for the SESSION's org, and carry them in, so nothing inside
      // the tool transaction reaches for a second pooled connection. The gate
      // still re-checks the session pin and the caller's live permissions.
      const topologyOrgId = captureSession && (isTopologyAiToolName(toolName) || toolName === TOPOLOGY_PROPOSAL_TOOL)
        ? captureSession.orgId
        : null;
      const result = await withToolTimeout(
        topologyOrgId
          ? loadTopologyAiPreconditions(topologyOrgId).then((pre) => withTopologyAiPreconditions(pre, runInToolContext))
          : runInToolContext(),
        toolTimeout,
        toolName,
      );
      // #10427 (W08): a Wisp dispatch that answers "success" with no job,
      // command or intent id reaches the model as unverified, so it cannot be
      // reported as done. Every other session's result is untouched.
      const modelResult = captureSession?.wispGrant && wispEnabled()
        ? wispDispatchResult(toolName, args, result)
        : result;
      const compactResult = withApprovalWait(compactToolResultForChat(toolName, modelResult, sessionResultCharBudget(getActiveSession)), approvalWaitMs);

      // For screenshot/vision tools, return image content blocks for Claude Vision.
      // The SDK tool() handler expects MCP CallToolResult format — ImageContent uses
      // flat { type: 'image', data, mimeType }, NOT Anthropic's nested source format.
      if (toolName === 'take_screenshot' || toolName === 'analyze_screen' || toolName === 'computer_control') {
        try {
          const parsed = JSON.parse(result);
          if ((parsed.error || parsed.screenshotError) && !parsed.imageBase64) {
            // Error response with no image — fall through to normal text response
          } else if (parsed.imageBase64) {
            const imageBase64 = parsed.imageBase64;
            const durationMs = Date.now() - startTime;
            await safePostToolUse(postToolUse, toolName, args, JSON.stringify({ actionExecuted: parsed.actionExecuted, width: parsed.width, height: parsed.height, format: parsed.format, sizeBytes: parsed.sizeBytes, capturedAt: parsed.capturedAt }), false, durationMs);
            // MCP ImageContent format: { type: 'image', data: base64, mimeType: string }
            const contentBlocks: SdkToolResult['content'] = [
              {
                type: 'image',
                data: imageBase64,
                mimeType: `image/${parsed.format || 'jpeg'}`,
              },
            ];
            contentBlocks.push(...visionMetadataTextBlocks(toolName, parsed));
            const waitBlock = approvalWaitBlock(approvalWaitMs);
            if (waitBlock) contentBlocks.push(waitBlock);
            notifyToolSuccess(onSuccess, toolName, args, result, false);
            return { content: contentBlocks };
          }
        } catch (err) {
          console.error(`[AI-SDK] Failed to parse vision content blocks for ${toolName}:`, err);
          const text = JSON.stringify({ error: 'Screenshot captured but response format was invalid. Please try again.' });
          // Every call the pre-hook allowed is recorded, this one included: an
          // unrecorded call stays "in flight" to its caller (#12951).
          await safePostToolUse(postToolUse, toolName, args, text, true, Date.now() - startTime);
          return {
            content: [{ type: 'text' as const, text }],
            isError: true,
          };
        }
      }

      // Detect error responses returned as JSON strings by tool handlers
      let isToolError = false;
      try {
        const parsed = JSON.parse(compactResult);
        if (parsed && typeof parsed === 'object' && 'error' in parsed && !('success' in parsed) && !('data' in parsed) && !('configured' in parsed)) {
          isToolError = true;
        }
      } catch { /* not JSON, treat as success */ }

      const durationMs = Date.now() - startTime;
      await safePostToolUse(postToolUse, toolName, args, compactResult, isToolError, durationMs);
      notifyToolSuccess(onSuccess, toolName, args, result, isToolError);
      const waitBlock = approvalWaitBlock(approvalWaitMs, compactResult);
      return {
        content: [{ type: 'text' as const, text: compactResult }, ...(waitBlock ? [waitBlock] : [])],
        ...(isToolError ? { isError: true } : {}),
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      // A thrown error here is an internal fault — its message is very often a
      // raw Drizzle/postgres.js string carrying the full query and column list.
      // sanitizeThrownToolError logs it server-side and returns a safe generic
      // string for the stream (#2603).
      // A typed caller-verification refusal is a gate outcome, not a fault: it
      // carries only the gate's typed payload (never a message/stack), so it is
      // emitted intact — and bypasses compaction, which would otherwise be free
      // to truncate the payload the UI renders "verify the caller" from.
      const refusal = callerRefusal(err);
      const message = refusal ? refusal.error : sanitizeThrownToolError(toolName, err, { durationMs });
      const safeError = refusal
        ? JSON.stringify(refusal)
        : compactToolResultForChat(toolName, JSON.stringify({ error: message }), sessionResultCharBudget(getActiveSession));
      await safePostToolUse(postToolUse, toolName, args, safeError, true, durationMs);
      return {
        content: [{ type: 'text' as const, text: safeError }],
        isError: true,
      };
    }
    }); // end runOutsideDbContext
  };
}

/**
 * Session-aware variant of makeHandler for tools whose handler signature is
 * `(args, auth, sessionId)` and which require an active streaming session
 * (e.g. Microsoft 365 helpdesk tools bound to a customer tenant).
 *
 * CRITICAL: this mirrors makeHandler EXACTLY — the full onPreToolUse enforcement
 * chain (TOOL_TIERS gate, guardrails, RBAC checkToolPermission, rate limits, and
 * tier-3 approval-card creation + waitForApproval blocking poll) runs before the
 * handler, and onPostToolUse runs after for ai_tool_executions persistence +
 * delegant_tool_call_id correlation. The ONLY difference from makeHandler is the
 * execute line: instead of executeTool(toolName, args, auth) it resolves the
 * active session and calls sessionHandler(args, auth, session.breezeSessionId).
 *
 * The no_active_session guard runs before any enforcement (nothing to enforce
 * if there is no session/tenant to act on).
 */
function makeSessionAwareHandler(
  toolName: string,
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  sessionHandler: (
    args: Record<string, unknown>,
    auth: AuthContext,
    sessionId: string,
    context?: ToolExecutionContext,
  ) => Promise<string | SecretToolResult>,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
) {
  const toolTimeout = getToolTimeout(toolName);

  return async (args: Record<string, unknown>, extra?: unknown) => {
    const postToolUse = postToolUseForCall(onPostToolUse, extra);
    // See makeHandler: escape any inherited AsyncLocalStorage DB context so all
    // DB ops (preToolUse approval writes, the tool call, postToolUse persistence)
    // start with a clean transaction context.
    return runOutsideDbContext(async (): Promise<SdkToolResult> => {
    const startTime = Date.now();

    // Feature maturity registry: session-aware tools never pass through executeTool, so a hidden
    // feature's tool is refused here, before the approval gate and the provider call, exactly
    // like an unknown tool.
    if (isToolMaturityHidden(toolName)) {
      console.warn(`[featureMaturity] refused ${toolName}: ${toolMaturityFeature(toolName)} is hidden (not in BREEZE_PREVIEW_FEATURES)`);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ error: `Unknown tool: ${toolName}` }) }],
        isError: true,
      };
    }

    // Resolve the active session up front. The no_active_session guard precedes
    // enforcement — there is no tenant/session to gate against if it's absent.
    const session = getActiveSession?.();
    if (!session) {
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ error: 'no_active_session', message: 'No active session.' }) }],
        isError: true,
      };
    }

    // Pre-execution check (guardrails, RBAC, rate limits, approval). IDENTICAL to makeHandler.
    let intentId: string | undefined;
    // Wisp W04: the per-call auth the gate cut to the delegation ceiling.
    let callToolAuth: AuthContext | undefined;
    let onSuccess: ((input: Record<string, unknown>) => Promise<void>) | undefined;
    // #10416: how long the call waited on its approval (Wisp sessions only).
    let approvalWaitMs: number | undefined;
    if (onPreToolUse) {
      let check: PreToolUseResult;
      try {
        check = await onPreToolUse(toolName, args, undefined, sdkToolUseIdFromExtra(extra));
      } catch (err) {
        // The guardrail path also touches the DB (approval records, rate limits),
        // so `reason` can be a raw driver message — sanitize before embedding it
        // in a string that is streamed to the chat (#2603).
        const reason = sanitizeThrownToolError(`${toolName}:preToolUse`, err);
        check = { allowed: false, error: `Guardrails check failed: ${reason}` };
      }
      if (!check.allowed) {
        const denial = preToolUseDenialResult(toolName, check, sessionResultCharBudget(getActiveSession));
        await safePostToolUse(postToolUse, toolName, args, denial.text, denial.isError, 0, undefined, check.handoff);
        return {
          content: [{ type: 'text' as const, text: denial.text }],
          isError: denial.isError,
        };
      }
      intentId = check.intentId;
      callToolAuth = check.toolAuth;
      onSuccess = check.onSuccess;
      approvalWaitMs = check.approvalWaitMs;
    }
    const missingWispAuth = wispMissingToolAuthDenial(toolName, session, callToolAuth);
    if (missingWispAuth) {
      const denial = preToolUseDenialResult(toolName, missingWispAuth, sessionResultCharBudget(getActiveSession));
      await safePostToolUse(postToolUse, toolName, args, denial.text, denial.isError, 0);
      return { content: [{ type: 'text' as const, text: denial.text }], isError: denial.isError };
    }

    // Fail closed on confidentiality BEFORE the provider-side action executes,
    // not after. Without this, a secret-bearing tool with no intent to seal
    // into would still perform the (irreversible) provider-side reset and
    // only then discover there's nowhere safe to put the credential. Refusing
    // outright here means the reset genuinely never happens, so
    // SECRET_ACTION_REFUSED_TEXT (not performed) is accurate — as opposed to
    // SECRET_UNAVAILABLE_TEXT (performed, credential lost) used below for the
    // case where a carrier somehow reaches the post-execution split anyway.
    if (isSecretBearingTool(toolName) && !intentId) {
      console.error(
        `[AI-SDK] ${toolName} refused: no action intent available to seal a credential into (fail closed before execution)`,
      );
      const refusalText = compactToolResultForChat(
        toolName,
        JSON.stringify({ error: 'no_action_intent', message: SECRET_ACTION_REFUSED_TEXT }),
        sessionResultCharBudget(getActiveSession),
      );
      await safePostToolUse(postToolUse, toolName, args, refusalText, true, 0);
      return {
        content: [{ type: 'text' as const, text: refusalText }],
        isError: true,
      };
    }

    try {
      const auth = callToolAuth ?? getAuth();
      // Use the user's actual auth scope so RLS / DB-level tenant isolation is
      // enforced. Canonical builder — see the note on the sibling literal in
      // `makeHandler` above for why the hand-rolled object was a partner-axis
      // blackout (#2822).
      const dbContext: DbAccessContext = dbAccessContextFromAuth(auth);
      // Bound to `handlerResult`, not `result`: the secret-carrier split below
      // declares its own `result: string` from `llmText`, so the raw handler
      // return must never share that name.
      const handlerResult = await withToolTimeout(
        withDbAccessContext(dbContext, () =>
          sessionHandler(
            args,
            auth,
            session.breezeSessionId,
            intentId ? { actionIntentId: intentId } : undefined,
          )),
        toolTimeout,
        toolName,
      );

      // Split a secret carrier BEFORE anything else sees it. Everything downstream —
      // compaction, the MCP/LLM response, the SSE stream, and DB persistence — may
      // only ever see llmText.
      let result: string;
      let sealed: { intentId: string; sealedResult: Record<string, unknown> } | undefined;

      if (typeof handlerResult === 'string') {
        result = handlerResult;
      } else if (handlerResult.kind === 'error') {
        result = handlerResult.llmText;
      } else if (!intentId) {
        // Unreachable in practice for any toolName registered in
        // isSecretBearingTool's registry: the pre-execution guard above
        // already refuses the call before sessionHandler ever runs. Kept as
        // defense-in-depth type-narrowing (so `sealed` below can require
        // `intentId: string` without a non-null assertion) for the case where
        // a handler returns a SecretToolResult carrier under a toolName the
        // registry doesn't recognize as secret-bearing. If reached, the
        // provider-side action already happened and cannot be undone, so
        // fail closed on confidentiality and drop the credential rather than
        // ever storing plaintext.
        console.error(
          `[AI-SDK] ${toolName} minted a credential with no action intent to seal it into — dropped (fail closed)`,
        );
        result = SECRET_UNAVAILABLE_TEXT;
      } else {
        const split = sealToolSecrets(handlerResult);
        result = split.llmText;
        sealed = { intentId, sealedResult: split.sealedResult };
      }

      const compactResult = withApprovalWait(compactToolResultForChat(toolName, result, sessionResultCharBudget(getActiveSession)), approvalWaitMs);

      // Detect error responses returned as JSON strings by tool handlers
      let isToolError = false;
      try {
        const parsed = JSON.parse(compactResult);
        if (parsed && typeof parsed === 'object' && 'error' in parsed && !('success' in parsed) && !('data' in parsed) && !('configured' in parsed)) {
          isToolError = true;
        }
      } catch { /* not JSON, treat as success */ }

      const durationMs = Date.now() - startTime;
      await safePostToolUse(postToolUse, toolName, args, compactResult, isToolError, durationMs, sealed);
      notifyToolSuccess(onSuccess, toolName, args, result, isToolError || (typeof handlerResult !== 'string' && handlerResult.kind === 'error'));
      const waitBlock = approvalWaitBlock(approvalWaitMs, compactResult);
      return {
        content: [{ type: 'text' as const, text: compactResult }, ...(waitBlock ? [waitBlock] : [])],
        ...(isToolError ? { isError: true } : {}),
      };
    } catch (err) {
      const durationMs = Date.now() - startTime;
      // A thrown error here is an internal fault — its message is very often a
      // raw Drizzle/postgres.js string carrying the full query and column list.
      // sanitizeThrownToolError logs it server-side and returns a safe generic
      // string for the stream (#2603).
      // A typed caller-verification refusal is a gate outcome, not a fault: it
      // carries only the gate's typed payload (never a message/stack), so it is
      // emitted intact — and bypasses compaction, which would otherwise be free
      // to truncate the payload the UI renders "verify the caller" from.
      const refusal = callerRefusal(err);
      const message = refusal ? refusal.error : sanitizeThrownToolError(toolName, err, { durationMs });
      const safeError = refusal
        ? JSON.stringify(refusal)
        : compactToolResultForChat(toolName, JSON.stringify({ error: message }), sessionResultCharBudget(getActiveSession));
      await safePostToolUse(postToolUse, toolName, args, safeError, true, durationMs);
      return {
        content: [{ type: 'text' as const, text: safeError }],
        isError: true,
      };
    }
    }); // end runOutsideDbContext
  };
}

// Exported for unit tests that lock in the enforcement ordering, and (for
// makeHandler) the preToolUse -> executeTool context hand-off (#3409 PR4c-1).
/**
 * Backwards-compatible four-argument shape of `makeToolHandler`, with NO active
 * session — W01 artifact capture is therefore inert for a handler built through
 * it. Every real declaration site shadows this with a local alias that closes
 * over its own `getActiveSession` (see createBreezeMcpServer and
 * scriptProposalToolDefinitions); this module-level binding exists only for
 * `__test__` consumers that predate the session parameter. Do NOT build a new
 * declaration site on it.
 */
const makeHandler = (
  toolName: string,
  getAuth: () => AuthContext,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
) => makeToolHandler(toolName, getAuth, undefined, onPreToolUse, onPostToolUse);

export const __test__ = { makeSessionAwareHandler, makeHandler, makeToolHandler, lateBound, bindBreezeSdkTools };

// ============================================
// Static tool template + per-session binding (#11004)
// ============================================
//
// The ~340 Zod-declared Breeze tools are static per process, but they used to
// be re-declared for every chat session (createBreezeMcpServer) and again for
// every system prompt (listChatSurfaceToolNames). They are now declared ONCE
// into a template whose handlers are late-bound placeholders; each session
// gets fresh handler closures over ITS OWN auth thunk, session getter and
// pre/post callbacks, attached onto the shared static definitions (name,
// description, inputSchema, registry _meta).
//
// Tenant isolation hinges on one invariant: nothing per-session is ever
// captured by the template. It holds by construction — the template builders
// take no session arguments, so a handler can only reach a session value
// through the binding `bindBreezeSdkTools` hands its late-bound factory — and
// `bindBreezeSdkTools` refuses (throws) any template entry whose handler is
// not late-bound, so an inline closure cannot slip into the shared template.

/** The per-session values a tool handler closes over. Never cached. */
export interface BreezeToolBinding {
  getAuth: () => AuthContext;
  getActiveSession: (() => ActiveSession | undefined) | undefined;
  onPreToolUse: PreToolUseCallback | undefined;
  onPostToolUse: PostToolUseCallback | undefined;
}

const LATE_BOUND_HANDLER = Symbol('breeze.lateBoundToolHandler');

// `any[]` like the SDK's own handler parameter: each tool's args shape differs.
type AnyToolHandler = (...args: any[]) => unknown;

/**
 * A template handler: a placeholder carrying the factory that builds the real
 * handler from one session's binding. The placeholder itself is never
 * registered on a server — `bindBreezeSdkTools` replaces it — and refuses
 * loudly if it ever is invoked.
 */
function lateBound<H extends AnyToolHandler>(bind: (binding: BreezeToolBinding) => H): H {
  const placeholder = (() => {
    throw new Error('[aiAgentSdkTools] an unbound template tool handler was invoked — tools must be bound per session');
  }) as unknown as H;
  Object.defineProperty(placeholder, LATE_BOUND_HANDLER, { value: bind });
  return placeholder;
}

/** Late-bound `makeToolHandler` — the declaration alias every template uses. */
function lateBoundToolHandler(toolName: string) {
  return lateBound(({ getAuth, getActiveSession, onPreToolUse, onPostToolUse }) =>
    makeToolHandler(toolName, getAuth, getActiveSession, onPreToolUse, onPostToolUse));
}

/** Late-bound `makeSessionAwareHandler` (M365 / Google Workspace). */
function lateBoundSessionAwareHandler(
  toolName: string,
  sessionHandler: Parameters<typeof makeSessionAwareHandler>[3],
) {
  return lateBound(({ getAuth, getActiveSession, onPreToolUse, onPostToolUse }) =>
    makeSessionAwareHandler(toolName, getAuth, getActiveSession, sessionHandler, onPreToolUse, onPostToolUse));
}

/**
 * Attach one session's handlers to template declarations. Returns NEW tool
 * objects (the template is never mutated); the static fields are shared by
 * reference. Throws on a template entry with no late-bound handler: binding
 * it as-is would share one closure across every session.
 */
/**
 * Record an approved plan on its row: pending → approved, by the session
 * owner, who is the only person who can decide the plan's approval request.
 * False when the row is no longer pending (an abort landed first) or the
 * write failed; the plan then does not start.
 */
async function recordPlanApproved(orgId: string, planId: string, userId: string): Promise<boolean> {
  try {
    const updated = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        db.update(aiActionPlans)
          .set({ status: 'approved', approvedBy: userId, approvedAt: new Date() })
          .where(and(eq(aiActionPlans.id, planId), eq(aiActionPlans.status, 'pending')))
          .returning({ id: aiActionPlans.id }),
    );
    return updated.length > 0;
  } catch (err) {
    console.error('[AI-SDK] Failed to record the plan approval; the plan does not start:', planId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

/**
 * A plan that did not start: a row still pending becomes rejected. True when
 * this call closed it. Best-effort.
 */
async function closePendingPlanRow(orgId: string, planId: string): Promise<boolean> {
  try {
    const closed = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        db.update(aiActionPlans)
          .set({ status: 'rejected' })
          .where(and(eq(aiActionPlans.id, planId), eq(aiActionPlans.status, 'pending')))
          .returning({ id: aiActionPlans.id }),
    );
    return closed.length > 0;
  } catch (err) {
    console.error('[AI-SDK] Failed to close a plan that did not start:', planId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}

/**
 * The plan's approval was granted but the plan did not start: record that on
 * its execution row, so the ledger does not read as an approval that ran. The
 * approval request keeps the person's decision. Best-effort.
 */
async function closeApprovedPlanExecution(orgId: string, executionId: string): Promise<void> {
  try {
    await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        db.update(aiToolExecutions)
          .set({ status: 'rejected', errorMessage: 'The plan was approved but did not start; nothing was run.' })
          .where(and(eq(aiToolExecutions.id, executionId), eq(aiToolExecutions.status, 'approved'))),
    );
  } catch (err) {
    console.error('[AI-SDK] Failed to close the approval record of a plan that did not start:', executionId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/** The `propose_action_plan` input, as its declaration validates it. */
type ProposeActionPlanArgs = {
  title: string;
  steps: Array<{ toolName: string; input: Record<string, unknown>; reasoning: string }>;
};

/**
 * Propose a plan, wait for its approval to be decided, and start it when it
 * is approved. Returns the tool result; the handler records it.
 */
async function proposeActionPlan(session: ActiveSession, args: ProposeActionPlanArgs): Promise<SdkToolResult> {
  // Validate all step tool names exist. A hidden feature's tool (feature maturity registry)
  // reads as unknown, so a plan cannot name it or learn that it exists.
  for (const step of args.steps) {
    if (!TOOL_TIERS[step.toolName] || isToolMaturityHidden(step.toolName)) {
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ error: `Unknown tool in plan: ${step.toolName}` }) }],
        isError: true,
      };
    }
  }

  // Build plan steps with indexes
  const planSteps: ActionPlanStep[] = args.steps.map((s) => ({
    toolName: s.toolName,
    input: s.input,
    reasoning: s.reasoning,
    status: 'pending' as const,
  }));

  // Canonical session org (always set) — `session.auth.orgId` is null for
  // partner-scope logins, which hard-failed every plan proposal for
  // exactly the population #3087 narrows tool execution for. Every other
  // DB write in this handler already keys off session.orgId (see
  // aiAgentSdk.ts's withDbAccessContext calls).
  const orgId = session.orgId;

  // Insert plan record
  let planId: string;
  try {
    const [row] = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        db.insert(aiActionPlans).values({
          sessionId: session.breezeSessionId,
          orgId,
          status: 'pending',
          steps: planSteps,
        }).returning({ id: aiActionPlans.id })
    );
    if (!row) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Failed to create action plan record' }) }], isError: true };
    }
    planId = row.id;
  } catch (err) {
    console.error('[AI-SDK] Failed to create action plan:', err);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'Failed to create action plan' }) }], isError: true };
  }

  // Rule: approving a plan applies the organization's approval policy,
  // once per plan, against its highest-risk step. The plan is decided on
  // one approval request rated at that step; without it the plan is not
  // offered, since an approve could not be checked against the policy.
  const riskTier = planApprovalRiskTier(await classifyPlanSteps(session, planSteps));
  const planApproval = await openPlanApproval({
    session,
    planId,
    title: args.title,
    steps: planSteps,
    riskTier,
    expiresAt: new Date(Date.now() + PLAN_APPROVAL_TIMEOUT_MS),
  });
  if (!planApproval) {
    await closePendingPlanRow(orgId, planId);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({
        error: 'The action plan could not be offered for approval. Nothing was run; try again.',
      }) }],
      isError: true,
    };
  }

  // Set active plan ID on session before emitting event
  session.activePlanId = planId;
  session.planApproval = planApproval;

  // Emit plan_approval_required event. #9427: tracked as a pending card
  // until the wait below ends — a rejection or timeout publishes nothing.
  const planCard = planCardKey(planId);
  publishPendingCard(session, planCard, {
    type: 'plan_approval_required',
    planId,
    steps: planSteps,
  });

  // Block until the plan's approval request is decided (10-min timeout).
  let approved: boolean;
  try {
    approved = await waitForPlanApproval(session, planApproval.executionId, PLAN_APPROVAL_TIMEOUT_MS);
  } finally {
    resolvePendingCard(session, planCard);
  }

  // The approval counts only for the plan this session still holds, and
  // only once the plan row records it: an abort that landed first wins.
  const holdsPlan = () => session.activePlanId === planId && session.planApproval?.planId === planId;
  const started = approved
    && holdsPlan()
    && await recordPlanApproved(orgId, planId, session.auth.user.id)
    && holdsPlan();

  if (!started) {
    if (session.activePlanId === planId) {
      session.activePlanId = null;
      session.planApproval = null;
    }
    // A deny on the Approvals page, or a timeout, leaves the row pending.
    const closed = await closePendingPlanRow(orgId, planId);
    if (approved) {
      // Approved, but the plan did not start (an abort landed first, a
      // newer plan replaced it, or its row could not be recorded). Say
      // so, rather than reporting a rejection the person never made.
      await closeApprovedPlanExecution(orgId, planApproval.executionId);
    }
    if (closed || approved) {
      // Every window clears the card or progress bar for this plan.
      session.eventBus.publish({ type: 'plan_complete', planId, status: 'aborted' });
    }
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(approved
        ? {
          result: 'not_started',
          message: 'The action plan was approved but could not be started, so nothing was run. Tell the user and ask whether to propose it again.',
        }
        : {
          result: 'rejected',
          message: 'The action plan was rejected by the user. Ask them what changes they would like.',
        }) }],
    };
  }

  // Populate approved plan steps map on the session. Only now does the
  // plan's approval let its steps run (planStepWithinApprovedRisk).
  session.approvedPlanSteps.clear();
  session.currentPlanStepIndex = 0;
  for (let i = 0; i < planSteps.length; i++) {
    const step = planSteps[i]!;
    session.approvedPlanSteps.set(i, { toolName: step.toolName, input: step.input });
  }
  session.planApproval = { ...planApproval, approved: true };

  // Update DB status to executing (an abort written meanwhile stays).
  try {
    await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () =>
        db.update(aiActionPlans)
          .set({ status: 'executing' })
          .where(and(eq(aiActionPlans.id, planId), eq(aiActionPlans.status, 'approved')))
    );
  } catch (err) {
    console.error('[AI-SDK] Failed to update plan status to executing:', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  return {
    content: [{ type: 'text' as const, text: JSON.stringify({
      result: 'approved',
      planId,
      stepCount: planSteps.length,
      message: 'Plan approved. Execute the steps in order now.',
    }) }],
  };
}

/**
 * Record the plan tool's own result the way postToolUse records every other
 * tool's (#12938): pair it with its tool_use id, publish the `tool_result`
 * event, write the transcript row and report the outcome to the session's
 * tool-failure flag. Unrecorded, the id stayed pending and the dropped-call
 * fallback (#3094) wrote a decided plan up as a call rejected before it ran.
 *
 * Not through `onPostToolUse`, which inserts an `ai_tool_executions` row for
 * the call (or closes the one its gate left `executing`). A plan already has
 * its one row, the one its approval is decided on (chatPlanApproval.ts); the
 * wait and the decide core own that row's status, and nothing here writes it.
 *
 * The claim runs first and synchronously, so it lands even when a later step
 * fails or the caller's timeout fires; the rest is best-effort, as in
 * postToolUse.
 */
async function recordPlanToolResult(
  session: ActiveSession,
  result: SdkToolResult,
  sdkToolUseId: string | undefined,
): Promise<void> {
  const toolName = PLAN_APPROVAL_TOOL_NAME;
  const isError = result.isError === true;
  const toolUseId = claimToolUseId(session, toolName, sdkToolUseId);
  const text = result.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
  let output: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    output = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { value: parsed };
  } catch {
    output = { raw: text };
  }

  session.eventBus.publish({ type: 'tool_result', toolUseId: toolUseId ?? '', output, isError });

  try {
    await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () =>
        db.insert(aiMessages).values({
          sessionId: session.breezeSessionId,
          role: 'tool_result',
          toolName,
          toolOutput: output,
          toolUseId: toolUseId ?? null,
        }),
    );
  } catch (err) {
    console.error(`[AI-SDK] Failed to save tool_result message for ${toolName}:`, err instanceof Error ? err.message : err);
    session.eventBus.publish({
      type: 'warning',
      message: 'Some tool execution data may not have been saved.',
      context: `tool: ${toolName}`,
    });
  }

  await recordToolOutcomeForAutoFlag(session, toolName, {
    isError,
    errorCode: output.error,
    errorMsg: (typeof output.error === 'string' ? output.error : text).slice(0, 500),
  });
}

function bindBreezeSdkTools(templates: readonly SdkTool[], binding: BreezeToolBinding): SdkTool[] {
  return templates.map((template) => {
    const bind = (template.handler as { [LATE_BOUND_HANDLER]?: (b: BreezeToolBinding) => SdkTool['handler'] })[LATE_BOUND_HANDLER];
    if (typeof bind !== 'function') {
      throw new Error(`[aiAgentSdkTools] template tool "${template.name}" has no late-bound handler; it would be shared across sessions`);
    }
    return { ...template, handler: bind(binding) };
  });
}

/**
 * Every env EXPOSURE gate the template builders consult. The template is
 * rebuilt whenever this changes, so the gates keep their read-at-call-time
 * semantics (tests flip them per case). A new gated factory MUST add its gate
 * here — aiAgentSdkTools.templateCache.test.ts flips each one.
 */
function toolSurfaceGateKey(): string {
  return [
    aiScriptAuthoringEnabled(),
    flowsEnabled(),
    wispEnabled(),
    m365ToolsExposed(),
    googleToolsExposed(),
  ].map((on) => (on ? '1' : '0')).join('') + `|${toolMaturityGateKey()}`;
}

interface BreezeToolTemplate {
  readonly gateKey: string;
  /** Static declarations, late-bound handlers, no registry _meta yet. */
  readonly declarations: readonly SdkTool[];
  /** attachRegistryMeta results, memoized per declaration (lazily: a hint-less tool only throws when registered). */
  readonly withRegistryMeta: WeakMap<SdkTool, SdkTool>;
  /** #11395: the same, with the compact description a constrained exposure advertises. */
  readonly withCompactMeta: WeakMap<SdkTool, SdkTool>;
}

let cachedBreezeToolTemplate: BreezeToolTemplate | undefined;

function breezeToolTemplate(): BreezeToolTemplate {
  const gateKey = toolSurfaceGateKey();
  if (cachedBreezeToolTemplate?.gateKey === gateKey) return cachedBreezeToolTemplate;
  // A throw here (an unregistered description) caches nothing: the next call
  // retries, exactly as the per-session build used to fail every time.
  // Feature maturity registry: a hidden, un-previewed feature's tools are never declared, so
  // chat, Helper, Office/client AI, agent runs and the system-prompt tool index all drop them.
  const declarations = Object.freeze(declareBreezeSdkToolTemplates().filter((t) => !isToolMaturityHidden(t.name)));
  cachedBreezeToolTemplate = { gateKey, declarations, withRegistryMeta: new WeakMap(), withCompactMeta: new WeakMap() };
  return cachedBreezeToolTemplate;
}

function templateWithRegistryMeta(template: BreezeToolTemplate, declaration: SdkTool, compact = false): SdkTool {
  const memo = compact ? template.withCompactMeta : template.withRegistryMeta;
  let withMeta = memo.get(declaration);
  if (!withMeta) {
    // #11395: a constrained exposure advertises the compact description.
    withMeta = attachRegistryMeta(compact
      ? { ...declaration, description: compactDescriptionFor(declaration.name, declaration.description) }
      : declaration);
    memo.set(declaration, withMeta);
  }
  return withMeta;
}

/** The live session's tool exposure, or undefined (no session, or a throwing accessor). */
function sessionToolExposureOf(getActiveSession?: () => ActiveSession | undefined): ToolExposure | undefined {
  try {
    return getActiveSession?.()?.toolExposure;
  } catch {
    return undefined;
  }
}

/**
 * Build the static tool surface now — the template, its registry metadata and
 * one throwaway SDK MCP server — so the first chat session after a restart
 * does not pay that cost on the request path (#11004). Called once at API
 * startup; safe to call again (a warm cache is a no-op). Never invokes a
 * handler: the throwaway server's auth thunk throws.
 */
export function warmBreezeToolSurface(): { tools: number; ms: number } {
  const startedAt = performance.now();
  const refuse = (): AuthContext => {
    throw new Error('warmBreezeToolSurface must not invoke tool handlers');
  };
  createBreezeMcpServer(refuse);
  const tools = listChatSurfaceToolNames().length;
  return { tools, ms: Math.round(performance.now() - startedAt) };
}

// ============================================
// SDK MCP Server Factory
// ============================================

/**
 * The Microsoft 365 helpdesk tool definitions, gated on EITHER backend being
 * usable: the direct app-only Graph path (M365_ENABLED + a per-org
 * m365_connections row) OR the Delegant broker (DELEGANT_BASE_URL). Returns []
 * (so the tools are NOT advertised to the model) only when neither is
 * configured — gating on DELEGANT_BASE_URL alone left the direct path dead in
 * production (M365_ENABLED instances with a saved connection but no broker).
 * Read from process.env at call time so it tracks runtime config (mirrors
 * googleToolDefinitions).
 */
/**
 * AI script authoring tools — EXPOSURE gate for BREEZE_AI_SCRIPT_AUTHORING_ENABLED.
 * Registration in aiTools and TOOL_TIERS stays unconditional so the
 * registry-parity contract holds statically; without a tool() entry the model
 * simply cannot call these. Same shape as m365ToolDefinitions below.
 */
export function scriptProposalToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(scriptProposalToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function scriptProposalToolTemplates(): SdkTool[] {
  // The SDK's SdkMcpToolDefinition generic is invariant in its shape, so the
  // concrete tool() results are widened with a cast rather than an annotation.
  if (!aiScriptAuthoringEnabled()) return [];
  // Late-bound (#11004): the session's getAuth/getActiveSession/callbacks are
  // attached per session by bindBreezeSdkTools, never captured here.
  const makeHandler = lateBoundToolHandler;
  const uuid = z.string().guid();
  return [
    tool(
      'propose_script',
      registryDescription('propose_script'),
      {
        language: z.enum(['powershell', 'bash', 'python', 'cmd']),
        content: z.string().min(1).max(65536),
        goal: z.string().min(1).max(2000),
        expectedEffect: z.string().min(1).max(2000),
        verification: scriptVerificationClaimSchema,
        rollbackNote: z.string().max(2000).optional(),
        deviceIds: z.array(uuid).min(1).max(10),
        runAs: z.enum(['system', 'user']).optional(),
        timeoutSeconds: z.number().int().min(1).max(3600).optional(),
        supersedesProposalId: uuid.optional(),
      },
      makeHandler('propose_script'),
    ),
    tool(
      'get_script_proposal',
      registryDescription('get_script_proposal'),
      { proposalId: uuid },
      makeHandler('get_script_proposal'),
    ),
  ] as SdkTool[];
}

/**
 * Wisp W03 memory tools — EXPOSURE gate for `wispEnabled()`, same shape as
 * `flowToolDefinitions` below. Registration in aiTools and TOOL_TIERS stays
 * unconditional (registry parity); with Wisp off the model is never told these
 * exist, so the dark default changes no chat prompt or tool list. Breeze's MCP
 * server applies the same gate via `isToolEnvGatedOff` (aiToolEnvGates.ts), and
 * every handler still refuses without `auth.wispGrant`. confirm_memory /
 * retract_memory are HUMAN_ONLY_TOOLS and are never declared here.
 */
export function wispMemoryToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(wispMemoryToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function wispMemoryToolTemplates(): SdkTool[] {
  if (!wispEnabled()) return [];
  const makeHandler = lateBoundToolHandler;
  return [
    tool('recall', registryDescription('recall'), recallShape, makeHandler('recall')),
    tool('remember', registryDescription('remember'), rememberShape, makeHandler('remember')),
  ] as SdkTool[];
}

/**
 * Wisp W05a concern/watch tools — the same `wispEnabled()` EXPOSURE gate as
 * `wispMemoryToolDefinitions` (kept separate so W03's declared set stays
 * exactly recall/remember). Registration in aiTools and TOOL_TIERS stays
 * unconditional; Breeze's MCP server gates via `isToolEnvGatedOff`, and every
 * handler still refuses without `auth.wispGrant`.
 */
export function wispConcernToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(wispConcernToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function wispConcernToolTemplates(): SdkTool[] {
  if (!wispEnabled()) return [];
  // Literal `tool('<name>'` calls: aiAgentSdkTools.mcpCoverage.test.ts scans the source for them.
  const handler = lateBoundToolHandler;
  return [
    tool('list_concerns', registryDescription('list_concerns'), listConcernsShape, handler('list_concerns')),
    tool('raise_concern', registryDescription('raise_concern'), raiseConcernShape, handler('raise_concern')),
    tool('snooze_concern', registryDescription('snooze_concern'), snoozeConcernShape, handler('snooze_concern')),
    tool('resolve_concern', registryDescription('resolve_concern'), resolveConcernShape, handler('resolve_concern')),
    tool('create_watch', registryDescription('create_watch'), createWatchShape, handler('create_watch')),
  ] as SdkTool[];
}

/**
 * Wisp W08 thread-link tools — the same `wispEnabled()` EXPOSURE gate as the
 * W03/W05a factories. Registration in aiTools and TOOL_TIERS stays
 * unconditional; Breeze's MCP server gates via `isToolEnvGatedOff`, and both
 * handlers refuse without `auth.wispGrant`.
 */
export function wispLinkToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(wispLinkToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function wispLinkToolTemplates(): SdkTool[] {
  if (!wispEnabled()) return [];
  // Literal `tool('<name>'` calls: aiAgentSdkTools.mcpCoverage.test.ts scans the source for them.
  const handler = lateBoundToolHandler;
  return [
    tool('link_entity', registryDescription('link_entity'), linkEntityShape, handler('link_entity')),
    tool('list_links', registryDescription('list_links'), listLinksShape, handler('list_links')),
  ] as SdkTool[];
}

/**
 * Wisp check-in timer tools (#10991 W03) — the same `wispEnabled()` EXPOSURE
 * gate as the W03/W05a/W08 factories. Registration in aiTools and TOOL_TIERS
 * stays unconditional; Breeze's MCP server gates via `isToolEnvGatedOff`, and
 * every handler refuses without `auth.wispGrant`.
 */
export function wispCheckInToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(wispCheckInToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function wispCheckInToolTemplates(): SdkTool[] {
  if (!wispEnabled()) return [];
  // Literal `tool('<name>'` calls: aiAgentSdkTools.mcpCoverage.test.ts scans the source for them.
  const handler = lateBoundToolHandler;
  return [
    tool('schedule_check_in', registryDescription('schedule_check_in'), scheduleCheckInShape, handler('schedule_check_in')),
    tool('list_check_ins', registryDescription('list_check_ins'), listCheckInsShape, handler('list_check_ins')),
    tool('cancel_check_in', registryDescription('cancel_check_in'), cancelCheckInShape, handler('cancel_check_in')),
  ] as SdkTool[];
}

/**
 * Wisp W07 specialist chat tool — the same `wispEnabled()` EXPOSURE gate as
 * the W03/W05a factories. Registration in aiTools and TOOL_TIERS stays
 * unconditional; Breeze's MCP server gates via `isToolEnvGatedOff`, and the
 * handler refuses without `auth.wispGrant`. The approval carrier
 * `wisp_specialist_request` is HUMAN_ONLY_TOOLS and is never declared.
 */
export function wispSpecialistToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(wispSpecialistToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function wispSpecialistToolTemplates(): SdkTool[] {
  if (!wispEnabled()) return [];
  return [
    tool('launch_specialist', registryDescription('launch_specialist'), launchSpecialistShapeFor(aiWorkspaceEnabled()), lateBoundToolHandler('launch_specialist')),
  ] as SdkTool[];
}

/**
 * Tool Catalog W03 (#5218) flow tools — EXPOSURE gate for FLOWS_ENABLED.
 * Registration in aiTools and TOOL_TIERS stays unconditional (registry
 * parity); with the flag off the model is never told these exist. Breeze's
 * MCP server enumerates the registry directly, so it applies the same gate via
 * `isToolEnvGatedOff` (aiToolEnvGates.ts), and every handler refuses with
 * `flows_disabled` as the last line of defence.
 */
export function flowToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(flowToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function flowToolTemplates(): SdkTool[] {
  if (!flowsEnabled()) return [];
  const makeHandler = lateBoundToolHandler;
  return [
    tool('draft_flow', registryDescription('draft_flow'), inputShape('draft_flow'), makeHandler('draft_flow')),
    tool('validate_flow', registryDescription('validate_flow'), inputShape('validate_flow'), makeHandler('validate_flow')),
    tool('get_flow', registryDescription('get_flow'), inputShape('get_flow'), makeHandler('get_flow')),
    tool('list_flows', registryDescription('list_flows'), inputShape('list_flows'), makeHandler('list_flows')),
    tool('run_flow', registryDescription('run_flow'), inputShape('run_flow'), makeHandler('run_flow')),
    tool('list_flow_runs', registryDescription('list_flow_runs'), inputShape('list_flow_runs'), makeHandler('list_flow_runs')),
    tool('get_flow_run', registryDescription('get_flow_run'), inputShape('get_flow_run'), makeHandler('get_flow_run')),
    tool('cancel_flow_run', registryDescription('cancel_flow_run'), inputShape('cancel_flow_run'), makeHandler('cancel_flow_run')),
  ] as SdkTool[];
}

/** M365 exposure gate, read from process.env at call time (see m365ToolDefinitions). */
function m365ToolsExposed(): boolean {
  const m365Flag = (process.env.M365_ENABLED ?? '').trim().toLowerCase();
  const m365Enabled = ['1', 'true', 'yes', 'on'].includes(m365Flag);
  const delegantConfigured = !!(process.env.DELEGANT_BASE_URL ?? '').trim();
  return m365Enabled || delegantConfigured;
}

export function m365ToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(m365ToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

function m365ToolTemplates(): SdkTool[] {
  if (!m365ToolsExposed()) return [];
  // Late-bound alias, deliberately named like the real factory: the
  // aiDevicePathPolicy reachability contract scans for `makeSessionAwareHandler('<name>'`.
  const makeSessionAwareHandler = lateBoundSessionAwareHandler;
  // Bounds mirror packages/shared/src/m365/writeActions.ts (the handler's
  // strict schema is the authority; these keep the advertised shape honest).
  const guidShape = z.string().guid();
  const userIdentifierShape = z.string().min(3).max(320);
  const reasonShape = z.string().min(1).max(500);
  const orgIdShape = z.string().guid().optional();
  return [
    tool(
      'm365_lookup_user',
      SESSION_TOOL_DESCRIPTIONS.m365_lookup_user,
      { userIdentifier: z.string() },
      makeSessionAwareHandler('m365_lookup_user', m365LookupUserHandler)
    ),
    tool(
      'm365_recent_signins',
      SESSION_TOOL_DESCRIPTIONS.m365_recent_signins,
      { userIdentifier: z.string() },
      makeSessionAwareHandler('m365_recent_signins', m365RecentSigninsHandler)
    ),
    tool(
      'm365_list_group_memberships',
      SESSION_TOOL_DESCRIPTIONS.m365_list_group_memberships,
      {},
      makeSessionAwareHandler('m365_list_group_memberships', m365ListGroupMembershipsHandler)
    ),
    tool(
      'm365_disable_user',
      SESSION_TOOL_DESCRIPTIONS.m365_disable_user,
      { userIdentifier: z.string(), reason: z.string() },
      makeSessionAwareHandler('m365_disable_user', m365DisableUserHandler)
    ),
    tool(
      'm365_reset_password',
      SESSION_TOOL_DESCRIPTIONS.m365_reset_password,
      { userIdentifier: z.string(), reason: z.string() },
      makeSessionAwareHandler('m365_reset_password', m365ResetPasswordHandler)
    ),
    // Control-plane identity writes (Operator Recipe Library M1). Declared
    // shapes mirror the strict shared write-action schema bounds; the handler
    // re-validates against m365WriteActionSchema, so these are advisory.
    tool(
      'm365_revoke_sessions',
      SESSION_TOOL_DESCRIPTIONS.m365_revoke_sessions,
      { userIdentifier: userIdentifierShape, reason: reasonShape, orgId: orgIdShape },
      makeSessionAwareHandler('m365_revoke_sessions', m365RevokeSessionsHandler)
    ),
    tool(
      'm365_remove_license',
      SESSION_TOOL_DESCRIPTIONS.m365_remove_license,
      { userIdentifier: userIdentifierShape, skuIds: z.array(guidShape).min(1).max(20), reason: reasonShape, orgId: orgIdShape },
      makeSessionAwareHandler('m365_remove_license', m365RemoveLicenseHandler)
    ),
    tool(
      'm365_assign_license',
      SESSION_TOOL_DESCRIPTIONS.m365_assign_license,
      {
        userIdentifier: userIdentifierShape,
        skuIds: z.array(guidShape).min(1).max(20),
        disabledPlanIds: z.array(guidShape).max(50).optional(),
        reason: reasonShape,
        orgId: orgIdShape,
      },
      makeSessionAwareHandler('m365_assign_license', m365AssignLicenseHandler)
    ),
    tool(
      'm365_remove_from_group',
      SESSION_TOOL_DESCRIPTIONS.m365_remove_from_group,
      { groupId: guidShape, userIdentifier: userIdentifierShape, reason: reasonShape, orgId: orgIdShape },
      makeSessionAwareHandler('m365_remove_from_group', m365RemoveFromGroupHandler)
    ),
    tool(
      'm365_add_to_group',
      SESSION_TOOL_DESCRIPTIONS.m365_add_to_group,
      { groupId: guidShape, userIdentifier: userIdentifierShape, reason: reasonShape, orgId: orgIdShape },
      makeSessionAwareHandler('m365_add_to_group', m365AddToGroupHandler)
    ),
    tool(
      'm365_retire_intune_device',
      SESSION_TOOL_DESCRIPTIONS.m365_retire_intune_device,
      { managedDeviceId: guidShape, reason: reasonShape, orgId: orgIdShape },
      makeSessionAwareHandler('m365_retire_intune_device', m365RetireIntuneDeviceHandler)
    ),
    tool(
      'm365_create_user',
      SESSION_TOOL_DESCRIPTIONS.m365_create_user,
      {
        userPrincipalName: userIdentifierShape,
        displayName: z.string().min(1).max(256),
        mailNickname: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
        usageLocation: z.string().regex(/^[A-Z]{2}$/),
        reason: reasonShape,
        orgId: orgIdShape,
      },
      makeSessionAwareHandler('m365_create_user', m365CreateUserHandler)
    ),
    tool(
      'm365_set_auto_reply',
      SESSION_TOOL_DESCRIPTIONS.m365_set_auto_reply,
      {
        userIdentifier: userIdentifierShape,
        status: z.enum(['disabled', 'alwaysEnabled', 'scheduled']),
        internalReplyMessage: z.string().min(1).max(4000).optional(),
        externalReplyMessage: z.string().min(1).max(4000).optional(),
        externalAudience: z.enum(['none', 'contactsOnly', 'all']).optional(),
        scheduledStartDateTime: z.string().datetime().optional(),
        scheduledEndDateTime: z.string().datetime().optional(),
        reason: reasonShape,
        orgId: orgIdShape,
      },
      makeSessionAwareHandler('m365_set_auto_reply', m365SetAutoReplyHandler)
    ),
  ] as SdkTool[];
}

/**
 * The Google Workspace helpdesk tool definitions, gated on
 * GOOGLE_WORKSPACE_ENABLED. Returns [] (tools NOT advertised to the model) when
 * the flag is off — without the flag + a per-org google_workspace_connections
 * row the tools can only no-op with `no_google_connection`. Read from
 * process.env at call time so it tracks runtime config (mirrors
 * m365ToolDefinitions).
 */
export function googleToolDefinitions(
  getAuth: () => AuthContext,
  getActiveSession: (() => ActiveSession | undefined) | undefined,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
): SdkTool[] {
  return bindBreezeSdkTools(googleToolTemplates(), { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

/** Google Workspace exposure gate, read from process.env at call time (see googleToolDefinitions). */
function googleToolsExposed(): boolean {
  const flag = (process.env.GOOGLE_WORKSPACE_ENABLED ?? '').trim().toLowerCase();
  return ['1', 'true', 'yes', 'on'].includes(flag);
}

function googleToolTemplates(): SdkTool[] {
  if (!googleToolsExposed()) return [];
  // Late-bound alias, deliberately named like the real factory: the
  // aiDevicePathPolicy reachability contract scans for `makeSessionAwareHandler('<name>'`.
  const makeSessionAwareHandler = lateBoundSessionAwareHandler;
  return [
    tool(
      'google_lookup_user',
      SESSION_TOOL_DESCRIPTIONS.google_lookup_user,
      { userEmail: z.string() },
      makeSessionAwareHandler('google_lookup_user', googleLookupUserHandler)
    ),
    tool(
      'google_reset_password',
      SESSION_TOOL_DESCRIPTIONS.google_reset_password,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_reset_password', googleResetPasswordHandler)
    ),
    tool(
      'google_suspend_user',
      SESSION_TOOL_DESCRIPTIONS.google_suspend_user,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_suspend_user', googleSuspendUserHandler)
    ),
    tool(
      'google_restore_user',
      SESSION_TOOL_DESCRIPTIONS.google_restore_user,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_restore_user', googleRestoreUserHandler)
    ),
    tool(
      'google_signout',
      SESSION_TOOL_DESCRIPTIONS.google_signout,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_signout', googleSignOutHandler)
    ),
    tool(
      'google_list_user_groups',
      SESSION_TOOL_DESCRIPTIONS.google_list_user_groups,
      { userEmail: z.string() },
      makeSessionAwareHandler('google_list_user_groups', googleListUserGroupsHandler)
    ),
    tool(
      'google_add_to_group',
      SESSION_TOOL_DESCRIPTIONS.google_add_to_group,
      { userEmail: z.string(), groupEmail: z.string(), role: z.enum(['MEMBER', 'MANAGER', 'OWNER']).optional(), reason: z.string() },
      makeSessionAwareHandler('google_add_to_group', googleAddToGroupHandler)
    ),
    tool(
      'google_remove_from_group',
      SESSION_TOOL_DESCRIPTIONS.google_remove_from_group,
      { userEmail: z.string(), groupEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_remove_from_group', googleRemoveFromGroupHandler)
    ),
    tool(
      'google_move_ou',
      SESSION_TOOL_DESCRIPTIONS.google_move_ou,
      { userEmail: z.string(), orgUnitPath: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_move_ou', googleMoveOuHandler)
    ),
    tool(
      'google_rename_user',
      SESSION_TOOL_DESCRIPTIONS.google_rename_user,
      { userEmail: z.string(), newPrimaryEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_rename_user', googleRenameUserHandler)
    ),
    tool(
      'google_list_licenses',
      SESSION_TOOL_DESCRIPTIONS.google_list_licenses,
      { productId: z.string() },
      makeSessionAwareHandler('google_list_licenses', googleListLicensesHandler)
    ),
    tool(
      'google_assign_license',
      SESSION_TOOL_DESCRIPTIONS.google_assign_license,
      { userEmail: z.string(), productId: z.string(), skuId: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_assign_license', googleAssignLicenseHandler)
    ),
    tool(
      'google_remove_license',
      SESSION_TOOL_DESCRIPTIONS.google_remove_license,
      { userEmail: z.string(), productId: z.string(), skuId: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_remove_license', googleRemoveLicenseHandler)
    ),
    tool(
      'google_reset_2sv',
      SESSION_TOOL_DESCRIPTIONS.google_reset_2sv,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_reset_2sv', googleResetTwoSvHandler)
    ),
    tool(
      'google_add_mail_delegate',
      SESSION_TOOL_DESCRIPTIONS.google_add_mail_delegate,
      { userEmail: z.string(), delegateEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_add_mail_delegate', googleAddMailDelegateHandler)
    ),
    tool(
      'google_remove_mail_delegate',
      SESSION_TOOL_DESCRIPTIONS.google_remove_mail_delegate,
      { userEmail: z.string(), delegateEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_remove_mail_delegate', googleRemoveMailDelegateHandler)
    ),
    tool(
      'google_set_forwarding',
      SESSION_TOOL_DESCRIPTIONS.google_set_forwarding,
      { userEmail: z.string(), forwardTo: z.string(), keepCopy: z.boolean().optional(), reason: z.string() },
      makeSessionAwareHandler('google_set_forwarding', googleSetForwardingHandler)
    ),
    tool(
      'google_disable_forwarding',
      SESSION_TOOL_DESCRIPTIONS.google_disable_forwarding,
      { userEmail: z.string(), forwardTo: z.string().optional(), removeAddress: z.boolean().optional(), reason: z.string() },
      makeSessionAwareHandler('google_disable_forwarding', googleDisableForwardingHandler)
    ),
    tool(
      'google_set_vacation',
      SESSION_TOOL_DESCRIPTIONS.google_set_vacation,
      { userEmail: z.string(), enable: z.boolean().optional(), subject: z.string().optional(), message: z.string().optional(), reason: z.string() },
      makeSessionAwareHandler('google_set_vacation', googleSetVacationHandler)
    ),
    tool(
      'google_update_user',
      SESSION_TOOL_DESCRIPTIONS.google_update_user,
      {
        userEmail: z.string(),
        givenName: z.string().optional(),
        familyName: z.string().optional(),
        recoveryEmail: z.string().optional(),
        recoveryPhone: z.string().optional(),
        addAlias: z.string().optional(),
        removeAlias: z.string().optional(),
        reason: z.string(),
      },
      makeSessionAwareHandler('google_update_user', googleUpdateUserHandler)
    ),
    tool(
      'google_share_calendar',
      SESSION_TOOL_DESCRIPTIONS.google_share_calendar,
      {
        ownerEmail: z.string(),
        shareWithEmail: z.string(),
        calendarId: z.string().optional(),
        role: z.enum(['freeBusyReader', 'reader', 'writer', 'owner']).optional(),
        reason: z.string(),
      },
      makeSessionAwareHandler('google_share_calendar', googleShareCalendarHandler)
    ),
    tool(
      'google_offboard_user',
      SESSION_TOOL_DESCRIPTIONS.google_offboard_user,
      {
        userEmail: z.string(),
        forwardTo: z.string().optional(),
        oooMessage: z.string().optional(),
        accountWipeMobile: z.boolean().optional(),
        removeFromGroups: z.boolean().optional(),
        revokeTokens: z.boolean().optional(),
        suspend: z.boolean().optional(),
        reason: z.string(),
      },
      makeSessionAwareHandler('google_offboard_user', googleOffboardUserHandler)
    ),
    tool(
      'google_wipe_mobile_device',
      SESSION_TOOL_DESCRIPTIONS.google_wipe_mobile_device,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_wipe_mobile_device', googleWipeMobileDeviceHandler)
    ),
    tool(
      'google_account_wipe_mobile_device',
      SESSION_TOOL_DESCRIPTIONS.google_account_wipe_mobile_device,
      { userEmail: z.string(), reason: z.string() },
      makeSessionAwareHandler('google_account_wipe_mobile_device', googleAccountWipeMobileDeviceHandler)
    ),
    tool(
      'google_security_drift',
      SESSION_TOOL_DESCRIPTIONS.google_security_drift,
      { staleDays: z.number().int().min(1).max(3650).optional() },
      makeSessionAwareHandler('google_security_drift', googleSecurityDriftHandler)
    ),
    tool(
      'google_email_report',
      SESSION_TOOL_DESCRIPTIONS.google_email_report,
      { staleDays: z.number().int().min(1).max(3650).optional() },
      makeSessionAwareHandler('google_email_report', googleEmailReportHandler)
    ),
  ] as SdkTool[];
}

/**
 * `extraTools` (e.g. the headless-run outcome tools built by
 * `buildOutcomeSdkTools` — `outcomeTools.ts`) arrive as bare
 * `SdkMcpToolDefinition`s with no hook wiring of their own — `outcomeTools.ts`
 * stays hook-free by design (it never touches the DB or the run's outcome
 * object). Without this wrapper the SDK would invoke an extra tool's
 * `handler` directly, so `onPreToolUse`/`onPostToolUse` — the run loop's
 * ONLY channel for denying a call or capturing `outcome.alertVerdict` —
 * would never fire for it (found in review: the verdict was silently never
 * captured outside the unit tests, since nothing called the hooks in a real
 * run). This gives an extra tool the SAME contract `makeHandler` gives every
 * registry tool, including the two protections that were originally missing
 * here (review round 2, Minor 1):
 *   - The ENTIRE handler (preToolUse, the original handler, postToolUse)
 *     runs inside `runOutsideDbContext`, exactly where `makeHandler` places
 *     it — escaping any stale/committed AsyncLocalStorage DB context
 *     inherited from the SDK's MCP callback chain (see `makeHandler`'s
 *     docstring for the hang this prevents) so pre/post hooks that touch the
 *     DB never inherit a dead connection.
 *   - The original handler runs under `withToolTimeout(…, getToolTimeout(name),
 *     name)` — the SAME timeout table `makeHandler` uses for registry tools
 *     (`toolTimeouts.ts`: 60s default, per-name overrides), computed once per
 *     wrap just like `makeHandler` computes it once per tool.
 * Otherwise the flow is unchanged: the preToolUse gate runs first (a denial
 * short-circuits with the SDK's own error-result shape, never reaching the
 * handler), then postToolUse fires with the result's first text block (or the
 * whole serialized result, if there is none) as `output` and `isError`
 * reflecting whether the call actually failed — a timeout included, since
 * `withToolTimeout`'s rejection lands in the same thrown-error catch block as
 * any other failure (`sanitizeThrownToolError` → `isError` result →
 * postToolUse).
 */
/**
 * W5 PR C (#5220): the `ToolExecutionContext` the pre-tool-use gate returned
 * for ONE extra-tool call, keyed by that call's SDK `extra` object (a fresh
 * object per call; weakly held, so it dies with the call). Core tools get
 * their context through `makeHandler`; an extra tool's handler signature is
 * fixed by the SDK, so it reads it here. Absent ⇒ the call was not gated with
 * a context, and a handler that needs one must refuse.
 */
const EXTRA_TOOL_CALL_CONTEXT = new WeakMap<object, ToolExecutionContext>();

export function extraToolCallContext(extra: unknown): ToolExecutionContext | undefined {
  return extra && typeof extra === 'object' ? EXTRA_TOOL_CALL_CONTEXT.get(extra) : undefined;
}

export function wrapExtraToolWithHooks(
  extraTool: SdkTool,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
  getActiveSession?: () => ActiveSession | undefined,
): SdkTool {
  const { name, handler } = extraTool;
  const toolTimeout = getToolTimeout(name);
  return {
    ...extraTool,
    handler: async (args: Record<string, unknown>, extra: unknown): Promise<SdkToolResult> => {
      const postToolUse = postToolUseForCall(onPostToolUse, extra);
      // See makeHandler: escape any inherited AsyncLocalStorage DB context so
      // preToolUse/handler/postToolUse all start with a clean context rather
      // than a stale/committed one from the SDK's MCP callback chain.
      return runOutsideDbContext(async (): Promise<SdkToolResult> => {
      const startTime = Date.now();
      if (onPreToolUse) {
        let check:
          | { allowed: true; context?: ToolExecutionContext }
          | { allowed: false; error: string; handoff?: ToolHandoffStatus; requiresCallerVerification?: CallerRefusalPayload };
        try {
          check = await onPreToolUse(name, args, undefined, sdkToolUseIdFromExtra(extra));
        } catch (err) {
          const reason = sanitizeThrownToolError(`${name}:preToolUse`, err);
          check = { allowed: false, error: `Guardrails check failed: ${reason}` };
        }
        if (!check.allowed) {
          const denial = preToolUseDenialResult(name, check, sessionResultCharBudget(getActiveSession));
          await safePostToolUse(postToolUse, name, args, denial.text, denial.isError, 0, undefined, check.handoff);
          return { content: [{ type: 'text' as const, text: denial.text }], isError: denial.isError };
        }
        // W5 PR C (#5220): the gate's context (a flow tool's resolved
        // descriptor) rides the SDK's per-call `extra` object to the handler.
        if (check.context && extra && typeof extra === 'object') EXTRA_TOOL_CALL_CONTEXT.set(extra, check.context);
      }
      try {
        const result = await withToolTimeout(handler(args, extra), toolTimeout, name);
        const durationMs = Date.now() - startTime;
        await safePostToolUse(postToolUse, name, args, extraToolResultText(result), result.isError === true, durationMs);
        return result;
      } catch (err) {
        const durationMs = Date.now() - startTime;
        const message = sanitizeThrownToolError(name, err, { durationMs });
        const safeError = compactToolResultForChat(name, JSON.stringify({ error: message }), sessionResultCharBudget(getActiveSession));
        await safePostToolUse(postToolUse, name, args, safeError, true, durationMs);
        return { content: [{ type: 'text' as const, text: safeError }], isError: true };
      }
      }); // end runOutsideDbContext
    },
  };
}

/** Best-effort text extraction from a `CallToolResult` for `onPostToolUse`'s
 *  `output` string — the first text content block, or the whole serialized
 *  result when there isn't one (e.g. an image-only result). */
function extraToolResultText(result: SdkToolResult): string {
  const blocks = (result as { content?: unknown[] }).content;
  if (Array.isArray(blocks)) {
    const first = blocks.find(
      (block): block is { type: 'text'; text: string } =>
        typeof block === 'object' && block !== null
        && (block as { type?: unknown }).type === 'text'
        && typeof (block as { text?: unknown }).text === 'string',
    );
    if (first) return first.text;
  }
  return JSON.stringify(result);
}

/** Levenshtein edit distance — cheapest way to surface a likely-intended
 *  tool name for a typo without pulling in a fuzzy-match dependency. */
function levenshteinDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i++) dp[i]![0] = i;
  for (let j = 0; j < cols; j++) dp[0]![j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1]
        ? dp[i - 1]![j - 1]!
        : 1 + Math.min(dp[i - 1]![j]!, dp[i]![j - 1]!, dp[i - 1]![j - 1]!);
    }
  }
  return dp[rows - 1]![cols - 1]!;
}

/** The `limit` registered tool names nearest (by edit distance) to `name` —
 *  used to make an unmatched `onlyTools` entry's likely typo self-evident. */
function nearestToolNames(name: string, candidates: readonly string[], limit = 3): string[] {
  return [...candidates]
    .map((candidate) => ({ candidate, distance: levenshteinDistance(name, candidate) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
    .map(({ candidate }) => candidate);
}

/**
 * Build the unfiltered SDK declarations (before registry metadata), bound to
 * one session's callbacks. The static declarations come from the per-process
 * template (#11004); only the handlers are created here.
 */
export function buildBreezeSdkTools(
  getAuth: () => AuthContext,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
  getActiveSession?: () => ActiveSession,
): SdkTool[] {
  return bindBreezeSdkTools(breezeToolTemplate().declarations, { getAuth, getActiveSession, onPreToolUse, onPostToolUse });
}

/**
 * The static Breeze tool declarations with LATE-BOUND handlers (#11004). This
 * function has no access to any session value by construction — every handler
 * below is a `lateBoundToolHandler`/`lateBound` placeholder that
 * `bindBreezeSdkTools` swaps for a handler built from one session's binding.
 * Called only through `breezeToolTemplate()`, which caches the result.
 */
function declareBreezeSdkToolTemplates(): SdkTool[] {
  // W01 capture needs the session's org (auth.orgId is null for a
  // partner-scope login) and its ai_sessions id, so the bound handler also
  // receives getActiveSession — undefined for the headless/agent server,
  // where the ai_agent principal already carries the run and org.
  const makeHandler = lateBoundToolHandler;

  const uuid = z.string().guid();

  const tools = [
    tool(
      'list_time_entries',
      registryDescription('list_time_entries'),
      {
        orgId: uuid.optional(),
        ticketId: uuid.optional(),
        userId: uuid.optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        running: z.boolean().optional(),
        billingStatus: z.enum(['not_billed', 'billed', 'no_charge', 'contract', 'awaiting_approval']).optional(),
        approved: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('list_time_entries')
    ),
    tool(
      'manage_tickets',
      registryDescription('manage_tickets'),
      inputShape('manage_tickets'),
      makeHandler('manage_tickets')
    ),
    tool(
      'get_running_timer',
      registryDescription('get_running_timer'),
      {},
      makeHandler('get_running_timer')
    ),
    tool(
      'get_timesheet',
      registryDescription('get_timesheet'),
      { weekStart: z.string(), userId: uuid.optional() },
      makeHandler('get_timesheet')
    ),
    tool(
      'get_ticket_approval_status',
      registryDescription('get_ticket_approval_status'),
      { ticketId: uuid },
      makeHandler('get_ticket_approval_status')
    ),

    tool(
      'search_documentation',
      registryDescription('search_documentation'),
      {
        query: z.string().min(1).max(500),
        section: z.enum(['getting-started', 'deploy', 'agents', 'security', 'features', 'monitoring', 'reference']).optional(),
        limit: z.number().int().min(1).max(5).optional().describe('Max pages (default 5, max 5)'),
      },
      makeHandler('search_documentation')
    ),

    tool(
      'query_devices',
      registryDescription('query_devices'),
      {
        status: z.enum(['online', 'offline', 'maintenance', 'decommissioned']).optional(),
        osType: z.enum(['windows', 'macos', 'linux']).optional(),
        siteId: z.string().guid().optional(),
        search: z.string().max(200).optional(),
        tags: z.array(z.string().max(100)).max(20).optional(),
        ...pageZodShape(20, 100),
      },
      makeHandler('query_devices')
    ),

    tool(
      'get_device_details',
      registryDescription('get_device_details'),
      { deviceId: uuid },
      makeHandler('get_device_details')
    ),

    tool(
      'get_device_time_status',
      registryDescription('get_device_time_status'),
      { deviceId: uuid },
      makeHandler('get_device_time_status'),
    ),

    tool(
      'list_device_restore_point_attempts',
      registryDescription('list_device_restore_point_attempts'),
      inputShape('list_device_restore_point_attempts'),
      makeHandler('list_device_restore_point_attempts'),
    ),

    tool(
      'query_device_workloads',
      registryDescription('query_device_workloads'),
      inputShape('query_device_workloads'),
      makeHandler('query_device_workloads'),
    ),

    tool(
      'list_time_sync_issues',
      registryDescription('list_time_sync_issues'),
      inputShape('list_time_sync_issues'),
      makeHandler('list_time_sync_issues'),
    ),

    tool(
      'get_device_hardware_health',
      registryDescription('get_device_hardware_health'),
      { deviceId: uuid, includeEvents: z.boolean().optional(), includeReliability: z.boolean().optional() },
      makeHandler('get_device_hardware_health')
    ),

    tool(
      'analyze_metrics',
      registryDescription('analyze_metrics'),
      {
        deviceId: uuid,
        metric: z.enum(['cpu', 'ram', 'disk', 'network', 'all']).optional(),
        hoursBack: z.number().int().min(1).max(168).optional(),
        aggregation: z.enum(['raw', 'hourly', 'daily']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      makeHandler('analyze_metrics')
    ),

    tool(
      'get_active_users',
      registryDescription('get_active_users'),
      {
        deviceId: uuid.optional(),
        limit: z.number().int().min(1).max(200).optional(),
        maxSessionsPerDevice: z.number().int().min(1).max(50).optional(),
        idleThresholdMinutes: z.number().int().min(1).max(1440).optional(),
      },
      makeHandler('get_active_users')
    ),

    tool(
      'get_user_experience_metrics',
      registryDescription('get_user_experience_metrics'),
      {
        deviceId: uuid.optional(),
        username: z.string().max(255).optional(),
        daysBack: z.number().int().min(1).max(365).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      makeHandler('get_user_experience_metrics')
    ),

    tool(
      'manage_delivery',
      registryDescription('manage_delivery'),
      deliveryToolShape,
      makeHandler('manage_delivery')
    ),

    tool(
      'manage_notification_channels',
      registryDescription('manage_notification_channels'),
      inputShape('manage_notification_channels'),
      makeHandler('manage_notification_channels')
    ),

    tool(
      'manage_tags',
      registryDescription('manage_tags'),
      inputShape('manage_tags'),
      makeHandler('manage_tags')
    ),

    // #6930. No `done`: ticking a checklist step is a human attestation.
    tool(
      'manage_ticket_checklist',
      registryDescription('manage_ticket_checklist'),
      {
        action: z.enum([
          'list', 'add_item', 'update_item', 'delete_item', 'reorder',
          'apply_template', 'list_templates', 'get_template',
          'save_as_template', 'duplicate_template',
        ]),
        ticketId: uuid.optional(),
        itemId: uuid.optional(),
        label: z.string().min(1).max(500).optional(),
        detail: z.string().max(2000).nullable().optional(),
        itemIds: z.array(uuid).min(1).max(500).optional(),
        templateId: uuid.optional(),
        mode: z.enum(['append', 'replace_unticked']).optional(),
        orgId: uuid.optional(),
        includeInactive: z.boolean().optional(),
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(2000).nullable().optional(),
        ownerScope: z.enum(['organization', 'partner']).optional(),
      },
      makeHandler('manage_ticket_checklist')
    ),

    tool(
      'manage_alerts',
      registryDescription('manage_alerts'),
      {
        action: z.enum(['list', 'get', 'acknowledge', 'resolve']),
        alertId: uuid.optional(),
        status: z.enum(['active', 'acknowledged', 'resolved', 'suppressed']).optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
        deviceId: uuid.optional(),
        ...keysetZodShape(12, 100),
        resolutionNote: z.string().max(1000).optional(),
      },
      makeHandler('manage_alerts')
    ),

    tool(
      'get_dns_security',
      registryDescription('get_dns_security'),
      {
        timeRange: z.object({
          start: z.string().datetime({ offset: true }),
          end: z.string().datetime({ offset: true }),
        }),
        deviceId: uuid.optional(),
        integrationId: uuid.optional(),
        action: z.enum(['allowed', 'blocked', 'redirected']).optional(),
        category: z.string().max(100).optional(),
        topN: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('get_dns_security')
    ),

    tool(
      'get_huntress_status',
      registryDescription('get_huntress_status'),
      {
        orgId: uuid.optional(),
        integrationId: uuid.optional(),
      },
      makeHandler('get_huntress_status')
    ),

    tool(
      'get_huntress_incidents',
      registryDescription('get_huntress_incidents'),
      {
        incidentId: uuid.optional(),
        orgId: uuid.optional(),
        integrationId: uuid.optional(),
        status: z.string().max(30).optional(),
        severity: z.string().max(20).optional(),
        deviceId: uuid.optional(),
        search: z.string().max(200).optional(),
        includeResolved: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('get_huntress_incidents')
    ),

    tool(
      'get_huntress_agents',
      registryDescription('get_huntress_agents'),
      {
        orgId: uuid.optional(),
        integrationId: uuid.optional(),
        mapping: z.enum(['mapped', 'unmapped', 'all']).optional(),
        offlineOnly: z.boolean().optional(),
        deviceId: uuid.optional(),
        search: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('get_huntress_agents')
    ),

    tool(
      'manage_dns_policy',
      registryDescription('manage_dns_policy'),
      {
        integrationId: uuid,
        action: z.enum(['add_block', 'remove_block', 'add_allow', 'remove_allow']),
        domains: z.array(z.string().min(1).max(500)).min(1).max(500),
        reason: z.string().max(2000).optional(),
      },
      makeHandler('manage_dns_policy')
    ),

    tool(
      'get_s1_status',
      registryDescription('get_s1_status'),
      {
        orgId: uuid.optional(),
      },
      makeHandler('get_s1_status')
    ),

    tool(
      'get_s1_threats',
      registryDescription('get_s1_threats'),
      {
        orgId: uuid.optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low', 'unknown']).optional(),
        status: z.enum(['active', 'in_progress', 'quarantined', 'resolved']).optional(),
        deviceId: uuid.optional(),
        search: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      makeHandler('get_s1_threats')
    ),

    tool(
      'get_edr_status',
      registryDescription('get_edr_status'),
      {
        orgId: uuid.optional(),
      },
      makeHandler('get_edr_status')
    ),

    tool(
      'list_edr_detections',
      registryDescription('list_edr_detections'),
      {
        orgId: uuid.optional(),
        deviceId: uuid.optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
        status: z.enum(['open', 'all']).optional(),
        provider: z.string().max(30).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('list_edr_detections')
    ),

    tool(
      'edr_endpoint_action',
      registryDescription('edr_endpoint_action'),
      {
        deviceId: uuid,
        action: z.enum(['isolate', 'unisolate', 'scan']),
        connectionId: uuid.optional(),
        reason: z.string().max(500).optional(),
      },
      makeHandler('edr_endpoint_action')
    ),

    tool(
      'sync_edr_data',
      registryDescription('sync_edr_data'),
      {
        connectionId: uuid.optional(),
        orgId: uuid.optional(),
      },
      makeHandler('sync_edr_data')
    ),

    tool(
      's1_isolate_device',
      registryDescription('s1_isolate_device'),
      {
        orgId: uuid.optional(),
        deviceId: uuid.optional(),
        deviceIds: z.array(uuid).min(1).max(200).optional(),
        isolate: z.boolean().optional(),
      },
      makeHandler('s1_isolate_device')
    ),

    tool(
      's1_threat_action',
      registryDescription('s1_threat_action'),
      {
        orgId: uuid.optional(),
        action: z.enum(['kill', 'quarantine', 'rollback']),
        threatIds: z.array(z.string().min(1).max(128)).min(1).max(200),
      },
      makeHandler('s1_threat_action')
    ),

    tool(
      'sync_huntress_data',
      registryDescription('sync_huntress_data'),
      {
        orgId: uuid.optional(),
        integrationId: uuid.optional(),
      },
      makeHandler('sync_huntress_data')
    ),

    tool(
      'execute_command',
      registryDescription('execute_command'),
      executeCommandShape,
      makeHandler('execute_command')
    ),

    tool(
      'run_script',
      registryDescription('run_script'),
      {
        // The tool() form takes a raw zod SHAPE, not a schema, so the XOR
        // refinement can only live in toolInputSchemas.run_script — which
        // validateToolInput enforces at dispatch. Deliberate asymmetry.
        scriptId: uuid.optional(),
        proposalId: uuid.optional(),
        // Exactly one of deviceIds / groupId (#8600) — enforced by the same
        // toolInputSchemas.run_script refinement, for the same reason.
        deviceIds: z.array(uuid).min(1).max(10).optional().describe('Device UUIDs to run on (max 10). Omit when groupId is given.'),
        groupId: uuid.optional().describe('Saved device group UUID to run on instead of deviceIds. Its members are frozen when approval is requested and that list runs; refused above 10 devices.'),
        parameters: z.record(z.string(), z.unknown()).optional(),
        // #4888 — mirrors toolInputSchemas.run_script; see scriptRunRequest.ts
        // for why the shape is shared rather than repeated.
        ...aiRunContextInputShape,
      },
      makeHandler('run_script')
    ),

    tool(
      'cancel_script_execution',
      registryDescription('cancel_script_execution'),
      {
        executionId: uuid,
        // Mirrors toolInputSchemas.cancel_script_execution; the 30s ceiling is
        // MAX_GRACE_SECONDS in services/scriptCancellation.
        graceSeconds: z.number().int().min(0).max(30).optional(),
      },
      makeHandler('cancel_script_execution')
    ),

    tool(
      'get_script_execution',
      registryDescription('get_script_execution'),
      {
        executionId: uuid,
        stdoutOffset: z.number().int().min(0).optional(),
        stdoutMaxChars: z.number().int().min(1).max(5000).optional(),
        stderrMaxChars: z.number().int().min(1).max(8000).optional(),
      },
      makeHandler('get_script_execution')
    ),

    // The four script-library reads below (W01-D2, spec 2026-09-23) were
    // previously declared only on the separate script-builder MCP server
    // (scriptBuilderTools.ts), which left the main chat/agent surface with
    // run_script but no way to find a scriptId to run it against. The
    // script-builder declarations are unaffected — that server keeps its own
    // tier map and descriptions.
    tool(
      'list_scripts',
      registryDescription('list_scripts'),
      inputShape('list_scripts'),
      makeHandler('list_scripts')
    ),

    tool(
      'get_script_details',
      registryDescription('get_script_details'),
      inputShape('get_script_details'),
      makeHandler('get_script_details')
    ),

    tool(
      'list_script_templates',
      registryDescription('list_script_templates'),
      inputShape('list_script_templates'),
      makeHandler('list_script_templates')
    ),

    tool(
      'get_script_execution_history',
      registryDescription('get_script_execution_history'),
      inputShape('get_script_execution_history'),
      makeHandler('get_script_execution_history')
    ),

    tool(
      'search_script_library',
      registryDescription('search_script_library'),
      inputShape('search_script_library'),
      makeHandler('search_script_library')
    ),

    // Spec 2026-09-23 W01 (#6755): read-only, previously registered but
    // untiered. Devices and integrations reads. Shape derived from
    // toolInputSchemas (W01-D7).
    tool(
      'list_remote_sessions',
      registryDescription('list_remote_sessions'),
      inputShape('list_remote_sessions'),
      makeHandler('list_remote_sessions')
    ),

    tool(
      'query_agent_versions',
      registryDescription('query_agent_versions'),
      inputShape('query_agent_versions'),
      makeHandler('query_agent_versions')
    ),

    tool(
      'query_webhooks',
      registryDescription('query_webhooks'),
      inputShape('query_webhooks'),
      makeHandler('query_webhooks')
    ),

    tool(
      'test_webhook',
      registryDescription('test_webhook'),
      inputShape('test_webhook'),
      makeHandler('test_webhook')
    ),

    tool(
      'manage_services',
      registryDescription('manage_services'),
      {
        deviceId: uuid,
        action: z.enum(['list', 'start', 'stop', 'restart']),
        serviceName: z.string().max(255).optional(),
      },
      makeHandler('manage_services')
    ),

    tool(
      'security_scan',
      registryDescription('security_scan'),
      {
        deviceId: uuid,
        action: z.enum(['scan', 'status', 'quarantine', 'remove', 'restore', 'vulnerabilities']),
        threatId: z.string().max(255).optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('security_scan')
    ),

    tool(
      'ioc_hunt',
      registryDescription('ioc_hunt'),
      iocHuntShape,
      makeHandler('ioc_hunt')
    ),

    tool(
      'get_security_posture',
      registryDescription('get_security_posture'),
      {
        deviceId: uuid.optional(),
        orgId: uuid.optional(),
        minScore: z.number().int().min(0).max(100).optional(),
        maxScore: z.number().int().min(0).max(100).optional(),
        riskLevel: z.enum(['low', 'medium', 'high', 'critical']).optional(),
        includeRecommendations: z.boolean().optional(),
        ...pageZodShape(5, 500),
      },
      makeHandler('get_security_posture')
    ),

    tool(
      'get_cis_compliance',
      registryDescription('get_cis_compliance'),
      {
        orgId: uuid.optional(),
        baselineId: uuid.optional(),
        deviceId: uuid.optional(),
        osType: z.enum(['windows', 'macos', 'linux']).optional(),
        minScore: z.number().int().min(0).max(100).optional(),
        maxScore: z.number().int().min(0).max(100).optional(),
        includeSummary: z.boolean().optional(),
        ...pageZodShape(12, 500),
      },
      makeHandler('get_cis_compliance')
    ),

    tool(
      'get_cis_device_report',
      registryDescription('get_cis_device_report'),
      {
        deviceId: uuid,
        baselineId: uuid.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('get_cis_device_report')
    ),

    tool(
      'apply_cis_remediation',
      registryDescription('apply_cis_remediation'),
      {
        deviceId: uuid,
        baselineId: uuid.optional(),
        baselineResultId: uuid.optional(),
        checkIds: z.array(z.string().min(1).max(120)).min(1).max(100),
        action: z.enum(['apply']).optional(),
        reason: z.string().max(1000).optional(),
      },
      makeHandler('apply_cis_remediation')
    ),

    tool(
      'get_fleet_device_stats',
      registryDescription('get_fleet_device_stats'),
      { orgId: uuid.optional(), ...fleetFilterZodShape(), ...pageZodShape(FLEET_SAMPLE_PAGE.defaultLimit, FLEET_SAMPLE_PAGE.maxLimit) },
      makeHandler('get_fleet_device_stats')
    ),

    tool(
      'get_fleet_health',
      registryDescription('get_fleet_health'),
      {
        orgId: uuid.optional(),
        siteId: uuid.optional(),
        scoreRange: z.enum(['critical', 'poor', 'fair', 'good']).optional(),
        trendDirection: z.enum(['improving', 'stable', 'degrading']).optional(),
        issueType: z.enum(['crashes', 'hangs', 'hardware', 'services', 'uptime']).optional(),
        includeTopIssues: z.boolean().optional(),
        ...fleetHealthActionShape,
        ...pageZodShape(15, 100),
      },
      makeHandler('get_fleet_health')
    ),

    // Zod shapes below mirror `toolInputSchemas.get_fleet_findings` /
    // `.analyze_fleet_metrics` (aiToolSchemas.ts) key-for-key — the gate
    // refuses unknown keys (#11861), so a shape that drifts from the enforced
    // schema makes the model's call fail with an unknown-argument error.
    tool(
      'get_fleet_findings',
      registryDescription('get_fleet_findings'),
      {
        kind: z.enum(['metric_anomaly_pattern', 'log_correlation', 'reliability_offenders']).optional(),
        severity: z.enum(['info', 'warning', 'error', 'critical']).optional(),
        status: z.string().max(200).optional(),
        orgId: uuid.optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      makeHandler('get_fleet_findings')
    ),

    tool(
      'analyze_fleet_metrics',
      registryDescription('analyze_fleet_metrics'),
      {
        metricName: z.enum(['cpu_percent', 'ram_percent', 'disk_percent']),
        windowHours: z.number().int().min(1).max(168).optional(),
        topN: z.number().int().min(1).max(50).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('analyze_fleet_metrics')
    ),

    tool(
      'get_invite_funnel',
      registryDescription('get_invite_funnel'),
      {},
      makeHandler('get_invite_funnel')
    ),

    tool(
      'delete_tenant',
      registryDescription('delete_tenant'),
      {
        tenant_id: z.string().guid(),
        confirmation_phrase: z.string().min(1).max(500),
      },
      makeHandler('delete_tenant')
    ),

    tool(
      'file_operations',
      registryDescription('file_operations'),
      {
        deviceId: uuid,
        action: z.enum(['list', 'read', 'write', 'delete', 'mkdir', 'rename']),
        path: z.string().max(4096),
        content: z.string().max(1_000_000).optional(),
        newPath: z.string().max(4096).optional(),
        // #9853: delete only, Tier 3 like every delete. The approval says it
        // cannot be restored.
        permanent: z.boolean().optional(),
      },
      makeHandler('file_operations')
    ),

    tool(
      'analyze_disk_usage',
      registryDescription('analyze_disk_usage'),
      {
        deviceId: uuid,
        refresh: z.boolean().optional(),
        path: z.string().max(4096).optional(),
        maxDepth: z.number().int().min(1).max(64).optional(),
        topFiles: z.number().int().min(1).max(500).optional(),
        topDirs: z.number().int().min(1).max(200).optional(),
        maxEntries: z.number().int().min(1_000).max(25_000_000).optional(),
        workers: z.number().int().min(1).max(32).optional(),
        timeoutSeconds: z.number().int().min(5).max(900).optional(),
        maxCandidates: z.number().int().min(1).max(200).optional(),
      },
      makeHandler('analyze_disk_usage')
    ),

    tool(
      'disk_cleanup',
      registryDescription('disk_cleanup'),
      {
        deviceId: uuid,
        action: z.enum(['preview', 'execute']),
        categories: z.array(z.string()).max(10).optional(),
        paths: z.array(z.string().max(4096)).min(1).max(200).optional(),
        maxCandidates: z.number().int().min(1).max(200).optional(),
        includeReasons: z.boolean().optional(),
      },
      makeHandler('disk_cleanup')
    ),

    tool(
      'system_cleanup',
      registryDescription('system_cleanup'),
      // #10161: the validator's own shape, not a hand-written mirror — the
      // mirror's action enum lagged the registry (no `cancel`).
      inputShape('system_cleanup'),
      makeHandler('system_cleanup')
    ),

    tool(
      'query_audit_log',
      registryDescription('query_audit_log'),
      {
        action: z.string().max(100).optional(),
        resourceType: z.string().max(100).optional(),
        resourceId: uuid.optional(),
        actorType: z.enum(ACTOR_TYPES).optional(),
        hoursBack: z.number().int().min(1).max(168).optional(),
        ...keysetZodShape(25, 100),
        includeDetails: z.boolean().optional(),
      },
      makeHandler('query_audit_log')
    ),

    tool(
      'query_change_log',
      registryDescription('query_change_log'),
      {
        deviceId: uuid.optional(),
        startTime: z.string().datetime({ offset: true }).optional(),
        endTime: z.string().datetime({ offset: true }).optional(),
        changeType: z.enum(['software', 'service', 'startup', 'network', 'scheduled_task', 'user_account', 'hardware', 'os_version']).optional(),
        changeAction: z.enum(['added', 'removed', 'modified', 'updated']).optional(),
        ...keysetZodShape(25, 500),
        includeValues: z.boolean().optional(),
      },
      makeHandler('query_change_log')
    ),

    tool(
      'network_discovery',
      registryDescription('network_discovery'),
      {
        deviceId: uuid,
        subnet: z.string().max(50).regex(/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/, 'Invalid CIDR notation'),
        scanType: z.enum(['ping', 'arp', 'full']).optional(),
      },
      makeHandler('network_discovery')
    ),

    tool(
      'take_screenshot',
      registryDescription('take_screenshot'),
      {
        deviceId: uuid,
        monitor: z.number().int().min(0).max(10).optional(),
      },
      makeHandler('take_screenshot')
    ),

    tool(
      'analyze_screen',
      registryDescription('analyze_screen'),
      {
        deviceId: uuid,
        context: z.string().max(500).optional(),
        monitor: z.number().int().min(0).max(10).optional(),
      },
      makeHandler('analyze_screen')
    ),

    tool(
      'computer_control',
      registryDescription('computer_control'),
      {
        deviceId: uuid,
        action: z.enum(['screenshot', 'left_click', 'right_click', 'middle_click', 'double_click', 'mouse_move', 'scroll', 'key', 'type']),
        x: z.number().int().min(0).max(10000).optional(),
        y: z.number().int().min(0).max(10000).optional(),
        text: z.string().max(1000).optional(),
        key: z.string().max(50).regex(/^[a-zA-Z0-9_]+$/, 'Invalid key name').optional(),
        modifiers: z.array(z.enum(['ctrl', 'alt', 'shift', 'meta'])).max(4).optional(),
        scrollDelta: z.number().int().min(-100).max(100).optional(),
        monitor: z.number().int().min(0).max(10).optional(),
        captureAfter: z.boolean().optional(),
        captureDelayMs: z.number().int().min(0).max(3000).optional(),
      },
      makeHandler('computer_control')
    ),

    tool(
      'send_endpoint_message',
      registryDescription('send_endpoint_message'),
      sendEndpointMessageShape,
      makeHandler('send_endpoint_message')
    ),

    // Fleet orchestration tools

    tool(
      'manage_deployments',
      registryDescription('manage_deployments'),
      {
        action: z.enum(['list', 'get', 'device_status', 'create', 'start', 'pause', 'resume', 'cancel']),
        deploymentId: uuid.optional(),
        status: z.enum(['draft', 'pending', 'running', 'paused', 'completed', 'failed', 'cancelled']).optional(),
        name: z.string().max(200).optional(),
        type: z.string().max(50).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
        targetType: z.string().max(20).optional(),
        targetConfig: z.record(z.string(), z.unknown()).optional(),
        rolloutConfig: z.record(z.string(), z.unknown()).optional(),
        schedule: z.record(z.string(), z.unknown()).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_deployments')
    ),

    tool(
      'manage_patches',
      registryDescription('manage_patches'),
      {
        action: z.enum(['list', 'compliance', 'scan', 'approve', 'decline', 'defer', 'bulk_approve', 'install', 'rollback', 'device_history']),
        patchId: uuid.optional(),
        patchName: z.string().min(1).max(300).optional(),
        patchIds: z.array(uuid).max(50).optional(),
        deviceIds: z.array(uuid).max(50).optional(),
        // #6665: also scopes `list` to one device (pre-existing gap — the
        // handler has read `input.deviceId` for `list` since #2112, but this
        // SDK-chat schema never declared the field, so the chat path silently
        // stripped it before device_history needed it too).
        deviceId: uuid.optional(),
        ringId: uuid.optional(),
        allRings: z.boolean().optional(),
        source: z.enum(['microsoft', 'apple', 'linux', 'third_party', 'custom']).optional(),
        severity: z.enum(['critical', 'important', 'moderate', 'low', 'unknown']).optional(),
        status: z.enum(['pending', 'approved', 'rejected', 'deferred']).optional(),
        resultStatus: z.enum(['pending', 'running', 'queued', 'completed', 'failed', 'skipped']).optional(),
        since: z.string().optional(),
        until: z.string().optional(),
        deferUntil: z.string().optional(),
        notes: z.string().max(1000).optional(),
        configPolicyId: uuid.optional(),
        scheduleFrequency: z.enum(['daily', 'weekly', 'monthly']).optional(),
        scheduleTime: z.string().optional(),
        rebootPolicy: z.enum(['if_required', 'always', 'never']).optional(),
        sources: z.array(z.enum(['os', 'third_party', 'custom'])).optional(),
        ...pageZodShape(25, 100),
        // #10396: install's owner org and the list/compliance narrowing. Not
        // declared here before, so the chat path stripped it.
        orgId: uuid.optional(),
      },
      makeHandler('manage_patches')
    ),

    // Vulnerability management (BE-16). These were registered in the aiTools
    // execution registry + TOOL_TIERS but NEVER given tool() definitions here,
    // so the in-product chat never saw them and routed every CVE question to
    // posture/patch tools (#2605). Descriptions are duplicated here (as for
    // every other tool in this file); aiToolsVulnerability.ts carries the copy
    // served to external MCP clients via getToolDefinitions(). Both are pinned
    // by tests so the CVE vocabulary cannot drift out of either surface.
    tool(
      'get_vulnerability_report',
      registryDescription('get_vulnerability_report'),
      {
        status: z.enum(['open', 'patched', 'mitigated', 'accepted', 'all']).optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
        ...pageZodShape(20, 100),
      },
      makeHandler('get_vulnerability_report')
    ),

    tool(
      'get_device_vulnerabilities',
      registryDescription('get_device_vulnerabilities'),
      {
        deviceId: uuid,
        status: z.enum(['open', 'patched', 'mitigated', 'accepted', 'all']).optional(),
        ...pageZodShape(45, 200),
      },
      makeHandler('get_device_vulnerabilities')
    ),

    tool(
      'remediate_vulnerability',
      registryDescription('remediate_vulnerability'),
      {
        deviceVulnerabilityIds: z.array(uuid).min(1).max(100),
      },
      makeHandler('remediate_vulnerability')
    ),

    tool(
      'manage_groups',
      registryDescription('manage_groups'),
      inputShape('manage_groups'),
      makeHandler('manage_groups')
    ),

    tool(
      'manage_maintenance_windows',
      registryDescription('manage_maintenance_windows'),
      {
        action: z.enum(['list', 'get', 'active_now', 'create', 'update', 'delete']),
        windowId: uuid.optional(),
        name: z.string().max(255).optional(),
        description: z.string().max(2000).optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        timezone: z.string().max(50).optional(),
        recurrence: z.enum(['once', 'daily', 'weekly', 'monthly', 'custom']).optional(),
        recurrenceRule: z.record(z.string(), z.unknown()).optional(),
        targetType: z.string().max(50).optional(),
        siteIds: z.array(uuid).optional(),
        groupIds: z.array(uuid).optional(),
        deviceIds: z.array(uuid).optional(),
        suppressAlerts: z.boolean().optional(),
        suppressPatching: z.boolean().optional(),
        suppressAutomations: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_maintenance_windows')
    ),

    tool(
      'manage_automations',
      registryDescription('manage_automations'),
      {
        action: z.enum(['list', 'get', 'history', 'create', 'update', 'delete', 'enable', 'disable', 'run']),
        automationId: uuid.optional(),
        name: z.string().max(200).optional(),
        description: z.string().max(2000).optional(),
        trigger: z.record(z.string(), z.unknown()).optional(),
        conditions: z.record(z.string(), z.unknown()).optional(),
        actions: z.array(z.record(z.string(), z.unknown())).min(1).max(20).optional(),
        onFailure: z.enum(['stop', 'continue', 'notify']).optional(),
        enabled: z.boolean().optional(),
        triggerType: z.enum(['schedule', 'event', 'webhook', 'manual']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_automations')
    ),

    tool(
      'manage_alert_rules',
      registryDescription('manage_alert_rules'),
      {
        action: z.enum(['list_rules', 'get_rule', 'test_rule', 'list_channels', 'alert_summary']),
        ruleId: uuid.optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_alert_rules')
    ),

    tool(
      'manage_service_monitors',
      registryDescription('manage_service_monitors'),
      {
        action: z.enum(['list']),
        configPolicyId: uuid.optional(),
      },
      makeHandler('manage_service_monitors')
    ),

    tool(
      'generate_report',
      registryDescription('generate_report'),
      {
        action: z.enum(['list', 'generate', 'data', 'create', 'update', 'delete', 'history']),
        reportId: uuid.optional(),
        reportType: z.enum(GENERATE_REPORT_TYPES).optional(),
        name: z.string().max(255).optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        schedule: z.enum(['one_time', 'daily', 'weekly', 'monthly']).optional(),
        format: z.enum(['csv', 'pdf', 'excel']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('generate_report')
    ),

    // Brain device context tools

    tool(
      'get_device_context',
      registryDescription('get_device_context'),
      {
        deviceId: uuid,
        includeResolved: z.boolean().optional().default(false),
      },
      makeHandler('get_device_context')
    ),

    tool(
      'set_device_context',
      registryDescription('set_device_context'),
      setDeviceContextShape,
      makeHandler('set_device_context')
    ),

    tool(
      'resolve_device_context',
      registryDescription('resolve_device_context'),
      {
        contextId: uuid,
      },
      makeHandler('resolve_device_context')
    ),

    // Administrator-approved read-only diagnostic access

    tool(
      'request_diagnostic_access',
      registryDescription('request_diagnostic_access'),
      diagnosticAccessShapes.request_diagnostic_access,
      makeHandler('request_diagnostic_access')
    ),

    tool(
      'list_diagnostic_access_grants',
      registryDescription('list_diagnostic_access_grants'),
      diagnosticAccessShapes.list_diagnostic_access_grants,
      makeHandler('list_diagnostic_access_grants')
    ),

    tool(
      'revoke_diagnostic_access',
      registryDescription('revoke_diagnostic_access'),
      diagnosticAccessShapes.revoke_diagnostic_access,
      makeHandler('revoke_diagnostic_access')
    ),

    tool(
      'diagnostic_list_directory',
      registryDescription('diagnostic_list_directory'),
      diagnosticAccessShapes.diagnostic_list_directory,
      makeHandler('diagnostic_list_directory')
    ),

    tool(
      'diagnostic_read_file',
      registryDescription('diagnostic_read_file'),
      diagnosticAccessShapes.diagnostic_read_file,
      makeHandler('diagnostic_read_file')
    ),

    // Boot performance & startup tools

    tool(
      'analyze_boot_performance',
      registryDescription('analyze_boot_performance'),
      {
        deviceId: uuid,
        bootsBack: z.number().int().min(1).max(30).optional(),
        triggerCollection: z.boolean().optional(),
        includePaths: z.boolean().optional(),
      },
      makeHandler('analyze_boot_performance')
    ),

    tool(
      'manage_startup_items',
      registryDescription('manage_startup_items'),
      {
        deviceId: uuid,
        itemName: z.string().min(1).max(255),
        itemId: z.string().max(512).optional(),
        itemType: z.string().max(64).optional(),
        itemPath: z.string().max(2048).optional(),
        action: z.enum(['disable', 'enable']),
        reason: z.string().max(500).optional(),
      },
      makeHandler('manage_startup_items')
    ),

    // Agent log tools

    tool(
      'search_agent_logs',
      registryDescription('search_agent_logs'),
      {
        // #10396: narrows to one org; omitted = every org the caller reaches.
        orgId: uuid.optional(),
        deviceIds: z.array(uuid).max(50).optional(),
        level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
        component: z.string().max(100).optional(),
        startTime: z.string().datetime({ offset: true }).optional(),
        endTime: z.string().datetime({ offset: true }).optional(),
        message: z.string().max(500).optional(),
        // Full-control W13 (#6783): watchdog logs only, or excluding them.
        source: z.enum(['agent', 'watchdog']).optional(),
        ...keysetZodShape(18, 500),
        includeFields: z.boolean().optional(),
      },
      makeHandler('search_agent_logs')
    ),

    tool(
      'set_agent_log_level',
      registryDescription('set_agent_log_level'),
      {
        deviceId: uuid,
        level: z.enum(['debug', 'info', 'warn', 'error']),
        durationMinutes: z.number().int().min(1).max(1440).optional(),
      },
      makeHandler('set_agent_log_level')
    ),

    tool(
      'capture_agent_pprof',
      registryDescription('capture_agent_pprof'),
      {
        deviceId: uuid,
        profile: z.enum(['heap', 'goroutine', 'all']).optional(),
      },
      makeHandler('capture_agent_pprof')
    ),

    // Event log tools

    tool(
      'search_logs',
      registryDescription('search_logs'),
      inputShape('search_logs'),
      makeHandler('search_logs')
    ),

    tool(
      'export_dataset',
      registryDescription('export_dataset'),
      {
        dataset: z.enum(EXPORT_DATASETS).describe(EXPORT_DATASET_PARAM_DESCRIPTION),
        format: z.enum(['jsonl', 'csv']).optional(),
        filters: z.record(z.string(), z.unknown()).optional().describe(EXPORT_FILTERS_PARAM_DESCRIPTION),
        deviceIds: z.array(z.string()).optional(),
        siteId: z.string().optional(),
        maxRows: z.number().optional(),
      },
      makeHandler('export_dataset')
    ),

    tool(
      'read_artifact',
      registryDescription('read_artifact'),
      {
        handle: z.string().guid().describe('Artifact handle (UUID) from artifact.handle'),
        offset: z.number().int().min(0).optional().describe('Byte offset to start from; pass nextOffset to continue (default 0)'),
        maxChars: z.number().int().min(1).max(6000).optional().describe('Max characters to return (default 4000, max 6000)'),
      },
      makeHandler('read_artifact')
    ),

    tool(
      'workspace_stage',
      registryDescription('workspace_stage'),
      WORKSPACE_MCP_SHAPES.workspace_stage,
      makeHandler('workspace_stage')
    ),

    tool(
      'workspace_run',
      registryDescription('workspace_run'),
      WORKSPACE_MCP_SHAPES.workspace_run,
      makeHandler('workspace_run')
    ),

    tool(
      'workspace_collect',
      registryDescription('workspace_collect'),
      WORKSPACE_MCP_SHAPES.workspace_collect,
      makeHandler('workspace_collect')
    ),

    tool(
      'workspace_cancel',
      registryDescription('workspace_cancel'),
      WORKSPACE_MCP_SHAPES.workspace_cancel,
      makeHandler('workspace_cancel')
    ),

    tool(
      'get_log_trends',
      registryDescription('get_log_trends'),
      {
        timeRange: z.object({
          start: z.string().datetime({ offset: true }),
          end: z.string().datetime({ offset: true }),
        }).optional(),
        groupBy: z.enum(['level', 'source', 'device', 'category']).optional(),
        minLevel: z.enum(['info', 'warning', 'error', 'critical']).optional(),
        source: z.string().max(255).optional(),
        deviceIds: z.array(uuid).max(500).optional(),
        siteIds: z.array(uuid).max(500).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        includeTimeline: z.boolean().optional(),
      },
      makeHandler('get_log_trends')
    ),

    tool(
      'detect_log_correlations',
      registryDescription('detect_log_correlations'),
      {
        orgId: uuid.optional(),
        pattern: z.string().min(1).max(1000),
        isRegex: z.boolean().optional(),
        timeWindow: z.number().int().min(30).max(86_400).optional(),
        minDevices: z.number().int().min(1).max(200).optional(),
        minOccurrences: z.number().int().min(1).max(50_000).optional(),
      },
      makeHandler('detect_log_correlations')
    ),

    // Configuration policy tools

    tool(
      'list_configuration_policies',
      registryDescription('list_configuration_policies'),
      {
        status: z.enum(['active', 'inactive', 'archived']).optional(),
        ...pageZodShape(20, 100),
      },
      makeHandler('list_configuration_policies')
    ),

    tool(
      'get_effective_configuration',
      registryDescription('get_effective_configuration'),
      {
        deviceId: uuid,
        featureType: z.enum(CONFIG_FEATURE_TYPES).optional(),
        includeSettings: z.boolean().optional(),
      },
      makeHandler('get_effective_configuration')
    ),

    tool(
      'preview_configuration_change',
      registryDescription('preview_configuration_change'),
      {
        deviceId: uuid,
        add: z.array(z.object({
          configPolicyId: uuid,
          level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
          targetId: uuid,
          priority: z.number().int().optional(),
        })).optional(),
        remove: z.array(uuid).optional(),
      },
      makeHandler('preview_configuration_change')
    ),

    tool(
      'apply_configuration_policy',
      registryDescription('apply_configuration_policy'),
      {
        configPolicyId: uuid,
        level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
        targetId: uuid,
        priority: z.number().int().min(0).max(1000).optional(),
      },
      makeHandler('apply_configuration_policy')
    ),

    tool(
      'remove_configuration_policy_assignment',
      registryDescription('remove_configuration_policy_assignment'),
      {
        assignmentId: uuid,
      },
      makeHandler('remove_configuration_policy_assignment')
    ),

    tool(
      'get_configuration_policy',
      registryDescription('get_configuration_policy'),
      {
        policyId: uuid,
      },
      makeHandler('get_configuration_policy')
    ),

    tool(
      'manage_configuration_policy',
      registryDescription('manage_configuration_policy'),
      {
        action: z.enum(['create', 'update', 'activate', 'deactivate', 'delete']),
        policyId: uuid.optional(),
        name: z.string().max(255).optional(),
        description: z.string().max(2000).optional(),
        status: z.enum(['active', 'inactive', 'archived']).optional(),
        // Shared with toolInputSchemas (#11432): the SDK drops any key this shape lacks.
        ...configPolicyOwnerShape,
      },
      makeHandler('manage_configuration_policy')
    ),

    tool(
      'configuration_policy_compliance',
      registryDescription('configuration_policy_compliance'),
      {
        action: z.enum(['summary', 'status']),
        policyId: uuid.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('configuration_policy_compliance')
    ),

    tool(
      'manage_policy_feature_link',
      registryDescription('manage_policy_feature_link'),
      {
        action: z.enum(['add', 'update', 'remove', 'list', 'describe']),
        // Conditional requirements are enforced by toolInputSchemas at dispatch.
        configPolicyId: uuid.optional(),
        featureLinkId: uuid.optional(),
        featureType: z.enum(CONFIG_FEATURE_TYPES).optional(),
        featurePolicyId: uuid.optional().nullable(),
        inlineSettings: z.record(z.string(), z.unknown()).optional().nullable(),
      },
      makeHandler('manage_policy_feature_link')
    ),

    // Policy prerequisite tools — the standalone policies a feature link points
    // at via `featurePolicyId`. The system prompt's "create a configuration
    // policy" workflow routes through these, so they have to reach the model.

    tool(
      'manage_update_rings',
      registryDescription('manage_update_rings'),
      {
        action: z.enum(['list', 'get', 'create', 'update']),
        ringId: uuid.optional(),
        name: z.string().min(1).max(255).optional(),
        description: z.string().max(2000).optional(),
        deferralDays: z.number().int().min(0).max(365).optional(),
        deadlineDays: z.number().int().min(0).max(365).optional(),
        gracePeriodHours: z.number().int().min(0).max(168).optional(),
        categories: z.array(z.string().max(100)).max(50).optional(),
        excludeCategories: z.array(z.string().max(100)).max(50).optional(),
        // `patch_policies.sources` is deprecated (#3150) — never advertised to
        // the model; the handler ignores it and `get` strips it from responses.
        autoApprove: z.record(z.string(), z.unknown()).optional(),
        appRules: z.array(z.object({
          source: z.enum(['third_party', 'custom', 'linux']),
          packageId: z.string().min(1).max(256),
          action: z.enum(['block', 'pin']),
          pinnedVersion: z.string().min(1).max(64).optional(),
          displayName: z.string().max(255).optional(),
        })).max(200).optional().describe(
          'Per-app block/pin rules on the ring; pin requires pinnedVersion. Overrides manual approvals in patch jobs. Update replaces the list.'
        ),
        featureUpdates: z.object({
          mode: z.enum(['block', 'allow', 'pin']),
          product: z.enum(['windows-11', 'windows-10']).optional(),
          targetVersion: z.string().min(4).max(4).optional(),
        }).optional().describe(
          'Windows feature releases: block (default), allow newest, or pin (product + targetVersion like "25H2"; sets the WUfB target-release policy).'
        ),
        holdFailingVersions: z.boolean().optional().describe('Hold an app version that fails on devices (default true).'),
        restorePreviousOnMissing: z.boolean().optional().describe('Reinstall the previous version if an update removes the app (default true).'),
        enabled: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_update_rings')
    ),

    tool(
      'manage_software_policies',
      registryDescription('manage_software_policies'),
      {
        action: z.enum(['list', 'get', 'create', 'update']),
        policyId: uuid.optional(),
        ownerScope: z.enum(['organization', 'partner']).optional(),
        name: z.string().min(1).max(200).optional(),
        description: z.string().max(2000).optional(),
        mode: z.enum(['allowlist', 'blocklist', 'audit']).optional(),
        rules: z.record(z.string(), z.unknown()).optional(),
        enforceMode: z.boolean().optional(),
        remediationOptions: z.record(z.string(), z.unknown()).optional(),
        isActive: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_software_policies')
    ),

    tool(
      'manage_peripheral_policies',
      registryDescription('manage_peripheral_policies'),
      {
        action: z.enum(['list', 'get', 'create', 'update']),
        policyId: uuid.optional(),
        name: z.string().min(1).max(200).optional(),
        deviceClass: z.enum(peripheralDeviceClassEnum.enumValues).optional(),
        // Named `action_type` (not `action`) by the tool definition so it does
        // not collide with the action multiplexer above.
        action_type: z.enum(peripheralPolicyActionEnum.enumValues).optional(),
        exceptions: z.array(z.record(z.string(), z.unknown())).max(200).optional(),
        isActive: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_peripheral_policies')
    ),

    // Spec 2026-09-23 W01 (#6755): read-only, previously registered but
    // untiered. Security and compliance reads. Shape derived from
    // toolInputSchemas (W01-D7).
    tool(
      'get_software_compliance',
      registryDescription('get_software_compliance'),
      inputShape('get_software_compliance'),
      makeHandler('get_software_compliance')
    ),

    tool(
      'query_compliance_policies',
      registryDescription('query_compliance_policies'),
      inputShape('query_compliance_policies'),
      makeHandler('query_compliance_policies')
    ),

    tool(
      'get_elevation_history',
      registryDescription('get_elevation_history'),
      inputShape('get_elevation_history'),
      makeHandler('get_elevation_history')
    ),

    tool(
      'get_peripheral_activity',
      registryDescription('get_peripheral_activity'),
      inputShape('get_peripheral_activity'),
      makeHandler('get_peripheral_activity')
    ),

    tool(
      'get_user_risk_scores',
      registryDescription('get_user_risk_scores'),
      inputShape('get_user_risk_scores'),
      makeHandler('get_user_risk_scores')
    ),

    tool(
      'get_user_risk_detail',
      registryDescription('get_user_risk_detail'),
      inputShape('get_user_risk_detail'),
      makeHandler('get_user_risk_detail')
    ),

    // Spec 2026-09-23 W06 (#6776): PSA configuration + ticket operations. Classes live in
    // aiGuardrails (W06 class review): partner-wide config and customer-visible forms supervised,
    // hard deletes four-eyes. The shapes are the toolInputSchemas entries (inputShape).

    tool(
      'manage_ticket_config',
      registryDescription('manage_ticket_config'),
      inputShape('manage_ticket_config'),
      makeHandler('manage_ticket_config')
    ),

    tool(
      'manage_ticket_checklist_templates',
      registryDescription('manage_ticket_checklist_templates'),
      inputShape('manage_ticket_checklist_templates'),
      makeHandler('manage_ticket_checklist_templates')
    ),

    tool(
      'manage_ticket_inbox',
      registryDescription('manage_ticket_inbox'),
      inputShape('manage_ticket_inbox'),
      makeHandler('manage_ticket_inbox')
    ),

    tool(
      'manage_ticket_attachments',
      registryDescription('manage_ticket_attachments'),
      inputShape('manage_ticket_attachments'),
      makeHandler('manage_ticket_attachments')
    ),

    tool(
      'manage_ticket_forms',
      registryDescription('manage_ticket_forms'),
      inputShape('manage_ticket_forms'),
      makeHandler('manage_ticket_forms')
    ),

    tool(
      'manage_ticket_response_templates',
      registryDescription('manage_ticket_response_templates'),
      inputShape('manage_ticket_response_templates'),
      makeHandler('manage_ticket_response_templates')
    ),

    tool(
      'manage_time_suggestions',
      registryDescription('manage_time_suggestions'),
      inputShape('manage_time_suggestions'),
      makeHandler('manage_time_suggestions')
    ),

    // Spec 2026-09-23 W07 (#6777): alert correlation + signal triage. Classes live in aiGuardrails.
    tool(
      'get_alert_correlations',
      registryDescription('get_alert_correlations'),
      inputShape('get_alert_correlations'),
      makeHandler('get_alert_correlations')
    ),

    tool(
      'manage_alert_correlations',
      registryDescription('manage_alert_correlations'),
      inputShape('manage_alert_correlations'),
      makeHandler('manage_alert_correlations')
    ),

    tool(
      'manage_device_anomalies',
      registryDescription('manage_device_anomalies'),
      inputShape('manage_device_anomalies'),
      makeHandler('manage_device_anomalies')
    ),

    tool(
      'reliability_feedback',
      registryDescription('reliability_feedback'),
      inputShape('reliability_feedback'),
      makeHandler('reliability_feedback')
    ),

    // Spec 2026-09-23 W08 (#6778): network topology. Classes live in aiGuardrails.
    tool(
      'get_topology_graph',
      registryDescription('get_topology_graph'),
      inputShape('get_topology_graph'),
      makeHandler('get_topology_graph')
    ),

    tool(
      'run_topology_diagnostic',
      registryDescription('run_topology_diagnostic'),
      inputShape('run_topology_diagnostic'),
      makeHandler('run_topology_diagnostic')
    ),

    tool(
      'manage_topology_manual',
      registryDescription('manage_topology_manual'),
      inputShape('manage_topology_manual'),
      makeHandler('manage_topology_manual')
    ),

    tool(
      'manage_topology_monitoring',
      registryDescription('manage_topology_monitoring'),
      inputShape('manage_topology_monitoring'),
      makeHandler('manage_topology_monitoring')
    ),

    tool(
      'manage_topology_templates',
      registryDescription('manage_topology_templates'),
      inputShape('manage_topology_templates'),
      makeHandler('manage_topology_templates')
    ),

    tool(
      'apply_topology_template',
      registryDescription('apply_topology_template'),
      inputShape('apply_topology_template'),
      makeHandler('apply_topology_template')
    ),

    // Spec 2026-09-23 W09 (#6779): SNMP + network monitoring. Classes live in aiGuardrails.
    tool(
      'manage_snmp_templates',
      registryDescription('manage_snmp_templates'),
      inputShape('manage_snmp_templates'),
      makeHandler('manage_snmp_templates')
    ),

    tool(
      'get_snmp_metrics',
      registryDescription('get_snmp_metrics'),
      inputShape('get_snmp_metrics'),
      makeHandler('get_snmp_metrics')
    ),

    tool(
      'probe_network_asset',
      registryDescription('probe_network_asset'),
      inputShape('probe_network_asset'),
      makeHandler('probe_network_asset')
    ),

    tool(
      'manage_known_guests',
      registryDescription('manage_known_guests'),
      inputShape('manage_known_guests'),
      makeHandler('manage_known_guests')
    ),

    tool(
      'get_unifi_status',
      registryDescription('get_unifi_status'),
      inputShape('get_unifi_status'),
      makeHandler('get_unifi_status')
    ),

    tool(
      'trigger_unifi_sync',
      registryDescription('trigger_unifi_sync'),
      inputShape('trigger_unifi_sync'),
      makeHandler('trigger_unifi_sync')
    ),

    // Spec 2026-09-23 W10 (#6780): AI-agent reads. All tier 1; operator-task reads are denied to headless agents.
    tool(
      'get_device_ai_activity',
      registryDescription('get_device_ai_activity'),
      inputShape('get_device_ai_activity'),
      makeHandler('get_device_ai_activity')
    ),

    tool(
      'list_operator_tasks',
      registryDescription('list_operator_tasks'),
      inputShape('list_operator_tasks'),
      makeHandler('list_operator_tasks')
    ),

    tool(
      'get_operator_task',
      registryDescription('get_operator_task'),
      inputShape('get_operator_task'),
      makeHandler('get_operator_task')
    ),

    tool(
      'list_ai_agent_schedules',
      registryDescription('list_ai_agent_schedules'),
      inputShape('list_ai_agent_schedules'),
      makeHandler('list_ai_agent_schedules')
    ),

    tool(
      'list_fleet_designs',
      registryDescription('list_fleet_designs'),
      inputShape('list_fleet_designs'),
      makeHandler('list_fleet_designs')
    ),

    tool(
      'get_fleet_design',
      registryDescription('get_fleet_design'),
      inputShape('get_fleet_design'),
      makeHandler('get_fleet_design')
    ),

    // Spec 2026-09-23 W11 (#6781): security policy tools. Reads are tier 1; writes are classed in aiGuardrails; access
    // reviews and PAM rules are agent-human-only.
    tool(
      'get_security_compliance',
      registryDescription('get_security_compliance'),
      inputShape('get_security_compliance'),
      makeHandler('get_security_compliance')
    ),

    tool(
      'manage_security_recommendations',
      registryDescription('manage_security_recommendations'),
      inputShape('manage_security_recommendations'),
      makeHandler('manage_security_recommendations')
    ),

    tool(
      'manage_access_reviews',
      registryDescription('manage_access_reviews'),
      inputShape('manage_access_reviews'),
      makeHandler('manage_access_reviews')
    ),

    tool(
      'manage_audit_baselines',
      registryDescription('manage_audit_baselines'),
      inputShape('manage_audit_baselines'),
      makeHandler('manage_audit_baselines')
    ),

    tool(
      'manage_compliance_policies',
      registryDescription('manage_compliance_policies'),
      inputShape('manage_compliance_policies'),
      makeHandler('manage_compliance_policies')
    ),

    tool(
      'manage_security_policies',
      registryDescription('manage_security_policies'),
      inputShape('manage_security_policies'),
      makeHandler('manage_security_policies')
    ),

    tool(
      'manage_recovery_keys',
      registryDescription('manage_recovery_keys'),
      inputShape('manage_recovery_keys'),
      makeHandler('manage_recovery_keys')
    ),

    tool(
      'manage_pam_rules',
      registryDescription('manage_pam_rules'),
      inputShape('manage_pam_rules'),
      makeHandler('manage_pam_rules')
    ),

    // Spec 2026-09-23 W12 (#6782): software, fleet-finding and custom-field tools. Reads are tier 1; writes are classed
    // in aiGuardrails; bootstrap_homebrew is agent-human-only.
    tool(
      'manage_software_catalog',
      registryDescription('manage_software_catalog'),
      inputShape('manage_software_catalog'),
      makeHandler('manage_software_catalog')
    ),

    tool(
      'search_packages',
      registryDescription('search_packages'),
      inputShape('search_packages'),
      makeHandler('search_packages')
    ),

    tool(
      'manage_software_deployments',
      registryDescription('manage_software_deployments'),
      inputShape('manage_software_deployments'),
      makeHandler('manage_software_deployments')
    ),

    tool(
      'get_device_software',
      registryDescription('get_device_software'),
      inputShape('get_device_software'),
      makeHandler('get_device_software')
    ),

    tool(
      'manage_device_software',
      registryDescription('manage_device_software'),
      inputShape('manage_device_software'),
      makeHandler('manage_device_software')
    ),

    tool(
      'manage_software_inventory',
      registryDescription('manage_software_inventory'),
      inputShape('manage_software_inventory'),
      makeHandler('manage_software_inventory')
    ),

    tool(
      'bootstrap_homebrew',
      registryDescription('bootstrap_homebrew'),
      inputShape('bootstrap_homebrew'),
      makeHandler('bootstrap_homebrew')
    ),

    tool(
      'manage_fleet_findings',
      registryDescription('manage_fleet_findings'),
      inputShape('manage_fleet_findings'),
      makeHandler('manage_fleet_findings')
    ),

    tool(
      'manage_custom_fields',
      registryDescription('manage_custom_fields'),
      inputShape('manage_custom_fields'),
      makeHandler('manage_custom_fields')
    ),

    // Spec 2026-09-23 W13 (#6783, PR A): device inventory reads and per-device records. Reads are tier 1; writes
    // are classed in aiGuardrails; manage_device_function:set is agent-human-only.
    tool(
      'get_device_events',
      registryDescription('get_device_events'),
      inputShape('get_device_events'),
      makeHandler('get_device_events')
    ),

    tool(
      'get_device_health',
      registryDescription('get_device_health'),
      inputShape('get_device_health'),
      makeHandler('get_device_health')
    ),

    tool(
      'get_process_samples',
      registryDescription('get_process_samples'),
      inputShape('get_process_samples'),
      makeHandler('get_process_samples')
    ),

    tool(
      'get_management_posture',
      registryDescription('get_management_posture'),
      inputShape('get_management_posture'),
      makeHandler('get_management_posture')
    ),

    tool(
      'manage_device_function',
      registryDescription('manage_device_function'),
      inputShape('manage_device_function'),
      makeHandler('manage_device_function')
    ),

    tool(
      'manage_device_links',
      registryDescription('manage_device_links'),
      inputShape('manage_device_links'),
      makeHandler('manage_device_links')
    ),

    tool(
      'manage_manual_assets',
      registryDescription('manage_manual_assets'),
      inputShape('manage_manual_assets'),
      makeHandler('manage_manual_assets')
    ),

    tool(
      'manage_device_warranty',
      registryDescription('manage_device_warranty'),
      inputShape('manage_device_warranty'),
      makeHandler('manage_device_warranty')
    ),

    // Spec 2026-09-23 W13 (#6783, PR B): event-log query / get_event, tenant-variable writes and support-session end
    // are supervised; tenant-variable writes are agent-human-only.
    tool(
      'browse_device_event_log',
      registryDescription('browse_device_event_log'),
      inputShape('browse_device_event_log'),
      makeHandler('browse_device_event_log')
    ),

    tool(
      'manage_tenant_variables',
      registryDescription('manage_tenant_variables'),
      inputShape('manage_tenant_variables'),
      makeHandler('manage_tenant_variables')
    ),

    tool(
      'manage_support_sessions',
      registryDescription('manage_support_sessions'),
      inputShape('manage_support_sessions'),
      makeHandler('manage_support_sessions')
    ),

    // Spec 2026-09-23 W14 (#6784, PR A): billing lifecycle. Writes are supervised (org-owned template drafts tier 2);
    // template and signed-agreement writes are agent-human-only.
    tool(
      'manage_billing_profiles',
      registryDescription('manage_billing_profiles'),
      inputShape('manage_billing_profiles'),
      makeHandler('manage_billing_profiles')
    ),

    tool(
      'manage_billing_settings',
      registryDescription('manage_billing_settings'),
      inputShape('manage_billing_settings'),
      makeHandler('manage_billing_settings')
    ),

    tool(
      'manage_contract_templates',
      registryDescription('manage_contract_templates'),
      inputShape('manage_contract_templates'),
      makeHandler('manage_contract_templates')
    ),

    tool(
      'manage_contract_documents',
      registryDescription('manage_contract_documents'),
      inputShape('manage_contract_documents'),
      makeHandler('manage_contract_documents')
    ),

    tool(
      'get_device_billing',
      registryDescription('get_device_billing'),
      inputShape('get_device_billing'),
      makeHandler('get_device_billing')
    ),

    // Spec 2026-09-23 W14 PR B (#6784): QuickBooks / Xero sync. Pushes are four-eyes and agent-human-only.
    tool(
      'manage_accounting_sync',
      registryDescription('manage_accounting_sync'),
      inputShape('manage_accounting_sync'),
      makeHandler('manage_accounting_sync')
    ),

    // Spec 2026-09-23 W04 (#6758): security, incident and device-operation writes.
    // Classes live in aiGuardrails (W04 class review); every device write is
    // supervised, remote sessions and elevation requests four-eyes.

    tool(
      'execute_containment',
      registryDescription('execute_containment'),
      inputShape('execute_containment'),
      makeHandler('execute_containment')
    ),

    // Network-isolation W13 (#10101): four-eyes; runs only as an approved
    // release carrying the effect-digest binding (aiToolsIncident.ts).
    tool(
      'release_containment',
      registryDescription('release_containment'),
      inputShape('release_containment'),
      makeHandler('release_containment')
    ),

    tool(
      'create_incident',
      registryDescription('create_incident'),
      inputShape('create_incident'),
      makeHandler('create_incident')
    ),

    tool(
      'collect_evidence',
      registryDescription('collect_evidence'),
      inputShape('collect_evidence'),
      makeHandler('collect_evidence')
    ),

    tool(
      'request_elevation',
      registryDescription('request_elevation'),
      inputShape('request_elevation'),
      makeHandler('request_elevation')
    ),

    tool(
      'revoke_elevation',
      registryDescription('revoke_elevation'),
      inputShape('revoke_elevation'),
      makeHandler('revoke_elevation')
    ),

    tool(
      'create_remote_session',
      registryDescription('create_remote_session'),
      inputShape('create_remote_session'),
      makeHandler('create_remote_session')
    ),

    tool(
      'manage_processes',
      registryDescription('manage_processes'),
      inputShape('manage_processes'),
      makeHandler('manage_processes')
    ),

    tool(
      'manage_scheduled_tasks',
      registryDescription('manage_scheduled_tasks'),
      inputShape('manage_scheduled_tasks'),
      makeHandler('manage_scheduled_tasks')
    ),

    tool(
      'registry_operations',
      registryDescription('registry_operations'),
      inputShape('registry_operations'),
      makeHandler('registry_operations')
    ),

    tool(
      'trigger_agent_restart',
      registryDescription('trigger_agent_restart'),
      inputShape('trigger_agent_restart'),
      makeHandler('trigger_agent_restart')
    ),

    tool(
      'trigger_agent_upgrade',
      registryDescription('trigger_agent_upgrade'),
      inputShape('trigger_agent_upgrade'),
      makeHandler('trigger_agent_upgrade')
    ),

    tool(
      'manage_software_policy',
      registryDescription('manage_software_policy'),
      inputShape('manage_software_policy'),
      makeHandler('manage_software_policy')
    ),

    tool(
      'manage_peripheral_policy',
      registryDescription('manage_peripheral_policy'),
      inputShape('manage_peripheral_policy'),
      makeHandler('manage_peripheral_policy')
    ),

    tool(
      'remediate_sensitive_data',
      registryDescription('remediate_sensitive_data'),
      inputShape('remediate_sensitive_data'),
      makeHandler('remediate_sensitive_data')
    ),

    tool(
      'remediate_software_violation',
      registryDescription('remediate_software_violation'),
      inputShape('remediate_software_violation'),
      makeHandler('remediate_software_violation')
    ),

    tool(
      'assign_security_training',
      registryDescription('assign_security_training'),
      inputShape('assign_security_training'),
      makeHandler('assign_security_training')
    ),

    tool(
      'configure_network_baseline',
      registryDescription('configure_network_baseline'),
      inputShape('configure_network_baseline'),
      makeHandler('configure_network_baseline')
    ),

    tool(
      'acknowledge_network_device',
      registryDescription('acknowledge_network_device'),
      inputShape('acknowledge_network_device'),
      makeHandler('acknowledge_network_device')
    ),

    tool(
      'manage_backup_configs',
      registryDescription('manage_backup_configs'),
      {
        action: z.enum(['list', 'get', 'create', 'update']),
        configId: uuid.optional(),
        name: z.string().min(1).max(200).optional(),
        type: z.enum(['file', 'system_image', 'database', 'application']).optional(),
        provider: z.enum(['s3', 'local']).optional(),
        providerConfig: z.record(z.string(), z.unknown()).optional(),
        schedule: z.record(z.string(), z.unknown()).optional(),
        retention: z.record(z.string(), z.unknown()).optional(),
        compression: z.boolean().optional(),
        encryption: z.boolean().optional(),
        isActive: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_backup_configs')
    ),

    // Spec 2026-09-23 W01 (#6755): read-only reads, previously registered but
    // untiered (the since-deleted KNOWN_MISSING_TOOL_TIERS list, #3300).
    // Backup, Hyper-V, MSSQL, vault, SLA and
    // C2C reads. Shape derived from toolInputSchemas (W01-D7).
    tool(
      'get_backup_status',
      registryDescription('get_backup_status'),
      inputShape('get_backup_status'),
      makeHandler('get_backup_status')
    ),

    tool(
      'browse_snapshots',
      registryDescription('browse_snapshots'),
      inputShape('browse_snapshots'),
      makeHandler('browse_snapshots')
    ),

    tool(
      'get_vm_restore_estimate',
      registryDescription('get_vm_restore_estimate'),
      inputShape('get_vm_restore_estimate'),
      makeHandler('get_vm_restore_estimate')
    ),

    tool(
      'query_mssql_instances',
      registryDescription('query_mssql_instances'),
      inputShape('query_mssql_instances'),
      makeHandler('query_mssql_instances')
    ),

    tool(
      'get_mssql_backup_status',
      registryDescription('get_mssql_backup_status'),
      inputShape('get_mssql_backup_status'),
      makeHandler('get_mssql_backup_status')
    ),

    tool(
      'query_hyperv_vms',
      registryDescription('query_hyperv_vms'),
      inputShape('query_hyperv_vms'),
      makeHandler('query_hyperv_vms')
    ),

    tool(
      'get_hyperv_vm_details',
      registryDescription('get_hyperv_vm_details'),
      inputShape('get_hyperv_vm_details'),
      makeHandler('get_hyperv_vm_details')
    ),

    tool(
      'get_vault_status',
      registryDescription('get_vault_status'),
      inputShape('get_vault_status'),
      makeHandler('get_vault_status')
    ),

    tool(
      'query_backup_sla',
      registryDescription('query_backup_sla'),
      inputShape('query_backup_sla'),
      makeHandler('query_backup_sla')
    ),

    tool(
      'get_sla_breaches',
      registryDescription('get_sla_breaches'),
      inputShape('get_sla_breaches'),
      makeHandler('get_sla_breaches')
    ),

    tool(
      'get_sla_compliance_report',
      registryDescription('get_sla_compliance_report'),
      inputShape('get_sla_compliance_report'),
      makeHandler('get_sla_compliance_report')
    ),

    tool(
      'query_c2c_jobs',
      registryDescription('query_c2c_jobs'),
      inputShape('query_c2c_jobs'),
      makeHandler('query_c2c_jobs')
    ),

    tool(
      'search_c2c_items',
      registryDescription('search_c2c_items'),
      inputShape('search_c2c_items'),
      makeHandler('search_c2c_items')
    ),

    // Spec 2026-09-23 W03 (#6757): backup, DR and virtualization writes.
    // Classes live in aiGuardrails (W03 class review); every restore and DR
    // execution is four-eyes, every trigger supervised.

    tool(
      'trigger_backup',
      registryDescription('trigger_backup'),
      inputShape('trigger_backup'),
      makeHandler('trigger_backup')
    ),

    tool(
      'trigger_hyperv_backup',
      registryDescription('trigger_hyperv_backup'),
      inputShape('trigger_hyperv_backup'),
      makeHandler('trigger_hyperv_backup')
    ),

    tool(
      'trigger_mssql_backup',
      registryDescription('trigger_mssql_backup'),
      inputShape('trigger_mssql_backup'),
      makeHandler('trigger_mssql_backup')
    ),

    tool(
      'trigger_vault_sync',
      registryDescription('trigger_vault_sync'),
      inputShape('trigger_vault_sync'),
      makeHandler('trigger_vault_sync')
    ),

    tool(
      'trigger_c2c_sync',
      registryDescription('trigger_c2c_sync'),
      inputShape('trigger_c2c_sync'),
      makeHandler('trigger_c2c_sync')
    ),

    tool(
      'verify_mssql_backup',
      registryDescription('verify_mssql_backup'),
      inputShape('verify_mssql_backup'),
      makeHandler('verify_mssql_backup')
    ),

    tool(
      'restore_snapshot',
      registryDescription('restore_snapshot'),
      inputShape('restore_snapshot'),
      makeHandler('restore_snapshot')
    ),

    tool(
      'restore_as_vm',
      registryDescription('restore_as_vm'),
      inputShape('restore_as_vm'),
      makeHandler('restore_as_vm')
    ),

    tool(
      'restore_hyperv_vm',
      registryDescription('restore_hyperv_vm'),
      inputShape('restore_hyperv_vm'),
      makeHandler('restore_hyperv_vm')
    ),

    tool(
      'restore_mssql_database',
      registryDescription('restore_mssql_database'),
      inputShape('restore_mssql_database'),
      makeHandler('restore_mssql_database')
    ),

    tool(
      'restore_c2c_items',
      registryDescription('restore_c2c_items'),
      inputShape('restore_c2c_items'),
      makeHandler('restore_c2c_items')
    ),

    tool(
      'instant_boot_vm',
      registryDescription('instant_boot_vm'),
      inputShape('instant_boot_vm'),
      makeHandler('instant_boot_vm')
    ),

    tool(
      'manage_hyperv_vm',
      registryDescription('manage_hyperv_vm'),
      inputShape('manage_hyperv_vm'),
      makeHandler('manage_hyperv_vm')
    ),

    tool(
      'manage_hyperv_checkpoints',
      registryDescription('manage_hyperv_checkpoints'),
      inputShape('manage_hyperv_checkpoints'),
      makeHandler('manage_hyperv_checkpoints')
    ),

    tool(
      'manage_dr_plan',
      registryDescription('manage_dr_plan'),
      inputShape('manage_dr_plan'),
      makeHandler('manage_dr_plan')
    ),

    tool(
      'execute_dr_plan',
      registryDescription('execute_dr_plan'),
      inputShape('execute_dr_plan'),
      makeHandler('execute_dr_plan')
    ),

    tool(
      'manage_backup_profiles',
      registryDescription('manage_backup_profiles'),
      inputShape('manage_backup_profiles'),
      makeHandler('manage_backup_profiles')
    ),

    tool(
      'manage_backup_verification',
      registryDescription('manage_backup_verification'),
      inputShape('manage_backup_verification'),
      makeHandler('manage_backup_verification')
    ),

    tool(
      'get_vss_status',
      registryDescription('get_vss_status'),
      inputShape('get_vss_status'),
      makeHandler('get_vss_status')
    ),

    tool(
      'list_bmr_recoveries',
      registryDescription('list_bmr_recoveries'),
      inputShape('list_bmr_recoveries'),
      makeHandler('list_bmr_recoveries')
    ),

    tool(
      'get_backup_health',
      registryDescription('get_backup_health'),
      inputShape('get_backup_health'),
      makeHandler('get_backup_health')
    ),

    tool(
      'manage_c2c_configs',
      registryDescription('manage_c2c_configs'),
      inputShape('manage_c2c_configs'),
      makeHandler('manage_c2c_configs')
    ),

    tool(
      'configure_backup_sla',
      registryDescription('configure_backup_sla'),
      inputShape('configure_backup_sla'),
      makeHandler('configure_backup_sla')
    ),

    tool(
      'configure_vault',
      registryDescription('configure_vault'),
      inputShape('configure_vault'),
      makeHandler('configure_vault')
    ),

    // Playbook tools

    tool(
      'list_playbooks',
      registryDescription('list_playbooks'),
      {
        category: z.enum(['disk', 'service', 'memory', 'patch', 'security', 'all']).optional(),
        includeSteps: z.boolean().optional(),
        ...pageZodShape(25, 100),
      },
      makeHandler('list_playbooks')
    ),

    tool(
      'execute_playbook',
      registryDescription('execute_playbook'),
      {
        playbookId: uuid,
        deviceId: uuid,
        variables: z.record(z.string(), z.unknown()).optional(),
        context: z.record(z.string(), z.unknown()).optional(),
      },
      makeHandler('execute_playbook')
    ),

    tool(
      'get_playbook_history',
      registryDescription('get_playbook_history'),
      {
        deviceId: uuid.optional(),
        playbookId: uuid.optional(),
        status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'rolled_back', 'cancelled']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('get_playbook_history')
    ),

    // Monitoring tools

    tool(
      'query_monitors',
      registryDescription('query_monitors'),
      {
        status: z.enum(['online', 'offline', 'degraded', 'unknown']).optional(),
        monitorType: z.string().max(50).optional(),
        isActive: z.boolean().optional(),
        search: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('query_monitors')
    ),

    tool(
      'list_network_assets',
      registryDescription('list_network_assets'),
      {
        orgId: z.string().guid().optional(),
        siteId: z.string().guid().optional(),
        approvalStatus: z.enum(['pending', 'approved', 'dismissed']).optional(),
        assetType: z.enum(['workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown', 'website', 'service']).optional(),
        linkedDeviceId: z.string().guid().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      makeHandler('list_network_assets')
    ),

    tool(
      'get_network_asset',
      registryDescription('get_network_asset'),
      { assetId: z.string().guid() },
      makeHandler('get_network_asset')
    ),

    // W01 (spec §4.4) — the only read that answers "is this printer/switch up"
    // with the SOURCE and AGE of the evidence. Declared here as well as in
    // TOOL_TIERS: a tier without a tool() declaration is allowlisted but
    // uncallable (#2605).
    tool(
      'get_network_asset_reachability',
      registryDescription('get_network_asset_reachability'),
      {
        asset_id: uuid,
      },
      makeHandler('get_network_asset_reachability')
    ),

    // M3 Task 6 (M3-D12) — bounded topology port history and link health.
    tool(
      'get_interface_history',
      registryDescription('get_interface_history'),
      {
        site_id: uuid,
        interface_id: uuid,
        series: z.array(z.enum(TOPOLOGY_INTERFACE_METRIC_SERIES)).min(1).max(4),
        from: z.string().datetime(),
        to: z.string().datetime(),
        resolution: z.enum(['auto', 'raw', '5m', '1h']).optional(),
        max_buckets: z.number().int().min(1).max(120).optional(),
      },
      makeHandler('get_interface_history')
    ),
    tool(
      'get_link_health',
      registryDescription('get_link_health'),
      {
        site_id: uuid,
        relationship_id: uuid,
      },
      makeHandler('get_link_health')
    ),
    // M3 Task 10 — cautious incident impact and bounded topology change history.
    tool(
      'get_topology_impact',
      registryDescription('get_topology_impact'),
      {
        site_id: uuid,
        subject_kind: z.enum(['node', 'relationship']),
        subject_id: uuid,
        window_minutes: z.number().int().min(1).max(30).optional(),
        graph_revision: z.string().regex(/^(0|[1-9]\d*)$/).optional(),
      },
      makeHandler('get_topology_impact')
    ),
    tool(
      'get_recent_network_changes',
      registryDescription('get_recent_network_changes'),
      {
        site_id: uuid,
        since: z.string().datetime(),
        until: z.string().datetime(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(2048).optional(),
      },
      makeHandler('get_recent_network_changes')
    ),
    // M3-D12 (#5999): bounded, read-only recurring monitoring status for one
    // site. Arming is human-only and has no tool.
    tool(
      'get_topology_monitoring_status',
      registryDescription('get_topology_monitoring_status'),
      {
        site_id: uuid,
      },
      makeHandler('get_topology_monitoring_status')
    ),
    // M4 Task 1 (#6000) — bounded topology reads under the M4-D1 site pin.
    tool(
      'get_topology',
      registryDescription('get_topology'),
      {
        site_id: uuid,
        view: z.enum(['overview', 'physical', 'logical']).optional(),
        focus_node_id: uuid.optional(),
        graph_revision: z.string().regex(/^(0|[1-9]\d{0,19})$/).optional(),
        limit: z.number().int().min(1).max(150).optional(),
      },
      makeHandler('get_topology')
    ),
    tool(
      'get_link_evidence',
      registryDescription('get_link_evidence'),
      {
        site_id: uuid,
        relationship_id: uuid,
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(2048).optional(),
      },
      makeHandler('get_link_evidence')
    ),
    tool(
      'get_diagnostic_run',
      registryDescription('get_diagnostic_run'),
      {
        site_id: uuid,
        run_id: uuid,
      },
      makeHandler('get_diagnostic_run')
    ),
    // M4 Task 4 (#6000) — same strict shape as aiToolSchemasTopology.ts.
    tool(
      'diagnose_connectivity',
      registryDescription('diagnose_connectivity'),
      {
        site_id: uuid,
        subject: z.object({ kind: z.enum(['node', 'relationship', 'destination']), id: uuid }).strict(),
        recipe_id: z.enum(['gateway_basic', 'dns_basic', 'internet_basic', 'target_connectivity', 'trace_route']),
        recipe_version: z.literal(1),
        graph_revision: z.string().regex(/^(0|[1-9]\d*)$/),
        origin_device_id: uuid.optional(),
        context_key: z.string().min(1).max(255).optional(),
        family: z.enum(['ipv4', 'ipv6']).optional(),
        proposal_expires_at: z.string().datetime().optional(),
      },
      makeHandler('diagnose_connectivity')
    ),

    tool(
      'manage_monitors',
      registryDescription('manage_monitors'),
      {
        action: z.enum(['get', 'create', 'update', 'delete']),
        monitorId: uuid.optional(),
        name: z.string().max(255).optional(),
        monitorType: z.enum(['icmp_ping', 'tcp_port', 'http_check', 'dns_check']).optional(),
        target: z.string().max(500).optional(),
        pollingInterval: z.number().int().min(10).max(86400).optional(),
        timeout: z.number().int().min(1).max(120).optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        isActive: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('manage_monitors')
    ),

    // Monitor definition episode activity / escalation reset (#5290 W03).
    tool(
      'get_monitor_activity',
      registryDescription('get_monitor_activity'),
      {
        monitorId: uuid,
        deviceId: uuid.optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      makeHandler('get_monitor_activity')
    ),

    tool(
      'reset_monitor_escalation',
      registryDescription('reset_monitor_escalation'),
      {
        monitorId: uuid,
        deviceId: uuid,
      },
      makeHandler('reset_monitor_escalation')
    ),

    // Monitor definition authoring (#6669). `definition` stays an open record
    // here: the handler deep-validates it with createMonitorDefinitionSchema /
    // updateMonitorDefinitionSchema and returns the first issue to the model.
    tool(
      'manage_monitor_definitions',
      registryDescription('manage_monitor_definitions'),
      {
        action: z.enum(['describe', 'create', 'update', 'delete', 'enable', 'disable', 'attach', 'detach']),
        kind: monitorKindSchema.optional(),
        monitorId: uuid.optional(),
        definition: z.record(z.string(), z.unknown()).optional(),
        configPolicyId: uuid.optional(),
        attachmentId: uuid.optional(),
        enabled: z.boolean().optional(),
        overrides: z.record(z.string(), z.unknown()).nullable().optional(),
      },
      makeHandler('manage_monitor_definitions')
    ),

    tool(
      'get_service_monitoring_status',
      registryDescription('get_service_monitoring_status'),
      {
        action: z.enum(['status', 'summary', 'results', 'known_services']),
        deviceId: uuid.optional(),
        watchType: z.enum(['service', 'process']).optional(),
        name: z.string().max(255).optional(),
        since: z.string().datetime({ offset: true }).optional(),
        until: z.string().datetime({ offset: true }).optional(),
        search: z.string().max(255).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      makeHandler('get_service_monitoring_status')
    ),

    // Org lifecycle tools (issue #2366) — new-customer intake (org → site → quote)

    tool(
      'list_remediation_suggestions',
      registryDescription('list_remediation_suggestions'),
      {
        orgId: z.string().guid().optional(),
        sourceType: z.enum(['alert', 'anomaly', 'correlation', 'rca']).optional(),
        sourceId: z.string().min(1).max(255).optional(),
        deviceId: z.string().guid().optional(),
        status: z.enum(['all', 'suggested', 'accepted', 'edited', 'rejected', 'executed', 'failed']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('list_remediation_suggestions')
    ),

    tool(
      'find_proven_fixes',
      registryDescription('find_proven_fixes'),
      {
        alertId: z.string().guid().optional(),
        anomalyEpisodeId: z.string().guid().optional(),
        deviceId: z.string().guid().optional(),
        problem: fixProblemSchema.optional(),
        limit: z.number().int().min(1).max(20).optional(),
      },
      makeHandler('find_proven_fixes')
    ),

    tool(
      'list_incidents',
      registryDescription('list_incidents'),
      {
        orgId: z.string().guid().optional(),
        status: z.enum(['detected', 'analyzing', 'contained', 'recovering', 'closed']).optional(),
        severity: z.enum(['p1', 'p2', 'p3', 'p4']).optional(),
        classification: z.string().max(40).optional(),
        assignedTo: z.string().guid().optional(),
        startDate: z.string().datetime({ offset: true }).optional(),
        endDate: z.string().datetime({ offset: true }).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('list_incidents')
    ),

    // Spec 2026-09-23 W01 (#6755) follow-up: read-only, previously registered
    // but untiered. Shape derived from toolInputSchemas (W01-D7).
    tool(
      'query_custom_fields',
      registryDescription('query_custom_fields'),
      inputShape('query_custom_fields'),
      makeHandler('query_custom_fields')
    ),

    tool(
      'get_sensitive_data_overview',
      registryDescription('get_sensitive_data_overview'),
      inputShape('get_sensitive_data_overview'),
      makeHandler('get_sensitive_data_overview')
    ),

    tool(
      'query_vaults',
      registryDescription('query_vaults'),
      inputShape('query_vaults'),
      makeHandler('query_vaults')
    ),

    tool(
      'query_backups',
      registryDescription('query_backups'),
      inputShape('query_backups'),
      makeHandler('query_backups')
    ),

    tool(
      'get_executive_summary',
      registryDescription('get_executive_summary'),
      inputShape('get_executive_summary'),
      makeHandler('get_executive_summary')
    ),

    tool(
      'query_c2c_connections',
      registryDescription('query_c2c_connections'),
      inputShape('query_c2c_connections'),
      makeHandler('query_c2c_connections')
    ),

    tool(
      'query_dr_plans',
      registryDescription('query_dr_plans'),
      inputShape('query_dr_plans'),
      makeHandler('query_dr_plans')
    ),

    tool(
      'get_dr_plan_details',
      registryDescription('get_dr_plan_details'),
      inputShape('get_dr_plan_details'),
      makeHandler('get_dr_plan_details')
    ),

    tool(
      'get_dr_execution_status',
      registryDescription('get_dr_execution_status'),
      inputShape('get_dr_execution_status'),
      makeHandler('get_dr_execution_status')
    ),

    tool(
      'get_incident_timeline',
      registryDescription('get_incident_timeline'),
      inputShape('get_incident_timeline'),
      makeHandler('get_incident_timeline')
    ),

    tool(
      'generate_incident_report',
      registryDescription('generate_incident_report'),
      inputShape('generate_incident_report'),
      makeHandler('generate_incident_report')
    ),

    tool(
      'query_psa_status',
      registryDescription('query_psa_status'),
      inputShape('query_psa_status'),
      makeHandler('query_psa_status')
    ),

    tool(
      'get_compliance_status',
      registryDescription('get_compliance_status'),
      inputShape('get_compliance_status'),
      makeHandler('get_compliance_status')
    ),

    // Spec 2026-09-23 W01 (#6755): read-only, previously registered but
    // untiered. Monitoring, analytics and network reads. Shape
    // derived from toolInputSchemas (W01-D7).
    tool(
      'query_analytics',
      registryDescription('query_analytics'),
      inputShape('query_analytics'),
      makeHandler('query_analytics')
    ),

    tool(
      'list_monitors',
      registryDescription('list_monitors'),
      inputShape('list_monitors'),
      makeHandler('list_monitors')
    ),

    tool(
      'get_monitor',
      registryDescription('get_monitor'),
      inputShape('get_monitor'),
      makeHandler('get_monitor')
    ),

    tool(
      'get_ip_history',
      registryDescription('get_ip_history'),
      inputShape('get_ip_history'),
      makeHandler('get_ip_history')
    ),

    tool(
      'get_network_changes',
      registryDescription('get_network_changes'),
      inputShape('get_network_changes'),
      makeHandler('get_network_changes')
    ),

    tool(
      'list_ai_agents', registryDescription('list_ai_agents'),
      { includeDisabled: z.boolean().optional(), ...pageZodShape(25, 100) },
      makeHandler('list_ai_agents')
    ),
    tool(
      'list_ai_agent_runs', registryDescription('list_ai_agent_runs'),
      {
        agentId: z.string().guid().optional(), orgId: z.string().guid().optional(),
        status: z.enum(AI_AGENT_RUN_STATUSES).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      makeHandler('list_ai_agent_runs')
    ),
    tool(
      'get_ai_agent_run', registryDescription('get_ai_agent_run'),
      { runId: z.string().guid() },
      makeHandler('get_ai_agent_run')
    ),

    tool(
      'list_sites',
      registryDescription('list_sites'),
      {
        orgId: z.string().guid().optional(),
        search: z.string().max(255).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('list_sites')
    ),
    tool(
      'get_site',
      registryDescription('get_site'),
      { siteId: z.string().guid() },
      makeHandler('get_site')
    ),

    tool(
      'list_org_contacts',
      registryDescription('list_org_contacts'),
      {
        orgId: z.string().guid(),
        siteId: z.union([z.literal('none'), z.string().guid()]).optional(),
        role: z.string().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      },
      makeHandler('list_org_contacts')
    ),

    tool(
      'list_organizations',
      registryDescription('list_organizations'),
      {
        search: z.string().max(255).optional(),
        ...pageZodShape(25, 100),
      },
      makeHandler('list_organizations')
    ),

    tool(
      'manage_organizations',
      registryDescription('manage_organizations'),
      {
        action: z.enum(['create_org', 'update_org', 'create_site', 'add_contact']),
        orgId: uuid.optional(),
        name: z.string().max(255).optional(),
        status: z.enum(['active', 'suspended', 'trial', 'churned']).optional(),
        address: z.record(z.string(), z.unknown()).optional(),
        email: z.string().email().max(255).optional(),
        siteId: uuid.optional(),
        phone: z.string().max(64).optional(),
        mobile: z.string().max(64).optional(),
        title: z.string().max(255).optional(),
        roles: z.array(z.enum(CONTACT_ROLES)).optional(),
        isPrimary: z.boolean().optional(),
      },
      makeHandler('manage_organizations')
    ),

    tool(
      'manage_ai_agents',
      registryDescription('manage_ai_agents'),
      {
        action: z.enum(['authorize_supervised_key']),
        kind: z.enum(AI_AGENT_ACTING_KINDS),
        opKey: z.string().min(3).max(120),
        // Required, and re-checked against the intent's own org at creation and
        // again at execution. It is here so the approval can PIN this org's
        // authorized-key list (services/actionIntents/effectDigest.ts), not so
        // a caller can choose a target.
        orgId: uuid,
        // #12956 W03a: no `lane`. A Wisp promotion is requested only through
        // the promote route; the key is validated for that route's intent
        // (aiToolSchemas.ts) and never offered to a model.
      },
      makeHandler('manage_ai_agents')
    ),

    // Billing, quoting, catalog and contract tools (#3156). Identical failure
    // mode to the vulnerability tools above (#2605): all eleven were registered
    // in the aiTools execution registry (aiToolsBilling / aiToolsQuotes /
    // aiToolsCatalog / aiToolsContracts) and served to EXTERNAL MCP clients via
    // getToolDefinitions(), but had no tool() declaration here — so the
    // in-product chat never saw them and answered "I don't have an invoicing
    // tool". Worse, #3130 had already added the nine reads to
    // TIER2_READONLY_TOOLS, an allowlist that is only consulted on the chat
    // path (aiAgentSdk.ts), making it entirely inert.
    //
    // Descriptions are duplicated here, as for every other tool in this file;
    // the aiTools* modules keep the canonical copy served to external MCP.
    // Input shapes mirror toolInputSchemas (aiToolSchemas.ts) exactly — that is
    // the gate executeTool validates against, and a key the model is told to
    // send but Zod does not know is refused as an unknown argument (#11861).

    tool(
      'list_invoices',
      registryDescription('list_invoices'),
      {
        orgId: uuid.optional(),
        status: z.enum(INVOICE_STATUSES).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('list_invoices')
    ),

    tool(
      'get_invoice',
      registryDescription('get_invoice'),
      // W14 (#6784): lineId / limit / cursor (billed devices) — the toolInputSchemas shape.
      inputShape('get_invoice'),
      makeHandler('get_invoice')
    ),

    tool(
      'manage_invoices',
      registryDescription('manage_invoices'),
      {
        action: z.enum([
          'create_draft', 'add_manual_line', 'add_catalog_line', 'add_bundle_line', 'add_contract_line',
          'update_line', 'remove_line', 'update_header', 'delete_draft',
          'assemble_from_org', 'assemble_from_ticket', 'refresh_time_lines',
          'issue', 'void', 'record_payment', 'void_payment', 'create_pay_link',
        ]),
        orgId: uuid.optional(),
        siteId: uuid.optional(),
        invoiceId: uuid.optional(),
        lineId: uuid.optional(),
        paymentId: uuid.optional(),
        catalogItemId: uuid.optional(),
        bundleId: uuid.optional(),
        contractId: uuid.optional(),
        contractLineId: uuid.optional(),
        ticketId: uuid.optional(),
        quantity: z.number().optional(),
        notes: z.string().optional(),
        termsAndConditions: z.string().optional(),
        reason: z.string().optional(),
        reissue: z.boolean().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        line: z.record(z.string(), z.unknown()).optional(),
        patch: z.record(z.string(), z.unknown()).optional(),
        payment: z.record(z.string(), z.unknown()).optional(),
      },
      makeHandler('manage_invoices')
    ),

    tool(
      'list_quotes',
      registryDescription('list_quotes'),
      {
        orgId: uuid.optional(),
        status: z.enum(['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'superseded']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('list_quotes')
    ),
    tool(
      'manage_quotes',
      registryDescription('manage_quotes'),
      inputShape('manage_quotes'),
      makeHandler('manage_quotes')
    ),
    tool(
      'manage_billing_catalog',
      registryDescription('manage_billing_catalog'),
      inputShape('manage_billing_catalog'),
      makeHandler('manage_billing_catalog')
    ),

    tool(
      'get_quote',
      // Single source of truth: the registry definition (aiToolsQuotes.ts) carries
      // the pagination guidance, so the MCP description can't drift from it.
      registryDescription('get_quote'),
      {
        quoteId: uuid,
        // Large quotes exceed the MCP output cap — let the model page the content
        // blocks or fetch a metadata-only overview (#3485). Must mirror the
        // canonical get_quote schema in aiToolSchemas.ts.
        blocksOffset: z.number().int().min(0).optional(),
        blocksLimit: z.number().int().min(1).max(100).optional(),
        includeBlockContent: z.boolean().optional(),
      },
      makeHandler('get_quote')
    ),

    tool(
      'list_contracts',
      registryDescription('list_contracts'),
      // W14 (#6784): view / cursor (currency mismatches) — the toolInputSchemas shape.
      inputShape('list_contracts'),
      makeHandler('list_contracts')
    ),

    tool(
      'get_contract',
      registryDescription('get_contract'),
      // W14 (#6784): periodId (period outcome) — the toolInputSchemas shape.
      inputShape('get_contract'),
      makeHandler('get_contract')
    ),

    tool(
      'list_org_documents',
      registryDescription('list_org_documents'),
      {
        orgId: uuid,
        category: z.enum(['baseline', 'runbook', 'policy', 'evidence', 'report', 'export', 'other']).optional(),
        includeSuperseded: z.boolean().optional(),
        includeDetails: z.boolean().optional(),
        ...pageZodShape(15, 100),
      },
      makeHandler('list_org_documents')
    ),

    tool(
      'manage_org_documents',
      registryDescription('manage_org_documents'),
      {
        action: z.enum(['update_metadata', 'set_portal_visibility', 'supersede']),
        orgId: uuid,
        documentId: uuid.optional(),
        supersedesDocumentId: uuid.optional(),
        portalVisible: z.boolean().optional(),
        patch: z.record(z.string(), z.unknown()).optional(),
      },
      makeHandler('manage_org_documents')
    ),

    tool('get_pax8_status', registryDescription('get_pax8_status'), pax8ToolSchemas.get_pax8_status.shape,
      makeHandler('get_pax8_status')),
    tool('search_pax8_products', registryDescription('search_pax8_products'), pax8ToolSchemas.search_pax8_products.shape,
      makeHandler('search_pax8_products')),
    tool('manage_pax8_subscriptions', registryDescription('manage_pax8_subscriptions'), pax8ToolSchemas.manage_pax8_subscriptions.shape,
      makeHandler('manage_pax8_subscriptions')),
    tool('manage_pax8_orders', registryDescription('manage_pax8_orders'), pax8ToolSchemas.manage_pax8_orders.shape,
      makeHandler('manage_pax8_orders')),
    tool('get_org_summary', registryDescription('get_org_summary'), orgAdminToolSchemas.get_org_summary.shape,
      makeHandler('get_org_summary')),
    tool('get_account_readiness', registryDescription('get_account_readiness'), orgAdminToolSchemas.get_account_readiness.shape,
      makeHandler('get_account_readiness')),
    tool('get_audit_retention', registryDescription('get_audit_retention'), orgAdminToolSchemas.get_audit_retention.shape,
      makeHandler('get_audit_retention')),
    tool('list_portal_users', registryDescription('list_portal_users'), orgAdminToolSchemas.list_portal_users.shape,
      makeHandler('list_portal_users')),
    tool('list_users', registryDescription('list_users'), orgAdminToolSchemas.list_users.shape,
      makeHandler('list_users')),
    tool('get_user', registryDescription('get_user'), orgAdminToolSchemas.get_user.shape,
      makeHandler('get_user')),
    tool('list_roles', registryDescription('list_roles'), orgAdminToolSchemas.list_roles.shape,
      makeHandler('list_roles')),
    tool('manage_org_portal_settings', registryDescription('manage_org_portal_settings'),
      orgAdminWriteToolSchemas.manage_org_portal_settings.shape,
      makeHandler('manage_org_portal_settings')),
    tool('manage_report_recipients', registryDescription('manage_report_recipients'),
      orgAdminWriteToolSchemas.manage_report_recipients.shape,
      makeHandler('manage_report_recipients')),
    tool('run_patch_plan', registryDescription('run_patch_plan'), aiAgentLaunchToolSchemas.run_patch_plan.shape,
      makeHandler('run_patch_plan')),
    tool('create_operator_task', registryDescription('create_operator_task'), aiAgentLaunchToolSchemas.create_operator_task.shape,
      makeHandler('create_operator_task')),
    tool('manage_ai_agent_schedules', registryDescription('manage_ai_agent_schedules'), aiAgentScheduleToolSchemas.manage_ai_agent_schedules.shape,
      makeHandler('manage_ai_agent_schedules')),
    tool('manage_fleet_designs', registryDescription('manage_fleet_designs'), fleetDesignToolSchemas.manage_fleet_designs.shape,
      makeHandler('manage_fleet_designs')),
    tool(
      'manage_contracts',
      registryDescription('manage_contracts'),
      // Inline (aiToolsContracts.registryParity reads this enum from source); W14 PR B (#6784) adds
      // preview_invoice / generate_invoice and generate_invoice's assertions, as toolInputSchemas.
      {
        action: z.enum([
          'create_draft',
          'update',
          'delete_draft',
          'add_line',
          'remove_line',
          'update_line',
          'activate',
          'pause',
          'resume',
          'cancel',
          'preview_invoice',
          'generate_invoice',
        ]),
        contractId: uuid.optional(),
        lineId: uuid.optional(),
        input: z.record(z.string(), z.unknown()).optional(),
        line: z.record(z.string(), z.unknown()).optional(),
        patch: z.record(z.string(), z.unknown()).optional(),
        periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        expectedTotal: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).optional(),
        autoIssue: z.boolean().optional(),
        expectedRecipients: z.array(z.string().max(320)).max(20).optional(),
      },
      makeHandler('manage_contracts')
    ),

    tool(
      'list_deliverables',
      registryDescription('list_deliverables'),
      {
        orgId: uuid,
        contractId: uuid.optional(),
        includeInactive: z.boolean().optional(),
        occurrencesFor: uuid.optional(),
        includeDetails: z.boolean().optional(),
        ...pageZodShape(15, 100),
      },
      makeHandler('list_deliverables')
    ),

    tool(
      'list_deliverable_templates',
      registryDescription('list_deliverable_templates'),
      { orgId: uuid.optional(), includeDetails: z.boolean().optional(), ...pageZodShape(4, 50) },
      makeHandler('list_deliverable_templates')
    ),

    tool(
      'manage_deliverables',
      registryDescription('manage_deliverables'),
      {
        action: z.enum(['create', 'update', 'deactivate', 'deliver', 'waive', 'reopen', 'reschedule', 'link_evidence', 'apply_template']),
        orgId: uuid.optional(),
        deliverableId: uuid.optional(),
        occurrenceId: uuid.optional(),
        setId: uuid.optional(),
        contractId: uuid.optional(),
        effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        ownerUserId: uuid.optional(),
        input: z.record(z.string(), z.unknown()).optional(),
        patch: z.record(z.string(), z.unknown()).optional(),
        note: z.string().max(4000).optional(),
        reason: z.string().max(2000).optional(),
        dueAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        reportRunId: uuid.optional(),
        documentId: uuid.optional(),
      },
      makeHandler('manage_deliverables')
    ),

    tool(
      'manage_key_dates',
      registryDescription('manage_key_dates'),
      {
        action: z.enum(['list', 'create', 'update', 'delete']),
        orgId: uuid,
        keyDateId: uuid.optional(),
        input: z.record(z.string(), z.unknown()).optional(),
        patch: z.record(z.string(), z.unknown()).optional(),
      },
      makeHandler('manage_key_dates')
    ),

    tool(
      'search_catalog',
      registryDescription('search_catalog'),
      {
        search: z.string().optional(),
        itemType: z.enum(['hardware', 'software', 'service']).optional(),
        isBundle: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      makeHandler('search_catalog')
    ),

    tool(
      'get_catalog_item',
      registryDescription('get_catalog_item'),
      {
        catalogItemId: uuid,
      },
      makeHandler('get_catalog_item')
    ),

    tool(
      'lookup_distributor_product',
      registryDescription('lookup_distributor_product'),
      {
        query: z.string().min(1).max(40),
      },
      makeHandler('lookup_distributor_product')
    ),

    // Microsoft 365 typed Graph read-query tools (Task 9) — registered as
    // standard AiTools in the shared aiTools map (aiToolsM365.ts's
    // registerM365Tools), so unlike the session-bound M365 helpdesk tools
    // below they're wired the same way as list_organizations: a plain
    // makeHandler() -> executeTool() delegation, no session/Delegant binding.
    // Only visible to the model when the organization's M365 Graph read
    // integration is configured — executeM365ReadAction (Task 8) refuses
    // otherwise, so no separate gating list is needed here.

    tool(
      'm365_query_users',
      registryDescription('m365_query_users'),
      {
        mode: z.enum(['list', 'get']),
        search: z.string().max(120).optional(),
        userIdOrUpn: z.string().min(1).max(320).optional(),
        accountEnabled: z.boolean().optional(),
        department: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_users')
    ),

    tool(
      'm365_query_signins',
      registryDescription('m365_query_signins'),
      {
        userPrincipalName: z.string().min(1).max(320).optional(),
        sinceHours: z.number().int().min(1).max(168).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_signins')
    ),

    tool(
      'm365_query_intune_devices',
      registryDescription('m365_query_intune_devices'),
      {
        mode: z.enum(['list', 'get']),
        // Named intuneDeviceId (not deviceId) — this is a foreign Microsoft
        // Graph/Intune managed-device id, unrelated to Breeze's own `devices`
        // table. See the matching comment in aiToolsM365.ts.
        intuneDeviceId: z.string().min(1).max(300).optional(),
        complianceState: z.enum(['compliant', 'noncompliant', 'inGracePeriod', 'unknown']).optional(),
        operatingSystem: z.enum(['Windows', 'macOS', 'iOS', 'Android', 'Linux']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_intune_devices')
    ),

    tool(
      'm365_query_groups',
      registryDescription('m365_query_groups'),
      {
        mode: z.enum(['list', 'get', 'members']),
        groupId: z.string().min(1).max(300).optional(),
        search: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_groups')
    ),

    tool(
      'm365_query_org',
      registryDescription('m365_query_org'),
      {
        include: z.enum(['profile', 'licenses']),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_org')
    ),

    tool(
      'm365_query_sites',
      registryDescription('m365_query_sites'),
      {
        mode: z.enum(['list', 'get']),
        search: z.string().max(120).optional(),
        siteId: z.string().min(1).max(300).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('m365_query_sites')
    ),

    // CIPP deep-data read tools — the MSP-managed counterpart to the m365_query_*
    // family above. Same wiring: registered in the shared `aiTools` map
    // (aiToolsCipp.ts's registerCippTools), so a plain makeHandler() ->
    // executeTool() delegation with no session or tenant binding. All four are
    // read-only, which is what makes them agent-reachable without an allowlist
    // entry (aiGuardrails gates mutations, not Tier-1 reads).
    tool(
      'cipp_query_groups',
      registryDescription('cipp_query_groups'),
      {
        search: z.string().max(255).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('cipp_query_groups')
    ),

    tool(
      'cipp_query_licenses',
      registryDescription('cipp_query_licenses'),
      {
        search: z.string().max(255).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('cipp_query_licenses')
    ),

    tool(
      'cipp_query_devices',
      registryDescription('cipp_query_devices'),
      {
        search: z.string().max(255).optional(),
        complianceState: z.string().max(100).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('cipp_query_devices')
    ),

    tool(
      'cipp_query_mfa',
      registryDescription('cipp_query_mfa'),
      {
        search: z.string().max(255).optional(),
        mfaEnabled: z.boolean().optional(),
        adminsOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        orgId: uuid.optional(),
      },
      makeHandler('cipp_query_mfa')
    ),

    // Action Plan tool (for action_plan and hybrid_plan modes)
    tool(
      'propose_action_plan',
      SESSION_TOOL_DESCRIPTIONS.propose_action_plan,
      {
        title: z.string().min(1).max(255),
        steps: z.array(z.object({
          toolName: z.string(),
          input: z.record(z.string(), z.unknown()),
          reasoning: z.string().max(500),
        })).min(1).max(20),
      },
      lateBound(({ getActiveSession }) => async (args: ProposeActionPlanArgs, extra?: unknown) => {
        const session = getActiveSession?.();
        if (!session) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ error: 'No active session' }) }], isError: true };
        }
        // #12938: every outcome is recorded before the SDK sees it, so the
        // dropped-call fallback (#3094) never reads a decided plan as a call
        // rejected before it ran.
        let result: SdkToolResult;
        try {
          result = await proposeActionPlan(session, args);
        } catch (err) {
          // A throw is recorded as the call's error result like any other
          // failure, rather than left for the fallback to report.
          console.error('[AI-SDK] propose_action_plan failed:', err);
          captureException(err instanceof Error ? err : new Error(String(err)));
          result = {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: 'The action plan failed. Nothing was run; try again.' }) }],
            isError: true,
          };
        }
        // Bounded and never thrown, like safePostToolUse: the bookkeeping must
        // not change or delay the result the model gets.
        try {
          await withToolTimeout(
            recordPlanToolResult(session, result, sdkToolUseIdFromExtra(extra)),
            POST_TOOL_USE_TIMEOUT_MS,
            `postToolUse:${PLAN_APPROVAL_TOOL_NAME}`,
          );
        } catch (err) {
          console.error(`[AI-SDK] Recording the ${PLAN_APPROVAL_TOOL_NAME} result failed:`, err instanceof Error ? err.message : err);
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
        return result;
      })
    ),

    // Trust Center W2 (Ruling 15): read-only; never creates the draft page.
    tool(
      'get_trust_page_status',
      registryDescription('get_trust_page_status'),
      {
        orgId: uuid.describe('Organization UUID'),
      },
      makeHandler('get_trust_page_status')
    ),

    // #9763: read-only; exactly one of tab / field (validateToolInput enforces it).
    tool(
      'get_partner_settings_inheritance',
      registryDescription('get_partner_settings_inheritance'),
      {
        tab: z.enum(CATALOG_TAB_KEYS).optional().describe('Partner settings tab to summarize (omit when field is set)'),
        field: z.string().max(128).optional().describe('Setting id from a tab result (omit when tab is set)'),
        bucket: z.enum(PARTNER_SETTINGS_INHERITANCE_BUCKETS).optional().describe('field: which count to list (default ownValue)'),
        cursor: z.string().max(2048).optional().describe('field: nextCursor from the previous page'),
        limit: z.number().int().min(1).max(PARTNER_SETTINGS_INHERITANCE_MAX_LIMIT).optional().describe(`Max organizations per page, with field (default ${PARTNER_SETTINGS_INHERITANCE_MAX_LIMIT}, max ${PARTNER_SETTINGS_INHERITANCE_MAX_LIMIT})`),
      },
      makeHandler('get_partner_settings_inheritance')
    ),

    // #8973 W4 (spec §5.7): read-only business-hours calendars; writes stay human-only.
    tool(
      'list_business_calendars',
      registryDescription('list_business_calendars'),
      {
        orgId: uuid.optional().describe("Only this organization's calendars plus its partner-wide ones (UUID)"),
        includeArchived: z.boolean().optional().describe('Include archived calendars (default false)'),
        limit: z.number().int().min(1).max(100).optional().describe('Max calendars (default 50, max 100)'),
      },
      makeHandler('list_business_calendars')
    ),

    // #8883 W5: ticket routing rules. Writes are Tier 3 supervised and the
    // partner-wide capability gate lives in the service.
    tool(
      'list_ticket_routing_rules',
      registryDescription('list_ticket_routing_rules'),
      {
        orgId: uuid.optional().describe("Only this organization's rules plus the partner-wide ones that apply to it (UUID)"),
        limit: z.number().int().min(0).max(200).optional().describe('Max rules (default 100, max 200)'),
      },
      makeHandler('list_ticket_routing_rules')
    ),

    tool(
      'test_ticket_routing_rule',
      registryDescription('test_ticket_routing_rule'),
      {
        orgId: uuid.describe('Organization the sample ticket belongs to (UUID)'),
        source: z.enum(['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist']).describe('Ticket source'),
        subject: z.string().min(1).max(255).describe('Sample ticket subject (max 255)'),
        requesterEmail: z.string().max(320).nullable().describe('Requester email, or null when unknown'),
        categoryId: uuid.optional().describe('Category already on the ticket (UUID, optional)'),
        priority: z.enum(['low', 'normal', 'high', 'urgent']).optional().describe('Priority already on the ticket (optional)'),
      },
      makeHandler('test_ticket_routing_rule')
    ),

    tool(
      'manage_ticket_routing_rules',
      registryDescription('manage_ticket_routing_rules'),
      ticketRoutingManageShape,
      makeHandler('manage_ticket_routing_rules')
    ),

    // Microsoft 365 helpdesk tools (session-aware; the customer tenant is bound
    // to the active AI session). Only advertised when the Delegant integration
    // is configured — see m365ToolDefinitions. Routed through
    // makeSessionAwareHandler so they get the SAME enforcement as every other
    // tool: onPreToolUse (TOOL_TIERS gate, guardrails, RBAC, rate limits, tier-3
    // approval) and onPostToolUse (ai_tool_executions persistence +
    // delegant_tool_call_id correlation).
    ...m365ToolTemplates(),
    // AI script authoring — behind BREEZE_AI_SCRIPT_AUTHORING_ENABLED (see the
    // factory for why registration stays unconditional but exposure does not).
    ...scriptProposalToolTemplates(),
    // Tool Catalog W03 (#5218) — behind FLOWS_ENABLED (see the factory).
    ...flowToolTemplates(),
    // Wisp W03 memory — behind wispEnabled() (see the factory).
    ...wispMemoryToolTemplates(),
    // Wisp W05a concerns/watches — behind wispEnabled() (see the factory).
    ...wispConcernToolTemplates(),
    // Wisp W08 link_entity / list_links — behind wispEnabled() (see the factory).
    ...wispLinkToolTemplates(),
    // Wisp check-in timers — behind wispEnabled() (see the factory).
    ...wispCheckInToolTemplates(),
    // Wisp W07 launch_specialist — behind wispEnabled() (see the factory).
    ...wispSpecialistToolTemplates(),
    // Google Workspace helpdesk tools (gated on GOOGLE_WORKSPACE_ENABLED + a
    // per-org connection). Same enforcement path as every other tool.
    ...googleToolTemplates(),

    // Chat background launches are disabled pending delegated authorization design (#6086).

  ];

  return tools as SdkTool[];
}

/**
 * A-W02: the registry is the single source of truth for tool-search
 * metadata. Re-declare each tool through the SDK's public extras parameter
 * so it writes `_meta['anthropic/searchHint']` and
 * `_meta['anthropic/alwaysLoad']`. Every declaration must have a registry hint.
 */
export function attachRegistryMeta(def: SdkTool): SdkTool {
  const searchHint = getToolSearchHint(def.name);
  if (!searchHint) {
    throw new Error(`[attachRegistryMeta] no registry searchHint for tool "${def.name}"`);
  }
  return tool(def.name, def.description, def.inputSchema, def.handler, {
    annotations: def.annotations,
    searchHint,
    alwaysLoad: getToolAlwaysLoad(def.name),
  }) as SdkTool;
}

/**
 * Creates an SDK MCP server instance with all Breeze tools.
 * Auth context is fetched lazily via the getAuth thunk so all tool handlers
 * see the latest org-scoped access even when the session is reused.
 * Optional postToolUse callback fires after every tool execution for persistence/audit.
 *
 * `options.onlyTools` (F2 fix, P2-1 second live check): the SDK's
 * `allowedTools` (set by the caller on `query()`) only gates PERMISSION to
 * call a tool — it does not stop that tool's full JSON schema from being
 * sent to the model every turn. Registering the whole ~200-tool registry
 * unconditionally, as this function used to do, meant every turn of every
 * run (verdict runs included, despite being restricted to 4-5 tools by
 * `allowedTools`) paid the token cost of every tool definition — a single
 * verdict turn cost 9¢ (run `59fb933c-…`, `turn_count=1`). When
 * `onlyTools` is set, the registry `tools` array is filtered down to just
 * those bare names BEFORE `createSdkMcpServer` is called, so the SERVER
 * itself only advertises the pinned subset. `extraTools` are always
 * included regardless of `onlyTools` — they're never part of the registry
 * `tools` array (outcome tools in particular are deliberately absent from
 * `TOOL_TIERS`, see `outcomeTools.ts`), so there's nothing in `onlyTools` for
 * them to be filtered against. The name-collision guard below is unchanged:
 * it still runs against the full, unfiltered registry.
 *
 * `onlyTools` is populated only internally, from hardcoded profile
 * allowlists (see `aiAgents/runLoop.ts`'s `onlyTools` computation) — never
 * from request input — so a name in it that matches no registered tool is
 * always a programming error: a typo in the allowlist, or a tool renamed in
 * the registry without updating it. (#4447) Since every caller is internal,
 * that condition throws outside production (test/dev), so the bug is caught
 * before it ships; in production it degrades to the matched subset rather
 * than failing a live run, but logs via `console.error` and Sentry-captures
 * (event code `ai_agent_onlytools_unknown_name`) so it does not vanish the
 * way the old silent `.filter()` did. The Sentry capture is best-effort, not
 * guaranteed delivery: on a self-hosted install with no `SENTRY_DSN`,
 * `captureMessage` is a documented no-op (see `sentry.ts`) and the
 * `console.error` line is the only surviving signal — an operator has to be
 * watching API logs, not a Sentry inbox, to catch it there.
 */
export function createBreezeMcpServer(...args: Parameters<typeof breezeServerTools>) {
  return createArgCheckedSdkMcpServer({
    name: 'breeze',
    version: '1.0.0',
    tools: breezeServerTools(...args),
  });
}

/**
 * #11395: the exact tool list `createBreezeMcpServer` registers (bound
 * registry tools, then wrapped extras), so an offline measurement of the
 * advertised prefix (llm/toolCapture/advertisedPrefix.ts) reads the same
 * names, descriptions and schemas production sends. See createBreezeMcpServer
 * above for every option.
 */
export function breezeServerTools(
  getAuth: () => AuthContext,
  onPreToolUse?: PreToolUseCallback,
  onPostToolUse?: PostToolUseCallback,
  getActiveSession?: () => ActiveSession,
  extraTools: SdkTool[] = [],
  options?: {
    onlyTools?: ReadonlySet<string>;
    /** Live helper card, bound to the verified turn by the helper factory. */
    helperRequestProposal?: ReturnType<typeof createProposeRequestTool>;
    /**
     * #10430: a tool this rejects is not registered at all, registry or extra.
     * Set for a Wisp chat session from its grant ceiling's tool term
     * (`wispSessionToolFilter`), so neither the inline tool list nor the
     * ToolSearch index (the deferred MCP tools, see aiToolSearchPolicy.ts)
     * offers a tool the ceiling gate refuses. It narrows what is offered;
     * the per-call gate is unchanged.
     */
    admitTool?: (toolName: string) => boolean;
    /**
     * #11395: the tool exposure to advertise under, for a caller with no
     * session (headless agent runs). Otherwise the session's own
     * `toolExposure` is read, so a factory-built server (the helper's) honours
     * it too. A constrained exposure registers only `exposure.names` (on top
     * of `onlyTools`) with compact descriptions; the identity exposure, or
     * none, changes nothing.
     */
    toolExposure?: Pick<ToolExposure, 'names' | 'promptMode'> & Partial<Pick<ToolExposure, 'extraToolNames'>>;
    /**
     * #12421: input-example bridge mode. Accepted and ignored until W03 gives
     * it behaviour; descriptions stay byte-identical for every value.
     */
    toolExamples?: ToolExamplesMode;
  },
) {
  // #11004: the static declarations come from the per-process template; only
  // the tools actually registered below get this session's handlers.
  const template = breezeToolTemplate();
  const tools = template.declarations;
  const exposure = options?.toolExposure ?? sessionToolExposureOf(getActiveSession);
  // Kept extras count too: a helper session whose tools are all kept as
  // extras (client-declared) must not lose its registry tools here.
  const exposedNames = exposure?.names ? new Set([...exposure.names, ...(exposure.extraToolNames ?? [])]) : null;
  const compactDescriptions = exposure?.promptMode === 'constrained';

  // extraTools (e.g. headless-run outcome tools like submit_alert_verdict) are
  // never in the TOOL_TIERS registry — that's what keeps them off the chat/MCP
  // surface (see outcomeTools.ts). A name collision here would mean an outcome
  // tool shadowing a real registered tool, which must never happen silently.
  // Checked against the ORIGINAL (unwrapped) names/array — wrapping never
  // changes `.name`.
  for (const extra of extraTools) {
    if (Object.prototype.hasOwnProperty.call(TOOL_TIERS, extra.name)) {
      throw new Error(`[createBreezeMcpServer] extra tool collides with registry: ${extra.name}`);
    }
  }
  // Every extra tool is wrapped so onPreToolUse/onPostToolUse fire for it —
  // see wrapExtraToolWithHooks's own docstring for why this is required, not
  // optional plumbing.
  const wrappedExtraTools = extraTools.map((extra) => wrapExtraToolWithHooks(extra, onPreToolUse, onPostToolUse, getActiveSession));

  // F2 fix: filter the registry down to the pinned subset BEFORE
  // createSdkMcpServer, so those ~200 definitions never ride along on a
  // verdict run's turns. See this function's docstring for the full
  // rationale. Applied AFTER the collision guard above, which must still
  // see the full, unfiltered registry.
  const registeredTools = options?.onlyTools
    ? tools.filter((t) => options.onlyTools!.has(t.name))
    : tools;

  // #4447: a name in onlyTools that matches no registered tool used to be
  // dropped here with no signal at all. See this function's docstring for
  // why every caller being internal means this is always a bug, not a
  // runtime condition, and for the throw/log-and-capture split below.
  if (options?.onlyTools) {
    const matchedNames = new Set(registeredTools.map((t) => t.name));
    const unknownNames = [...options.onlyTools].filter((name) => !matchedNames.has(name));
    if (unknownNames.length > 0) {
      const allNames = tools.map((t) => t.name);
      const detail = unknownNames
        .map((name) => {
          const nearest = nearestToolNames(name, allNames);
          return `"${name}" (nearest: ${nearest.length > 0 ? nearest.join(', ') : 'no close match'})`;
        })
        .join('; ');
      const message = `[createBreezeMcpServer] onlyTools referenced unknown tool name(s): ${detail}`;
      if (process.env.NODE_ENV !== 'production') {
        throw new Error(message);
      }
      console.error(message);
      captureMessage('onlyTools referenced unknown tool name(s)', {
        eventCode: 'ai_agent_onlytools_unknown_name',
        level: 'error',
      });
    }
  }

  const admit = options?.admitTool ?? (() => true);
  const boundTools = bindBreezeSdkTools(
    registeredTools
      .filter((t) => admit(t.name) && (exposedNames === null || exposedNames.has(t.name)))
      .map((declaration) => templateWithRegistryMeta(template, declaration, compactDescriptions)),
    { getAuth, getActiveSession, onPreToolUse, onPostToolUse },
  );

  const registered = [...boundTools, ...wrappedExtraTools.filter((t) => admit(t.name))];
  if (options?.helperRequestProposal) registered.push(options.helperRequestProposal as SdkTool);
  return registered;
}
