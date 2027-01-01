import { AI_AGENT_RUN_STATUSES, TICKET_REPLY_CLASSES, oppositeListRuleSchema, softwarePolicyRuleSchema, utf8MaxBytes, WISP_PROMOTION_LANES } from '@breeze/shared';
import { EXPORT_DATASETS } from './aiToolsExportDatasetNames';
/**
 * AI Tool Input Schemas
 *
 * Zod schemas for validating tool inputs before execution.
 * Provides defense-in-depth against malformed or malicious inputs
 * from the AI model.
 */

import { fleetTimeFiltersSchema } from './timeSync/fleetFilters';
import { z } from 'zod';
import { partnerSettingsInheritanceInputSchema } from './aiToolSchemasPartnerSettingsInheritance';
export {
  PARTNER_SETTINGS_INHERITANCE_BUCKETS,
  PARTNER_SETTINGS_INHERITANCE_MAX_LIMIT,
  partnerSettingsInheritanceInputSchema,
} from './aiToolSchemasPartnerSettingsInheritance';
import { isIP } from 'node:net';
import { MEMORY_BLOCK_TYPES, MEMORY_CONFIDENCES, MEMORY_OWNER_KINDS } from '@breeze/shared';
import {
  SECURITY_SWEEP_MAX_PATHS,
  SECURITY_SWEEP_SCAN_TYPES,
  SECURITY_SWEEP_TTL_HOURS_MAX,
  YARA_IOC_KINDS,
  YARA_IOC_LABEL_MAX,
  YARA_IOC_MAX_PER_BATCH,
  YARA_IOC_VALUE_MAX_CHARS,
  YARA_MAX_RULE_SETS_PER_POLICY,
  YARA_RULE_SEVERITIES,
  securitySweepScopeSchema,
} from '@breeze/shared';
import { IOC_HUNT_ACTIONS } from './iocHuntActions';
import {
  cancelCheckInSchema,
  createWatchInputSchema,
  linkEntitySchema,
  listCheckInsToolSchema,
  listConcernsToolSchema,
  listLinksToolSchema,
  WISP_THREAD_LINK_LIMIT,
  raiseConcernChatSchema,
  resolveConcernToolSchema,
  scheduleCheckInSchema,
  snoozeConcernToolSchema,
  WISP_CHECK_IN_DEFAULT_DEADLINE_MINUTES,
  WISP_CHECK_IN_LABEL_MAX,
  WISP_CHECK_IN_MAX_DELAY_MINUTES,
  wispCheckInTriggerSchema,
} from '@breeze/shared';
import { WORKLOAD_RUNTIMES, WORKLOAD_STATES, ACTOR_TYPES, assignPolicySchema, AI_AGENT_ACTING_KINDS, INVOICE_STATUSES, QUOTE_ACCEPT_ON_BEHALF_METHODS, currencyCodeSchema, monitorKindSchema, ticketLinkTypeSchema, ticketTypeSchema } from '@breeze/shared';
import {
  backupProfileSelectionsSchema,
  onlyRetryablePatternCheckIssues,
  proposeScriptInputSchema,
  ringAutoApproveSchema,
  ringAppRulesSchema,
  ringFeatureUpdatesSchema,
  scriptVerificationClaimSchema,
  JOURNAL_VACUUM_MAX_BYTES,
  JOURNAL_VACUUM_MIN_BYTES,
  SYSTEM_CLEANUP_ACTION_IDS,
} from '@breeze/shared/validators';
import { aiRunContextInputShape } from './scriptRunRequest';
import { ticketReplyIntentSchema } from './ticketReply/replyIntentSchema';
import { findUnknownInputKeys, formatUnknownKeyFinding, unknownKeysCovered } from './aiToolUnknownKeys';
import { SPECIALIST_KINDS, type SpecialistKind } from './wisp/specialistPolicy';
import { keysetZodShape, pageZodShape } from './aiToolPagination';
import { FLEET_SAMPLE_PAGE, fleetFilterZodShape } from './fleetFilter';
import { fleetToolInputSchemas } from './aiToolSchemasFleet';
import { backupToolSchemas } from './aiToolSchemasBackup';
import { localDestinationTargetError } from './localStoreTargets';
import { topologyToolSchemas } from './aiToolSchemasTopology';
import { m365ToolSchemas } from './aiToolSchemasM365';
import { messagingToolSchemas } from './aiToolSchemasMessaging';
import { ticketOpsToolSchemas } from './aiToolSchemasTicketOps';
import { alertTriageToolSchemas, fleetHealthActionShape } from './aiToolSchemasAlertTriage';
import { topologyOpsToolSchemas } from './aiToolSchemasTopologyOps';
import { networkMonitoringToolSchemas } from './aiToolSchemasNetworkMonitoring';
import { aiReadToolSchemas } from './aiToolSchemasAiReads';
import { securityPolicyToolSchemas } from './aiToolSchemasSecurityPolicy';
import { softwareToolSchemas } from './aiToolSchemasSoftware';
import { deviceOpsToolSchemas } from './aiToolSchemasDeviceOps';
import { billingToolSchemas } from './aiToolSchemasBilling';
import { pax8ToolSchemas } from './aiToolSchemasPax8';
import { backupVerificationToolSchemas } from './aiToolSchemasBackupVerification';
import { backupRecoveryReadToolSchemas } from './aiToolSchemasBackupRecoveryReads';
import { c2cConfigToolSchemas } from './aiToolSchemasC2CConfigs';
import { orgAdminToolSchemas } from './aiToolSchemasOrgAdmin';
import { orgAdminWriteToolSchemas } from './aiToolSchemasOrgAdminWrites';
import { aiAgentLaunchToolSchemas } from './aiToolSchemasAiAgentLaunch';
import { aiAgentScheduleToolSchemas } from './aiToolSchemasAiAgentSchedules';
import { fleetDesignToolSchemas } from './aiToolSchemasFleetDesigns';
import { manageTicketsFieldsSchema } from './aiToolSchemasTicketFields';
import {
  peripheralDeviceClassEnum,
  peripheralPolicyActionEnum,
  peripheralPolicyTargetTypeEnum,
  peripheralEventTypeEnum
} from '../db/schema/peripheralControl';
import {
  RESTORE_POINT_ATTEMPT_STATUSES,
  RESTORE_POINT_ATTEMPT_TRIGGERS,
} from '../db/schema/deviceRestorePointAttempts';
import { CONFIG_FEATURE_TYPES } from './configFeatureTypes';
import { aiPathRefusal } from './aiPathRestriction';
import { CONTACT_ROLES } from './contacts/types';
import { fixProblemSchema } from './fixMemory/problemSignature';

// Reusable validators
const uuid = z.string().guid();

const deviceId = z.object({ deviceId: uuid });
const ipAddress = z.string().trim().max(45).refine(
  (value) => {
    const withoutZone = value.includes('%') ? value.slice(0, Math.max(value.indexOf('%'), 0)) : value;
    return isIP(withoutZone) !== 0;
  },
  { message: 'Invalid IP address format' }
);

// Default AI path restriction: one chokepoint for every AI-supplied device
// path (aiPathRestriction.ts). Re-exported for existing importers.
export { isBlockedPath, normalizePath } from './aiPathRestriction';

export const safePath = z.string().max(4096).superRefine((path, ctx) => {
  const refusal = aiPathRefusal(path);
  if (refusal) ctx.addIssue({ code: 'custom', message: refusal });
});

const cleanupPath = z.string().max(4096).refine(
  (path) => !path.includes('\0'),
  { message: 'Path contains null bytes' }
).refine(
  (path) => !path.includes('..'),
  { message: 'Path traversal (..) not allowed' }
);

/**
 * #11432: the owner fields of `manage_configuration_policy` create, as the
 * model reads them. On a partner-wide grant the model must name the owner
 * itself, and the partner id is never an orgId. Shared by the input schema
 * below, the chat tool shape (aiAgentSdkTools.ts) and the registry definition
 * (aiToolsConfigPolicy.ts), so the three cannot drift.
 */
export const CONFIG_POLICY_OWNER_SCOPE_DESCRIPTION =
  'Create only. organization (default): one customer org owns it. partner: a partner-wide library policy; needs full partner org access.';
export const CONFIG_POLICY_ORG_ID_DESCRIPTION =
  'Create only. Customer org UUID that owns the policy; needed when you reach several orgs and the chat has no org. Never the partner id.';
export const configPolicyOwnerShape = {
  ownerScope: z.enum(['organization', 'partner']).optional().describe(CONFIG_POLICY_OWNER_SCOPE_DESCRIPTION),
  orgId: uuid.optional().describe(CONFIG_POLICY_ORG_ID_DESCRIPTION),
};

export const deliveryToolShape = {
  action: z.enum(['resolve','list_routing','create_routing','update_routing','delete_routing','set_default','list_escalation','create_escalation','update_escalation','delete_escalation']),
  orgId: uuid.optional().describe('Customer org UUID; needed when you reach several orgs and the chat has no org, unless ownerScope is "partner". Never the partner id.'),
  ownerScope: z.enum(['organization', 'partner']).optional().describe('partner: partner-wide rows (all orgs), instead of orgId. Writes need full partner org access.'),
  id: uuid.optional(),
  severity: z.enum(['critical','high','medium','low','info']).optional(), kind: monitorKindSchema.optional(),
  siteId: uuid.optional(), monitorId: uuid.optional(), data: z.record(z.string(), z.unknown()).optional(),
};
const routingSource = z.enum(['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist']);
const routingPriority = z.enum(['low', 'normal', 'high', 'urgent']);
/**
 * ioc_hunt (#6263 W05, #6268): one flat shape over seven actions; the
 * per-action required keys are enforced by the superRefine on
 * `toolInputSchemas.ioc_hunt`. Shared with the SDK `tool()` declaration so the
 * advertised and enforced shapes cannot drift.
 */
export const IOC_HUNT_ACTION_VALUES = IOC_HUNT_ACTIONS;
export const iocHuntShape = {
  action: z.enum(IOC_HUNT_ACTION_VALUES),
  orgId: uuid.optional(),
  ruleSetIds: z.array(uuid).min(1).max(YARA_MAX_RULE_SETS_PER_POLICY).optional(),
  scope: securitySweepScopeSchema.optional(),
  scanType: z.enum(SECURITY_SWEEP_SCAN_TYPES).optional(),
  // safePath: a scan root goes through the default AI path restriction; the
  // sweep request schema then bounds each to SECURITY_SCAN_PATH_MAX_CHARS.
  paths: z.array(safePath).min(1).max(SECURITY_SWEEP_MAX_PATHS).optional(),
  ttlHours: z.number().int().min(1).max(SECURITY_SWEEP_TTL_HOURS_MAX).optional(),
  expectedDeviceCount: z.number().int().min(0).optional(),
  previewDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  sweepId: uuid.optional(),
  ruleSetId: uuid.optional(),
  iocs: z
    .array(z.object({ kind: z.enum(YARA_IOC_KINDS), value: z.string().min(1).max(YARA_IOC_VALUE_MAX_CHARS) }).strict())
    .min(1)
    .max(YARA_IOC_MAX_PER_BATCH)
    .optional(),
  label: z.string().trim().min(1).max(YARA_IOC_LABEL_MAX).optional(),
  severity: z.enum(YARA_RULE_SEVERITIES).optional(),
  page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};

const IOC_HUNT_REQUIRED: Record<(typeof IOC_HUNT_ACTION_VALUES)[number], readonly (keyof typeof iocHuntShape)[]> = {
  list_rule_sets: [],
  preview_sweep: ['orgId', 'ruleSetIds', 'scope', 'scanType'],
  list_sweeps: [],
  sweep_status: ['sweepId'],
  sweep: ['orgId', 'ruleSetIds', 'scope', 'scanType', 'expectedDeviceCount', 'previewDigest'],
  cancel_sweep: ['sweepId'],
  import_iocs: ['ruleSetId', 'iocs', 'label'],
};

/** manage_ticket_routing_rules (#8883 W5): flat, nullable-where-clearable shape; the handler validates per action. */
export const ticketRoutingManageShape = {
  action: z.enum(['create', 'update', 'reorder', 'delete']),
  ruleId: uuid.optional().describe('Rule UUID (update, delete)'),
  ids: z.array(uuid).min(1).max(500).optional().describe('Rule UUIDs of ONE owner in the new evaluation order (reorder)'),
  ownerScope: z.enum(['organization', 'partner']).optional().describe('create only: organization rule, or partner-wide rule'),
  orgId: uuid.optional().describe('create only: owning organization (ownerScope organization)'),
  orgIds: z.array(uuid).min(1).max(500).nullable().optional().describe('Partner-wide rule only: limit to these organization UUIDs; null = all organizations'),
  name: z.string().max(100).optional().describe('Rule name (max 100)'),
  enabled: z.boolean().optional().describe('Whether the rule is evaluated'),
  position: z.number().int().optional().describe('Evaluation order (lower first)'),
  matchSources: z.array(routingSource).nullable().optional().describe('Match any of these ticket sources; null = any'),
  matchPriorities: z.array(routingPriority).nullable().optional().describe('Match any of these priorities; null = any'),
  matchCategoryId: uuid.nullable().optional().describe('Match this category (UUID); null = any'),
  matchSubjectKeywords: z.array(z.string().max(100)).max(20).nullable().optional().describe('Match subjects containing any keyword (2-100 chars each); null = any'),
  matchRequesterDomains: z.array(z.string().max(253)).max(50).nullable().optional().describe('Match requester domains: example.com or *.example.com; null = any'),
  setAssigneeUserId: uuid.nullable().optional().describe('Action: assign to this user (UUID)'),
  setPriority: routingPriority.nullable().optional().describe('Action: set this priority'),
  setCategoryId: uuid.nullable().optional().describe('Action: set this category (UUID)'),
  setStatusId: uuid.nullable().optional().describe('Action: start in this status (UUID; New/Open/Pending/On hold core)'),
  addTags: z.array(z.string().max(50)).max(20).nullable().optional().describe('Action: add these tags (max 20)'),
};

export const deliveryToolSchema = z.object(deliveryToolShape).strict().superRefine((v, ctx) => {
  if (v.action === 'resolve' && (!v.severity || !v.orgId)) ctx.addIssue({ code: 'custom', message: 'orgId and severity are required for resolve' });
  if (/^(update|delete)_/.test(v.action) && !v.id) ctx.addIssue({ code: 'custom', path: ['id'], message: 'id is required for update/delete' });
  if ((/^(create|update)_/.test(v.action) || v.action === 'set_default') && !v.data) ctx.addIssue({ code: 'custom', path: ['data'], message: 'data is required for writes' });
});

/**
 * #7130: `execute_command`'s `payload` shape varies by `commandType`, but the
 * SDK-exposed schema used to be a bare `z.record(z.string(), z.unknown())` —
 * no keys, no `level` values — while the Go agent enforces a real vocabulary
 * (`agent/internal/remote/tools/eventlogs.go` levelToNumber: critical, error,
 * warning, information/info, verbose, or 1-5). A model guess that missed cost
 * a full ~14s dispatch round-trip before the agent rejected it. Typing the
 * known keys here — shared between the SDK tool() shape and toolInputSchemas
 * below — surfaces the real vocabulary to the model AND rejects a bad `level`
 * at `validateToolInput` before the command ever reaches the agent.
 */
export const executeCommandPayloadSchema = z.object({
  // start_service / stop_service / restart_service
  name: z.string().max(255).describe('start/stop/restart_service: the Windows service name.').optional(),
  serviceName: z.string().max(255).describe('Alias for name in service control commands.').optional(),
  // kill_process — the agent (agent/internal/remote/tools/processes.go
  // KillProcess) only ever reads `pid`; `processName` is display-only, used
  // for the approval-prompt headline (aiGuardrails.ts), and does nothing on
  // its own — sending it without `pid` silently fails to kill anything.
  processName: z.string().max(255).describe('kill_process: display label only (for the approval prompt); pid is required to actually kill it.').optional(),
  pid: z.coerce.number().int().describe('kill_process: process ID to terminate (required).').optional(),
  // file_list / file_read
  path: z.string().max(4096).describe('file_list/file_read: filesystem path.').optional(),
  // event_logs_query / event_logs_list
  logName: z.string().max(255).describe('event_logs_query/list: Windows log name, e.g. "System" (default System).').optional(),
  level: z.union([
    z.enum(['critical', 'error', 'warning', 'information', 'info', 'verbose']),
    z.coerce.number().int().min(1).max(5),
  ]).describe('event_logs_query: severity filter — critical, error, warning, information (or "info"), verbose, or level number 1-5.').optional(),
  source: z.string().max(255).describe('event_logs_query: filter by event source/provider name.').optional(),
  eventId: z.coerce.number().int().describe('event_logs_query: filter by numeric event ID.').optional(),
  // The agent refuses an XPath query over 4096 UTF-8 bytes (Go len(),
  // eventlogs.go maxEventLogXPathBytes); zod counts code points (#9976).
  query: z.string().max(2000).check(utf8MaxBytes(4096, 'query exceeds 4096 bytes')).describe('event_logs_query: raw XPath filter; cannot combine with level/source/eventId.').optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
}).passthrough();

/**
 * Administrator-approved read-only diagnostic access (aiToolsDiagnosticAccess.ts).
 * Shared by toolInputSchemas and the chat SDK tool() shapes. Paths are plain
 * strings here: form, OS match, credential-material refusal and grant coverage are
 * decided by services/diagnosticAccess — the default path restriction is
 * exactly what an approved grant lifts, so it must not be applied here.
 */
export const diagnosticAccessShapes = {
  request_diagnostic_access: {
    deviceId: uuid,
    paths: z.array(z.object({ path: z.string().min(1).max(4096), recursive: z.boolean() }).strict()).min(1).max(20),
    operations: z.array(z.enum(['list', 'read'])).min(1).max(2).optional(),
    purpose: z.string().trim().min(3).max(500),
    durationMinutes: z.number().int().min(5).max(1440).optional(),
  },
  list_diagnostic_access_grants: {
    deviceId: uuid.optional(),
    includeInactive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  revoke_diagnostic_access: {
    grantId: uuid,
    reason: z.string().max(500).optional(),
  },
  diagnostic_list_directory: {
    deviceId: uuid,
    path: z.string().min(1).max(4096),
    offset: z.number().int().min(0).max(1_000_000).optional(),
    limit: z.number().int().min(1).max(5000).optional(),
  },
  diagnostic_read_file: {
    deviceId: uuid,
    path: z.string().min(1).max(4096),
    offset: z.number().int().min(0).optional(),
    maxBytes: z.number().int().min(1).max(1_048_576).optional(),
    encoding: z.enum(['text', 'base64']).optional(),
  },
};

export const executeCommandShape = {
  deviceId: uuid,
  commandType: z.enum([
    'list_processes', 'kill_process',
    'list_services', 'start_service', 'stop_service', 'restart_service',
    'file_list', 'file_read',
    'event_logs_list', 'event_logs_query',
  ]).describe('The type of command to execute. Before kill_process, restate the evidence tying that PID to the problem, each claim labelled verified or inferred.'),
  payload: executeCommandPayloadSchema
    .describe('Command-specific parameters — see level/logName for event_logs_query, name for service control, pid (required) for kill_process, path for file ops.')
    .optional(),
};

/**
 * #7130: `set_device_context.summary` is `varchar(255)` in the DB; the SDK
 * schema enforced max(255) via a bare zod constraint with no explanatory
 * text, so a caller who overflowed it got an SDK-level `too_big` rejection
 * with no round-trip context. Shared between toolInputSchemas and the SDK
 * tool() shape so the limit and its description can't drift apart.
 */
export const setDeviceContextShape = {
  deviceId: uuid,
  contextType: z.enum(['issue', 'quirk', 'followup', 'preference']),
  summary: z.string().min(1).max(255)
    .describe('Brief summary, max 255 chars — longer text is rejected, not truncated; put extra detail in details instead.'),
  details: z.record(z.string(), z.unknown()).optional(),
  expiresInDays: z.number().int().positive().max(365).optional(),
};

/**
 * Wisp W03 memory tools (services/wisp/memoryTools.ts). The raw shapes are the
 * source of truth: the MCP `tool()` declarations, `toolInputSchemas` and the
 * registry `definition.input_schema` are all derived from them. There is no
 * `sourceSessionId` key on purpose — the handler stamps it from
 * `auth.wispGrant.sessionId` (w00 A23); a supplied one is refused as an unknown argument.
 */
export const recallShape = {
  ownerKinds: z.array(z.enum(MEMORY_OWNER_KINDS)).min(1).max(3).optional()
    .describe('Only these owners (default all three): user = your grantor, org = customers in scope, partner = MSP-wide.'),
  subjectKeyPrefix: z.string().min(1).max(120).optional().describe('Only blocks whose subjectKey starts with this, e.g. "work:" or "printer:"'),
  blockTypes: z.array(z.enum(MEMORY_BLOCK_TYPES)).min(1).max(MEMORY_BLOCK_TYPES.length).optional(),
  orgId: uuid.optional().describe('Only this organization\'s blocks (UUID); user and partner blocks still apply'),
  limit: z.number().int().min(1).max(200).optional().describe('Max blocks (default 50, max 200)'),
};

export const rememberShape = {
  ownerKind: z.enum(MEMORY_OWNER_KINDS)
    .describe("user = the technician's own preferences only; a fact about a customer belongs to that org (org + orgId); partner = MSP-wide practice."),
  orgId: uuid.optional().describe('Required when ownerKind is org, refused otherwise (UUID)'),
  blockType: z.enum(MEMORY_BLOCK_TYPES)
    .describe('work_summary: one per working session on one customer, org-owned, subjectKey work:<yyyy-mm-dd>:<short-slug>.'),
  subjectKey: z.string().min(1).max(280).describe('Stable key; a new block with the same owner, type and key supersedes the old one'),
  content: z.record(z.string(), z.unknown())
    .describe('The memory itself (max 8 KiB as JSON). For work_summary, content.evidence lists the Breeze records touched (ticket, time-entry, audit ids).'),
  confidence: z.enum(MEMORY_CONFIDENCES).optional().describe('How sure you are (default medium)'),
};

export const memoryBlockIdShape = {
  blockId: uuid.describe('Memory block UUID'),
};

/** ownerKind 'org' ⇔ orgId present. Shared by validateToolInput and the handler's own parse. */
export const rememberInputSchema = z.object(rememberShape).superRefine((v, ctx) => {
  if (v.ownerKind === 'org' && !v.orgId) {
    ctx.addIssue({ code: 'custom', path: ['orgId'], message: 'orgId is required when ownerKind is org' });
  }
  if (v.ownerKind !== 'org' && v.orgId) {
    ctx.addIssue({ code: 'custom', path: ['orgId'], message: 'orgId is only accepted when ownerKind is org' });
  }
});

/**
 * Wisp W05a concern/watch chat tools (services/wisp/concernTools.ts). The
 * shared validators (packages/shared/src/validators/wispConcerns.ts) are the
 * source of truth: `toolInputSchemas` uses them as-is and these raw shapes,
 * for the MCP `tool()` declarations and the registry `input_schema`, are their
 * `.shape` with model-facing descriptions layered on (`.describe` clones a
 * field and keeps its checks). concernTools.test.ts pins the key parity.
 */
/**
 * `list_concerns` = the shared filter plus the tool-only output budget (A-W05:
 * every Tier-1 list read takes a `limit`). Max 200 = the service's own cap
 * (`LIST_LIMIT` in services/wisp/concerns.ts); the handler slices to it.
 */
export const LIST_CONCERNS_DEFAULT_LIMIT = 50;
export const listConcernsInputSchema = listConcernsToolSchema.extend({
  limit: z.number().int().min(1).max(200).optional(),
});
const lc = listConcernsInputSchema.shape;
export const listConcernsShape = {
  ...lc,
  status: lc.status.describe('Only these statuses (default: the live ones, open and snoozed)'),
  orgId: lc.orgId.describe("Only this organization's concerns (UUID)"),
  limit: lc.limit.describe(`Max concerns (default ${LIST_CONCERNS_DEFAULT_LIMIT}, max 200)`),
};

const rc = raiseConcernChatSchema.shape;
export const raiseConcernShape = {
  ...rc,
  orgId: rc.orgId.describe('The customer organization this loose end belongs to (UUID)'),
  subject: rc.subject.describe('What it is about: the org itself (id = orgId) or one of its tickets, quotes, invoices, contracts or devices'),
  summary: rc.summary.describe('One line a technician can act on, e.g. "Waiting on the customer to send the license key"'),
  severity: rc.severity.describe('info | low | medium | high — how much it matters if it slips'),
  evidence: rc.evidence.describe('Optional small object (max 20 keys) of supporting ids or facts'),
};

const sc = snoozeConcernToolSchema.shape;
export const snoozeConcernShape = {
  ...sc,
  concernId: sc.concernId.describe('Concern UUID (from list_concerns)'),
  until: sc.until.describe('ISO 8601 datetime with offset; in the future and at most 30 days ahead'),
};

const rv = resolveConcernToolSchema.shape;
export const resolveConcernShape = {
  ...rv,
  concernId: rv.concernId.describe('Concern UUID (from list_concerns)'),
  outcome: rv.outcome.describe('What happened, in one or two sentences; Wisp remembers it for next time'),
};

const cw = createWatchInputSchema.shape;
export const createWatchShape = {
  ...cw,
  orgId: cw.orgId.describe('Organization to watch (UUID), or null for every customer in scope (partner-wide grants only)'),
  kind: cw.kind.describe('What to watch'),
  params: cw.params.describe('Kind-specific parameters (max 20 keys), e.g. { "ticketId": "<uuid>" } for ticket_waiting'),
  cadenceMinutes: cw.cadenceMinutes.describe('How often to check, in minutes (15 to 10080)'),
};

/**
 * Wisp W08 thread links (services/wisp/linkTools.ts). The shared validators
 * (packages/shared/src/validators/wisp.ts) are the source of truth, as for the
 * concern tools; linkTools.test.ts pins the key parity. `list_links` = the
 * shared empty strict object (never `z.undefined()`) plus the tool-only output
 * budget (A-W05: every Tier-1 list read takes a `limit`); max 50 = the
 * per-thread link cap (WISP_THREAD_LINK_LIMIT).
 */
const le = linkEntitySchema.shape;
export const linkEntityShape = {
  kind: le.kind.describe('What kind of Breeze object to link'),
  id: le.id.describe("The object's UUID (from the object's own list or get tool)"),
  orgId: le.orgId.describe('Optional lookup hint: the organization you believe the object belongs to. The org is always read from the object; a wrong hint links nothing'),
  label: le.label.describe('Ignored: the label always comes from the object itself'),
};
export const listLinksInputSchema = listLinksToolSchema.extend({
  limit: z.number().int().min(1).max(WISP_THREAD_LINK_LIMIT).optional(),
});
export const listLinksShape = {
  limit: listLinksInputSchema.shape.limit.describe(`Max links (default ${WISP_THREAD_LINK_LIMIT}, max ${WISP_THREAD_LINK_LIMIT})`),
};

/**
 * Wisp check-in timers (#10991 W03; services/wisp/checkInTools.ts). The shared
 * validators (packages/shared/src/validators/wispCheckIns.ts) are the source
 * of truth, as for the concern and link tools; checkInTools.test.ts pins the
 * key parity. The delayMinutes / at / trigger XOR lives in the shared
 * schema's superRefine (toolInputSchemas uses it as-is), so the descriptions
 * say it too. `trigger` (W04 #11493) is the shared trigger object with its
 * fields described; `mode` (W07 #11496) is `notify` or `run`. `list_check_ins`
 * = the shared empty strict object plus the
 * tool-only output budget (A-W05).
 */
export const LIST_CHECK_INS_DEFAULT_LIMIT = 20;
export const LIST_CHECK_INS_MAX_LIMIT = 50;
const sci = scheduleCheckInSchema.shape;
const scit = wispCheckInTriggerSchema.shape;
export const scheduleCheckInShape = {
  delayMinutes: sci.delayMinutes.describe(`Minutes from now until it is due (1 to ${WISP_CHECK_IN_MAX_DELAY_MINUTES}). Give exactly one of delayMinutes, at or trigger`),
  at: sci.at.describe('When it is due: ISO 8601 datetime with offset, 1 minute to 7 days ahead. Give exactly one of delayMinutes, at or trigger'),
  instruction: sci.instruction.describe('What to do when it fires: a self-contained imperative naming the object and what to verify (max 1000 chars). Only you see it'),
  label: sci.label.describe(`What the user sees on the post and the chip: a short noun phrase, not an instruction (e.g. "FS01 disk space re-check"; max ${WISP_CHECK_IN_LABEL_MAX} chars)`),
  subject: sci.subject.describe('Optional: the Breeze object it is about (kind + UUID); its org is read from the object'),
  trigger: z.object({
    // The enum names itself; no description.
    event: scit.event,
    subjectId: scit.subjectId.describe('UUID of the device, script execution, device command or agent run'),
    deadlineMinutes: scit.deadlineMinutes.describe(`Fires anyway then, saying it did not happen (default ${WISP_CHECK_IN_DEFAULT_DEADLINE_MINUTES}, max ${WISP_CHECK_IN_MAX_DELAY_MINUTES})`),
  }).optional().describe('Fire on an event instead of a time. Give exactly one of delayMinutes, at or trigger'),
  // W07 (#11496): the description carries the use rule; the enum names itself.
  mode: sci.mode.describe('notify (default) or run: you check on your own (read-only) and post the result; use run only for read-and-report instructions'),
};
export const listCheckInsInputSchema = listCheckInsToolSchema.extend({
  limit: z.number().int().min(1).max(LIST_CHECK_INS_MAX_LIMIT).optional(),
});
export const listCheckInsShape = {
  limit: listCheckInsInputSchema.shape.limit.describe(`Max check-ins (default ${LIST_CHECK_INS_DEFAULT_LIMIT}, max ${LIST_CHECK_INS_MAX_LIMIT})`),
};
export const cancelCheckInShape = {
  checkInId: cancelCheckInSchema.shape.checkInId.describe('Check-in UUID (from schedule_check_in or list_check_ins)'),
};

// Wisp W07 specialists (services/aiToolsWisp.ts; plan Tasks 4 and 6). The kind
// list is SPECIALIST_KINDS (leaf module), never a re-typed copy.
const specialistKindSchema = z.enum(SPECIALIST_KINDS as unknown as [SpecialistKind, ...SpecialistKind[]]);
export const launchSpecialistInputSchema = z.strictObject({
  orgId: uuid,
  kind: specialistKindSchema,
  params: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().trim().min(5).max(500),
});
const ls = launchSpecialistInputSchema.shape;
// #10406 item 1: the advertised text follows the server's workspace flag
// (aiWorkspaceEnabled(), passed in so this file stays free of config/env).
// The kind enum is unchanged; a call to an unavailable kind is still refused.
// Capped at 160 chars by aiTools.descriptionBudget.contract.test.ts.
export function launchSpecialistKindDescribe(workspaceEnabled: boolean): string {
  return workspaceEnabled
    ? 'After one card: assessment {scope?: org|orgs_with_open_alerts}, device_troubleshooting, analysis (org: whole customer), sweep if scheduled. Rest ask first'
    : 'After one card: assessment {scope?: org|orgs_with_open_alerts}, device_troubleshooting, sweep if scheduled. analysis is off here. Rest ask first';
}
export function launchSpecialistShapeFor(workspaceEnabled: boolean) {
  return {
    orgId: ls.orgId.describe('The customer organization the specialist works on (UUID)'),
    kind: ls.kind.describe(launchSpecialistKindDescribe(workspaceEnabled)),
    // #10144: every kind's exact keys — the params schemas in
    // wisp/specialistLaunchers.ts are strict, so an unlisted key is refused
    // invalid_params. The kinds whose keys do not fit here (device_troubleshooting,
    // assessment, bulk_ticket_reply, operator_recipe) are listed in the tool
    // description (aiToolsWisp.ts launchSpecialistDescription): a parameter
    // description is capped at 160 chars (A-W03); with W06's analysis keys
    // there is no room for a "rest: see tool" pointer, and `patch_plan {}`
    // stays because it tells the model that kind takes no keys.
    //
    // Wisp analysis sessions W06: this text carries the analysis KEYS only.
    // How to continue, when to start fresh and that a chain is bounded do not
    // fit any of the capped texts, so they arrive in the message an admitted
    // analysis launch returns (`analysisLaunchMessage`), at the moment the
    // model holds the run id it would continue from.
    params: ls.params.describe(
      'analysis {goal, scope: org|site|devices, siteId|deviceIds, continueFromRunId?}; sweep {sweepKinds?}; patch_plan {}; remediation_research {deviceId, alertId?}',
    ),
    reason: ls.reason.describe('Why, in one sentence a technician would accept'),
  };
}
// The approval carrier: never model-callable (HUMAN_ONLY_TOOLS); the schema
// bounds what the coordinator mints.
export const wispSpecialistRequestSchema = z.strictObject({
  requestId: uuid,
  kind: specialistKindSchema,
  orgId: uuid,
  grantId: uuid,
  grantRevisionId: uuid,
  params: z.record(z.string(), z.unknown()),
  reason: z.string().max(500),
  pinnedDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

// AI-run helpdesk loop W06 (#4176): the ticket_ai_reply carrier's arguments.
export { ticketReplyIntentSchema };

// Tool schemas
export const toolInputSchemas: Record<string, z.ZodType> = {
  // Wisp W07 specialists.
  launch_specialist: launchSpecialistInputSchema,
  wisp_specialist_request: wispSpecialistRequestSchema,
  // AI-run helpdesk loop W06: the human-only reply approval carrier.
  ticket_ai_reply: ticketReplyIntentSchema,
  // Wisp W03 memory (services/wisp/memoryTools.ts).
  recall: z.object(recallShape),
  remember: rememberInputSchema,
  confirm_memory: z.object(memoryBlockIdShape),
  retract_memory: z.object(memoryBlockIdShape),
  // Wisp W05a concerns/watches (services/wisp/concernTools.ts).
  list_concerns: listConcernsInputSchema,
  raise_concern: raiseConcernChatSchema,
  snooze_concern: snoozeConcernToolSchema,
  resolve_concern: resolveConcernToolSchema,
  create_watch: createWatchInputSchema,
  // Wisp W08 thread links (services/wisp/linkTools.ts).
  link_entity: linkEntitySchema,
  list_links: listLinksInputSchema,
  // Wisp check-in timers (services/wisp/checkInTools.ts).
  schedule_check_in: scheduleCheckInSchema,
  list_check_ins: listCheckInsInputSchema,
  cancel_check_in: cancelCheckInSchema,
  list_time_entries: z.object({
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
  }),
  get_running_timer: z.object({}),
  get_timesheet: z.object({ weekStart: z.string(), userId: uuid.optional() }),
  get_ticket_approval_status: z.object({ ticketId: uuid }),

  query_devices: z.object({
    status: z.enum(['online', 'offline', 'maintenance', 'decommissioned']).optional(),
    osType: z.enum(['windows', 'macos', 'linux']).optional(),
    siteId: uuid.optional(),
    search: z.string().max(200).optional(),
    tags: z.array(z.string().max(100)).max(20).optional(),
    ...pageZodShape(20, 100),
  }),

  get_device_details: z.object({
    deviceId: uuid,
  }),

  get_device_time_status: z.object({ deviceId: uuid }),
  // #8584 — System Restore ledger read (aiToolsRestorePoints.ts).
  list_device_restore_point_attempts: z.object({
    deviceId: uuid,
    trigger: z.enum(RESTORE_POINT_ATTEMPT_TRIGGERS).optional(),
    status: z.enum(RESTORE_POINT_ATTEMPT_STATUSES).optional(),
    ...pageZodShape(20, 50),
  }),
  query_device_workloads: z.object({
    deviceId: uuid,
    runtime: z.enum(WORKLOAD_RUNTIMES).optional(),
    state: z.enum(WORKLOAD_STATES).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  list_time_sync_issues: fleetTimeFiltersSchema,
  get_device_hardware_health: z.object({
    deviceId: uuid,
    includeEvents: z.boolean().optional(),
    includeReliability: z.boolean().optional(),
  }),

  // BE-16 vulnerability tools. status/severity accept any case (feeds disagree on
  // casing); the handler re-normalizes to lowercase before querying.
  get_vulnerability_report: z.object({
    status: z.string().trim().transform((v) => v.toLowerCase()).pipe(z.enum(['open', 'patched', 'mitigated', 'accepted', 'all'])).optional(),
    severity: z.string().trim().transform((v) => v.toLowerCase()).pipe(z.enum(['low', 'medium', 'high', 'critical'])).optional(),
    ...pageZodShape(20, 100),
  }),

  get_device_vulnerabilities: z.object({
    deviceId: uuid,
    status: z.string().trim().transform((v) => v.toLowerCase()).pipe(z.enum(['open', 'patched', 'mitigated', 'accepted', 'all'])).optional(),
    ...pageZodShape(45, 200),
  }),

  // `deviceId` (optional) pins the batch to ONE device: the handler refuses
  // the whole call when any finding belongs to a different machine (P2-2 task
  // 5, #4189). A scheduled sweep proposes remediation from its own per-device
  // evidence row, so it always has the id to pin with; interactive chat may
  // still omit it and remediate across devices as before.
  remediate_vulnerability: z.object({
    deviceVulnerabilityIds: z.array(uuid).min(1).max(100),
    deviceId: uuid.optional(),
  }),

  // PAM Brain elevation tools (#1160). durationMinutes/limit are intentionally
  // un-capped here — the handlers clamp them (480 / 100) so the Brain can pass a
  // larger value without a validation failure.
  request_elevation: z.object({
    deviceId: uuid,
    subjectUsername: z.string().min(1).max(255),
    reason: z.string().min(1).max(2000),
    durationMinutes: z.number().int().min(1).optional(),
    subjectAdGroups: z.array(z.string().min(1).max(255)).max(200).optional(),
  }),

  // Administrator-approved read-only diagnostic access (aiToolsDiagnosticAccess.ts).
  // Paths are structural strings here; form, OS match, sensitive classes and
  // coverage are decided by services/diagnosticAccess, never by the schema's
  // default restriction (that is what the grant exists to lift).
  request_diagnostic_access: z.object(diagnosticAccessShapes.request_diagnostic_access).strict(),
  list_diagnostic_access_grants: z.object(diagnosticAccessShapes.list_diagnostic_access_grants).strict(),
  revoke_diagnostic_access: z.object(diagnosticAccessShapes.revoke_diagnostic_access).strict(),
  diagnostic_list_directory: z.object(diagnosticAccessShapes.diagnostic_list_directory).strict(),
  diagnostic_read_file: z.object(diagnosticAccessShapes.diagnostic_read_file).strict(),

  revoke_elevation: z.object({
    elevationRequestId: uuid,
    reason: z.string().min(1).max(2000),
  }),

  get_elevation_history: z.object({
    deviceId: uuid.optional(),
    status: z.enum(['pending', 'approved', 'auto_approved', 'denied', 'expired', 'revoked', 'actuating', 'withdrawn']).optional(),
    flowType: z.enum(['uac_intercept', 'tech_jit_admin', 'ai_tool_action']).optional(),
    limit: z.number().int().min(1).optional(),
  }),

  list_network_assets: z.object({
    orgId: z.string().guid().optional(),
    siteId: z.string().guid().optional(),
    approvalStatus: z.enum(['pending', 'approved', 'dismissed']).optional(),
    assetType: z.enum(['workstation', 'server', 'printer', 'router', 'switch', 'firewall', 'access_point', 'phone', 'iot', 'camera', 'nas', 'unknown', 'website', 'service']).optional(),
    linkedDeviceId: z.string().guid().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  get_network_asset: z.object({ assetId: z.string().guid() }),
  get_network_asset_reachability: z.object({
    asset_id: uuid,
  }),
  // Topology AI tools (M3-D12 + M4 #6000) — strict, extracted to aiToolSchemasTopology.ts
  ...topologyToolSchemas,
  ...messagingToolSchemas,
  // Full-control W06 (#6776): PSA configuration + ticket operations.
  ...ticketOpsToolSchemas,
  // Full-control W07 (#6777): alert correlation + signal triage.
  ...alertTriageToolSchemas,
  // Full-control W08 (#6778): network topology tools.
  ...topologyOpsToolSchemas,
  // Full-control W09 (#6779): SNMP templates + metrics, asset probe, known guests, UniFi.
  ...networkMonitoringToolSchemas,
  // Full-control W10 (#6780): AI-agent read tools.
  ...aiReadToolSchemas,
  // Full-control W11 (#6781): security policy tools.
  ...securityPolicyToolSchemas,
  // Full-control W12 (#6782): software, fleet-finding and custom-field tools.
  ...softwareToolSchemas,
  // Full-control W13 (#6783): device inventory and ops tools (PR A).
  ...deviceOpsToolSchemas,
  // Full-control W14 (#6784): billing lifecycle tools (PR A).
  ...billingToolSchemas,
  ...pax8ToolSchemas,
  // Full-control W17 (#6788): backup verification, VSS, recovery reads and C2C configs.
  ...backupVerificationToolSchemas,
  ...backupRecoveryReadToolSchemas,
  ...c2cConfigToolSchemas,
  // Full-control W18 PR A (#6789): org admin and identity reads.
  ...orgAdminToolSchemas,
  // Full-control W18 PR B (#6789): portal settings and report recipients.
  ...orgAdminWriteToolSchemas,
  // Full-control W16 PR A (#6786): the patch-plan and operator-task launches.
  ...aiAgentLaunchToolSchemas,
  // Full-control W16 PR B (#6786): schedule writes and Fleet Design actions.
  ...aiAgentScheduleToolSchemas,
  ...fleetDesignToolSchemas,

  get_ip_history: z.object({
    device_id: uuid.optional(),
    ip_address: ipAddress.optional(),
    at_time: z.string().datetime({ offset: true }).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    interface_name: z.string().max(100).optional(),
    assignment_type: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']).optional(),
    active_only: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).refine(
    (data) => Boolean(data.device_id || data.ip_address),
    { message: 'Either device_id or ip_address must be provided' }
  ).refine(
    (data) => !data.ip_address || Boolean(data.at_time),
    { message: 'at_time is required when ip_address is provided' }
  ),

  analyze_metrics: z.object({
    deviceId: uuid,
    metric: z.enum(['cpu', 'ram', 'disk', 'network', 'all']).optional(),
    hoursBack: z.number().int().min(1).max(168).optional(),
    aggregation: z.enum(['raw', 'hourly', 'daily']).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),

  // Fleet hygiene findings (Task 8) — read-only fleet-wide aggregation tools.
  analyze_fleet_metrics: z.object({
    metricName: z.enum(['cpu_percent', 'ram_percent', 'disk_percent']),
    windowHours: z.number().int().min(1).max(168).optional(),
    topN: z.number().int().min(1).max(50).optional(),
    orgId: uuid.optional(),
  }),

  get_active_users: z.object({
    deviceId: uuid.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    maxSessionsPerDevice: z.number().int().min(1).max(50).optional(),
    idleThresholdMinutes: z.number().int().min(1).max(1440).optional(),
  }),

  get_user_experience_metrics: z.object({
    deviceId: uuid.optional(),
    username: z.string().max(255).optional(),
    daysBack: z.number().int().min(1).max(365).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),

  // #6930. Strict and with NO `done`: ticking a step is a human attestation
  // (routes/tickets/checklist.ts isInteractiveUserSession gate), never a tool.
  manage_ticket_checklist: z.object({
    action: z.enum([
      'list',
      'add_item',
      'update_item',
      'delete_item',
      'reorder',
      'apply_template',
      'list_templates',
      'get_template',
      'save_as_template',
      'duplicate_template',
    ]),
    ticketId: uuid.optional(),
    itemId: uuid.optional(),
    // Bounds mirror packages/shared/src/validators/ticketChecklists.ts.
    label: z.string().min(1).max(500).optional(),
    detail: z.string().max(2000).nullable().optional(),
    itemIds: z.array(uuid).min(1).max(500).optional(),
    templateId: uuid.optional(),
    mode: z.enum(['append', 'replace_unticked']).optional(),
    orgId: uuid.optional(),
    includeInactive: z.boolean().optional(),
    // save_as_template / duplicate_template (#9180). Bounds mirror the shared
    // saveChecklistAsTemplateSchema / duplicateChecklistTemplateSchema.
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).nullable().optional(),
    ownerScope: z.enum(['organization', 'partner']).optional(),
  }).strict(),

  manage_tickets: z.object({
    action: z.enum([
      'list',
      'get',
      'create',
      'comment',
      'assign',
      'update_status',
      'list_work_types',
      'log_time_entry',
      'start_timer',
      'stop_timer',
      'update_time_entry',
      'update_fields',
      'link_alert',
      'unlink_alert',
      'create_from_alert',
      'edit_comment',
      'delete_comment',
      'move_org',
      // P2-4 (#4191) ticket-triage executors.
      'link_device',
      'draft',
      // #8596 ticket-to-ticket links.
      'list_links',
      'link_ticket',
      'unlink_ticket',
      // #8972 ticket merge: ticketId is the source, intoTicketId the survivor.
      'merge_preview',
      'merge',
      // W06 (#6776): assign/status/priority over up to 50 tickets of one org.
      'bulk_update',
    ]),
    ticketId: uuid.optional(),
    // merge_preview / merge (#10161: was registry-only, so the chat SDK stripped it).
    intoTicketId: uuid.optional(),
    notifyRequester: z.boolean().optional(),
    ticketIds: z.array(uuid).min(1).max(50).optional(),
    // create: the type; list: one type or several (#8596).
    ticketType: z.union([ticketTypeSchema, z.array(ticketTypeSchema).min(1)]).optional(),
    targetTicketId: uuid.optional(),
    targetTicketNumber: z.string().min(1).max(64).optional(),
    linkType: ticketLinkTypeSchema.optional(),
    linkId: uuid.optional(),
    alertId: uuid.optional(),
    commentId: uuid.optional(),
    expectedTicketId: uuid.optional(),
    targetOrgId: uuid.optional(),
    orgId: uuid.optional(),
    deviceId: uuid.optional(),
    assigneeId: uuid.nullable().optional(),
    subject: z.string().min(1).max(255).optional(),
    description: z.string().max(50_000).optional(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
    status: z.enum(['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']).optional(),
    statusName: z.string().min(1).max(60).optional(),
    resolutionNote: z.string().max(10000).optional(),
    content: z.string().max(50_000).optional(),
    // link_device (P2-4): resolve a device by exact hostname or serial number
    // within the ticket's org.
    // O1 (final review #4191): this `serial` max(100) is the bound that
    // packages/shared/src/validators/ticketTriage.ts's `device.serial` is
    // deliberately coupled to (see that file's comment) — a triage
    // proposal's serial longer than this AND <=255 used to pass the
    // validator, then silently drop the device-link slot as `intent_error`
    // here. Keep the two in sync if either changes.
    hostname: z.string().min(1).max(255).optional(),
    serial: z.string().min(1).max(100).optional(),
    ...pageZodShape(18, 100),
    // draft (P2-4): which ticket_drafts kind this proposal is.
    kind: z.enum(['reply', 'resolution_note']).optional(),
    // draft (W01, #4176): what a reply draft does. The triage finisher passes
    // the proposal's class through (already coerced to the closed list);
    // a missing one stores 'other'. Ignored on a resolution note.
    replyClass: z.enum(TICKET_REPLY_CLASSES).optional(),
    isPublic: z.boolean().optional(),
    pendingReason: z.string().max(500).optional(),
    timeEntryId: uuid.optional(),
    startedAt: z.string().datetime().optional(),
    endedAt: z.string().datetime().optional(),
    isBillable: z.boolean().optional(),
    workType: z.string().optional(),
    // Interpreted in the ticket org's currency (spec §9); the entry snapshots that currency.
    hourlyRate: z.number().nonnegative().optional(),
    fields: manageTicketsFieldsSchema.optional(),
    overrides: z.object({
      subject: z.string().min(1).max(255).optional(),
      description: z.string().max(50_000).optional(),
      categoryId: uuid.optional(),
      priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
      assigneeId: uuid.optional(),
    }).optional(),
  }),

  list_invoices: z.object({
    orgId: uuid.optional(),
    status: z.enum(INVOICE_STATUSES).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_invoice: z.object({
    invoiceId: uuid,
    // Full-control W14 (#6784): the devices one line billed (GET /invoices/:id/lines/:lineId/devices).
    lineId: uuid.optional(),
    limit: z.number().int().min(1).max(500).optional(),
    cursor: z.string().max(512).optional(),
  }),

  manage_invoices: z.object({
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
    // Assembly header-currency override (#3776). Shared validator on purpose
    // (spec §4): a bare length(3) would admit unsupported codes until the FK.
    currencyCode: currencyCodeSchema.optional(),
    line: z.record(z.string(), z.unknown()).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    payment: z.record(z.string(), z.unknown()).optional(),
  }),

  // Org document library (service deliverables W03). No byte-carrying field:
  // MCP never uploads document content.
  list_org_documents: z.object({
    orgId: uuid,
    category: z.enum(['baseline', 'runbook', 'policy', 'evidence', 'report', 'export', 'other']).optional(),
    includeSuperseded: z.boolean().optional(),
    includeDetails: z.boolean().optional(),
    ...pageZodShape(15, 100),
  }),

  manage_org_documents: z.object({
    action: z.enum(['update_metadata', 'set_portal_visibility', 'supersede']),
    orgId: uuid,
    documentId: uuid.optional(),
    supersedesDocumentId: uuid.optional(),
    portalVisible: z.boolean().optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
  }),

  list_quotes: z.object({
    orgId: uuid.optional(),
    status: z.enum(['draft', 'sent', 'viewed', 'accepted', 'declined', 'expired', 'converted', 'superseded']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_quote: z.object({
    quoteId: uuid,
    // Large quotes (many content blocks) can exceed the MCP output cap. These
    // let the caller page the blocks or fetch a block-metadata overview (#3485).
    blocksOffset: z.number().int().min(0).optional(),
    blocksLimit: z.number().int().min(1).max(100).optional(),
    includeBlockContent: z.boolean().optional(),
  }),

  list_remediation_suggestions: z.object({
    orgId: z.string().guid().optional(),
    sourceType: z.enum(['alert', 'anomaly', 'correlation', 'rca']).optional(),
    sourceId: z.string().min(1).max(255).optional(),
    deviceId: z.string().guid().optional(),
    status: z.enum(['all', 'suggested', 'accepted', 'edited', 'rejected', 'executed', 'failed']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  find_proven_fixes: z.object({
    alertId: z.string().guid().optional(),
    anomalyEpisodeId: z.string().guid().optional(),
    deviceId: z.string().guid().optional(),
    problem: fixProblemSchema.optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),

  list_incidents: z.object({
    orgId: z.string().guid().optional(),
    status: z.enum(['detected', 'analyzing', 'contained', 'recovering', 'closed']).optional(),
    severity: z.enum(['p1', 'p2', 'p3', 'p4']).optional(),
    classification: z.string().max(40).optional(),
    assignedTo: z.string().guid().optional(),
    startDate: z.string().datetime({ offset: true }).optional(),
    endDate: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  }),

  list_ai_agents: z.object({ includeDisabled: z.boolean().optional(), ...pageZodShape(25, 100) }),
  list_ai_agent_runs: z.object({
    agentId: z.string().guid().optional(), orgId: z.string().guid().optional(),
    status: z.enum(AI_AGENT_RUN_STATUSES).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  get_ai_agent_run: z.object({ runId: z.string().guid() }),
  list_sites: z.object({
    orgId: z.string().guid().optional(),
    search: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  get_site: z.object({ siteId: z.string().guid() }),

  list_org_contacts: z.object({
    orgId: z.string().guid(),
    siteId: z.union([z.literal('none'), z.string().guid()]).optional(),
    role: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
  }),

  list_organizations: z.object({
    search: z.string().max(255).optional(),
    ...pageZodShape(25, 100),
  }),

  // AI agent governance (P2-5, #4192). `orgId` is an ADDRESS, never an
  // authority — it exists so the effect-digest resolver (which receives
  // `(args, database)` and nothing else, and recomputes under a system context
  // with no ambient org) can name the org whose supervised keys are changing.
  // Creation sets it from the authenticated org and rejects
  // `args.orgId !== intent.orgId`; the executor re-asserts the same equality
  // under the graduation lock before writing. See aiToolsAiAgentGovernance.ts.
  // Keys mirror the tool's advertised input_schema, plus the server-only
  // `lane` (set by the promote route, re-validated at release, never
  // advertised; a model that sends it is told where to request a Wisp
  // promotion, aiSdkToolArgGuard.ts). A key Zod does not know is refused as
  // an unknown argument (#11861; was stripped, #2814).
  manage_ai_agents: z.object({
    action: z.enum(['authorize_supervised_key']),
    kind: z.enum(AI_AGENT_ACTING_KINDS),
    opKey: z.string().min(3).max(120),
    orgId: uuid,
    // #12956 W03a (plan D7): the promotion lane, carried in the intent's
    // arguments. The release re-validates the stored arguments here, so a
    // Wisp-lane intent (`lane: 'wisp'`) must pass. Absent = the ordinary lane;
    // the promote route adds it only for the Wisp lane. Validated, never
    // advertised (aiToolsAiAgentGovernance.ts, aiAgentSdkTools.ts): only the
    // promote route may file a Wisp lane (createActionIntent refuses it from
    // any tool call).
    lane: z.enum(WISP_PROMOTION_LANES).optional(),
  }),

  // operator_plan (Recipe Library spec 6.4): never model-callable; the schema
  // bounds what the coordinator mints. Effect bounds mirror the CHECKs on
  // ai_operator_plan_approval_effects.
  operator_plan: z.object({
    taskId: uuid,
    planRevision: z.number().int().min(0),
    effectSetDigest: z.string().regex(/^[0-9a-f]{64}$/),
    effects: z.array(z.object({
      ordinal: z.number().int().min(0),
      provider: z.enum(['breeze', 'm365', 'google']),
      toolName: z.string().min(1).max(100),
      targetLabel: z.string().min(1).max(200),
      principalLabel: z.string().max(320).nullable().optional(),
      rendering: z.string().min(1).max(500),
    })).max(64),
    reason: z.string().max(500).optional(),
  }),

  manage_organizations: z.object({
    action: z.enum(['create_org', 'update_org', 'create_site', 'add_contact']),
    orgId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    status: z.enum(['active', 'suspended', 'trial', 'churned']).optional(),
    address: z.record(z.string(), z.unknown()).optional(),
    email: z.string().email().max(255).optional(),
    siteId: uuid.optional(),
    phone: z.string().max(64).optional(),
    mobile: z.string().max(64).optional(),
    title: z.string().max(255).optional(),
    roles: z.array(z.enum(CONTACT_ROLES)).optional(),
    isPrimary: z.boolean().optional(),
  }),

  manage_quotes: z.object({
    action: z.enum([
      'create_draft',
      'update',
      'delete_draft',
      'add_block',
      'update_block',
      'delete_block',
      'reorder_blocks',
      'add_manual_line',
      'add_catalog_line',
      'update_line',
      'remove_line',
      'move_line',
      'reorder_lines',
      'send',
      'decline',
      'create_pay_link',
    ]),
    quoteId: uuid.optional(),
    blockId: uuid.optional(),
    lineId: uuid.optional(),
    catalogItemId: uuid.optional(),
    quantity: z.number().optional(),
    partNumber: z.string().optional(),
    reason: z.string().optional(),
    // Required (at the handler layer, via
    // REQUIRED_PARAMS.decline) for the `decline` action only; optional here
    // like every other action-specific field in this flat multiplexer schema.
    method: z.enum(QUOTE_ACCEPT_ON_BEHALF_METHODS).optional(),
    reference: z.string().trim().min(1).max(500).optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    block: z.record(z.string(), z.unknown()).optional(),
    line: z.record(z.string(), z.unknown()).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    blockIds: z.array(uuid).optional(),
    lineIds: z.array(uuid).optional(),
  }),

  search_catalog: z.object({
    search: z.string().optional(),
    itemType: z.enum(['hardware', 'software', 'service']).optional(),
    isBundle: z.boolean().optional(),
    // Advertised by the registry and read by the handler (which trims and
    // upper-cases it): declared, or it is refused as unknown (#11861).
    currencyCode: z.string().max(16).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_catalog_item: z.object({
    catalogItemId: uuid,
  }),

  lookup_distributor_product: z.object({
    query: z.string().min(1).max(40),
  }),

  manage_billing_catalog: z.object({
    action: z.enum([
      'create_item',
      'update_item',
      'archive_item',
      // W02-D5 (#6756): implemented and documented, but Zod rejected them, so
      // chat could never reach them.
      'set_price',
      'remove_price',
      'set_org_price',
      'remove_org_price',
      'set_bundle_components',
    ]),
    catalogId: uuid.optional(),
    // set_price / remove_price. The handler re-parses with the same schema.
    currencyCode: currencyCodeSchema.optional(),
    orgId: uuid.optional(),
    item: z.record(z.string(), z.unknown()).optional(),
    // set_price: { unitPrice } (setItemPriceSchema, re-parsed by the handler).
    price: z.record(z.string(), z.unknown()).optional(),
    override: z.record(z.string(), z.unknown()).optional(),
    components: z.array(z.record(z.string(), z.unknown())).optional(),
    // set_bundle_components: currency of every component revenueAllocation.
    // validateToolInput used to STRIP it, so any allocation failed.
    allocationCurrency: currencyCodeSchema.optional(),
  }),

  list_contracts: z.object({
    orgId: uuid.optional(),
    status: z.enum(['draft', 'active', 'paused', 'cancelled', 'expired']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    // Full-control W14 (#6784): GET /contracts/currency-mismatches.
    view: z.enum(['contracts', 'currency_mismatches']).optional(),
    cursor: uuid.optional(),
  }),

  get_contract: z.object({
    contractId: uuid,
    // Full-control W14 (#6784): GET /contracts/:id/periods/:periodId/outcome.
    periodId: uuid.optional(),
  }),

  manage_contracts: z.object({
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
      // Full-control W14 PR B (#6784).
      'preview_invoice',
      'generate_invoice',
    ]),
    contractId: uuid.optional(),
    lineId: uuid.optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    line: z.record(z.string(), z.unknown()).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    // generate_invoice assertions, copied from preview_invoice's generateWith (W14 PR B).
    periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    expectedTotal: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/).optional(),
    autoIssue: z.boolean().optional(),
    expectedRecipients: z.array(z.string().max(320)).max(20).optional(),
  }),

  // Service deliverables W02 (#5573 spec §10). Payload objects stay open
  // records here; the handlers parse them with the HTTP routes' own schemas.
  list_deliverables: z.object({
    orgId: uuid,
    contractId: uuid.optional(),
    includeInactive: z.boolean().optional(),
    occurrencesFor: uuid.optional(),
    includeDetails: z.boolean().optional(),
    ...pageZodShape(15, 100),
  }),

  // Deliverable template sets W05 (#5573 spec 4.6/10).
  list_deliverable_templates: z.object({ orgId: uuid.optional(), includeDetails: z.boolean().optional(), ...pageZodShape(4, 50) }),

  manage_deliverables: z.object({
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
  }),

  manage_key_dates: z.object({
    action: z.enum(['list', 'create', 'update', 'delete']),
    orgId: uuid,
    keyDateId: uuid.optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
  }),

  // Review round 1 (IMPORTANT 5, P2-1): `suppress` and `suppressDuration`
  // were missing here even though the tool definition (aiToolsAlerts.ts)
  // has always supported them — an approved `suppress` action-intent
  // (including one an alert verdict's suggestedAction created, wave P2-1)
  // failed THIS validation at release time, after approval, the worst place
  // for a rejection. `suppressDuration` bounds mirror the tool definition's
  // own doc string: 0-720 hours, 0 meaning "suppress forever".
  manage_alerts: z.object({
    action: z.enum(['list', 'get', 'acknowledge', 'resolve', 'suppress']),
    alertId: uuid.optional(),
    status: z.enum(['active', 'acknowledged', 'resolved', 'suppressed']).optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
    deviceId: uuid.optional(),
    ...keysetZodShape(12, 100),
    resolutionNote: z.string().max(1000).optional(),
    suppressDuration: z.number().int().min(0).max(720).optional(),
  }).refine(
    (data) => {
      if (['get', 'acknowledge', 'resolve', 'suppress'].includes(data.action) && !data.alertId) {
        return false;
      }
      return true;
    },
    { message: 'alertId is required for get/acknowledge/resolve/suppress actions' }
  ),

  get_dns_security: z.object({
    timeRange: z.object({
      start: z.string().datetime({ offset: true }),
      end: z.string().datetime({ offset: true }),
    }),
    deviceId: uuid.optional(),
    integrationId: uuid.optional(),
    action: z.enum(['allowed', 'blocked', 'redirected']).optional(),
    category: z.string().max(100).optional(),
    topN: z.number().int().min(1).max(100).optional(),
  }).superRefine((data, ctx) => {
    const start = new Date(data.timeRange.start);
    const end = new Date(data.timeRange.end);
    if (start.getTime() > end.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeRange', 'start'],
        message: 'timeRange.start must be before or equal to timeRange.end',
      });
      return;
    }
    const maxWindowMs = 90 * 24 * 60 * 60 * 1000;
    if ((end.getTime() - start.getTime()) > maxWindowMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeRange'],
        message: 'timeRange cannot exceed 90 days',
      });
    }
  }),

  get_huntress_status: z.object({
    orgId: uuid.optional(),
    integrationId: uuid.optional(),
  }),

  get_huntress_incidents: z.object({
    incidentId: uuid.optional(),
    orgId: uuid.optional(),
    integrationId: uuid.optional(),
    status: z.enum(['open', 'in_progress', 'resolved', 'dismissed']).optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
    deviceId: uuid.optional(),
    search: z.string().max(200).optional(),
    includeResolved: z.boolean().optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  }),

  get_huntress_agents: z.object({
    orgId: uuid.optional(),
    integrationId: uuid.optional(),
    mapping: z.enum(['mapped', 'unmapped', 'all']).optional(),
    offlineOnly: z.boolean().optional(),
    deviceId: uuid.optional(),
    search: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(100000).optional(),
  }),

  sync_huntress_data: z.object({
    orgId: uuid.optional(),
    integrationId: uuid.optional(),
  }),

  manage_dns_policy: z.object({
    integrationId: uuid,
    action: z.enum(['add_block', 'remove_block', 'add_allow', 'remove_allow']),
    domains: z.array(z.string().min(1).max(500)).min(1).max(500),
    reason: z.string().max(2000).optional(),
  }),

  get_s1_status: z.object({
    orgId: uuid.optional(),
  }),

  get_s1_threats: z.object({
    orgId: uuid.optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low', 'unknown']).optional(),
    status: z.enum(['active', 'in_progress', 'quarantined', 'resolved']).optional(),
    deviceId: uuid.optional(),
    search: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),

  get_edr_status: z.object({
    orgId: uuid.optional(),
  }),

  list_edr_detections: z.object({
    orgId: uuid.optional(),
    deviceId: uuid.optional(),
    severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
    status: z.enum(['open', 'all']).optional(),
    provider: z.string().max(30).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  // #8167 W03. Only actions an adapter implements are offered to the model.
  edr_endpoint_action: z.object({
    deviceId: uuid,
    action: z.enum(['isolate', 'unisolate', 'scan']),
    connectionId: uuid.optional(),
    reason: z.string().max(500).optional(),
  }),

  // #8167 W03 PR-B. Tier-2 "sync now".
  sync_edr_data: z.object({
    connectionId: uuid.optional(),
    orgId: uuid.optional(),
  }),

  s1_isolate_device: z.object({
    orgId: uuid.optional(),
    deviceId: uuid.optional(),
    deviceIds: z.array(uuid).min(1).max(200).optional(),
    isolate: z.boolean().optional(),
  }).superRefine((data, ctx) => {
    const count = (data.deviceId ? 1 : 0) + (data.deviceIds?.length ?? 0);
    if (count === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'deviceId or deviceIds is required',
      });
    }
  }),

  s1_threat_action: z.object({
    orgId: uuid.optional(),
    action: z.enum(['kill', 'quarantine', 'rollback']),
    threatIds: z.array(z.string().min(1).max(128)).min(1).max(200),
  }),

  get_peripheral_activity: z.object({
    org_id: uuid.optional(),
    device_id: uuid.optional(),
    policy_id: uuid.optional(),
    event_type: z.enum(peripheralEventTypeEnum.enumValues).optional(),
    start: z.string().datetime({ offset: true }).optional(),
    end: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).superRefine((data, ctx) => {
    if (data.start && data.end) {
      const s = new Date(data.start);
      const e = new Date(data.end);
      if (s.getTime() > e.getTime()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['start'],
          message: 'start must be before end',
        });
        return;
      }
      const maxWindowMs = 90 * 24 * 60 * 60 * 1000;
      if ((e.getTime() - s.getTime()) > maxWindowMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['start'],
          message: 'Time range cannot exceed 90 days',
        });
      }
    }
  }),

  manage_peripheral_policy: z.object({
    action: z.enum(['create', 'update', 'disable', 'add_exception', 'remove_exception']),
    policy_id: uuid.optional(),
    org_id: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    device_class: z.enum(peripheralDeviceClassEnum.enumValues).optional(),
    policy_action: z.enum(peripheralPolicyActionEnum.enumValues).optional(),
    target_type: z.enum(peripheralPolicyTargetTypeEnum.enumValues).optional(),
    target_ids: z.object({
      siteIds: z.array(z.string().guid()).max(1000).optional(),
      groupIds: z.array(z.string().guid()).max(1000).optional(),
      deviceIds: z.array(z.string().guid()).max(5000).optional(),
    }).optional(),
    priority: z.number().int().min(0).max(1000).optional(),
    is_active: z.boolean().optional(),
    exception: z.object({
      vendor: z.string().max(255).optional(),
      product: z.string().max(255).optional(),
      serialNumber: z.string().max(255).optional(),
      allow: z.boolean().optional(),
      reason: z.string().max(2000).optional(),
      expiresAt: z.string().datetime({ offset: true }).optional(),
    }).optional(),
    match: z.object({
      vendor: z.string().max(255).optional(),
      product: z.string().max(255).optional(),
      serialNumber: z.string().max(255).optional(),
    }).optional(),
  }).superRefine((data, ctx) => {
    if ((data.action === 'update' || data.action === 'disable' || data.action === 'add_exception' || data.action === 'remove_exception') && !data.policy_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['policy_id'],
        message: 'policy_id is required for this action',
      });
    }

    if (data.action === 'create') {
      if (!data.name) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: 'name is required for create',
        });
      }
      if (!data.device_class) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['device_class'],
          message: 'device_class is required for create',
        });
      }
      if (!data.policy_action) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['policy_action'],
          message: 'policy_action is required for create',
        });
      }
      if (!data.target_type) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['target_type'],
          message: 'target_type is required for create',
        });
      }
    }

    if (data.action === 'add_exception') {
      const rule = data.exception ?? {};
      const vendor = typeof rule.vendor === 'string' && rule.vendor.trim().length > 0;
      const product = typeof rule.product === 'string' && rule.product.trim().length > 0;
      const serialNumber = typeof rule.serialNumber === 'string' && rule.serialNumber.trim().length > 0;
      if (!vendor && !product && !serialNumber) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['exception'],
          message: 'exception must include at least one of vendor, product, or serialNumber',
        });
      }
    }

    if (data.action === 'remove_exception') {
      const match = data.match;
      const hasMatch = Boolean(
        (typeof match?.vendor === 'string' && match.vendor.trim().length > 0)
        || (typeof match?.product === 'string' && match.product.trim().length > 0)
        || (typeof match?.serialNumber === 'string' && match.serialNumber.trim().length > 0)
      );
      if (!hasMatch) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['match'],
          message: 'match must include at least one of vendor, product, or serialNumber',
        });
      }
    }
  }),

  // file_list / file_read read `payload.path` on the device, so it goes through
  // the same path restriction as file_operations (and is required: the agent
  // reads an empty path as its own home directory).
  execute_command: z.object(executeCommandShape).superRefine((value, ctx) => {
    if (value.commandType !== 'file_list' && value.commandType !== 'file_read') return;
    const refusal = aiPathRefusal(value.payload?.path);
    if (refusal) ctx.addIssue({ code: 'custom', path: ['payload', 'path'], message: refusal });
  }),

  // AI script authoring (spec §4.2). The full propose_script input contract
  // lives in @breeze/shared so the tool handler, a future HTTP route and the
  // web form cannot disagree about it.
  propose_script: proposeScriptInputSchema,
  get_script_proposal: z.object({ proposalId: uuid }),

  run_script: z.object({
    // EXACTLY ONE of these (AI script authoring, spec §4.2). Both optional at
    // the field level so the refinement below owns the message.
    scriptId: uuid.optional(),
    proposalId: uuid.optional(),
    // EXACTLY ONE of these too (#8600). `groupId` is a saved device group,
    // resolved to concrete `deviceIds` when the action intent is created
    // (actionIntents/runScriptGroupTarget.ts), so the approval pins the
    // resolved list. A group resolving above 10 devices is refused there.
    deviceIds: z.array(uuid).min(1).max(10).optional(),
    groupId: uuid.optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    // Optional content pin for a library script: lowercase-hex sha256 of the
    // content in scriptVersions.sha256Content form (the `contentSha256`
    // get_script_details returns). Checked against the row being dispatched.
    expectedContentSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    // #4888 — an assistant may choose the run context, under exactly the
    // constraints a human caller has (services/scriptRunRequest.ts): the enum
    // excludes 'elevated', and the handler re-parses the pair through the very
    // same `executeScriptSchema` the HTTP route uses before it reaches
    // dispatch. The cross-field rules ("targetSessionId needs runAs=user",
    // "…and exactly one device") live there, not here, so the two callers
    // cannot disagree about them.
    ...aiRunContextInputShape,
  }).superRefine((data, ctx) => {
    const named = [data.scriptId, data.proposalId].filter((v) => typeof v === 'string').length;
    if (named !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scriptId'],
        message: 'run_script takes exactly one of scriptId or proposalId',
      });
    }
    if ((data.deviceIds !== undefined) === (data.groupId !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deviceIds'],
        message: 'run_script takes exactly one of deviceIds or groupId',
      });
    }
    // A proposal's content is literal and its digest pins that literal content;
    // there are no parameter definitions to bind, so accepting parameters would
    // mean running something the reviewer never saw.
    if (data.proposalId && data.parameters && Object.keys(data.parameters).length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['parameters'],
        message: 'a proposal-backed run does not take parameters',
      });
    }
    // The pin names a LIBRARY script's content; a proposal is pinned by its
    // own review digest, so accepting one here would be a check that never ran.
    if (data.proposalId && data.expectedContentSha256 !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expectedContentSha256'],
        message: 'expectedContentSha256 applies to library scripts only',
      });
    }
  }),

  // #3525: the bound mirrors MAX_GRACE_SECONDS in services/scriptCancellation —
  // the agent is only ever promised 0..30 s, so an assistant must not be able to
  // ask for a grace the fleet will silently clamp.
  cancel_script_execution: z.object({
    executionId: uuid,
    graceSeconds: z.number().int().min(0).max(30).optional(),
  }),

  manage_services: z.object({
    deviceId: uuid,
    action: z.enum(['list', 'start', 'stop', 'restart']),
    serviceName: z.string().max(255).optional(),
  }).refine(
    (data) => {
      if (['start', 'stop', 'restart'].includes(data.action) && !data.serviceName) {
        return false;
      }
      return true;
    },
    { message: 'serviceName is required for start/stop/restart actions' }
  ),

  security_scan: z.object({
    deviceId: uuid,
    action: z.enum(['scan', 'status', 'quarantine', 'remove', 'restore', 'vulnerabilities']),
    threatId: z.string().max(255).optional(),
    // A-W05 (D12b/Q9): the registry has always accepted these for the
    // `vulnerabilities` action (aiToolsSecurity.ts) — 'vulnerabilities' was
    // simply missing from this surface's `action` enum, making it unreachable
    // through the validated path. Adding it here is a schema-parity fix, not
    // a behavior change.
    severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).refine(
    (data) => {
      if (['quarantine', 'remove', 'restore'].includes(data.action) && !data.threatId) {
        return false;
      }
      return true;
    },
    { message: 'threatId is required for quarantine/remove/restore actions' }
  ),

  manage_processes: z.object({
    action: z.enum(['list', 'kill']),
    deviceId: uuid,
    processId: z.string().regex(/^\d+$/).max(20).optional(),
    // Optional at the tool-schema level (kill still works without it, same
    // as before) — but required for the manage_processes.kill act-manifest
    // entry to admit the call (actManifest.ts): a bare PID alone is never
    // sufficient identity for an unattended kill.
    processName: z.string().max(500).optional(),
    search: z.string().max(255).optional(),
    sortBy: z.enum(['cpu', 'memory', 'name', 'pid']).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).refine(
    (data) => {
      if (data.action === 'kill' && !data.processId) {
        return false;
      }
      return true;
    },
    { message: 'processId is required for kill action' }
  ),

  get_security_posture: z.object({
    deviceId: uuid.optional(),
    orgId: uuid.optional(),
    minScore: z.number().int().min(0).max(100).optional(),
    maxScore: z.number().int().min(0).max(100).optional(),
    riskLevel: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    includeRecommendations: z.boolean().optional(),
    ...pageZodShape(5, 500),
  }),

  get_sensitive_data_overview: z.object({
    view: z.enum(['dashboard', 'findings', 'scans']).optional(),
    status: z.enum(['open', 'remediated', 'accepted', 'false_positive']).optional(),
    risk: z.enum(['low', 'medium', 'high', 'critical']).optional(),
    dataType: z.enum(['pii', 'pci', 'phi', 'credential', 'financial']).optional(),
    deviceId: uuid.optional(),
    scanId: uuid.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),

  remediate_sensitive_data: z.object({
    findingIds: z.array(uuid).min(1).max(250),
    action: z.enum(['encrypt', 'quarantine', 'secure_delete', 'accept_risk', 'false_positive', 'mark_remediated']),
    confirm: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    secondApprovalToken: z.string().max(256).optional(),
    encryptionKeyRef: z.string().max(255).optional(),
    encryptionKeyVersion: z.string().max(100).optional(),
    quarantineDir: safePath.optional(),
  }),

  get_invite_funnel: z.object({}),

  delete_tenant: z.object({
    tenant_id: uuid,
    confirmation_phrase: z.string().min(1).max(500),
  }),

  get_fleet_device_stats: z.object({ orgId: uuid.optional(), ...fleetFilterZodShape(), ...pageZodShape(FLEET_SAMPLE_PAGE.defaultLimit, FLEET_SAMPLE_PAGE.maxLimit) }),

  get_fleet_health: z.object({
    orgId: uuid.optional(),
    siteId: uuid.optional(),
    scoreRange: z.enum(['critical', 'poor', 'fair', 'good']).optional(),
    trendDirection: z.enum(['improving', 'stable', 'degrading']).optional(),
    issueType: z.enum(['crashes', 'hangs', 'hardware', 'services', 'uptime']).optional(),
    includeTopIssues: z.boolean().optional(),
    ...fleetHealthActionShape,
    ...pageZodShape(15, 100),
  }),

  // Fleet hygiene findings (Task 8) — deduplicated fleet-wide findings feed.
  // `status` stays a free-form string (not a CSV-of-enum type) because the
  // handler itself validates the comma-separated list via
  // parseFleetFindingStatusCsv and returns a structured error on an invalid
  // value — see aiToolsFleet.ts.
  get_fleet_findings: z.object({
    kind: z.enum(['metric_anomaly_pattern', 'log_correlation', 'reliability_offenders']).optional(),
    severity: z.enum(['info', 'warning', 'error', 'critical']).optional(),
    status: z.string().max(200).optional(),
    orgId: uuid.optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),

  get_user_risk_scores: z.object({
    orgId: uuid.optional(),
    siteId: uuid.optional(),
    minScore: z.number().int().min(0).max(100).optional(),
    maxScore: z.number().int().min(0).max(100).optional(),
    trendDirection: z.enum(['up', 'down', 'stable']).optional(),
    search: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),

  get_user_risk_detail: z.object({
    userId: uuid,
    orgId: uuid.optional(),
    limit: z.number().int().min(1).max(100).optional().describe('Max recent events (default 10, max 100)'),
    includeDetails: z.boolean().optional(),
  }),

  assign_security_training: z.object({
    userId: uuid,
    orgId: uuid.optional(),
    moduleId: z.string().min(1).max(120).optional(),
    reason: z.string().min(1).max(500).optional(),
  }),

  // Backup & DR tool modules (extracted to aiToolSchemasBackup.ts)
  ...backupToolSchemas,

  file_operations: z.object({
    deviceId: uuid,
    action: z.enum(['list', 'read', 'write', 'delete', 'mkdir', 'rename']),
    path: safePath,
    content: z.string().max(1_000_000).optional(),
    newPath: safePath.optional(),
    // #9853: delete only — bypass the agent trash. The handler refuses it on
    // any other action and on agents below the cleanupGuard version gate.
    permanent: z.boolean().optional(),
  }).refine(
    (data) => data.action !== 'rename' || data.newPath !== undefined,
    { message: 'newPath (the full new path) is required for rename', path: ['newPath'] }
  ),

  analyze_disk_usage: z.object({
    deviceId: uuid,
    refresh: z.boolean().optional(),
    path: safePath.optional(),
    maxDepth: z.number().int().min(1).max(64).optional(),
    topFiles: z.number().int().min(1).max(500).optional(),
    topDirs: z.number().int().min(1).max(200).optional(),
    maxEntries: z.number().int().min(1_000).max(25_000_000).optional(),
    workers: z.number().int().min(1).max(32).optional(),
    timeoutSeconds: z.number().int().min(5).max(900).optional(),
    maxCandidates: z.number().int().min(1).max(200).optional(),
  }),

  disk_cleanup: z.object({
    deviceId: uuid,
    action: z.enum(['preview', 'execute']),
    // The volume to preview/clean. Normalised server-side; defaults to the
    // device's OS root. `safePath` (not `cleanupPath`) so the blocked-prefix
    // list applies — a scan ROOT is never /proc, /sys or /dev.
    path: safePath.optional(),
    categories: z.array(z.enum(['temp_files', 'browser_cache', 'package_cache', 'trash'])).max(10).optional(),
    paths: z.array(cleanupPath).min(1).max(200).optional(),
    // Execute needs an explicit id or the run remembered by this tool's preview.
    // The handler enforces the latter because it is process-local state.
    cleanupRunId: uuid.optional(),
    maxCandidates: z.number().int().min(1).max(200).optional(),
    includeReasons: z.boolean().optional(),
  }).refine(
    (data) => data.action === 'preview' || (data.action === 'execute' && Array.isArray(data.paths) && data.paths.length > 0),
    { message: 'paths are required for execute action' }
  ),

  /**
   * OS-native cleaners (Disk Cleanup v2 §5.3, §7.2). Client input that reaches
   * an argv is exactly two things: a membership-checked action id and one
   * bounded integer. Everything else about the command line is a constant in
   * the agent's own catalog.
   *
   * Deliberately NOT `.refine()`d — see the registry-parity test: a ZodEffects
   * has no `.shape`, and `toolActionEnum` reads the action enum out of it. The
   * "actionIds required for run" rule lives in the handler, exactly where
   * disk_cleanup's "paths required for execute" rule also lives.
   */
  system_cleanup: z.object({
    deviceId: uuid,
    action: z.enum(['list', 'run', 'status', 'cancel']),
    actionIds: z
      .array(z.enum(SYSTEM_CLEANUP_ACTION_IDS))
      .min(1)
      .max(SYSTEM_CLEANUP_ACTION_IDS.length)
      .optional(),
    params: z
      .object({
        // journalctl --vacuum-size, bounded 64 MiB … 4 GiB (§7.2) — the same
        // constants the route body schema uses.
        journalVacuumBytes: z.number().int().min(JOURNAL_VACUUM_MIN_BYTES).max(JOURNAL_VACUUM_MAX_BYTES).optional(),
      })
      .strict()
      .optional(),
    /** run's handle, for `status` and `cancel`. */
    cleanupRunId: uuid.optional(),
    /** A pending catalog request's id, for a `list` re-check. */
    commandId: uuid.optional(),
  }),

  query_audit_log: z.object({
    action: z.string().max(100).optional(),
    resourceType: z.string().max(100).optional(),
    resourceId: uuid.optional(),
    actorType: z.enum(ACTOR_TYPES).optional(),
    hoursBack: z.number().int().min(1).max(168).optional(),
    ...keysetZodShape(25, 100),
    includeDetails: z.boolean().optional(),
  }),

  get_network_changes: z.object({
    org_id: uuid.optional(),
    site_id: uuid.optional(),
    baseline_id: uuid.optional(),
    event_type: z.enum(['new_device', 'device_disappeared', 'device_changed', 'rogue_device']).optional(),
    acknowledged: z.boolean().optional(),
    since: z.string().datetime().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),

  acknowledge_network_device: z.object({
    event_id: uuid,
    notes: z.string().max(2000).optional(),
  }),

  configure_network_baseline: z.object({
    baseline_id: uuid.optional(),
    org_id: uuid.optional(),
    site_id: uuid.optional(),
    subnet: z.string().regex(/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/).optional(),
    scan_interval_hours: z.number().int().min(1).max(168).optional(),
    alert_on_new_device: z.boolean().optional(),
    alert_on_disappeared: z.boolean().optional(),
    alert_on_changed: z.boolean().optional(),
    alert_on_rogue_device: z.boolean().optional(),
  }),

  query_change_log: z.object({
    deviceId: uuid.optional(),
    startTime: z.string().datetime({ offset: true }).optional(),
    endTime: z.string().datetime({ offset: true }).optional(),
    changeType: z.enum(['software', 'service', 'startup', 'network', 'scheduled_task', 'user_account', 'hardware', 'os_version']).optional(),
    changeAction: z.enum(['added', 'removed', 'modified', 'updated']).optional(),
    ...keysetZodShape(25, 500),
    includeValues: z.boolean().optional(),
  }),

  network_discovery: z.object({
    deviceId: uuid,
    subnet: z.string().max(50).regex(
      /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/,
      'Invalid CIDR notation'
    ),
    scanType: z.enum(['ping', 'arp', 'full']).optional(),
  }),

  take_screenshot: deviceId.extend({
    monitor: z.number().int().min(0).max(10).optional(),
  }),

  analyze_screen: deviceId.extend({
    context: z.string().max(500).optional(),
    monitor: z.number().int().min(0).max(10).optional(),
  }),

  // Brain device context tools
  get_device_context: z.object({
    deviceId: uuid,
    includeResolved: z.boolean().optional().default(false),
  }),

  set_device_context: z.object(setDeviceContextShape),

  resolve_device_context: z.object({
    contextId: uuid,
  }),

  // Computer control with conditional field validation
  computer_control: z.object({
    deviceId: uuid,
    action: z.enum([
      'screenshot', 'left_click', 'right_click', 'middle_click',
      'double_click', 'mouse_move', 'scroll', 'key', 'type',
    ]),
    x: z.number().int().min(0).max(10000).optional(),
    y: z.number().int().min(0).max(10000).optional(),
    text: z.string().max(1000).optional(),
    key: z.string().max(50).regex(/^[a-zA-Z0-9_]+$/, 'Invalid key name').optional(),
    modifiers: z.array(z.enum(['ctrl', 'alt', 'shift', 'meta'])).max(4).optional(),
    scrollDelta: z.number().int().min(-100).max(100).optional(),
    monitor: z.number().int().min(0).max(10).optional(),
    captureAfter: z.boolean().optional(),
    captureDelayMs: z.number().int().min(0).max(3000).optional(),
  }).superRefine((data, ctx) => {
    const MOUSE_ACTIONS = ['left_click', 'right_click', 'middle_click', 'double_click', 'mouse_move', 'scroll'];
    if (MOUSE_ACTIONS.includes(data.action)) {
      if (data.x === undefined || data.y === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `x and y coordinates are required for ${data.action} action`,
          path: ['x'],
        });
      }
    }
    if (data.action === 'key' && !data.key) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'key field is required for key action',
        path: ['key'],
      });
    }
    if (data.action === 'type' && !data.text) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'text field is required for type action',
        path: ['text'],
      });
    }
  }),

  // Boot performance & startup tools
  analyze_boot_performance: z.object({
    deviceId: uuid,
    bootsBack: z.number().int().min(1).max(30).optional(),
    triggerCollection: z.boolean().optional(),
    includePaths: z.boolean().optional(),
  }),

  manage_startup_items: z.object({
    deviceId: uuid,
    itemName: z.string().min(1).max(255),
    itemId: z.string().max(512).optional(),
    itemType: z.string().max(64).optional(),
    itemPath: z.string().max(2048).optional(),
    action: z.enum(['disable', 'enable']),
    reason: z.string().max(500).optional(),
  }),

  // CIS hardening tools
  get_cis_compliance: z.object({
    orgId: uuid.optional(),
    baselineId: uuid.optional(),
    deviceId: uuid.optional(),
    osType: z.enum(['windows', 'macos', 'linux']).optional(),
    minScore: z.number().int().min(0).max(100).optional(),
    maxScore: z.number().int().min(0).max(100).optional(),
    includeSummary: z.boolean().optional(),
    ...pageZodShape(12, 500),
  }).refine(
    (data) => data.minScore == null || data.maxScore == null || data.minScore <= data.maxScore,
    { message: 'minScore must be <= maxScore' },
  ),

  get_cis_device_report: z.object({
    deviceId: uuid,
    baselineId: uuid.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  apply_cis_remediation: z.object({
    deviceId: uuid,
    baselineId: uuid.optional(),
    baselineResultId: uuid.optional(),
    checkIds: z.array(z.string().min(1).max(120)).min(1).max(100),
    // `rollback` is offered nowhere; it stays valid here so that an approval filed
    // earlier ends in the handler's refusal, not in a schema error (#15501).
    action: z.enum(['apply', 'rollback']).default('apply'),
    reason: z.string().max(1000).optional(),
  }),

  // Software policy tools
  get_software_compliance: z.object({
    policyId: uuid.optional(),
    deviceIds: z.array(uuid).max(500).optional(),
    status: z.enum(['compliant', 'violation', 'unknown']).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),

  manage_software_policy: z.object({
    action: z.enum(['create', 'update', 'delete', 'list', 'get']),
    policyId: uuid.optional(),
    orgId: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(4000).optional(),
    mode: z.enum(['allowlist', 'blocklist', 'audit']).optional(),
    // One software rule schema for the route and this tool (#7947).
    software: z.array(softwarePolicyRuleSchema).max(1000).optional(),
    approved: z.array(oppositeListRuleSchema).max(1000).optional(),
    denied: z.array(oppositeListRuleSchema).max(1000).optional(),
    allowUnknown: z.boolean().optional(),
    targetType: z.enum(['organization', 'site', 'device_group', 'devices']).optional(),
    targetIds: z.array(uuid).max(1000).optional(),
    priority: z.number().int().min(0).max(100).optional(),
    enforceMode: z.boolean().optional(),
    isActive: z.boolean().optional(),
    remediationOptions: z.object({
      autoUninstall: z.boolean().optional(),
      notifyUser: z.boolean().optional(),
      gracePeriod: z.number().int().min(0).max(24 * 90).optional(), // hours; max 90 days
      cooldownMinutes: z.number().int().min(1).max(24 * 90 * 60).optional(),
      maintenanceWindowOnly: z.boolean().optional(), // accepted for compatibility; does nothing and is not offered (#8959 OD-4)
    }).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).refine(
    (data) => !['update', 'delete', 'get'].includes(data.action) || !!data.policyId,
    { message: 'policyId is required for update/delete/get actions' }
  ).refine(
    // The handler's create branch only reads name/mode (aiToolsCompliance.ts)
    // — it never reads targetType/targetIds, so requiring targetType here
    // rejected valid creates for a field the handler ignores.
    (data) => data.action !== 'create' || (!!data.name && !!data.mode),
    { message: 'name and mode are required for create action' }
  ),

  remediate_software_violation: z.object({
    policyId: uuid,
    deviceIds: z.array(uuid).max(500).optional(),
    autoUninstall: z.boolean().optional(),
  }),

  // Agent log tools
  search_agent_logs: z.object({
    orgId: uuid.optional(),
    deviceIds: z.array(uuid).max(50).optional(),
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    component: z.string().max(100).optional(),
    startTime: z.string().datetime({ offset: true }).optional(),
    endTime: z.string().datetime({ offset: true }).optional(),
    message: z.string().max(500).optional(),
    // Full-control W13 (#6783): watchdog logs (component `watchdog.*`) only, or excluding them.
    source: z.enum(['agent', 'watchdog']).optional(),
    ...keysetZodShape(18, 500),
    includeFields: z.boolean().optional(),
  }),

  set_agent_log_level: z.object({
    deviceId: uuid,
    level: z.enum(['debug', 'info', 'warn', 'error']),
    durationMinutes: z.number().int().min(1).max(1440).optional(),
  }),

  capture_agent_pprof: z.object({
    deviceId: uuid,
    profile: z.enum(['heap', 'goroutine', 'all']).optional(),
  }),

  // Event log tools
  search_logs: z.object({
    query: z.string().max(500).nullish(),
    timeRange: z.object({
      start: z.string().datetime({ offset: true }),
      end: z.string().datetime({ offset: true }),
    }).optional(),
    level: z.array(z.enum(['info', 'warning', 'error', 'critical'])).max(4).optional(),
    category: z.array(z.enum(['security', 'hardware', 'application', 'system'])).max(4).optional(),
    source: z.string().max(255).optional(),
    deviceIds: z.array(uuid).max(500).optional(),
    siteIds: z.array(uuid).max(500).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    offset: z.number().int().min(0).optional(),
    cursor: z.string().max(1024).nullish(),
    countMode: z.enum(['exact', 'estimated', 'none', 'normal']).nullish(),
    sortBy: z.enum(['timestamp', 'level', 'device']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    includeFullMessage: z.boolean().optional(),
  }),

  // A-W05 (D13a): read_artifact pages a stored tool-result artifact by byte
  // offset. `offset`/`maxChars` mirror ARTIFACT_READ_MAX_CHARS
  // (services/artifacts/artifactService.ts) — kept as a literal here rather
  // than imported, matching this file's existing convention of literal
  // bounds for tool inputs.
  read_artifact: z.object({
    handle: uuid,
    offset: z.number().int().min(0).optional(),
    maxChars: z.number().int().min(1).max(6000).optional(),
  }),

  // Trust Center W2 (Ruling 15): read-only page status.
  get_trust_page_status: z.object({
    orgId: uuid,
  }),

  // #9763: partner settings inheritance read (the two inheritance routes' query schemas).
  get_partner_settings_inheritance: partnerSettingsInheritanceInputSchema,

  // Tool Catalog W03 (#5218). `document` is an OPEN record on purpose: a
  // structurally broken or oversized document must reach the flow validator
  // (byte bound first, then the v1 schema) and come back as FlowIssues, not as
  // a chat-level schema rejection.
  draft_flow: z.object({
    document: z.record(z.string(), z.unknown()),
    flowId: uuid.optional(),
    expectedVersion: z.number().int().min(1).optional(),
    ownerScope: z.enum(['organization', 'partner']).optional(),
    orgId: uuid.optional(),
    slug: z.string().min(2).max(48).optional(),
  }),
  validate_flow: z.object({
    document: z.record(z.string(), z.unknown()),
    ownerScope: z.enum(['organization', 'partner']).optional(),
    orgId: uuid.optional(),
  }),
  get_flow: z.object({ flowId: uuid }),
  list_flows: z.object({
    orgId: uuid.optional(),
    status: z.enum(['draft', 'enabled', 'paused', 'disabled']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  // Tool Catalog W04 (#5219, Task A11): flow runs.
  run_flow: z.object({
    flowId: uuid,
    orgId: uuid.optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  }),
  list_flow_runs: z.object({
    flowId: uuid.optional(),
    orgId: uuid.optional(),
    status: z.enum(['queued', 'running', 'waiting', 'awaiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  get_flow_run: z.object({ runId: uuid }),
  cancel_flow_run: z.object({ runId: uuid }),
  // #8973 W4: read-only business-hours calendars (spec §5.7).
  list_business_calendars: z.object({
    orgId: uuid.optional(),
    includeArchived: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  // #8883 W5: ticket routing rules. The handler re-validates writes against
  // the shared create/update/reorder schemas; these are the model-facing shape.
  list_ticket_routing_rules: z.object({ orgId: uuid.optional(), limit: z.number().int().min(0).max(200).optional() }),
  test_ticket_routing_rule: z.object({
    orgId: uuid,
    source: z.enum(['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist']),
    subject: z.string().min(1).max(255),
    requesterEmail: z.string().max(320).nullable(),
    categoryId: uuid.optional(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
  }),
  manage_ticket_routing_rules: z.object(ticketRoutingManageShape),
  ioc_hunt: z.object(iocHuntShape).superRefine((data, ctx) => {
    for (const key of IOC_HUNT_REQUIRED[data.action]) {
      if (data[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required for ${data.action}` });
    }
  }),

  export_dataset: z.object({
    dataset: z.enum(EXPORT_DATASETS),
    format: z.enum(['jsonl', 'csv']).optional(),
    filters: z.record(z.string(), z.unknown()).optional(),
    deviceIds: z.array(uuid).max(200).optional(),
    siteId: uuid.optional(),
    maxRows: z.number().int().min(1).max(1_000_000).optional(),
  }),

  // Execution plane W04 — sandbox workspace tools. Bounds mirror
  // WORKSPACE_MCP_SHAPES (services/workspace/workspaceTools.ts); this map is
  // the gate the non-SDK callers (chat dispatch, MCP server) pass through. A
  // tool with no entry here is REJECTED by validateToolInput, not defaulted.
  workspace_stage: z.object({
    handles: z.array(uuid).min(1).max(200),
    into: z.string().max(200).optional(),
  }).strict(),
  workspace_run: z.object({
    script: z.string().min(1).max(100_000),
    language: z.enum(['bash', 'python', 'node']),
    timeoutSeconds: z.number().int().min(1).max(600).optional(),
    stdinHandle: uuid.optional(),
  }).strict(),
  workspace_collect: z.object({
    paths: z.array(z.string().min(1).max(400)).min(1).max(50),
    labels: z.record(z.string().max(400), z.string().max(200)).optional(),
  }).strict(),
  workspace_cancel: z.object({}).strict(),

  get_log_trends: z.object({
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
  }),

  detect_log_correlations: z.object({
    orgId: uuid.optional(),
    pattern: z.string().min(1).max(1000),
    isRegex: z.boolean().optional(),
    timeWindow: z.number().int().min(30).max(86_400).optional(),
    minDevices: z.number().int().min(1).max(200).optional(),
    minOccurrences: z.number().int().min(1).max(50_000).optional(),
  }),

  // Configuration policy tools
  list_configuration_policies: z.object({
    status: z.enum(['active', 'inactive', 'archived']).optional(),
    ...pageZodShape(20, 100),
  }),

  get_effective_configuration: z.object({
    deviceId: uuid,
    featureType: z.enum(CONFIG_FEATURE_TYPES).optional(),
    includeSettings: z.boolean().optional(),
  }),

  preview_configuration_change: z.object({
    deviceId: uuid,
    add: z.array(z.object({
      configPolicyId: uuid,
      level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
      targetId: uuid,
      priority: z.number().int().optional(),
    })).optional(),
    remove: z.array(uuid).optional(),
  }),

  apply_configuration_policy: z.object({
    configPolicyId: uuid,
    level: z.enum(['partner', 'organization', 'site', 'device_group', 'device']),
    targetId: uuid,
    priority: z.number().int().min(0).max(1000).optional(),
    // Advertised by the registry and read by the handler: declared, or they
    // are refused as unknown (#11861). Same validators as the REST route.
    roleFilter: assignPolicySchema.shape.roleFilter,
    osFilter: assignPolicySchema.shape.osFilter,
  }),

  remove_configuration_policy_assignment: z.object({
    assignmentId: uuid,
  }),

  manage_configuration_policy: z.object({
    action: z.enum(['create', 'update', 'activate', 'deactivate', 'delete']),
    policyId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    description: z.string().optional(),
    status: z.enum(['active', 'inactive', 'archived']).optional(),
    ...configPolicyOwnerShape,
  }),

  get_configuration_policy: z.object({
    policyId: uuid,
  }),

  configuration_policy_compliance: z.object({
    action: z.enum(['summary', 'status']),
    policyId: uuid.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  manage_policy_feature_link: z.object({
    action: z.enum(['add', 'update', 'remove', 'list', 'describe']),
    configPolicyId: uuid.optional(),
    featureLinkId: uuid.optional(),
    // Derived from the canonical list, never hand-copied: this enum had drifted
    // four values behind `configFeatureTypeEnum` and behind the enum the tool's
    // own definition advertises, so remote_access / pam / onedrive_helper /
    // vulnerability were documented and DB-valid but rejected here — those
    // feature types could not be linked from AI/MCP at all (#2814).
    featureType: z.enum(CONFIG_FEATURE_TYPES).optional(),
    featurePolicyId: uuid.optional().nullable(),
    inlineSettings: z.record(z.string(), z.unknown()).optional().nullable(),
  }).superRefine((input, ctx) => {
    const field = input.action === 'describe' ? 'featureType' : 'configPolicyId';
    if (!input[field]) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: `${field} is required for ${input.action}` });
  }),

  // Monitor definition tools (#5289 Task 8). `definition` is deep-validated by
  // createMonitorDefinitionSchema/updateMonitorDefinitionSchema inside the
  // handler itself (aiToolsMonitors.ts) — this entry is defense-in-depth only.
  list_monitors: z.object({
    kind: monitorKindSchema.optional(),
    enabled: z.boolean().optional(),
    ...pageZodShape(25, 100),
  }),

  get_monitor: z.object({
    monitorId: uuid,
  }),

  // #5290 (W03) monitor activity/escalation tools — defense-in-depth only,
  // same as the other monitor entries above (deep validation lives in the
  // handler in aiToolsMonitors.ts).
  get_monitor_activity: z.object({
    monitorId: uuid,
    deviceId: uuid.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),

  reset_monitor_escalation: z.object({
    monitorId: uuid,
    deviceId: uuid,
  }),

  // NOTE: named manage_monitor_definitions, NOT manage_monitors — that name is
  // already taken by the unrelated network-monitor CRUD tool below
  // (query_monitors / manage_monitors, aiToolsMonitoring.ts).
  manage_monitor_definitions: z.object({
    action: z.enum(['describe', 'create', 'update', 'delete', 'enable', 'disable', 'attach', 'detach']),
    kind: monitorKindSchema.optional(),
    monitorId: uuid.optional(),
    definition: z.record(z.string(), z.unknown()).optional(),
    configPolicyId: uuid.optional(),
    attachmentId: uuid.optional(),
    enabled: z.boolean().optional(),
    overrides: z.record(z.string(), z.unknown()).optional().nullable(),
  }),

  manage_backup_profiles: z.object({
    action: z.enum(['list', 'get', 'create', 'update', 'delete']),
    profileId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    description: z.string().max(2000).optional(),
    ownerScope: z.enum(['organization', 'partner']).optional(),
    selections: backupProfileSelectionsSchema.optional(),
    isActive: z.boolean().optional(),
    orgId: uuid.optional(),
  }),

  // Playbook tools
  list_playbooks: z.object({
    category: z.enum(['disk', 'service', 'memory', 'patch', 'security', 'all']).optional(),
    includeSteps: z.boolean().optional(),
    ...pageZodShape(25, 100),
  }),

  execute_playbook: z.object({
    playbookId: uuid,
    deviceId: uuid,
    variables: z.record(z.string(), z.unknown()).optional(),
    context: z.record(z.string(), z.unknown()).optional(),
  }),

  get_playbook_history: z.object({
    deviceId: uuid.optional(),
    playbookId: uuid.optional(),
    status: z.enum(['pending', 'running', 'waiting', 'completed', 'failed', 'rolled_back', 'cancelled']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  // Script library tools
  search_script_library: z.object({
    search: z.string().max(200).optional(),
    category: z.string().max(100).optional(),
    language: z.enum(['powershell', 'bash', 'python', 'cmd', 'zsh']).optional(),
    osType: z.enum(['windows', 'macos', 'linux']).optional(),
    includeTemplates: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_script_details: z.object({
    scriptId: uuid,
    includeContent: z.boolean().optional(),
    includeVersionHistory: z.boolean().optional(),
    includeExecutionStats: z.boolean().optional(),
  }),
  // Script-library read tools used by the script-builder assistant. These were
  // wired through TOOL_TIERS + TOOL_PERMISSIONS (#1457) but lacked an input
  // schema here, so validateToolInput rejected every call ("No input schema
  // defined") — the tool surfaced past the guardrail yet still never executed.
  // Shapes mirror the script-builder tool registrations in scriptBuilderTools.ts.
  list_scripts: z.object({
    search: z.string().max(200).optional(),
    category: z.string().optional(),
    language: z.enum(['powershell', 'bash', 'python', 'cmd']).optional(),
    osType: z.enum(['windows', 'macos', 'linux']).optional(),
    ...pageZodShape(15, 50),
  }),
  list_script_templates: z.object({
    search: z.string().max(200).optional(),
    category: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  // #10417: scriptId OR deviceId — "did my push run on device X" has no script id.
  get_script_execution_history: z.object({
    scriptId: uuid.optional(),
    deviceId: uuid.optional(),
    since: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }).refine(
    (data) => Boolean(data.scriptId || data.deviceId),
    { message: 'Either scriptId or deviceId must be provided' }
  ),
  get_script_execution: z.object({
    executionId: uuid,
    stdoutOffset: z.number().int().min(0).optional(),
    stdoutMaxChars: z.number().int().min(1).max(5000).optional(),
    stderrMaxChars: z.number().int().min(1).max(8000).optional(),
  }),

  // Monitoring tools
  query_monitors: z.object({
    status: z.enum(['online', 'offline', 'degraded', 'unknown']).optional(),
    monitorType: z.string().max(50).optional(),
    isActive: z.boolean().optional(),
    search: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  manage_monitors: z.object({
    action: z.enum(['get', 'create', 'update', 'delete']),
    monitorId: uuid.optional(),
    // #11861: a retired create/update argument the registry still advertises
    // (like name/target below); accepted so an older prompt gets the
    // retirement guidance instead of an unknown-argument refusal.
    assetId: uuid.optional(),
    name: z.string().max(255).optional(),
    monitorType: z.enum(['icmp_ping', 'tcp_port', 'http_check', 'dns_check']).optional(),
    target: z.string().max(500).optional(),
    pollingInterval: z.number().int().min(10).max(86400).optional(),
    timeout: z.number().int().min(1).max(120).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    isActive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    orgId: uuid.optional(),
  }).refine(
    (d) => {
      const needsId = ['get', 'update', 'delete'];
      return !needsId.includes(d.action) || !!d.monitorId;
    },
    { message: 'monitorId is required for get/update/delete actions' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.monitorType && !!d.target),
    { message: 'name, monitorType, and target are required for create' },
  ),

  get_service_monitoring_status: z.object({
    action: z.enum(['status', 'summary', 'results', 'known_services']),
    deviceId: uuid.optional(),
    watchType: z.enum(['service', 'process']).optional(),
    name: z.string().max(255).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    until: z.string().datetime({ offset: true }).optional(),
    search: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }).refine(
    (d) => !['status', 'summary'].includes(d.action) || !!d.deviceId,
    { message: 'deviceId is required for status/summary actions' },
  ),

  // Registration-debt payoff: schemas for tools that were registered in
  // aiTools but had no Zod input schema (legacySchemaGaps in
  // aiToolsRegistryParity.test.ts). See that file's history for context.
  query_analytics: z.object({
    action: z.enum(['sla_compliance', 'capacity_predictions', 'sla_definitions']),
    slaId: uuid.optional(),
    deviceId: uuid.optional(),
    metricType: z.string().max(50).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_executive_summary: z.object({
    periodType: z.string().max(20).optional(),
  }),

  query_psa_status: z.object({
    connectionId: uuid.optional(),
    ...pageZodShape(25, 100),
  }),

  search_documentation: z.object({
    query: z.string().min(1).max(500),
    section: z.enum(['getting-started', 'deploy', 'agents', 'security', 'features', 'monitoring', 'reference']).optional(),
    limit: z.number().int().min(1).max(5).optional().describe('Max pages (default 5, max 5)'),
  }),

  query_webhooks: z.object({
    status: z.enum(['active', 'disabled', 'error']).optional(),
    includeDeliveries: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),

  test_webhook: z.object({
    webhookId: uuid,
  }),

  manage_delivery: deliveryToolSchema,

  manage_notification_channels: z.object({
    action: z.enum(['list', 'test', 'create', 'update', 'delete']),
    channelId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    type: z.enum(['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms']).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    enabled: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
    orgId: uuid.optional(),
  }).refine(
    (d) => !['test', 'update', 'delete'].includes(d.action) || !!d.channelId,
    { message: 'channelId is required for test/update/delete actions' },
  ).refine(
    (d) => d.action !== 'create' || (!!d.name && !!d.type && !!d.config),
    { message: 'name, type, and config are required for create' },
  ),

  query_custom_fields: z.object({
    action: z.enum(['list_definitions', 'get_device_values']),
    deviceId: uuid.optional(),
    ...pageZodShape(15, 100),
  }).refine(
    (d) => d.action !== 'get_device_values' || !!d.deviceId,
    { message: 'deviceId is required for get_device_values' },
  ),

  create_incident: z.object({
    title: z.string().min(1).max(500),
    classification: z.enum([
      'malware', 'ransomware', 'phishing', 'data_breach',
      'unauthorized_access', 'denial_of_service', 'insider_threat', 'other',
    ]),
    severity: z.enum(['p1', 'p2', 'p3', 'p4']),
    summary: z.string().max(5000).optional(),
    relatedAlertIds: z.array(uuid).max(200).optional(),
    affectedDeviceIds: z.array(uuid).max(200).optional(),
  }),

  execute_containment: z.object({
    incidentId: uuid,
    deviceId: uuid,
    actionType: z.enum(['process_kill', 'network_isolation', 'account_disable', 'usb_block']),
    ttlHours: z.number().int().min(1).max(720).optional(),
    reason: z.string().trim().min(1).max(2000).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    approvalRef: z.string().max(128).optional(),
  }),

  // Network-isolation W13 (#10101): no generation, org or allowlist field — the
  // approval binding comes from the pinned effect digest, never from the model.
  release_containment: z.object({
    deviceId: uuid,
    isolationId: uuid,
    reason: z.string().trim().min(1).max(2000),
  }),

  collect_evidence: z.object({
    incidentId: uuid,
    deviceId: uuid,
    evidenceTypes: z.array(z.enum(['logs', 'processes', 'connections', 'screenshot'])).min(1),
  }),

  get_incident_timeline: z.object({
    incidentId: uuid,
    includeEvidenceMetadata: z.boolean().optional(),
  }),

  generate_incident_report: z.object({
    incidentId: uuid,
  }),

  manage_update_rings: z.object({
    action: z.enum(['list', 'get', 'create', 'update']),
    ringId: uuid.optional(),
    name: z.string().min(1).max(255).optional(),
    description: z.string().max(2000).optional(),
    // Bounds mirror the HTTP route (routes/updateRings.ts) and the underlying
    // columns (#2814 review).
    deferralDays: z.number().int().min(0).max(365).optional(),
    deadlineDays: z.number().int().min(0).max(365).optional(),
    gracePeriodHours: z.number().int().min(0).max(168).optional(),
    categories: z.array(z.string().max(100)).max(50).optional(),
    excludeCategories: z.array(z.string().max(100)).max(50).optional(),
    autoApprove: ringAutoApproveSchema.optional(),
    appRules: ringAppRulesSchema.optional(),
    featureUpdates: ringFeatureUpdatesSchema.optional(),
    holdFailingVersions: z.boolean().optional(),
    restorePreviousOnMissing: z.boolean().optional(),
    enabled: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  manage_backup_configs: z.object({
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
    orgId: uuid.optional(),
  }).superRefine((data, ctx) => {
    // Network share local destinations are not supported; the handler
    // repeats this against the merged settings on update.
    // providerConfig is optional here (an update may change only other
    // fields); the handler checks the merged settings.
    const targetError = data.providerConfig === undefined
      ? null
      : localDestinationTargetError(data.provider, data.providerConfig);
    if (targetError) ctx.addIssue({ code: 'custom', message: targetError, path: ['providerConfig', 'path'] });
  }),

  manage_scheduled_tasks: z.object({
    deviceId: uuid,
    action: z.enum(['list', 'run', 'disable', 'enable']),
    taskName: z.string().min(1).max(512).optional(),
    search: z.string().max(200).optional(),
  }).refine(
    (d) => !['run', 'disable', 'enable'].includes(d.action) || !!d.taskName,
    { message: 'taskName (full task path) is required for run/disable/enable' },
  ),

  registry_operations: z.object({
    action: z.enum(['read_key', 'get_value', 'set_value', 'create_key', 'delete_key']),
    deviceId: uuid,
    keyPath: z.string().min(1).max(1024),
    valueName: z.string().max(256).optional(),
    valueData: z.string().max(8192).optional(),
    valueType: z.enum(['REG_SZ', 'REG_DWORD', 'REG_QWORD', 'REG_BINARY', 'REG_EXPAND_SZ', 'REG_MULTI_SZ']).optional(),
  }).refine(
    (d) => d.action !== 'get_value' || !!d.valueName,
    { message: 'valueName is required for get_value' },
  ).refine(
    (d) => d.action !== 'set_value' || (!!d.valueName && d.valueData !== undefined),
    { message: 'valueName and valueData are required for set_value' },
  ),

  query_agent_versions: z.object({
    action: z.enum(['list_versions', 'check_upgrades']),
    platform: z.enum(['windows', 'macos', 'linux']).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),

  // CIPP deep-data read tools (aiToolsCipp.ts). Keys mirror each tool's
  // input_schema exactly — validateToolInput rejects an undefined key, so a
  // missing field here would refuse a valid call rather than ignore it.
  cipp_query_groups: z.object({
    search: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    orgId: uuid.optional(),
  }),

  cipp_query_licenses: z.object({
    search: z.string().max(255).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    orgId: uuid.optional(),
  }),

  cipp_query_devices: z.object({
    search: z.string().max(255).optional(),
    complianceState: z.string().max(100).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    orgId: uuid.optional(),
  }),

  cipp_query_mfa: z.object({
    search: z.string().max(255).optional(),
    mfaEnabled: z.boolean().optional(),
    adminsOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    orgId: uuid.optional(),
  }),

  trigger_agent_upgrade: z.object({
    deviceIds: z.array(uuid).min(1).max(50),
    targetVersion: z.string().max(100).optional(),
  }),

  trigger_agent_restart: z.object({
    deviceIds: z.array(uuid).min(1).max(50),
  }),

  list_remote_sessions: z.object({
    status: z.enum(['pending', 'connecting', 'active', 'disconnected', 'failed']).optional(),
    type: z.enum(['terminal', 'desktop', 'file_transfer']).optional(),
    deviceId: uuid.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  create_remote_session: z.object({
    deviceId: uuid,
    type: z.enum(['terminal', 'file_transfer']),
  }),

  manage_tags: z.object({
    action: z.enum(['list', 'add', 'remove']),
    deviceId: uuid.optional(),
    tags: z.array(z.string().min(1).max(100)).max(50).optional(),
    search: z.string().max(200).optional(),
  }).refine(
    (d) => d.action === 'list' || !!d.deviceId,
    { message: 'deviceId is required for add/remove' },
  ).refine(
    (d) => d.action === 'list' || (Array.isArray(d.tags) && d.tags.length > 0),
    { message: 'tags array is required for add/remove' },
  ),

  query_compliance_policies: z.object({
    enabled: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),

  get_compliance_status: z.object({
    policyId: uuid,
    status: z.enum(['compliant', 'non_compliant', 'pending', 'error']).optional(),
    deviceId: uuid.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),

  manage_software_policies: z.object({
    action: z.enum(['list', 'get', 'create', 'update']),
    policyId: uuid.optional(),
    ownerScope: z.enum(['organization', 'partner']).optional(),
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(4000).optional(),
    mode: z.enum(['allowlist', 'blocklist', 'audit']).optional(),
    rules: z.object({
      // #7947: the one software rule schema, so a rules replacement can keep
      // permittedOnly / literalName (the handler refuses a mode-only key under
      // another mode).
      software: z.array(softwarePolicyRuleSchema).max(1000).optional(),
      approved: z.array(oppositeListRuleSchema).max(1000).optional(),
      denied: z.array(oppositeListRuleSchema).max(1000).optional(),
      allowUnknown: z.boolean().optional(),
    }).optional(),
    enforceMode: z.boolean().optional(),
    remediationOptions: z.object({
      autoUninstall: z.boolean().optional(),
      notifyUser: z.boolean().optional(),
      gracePeriod: z.number().int().min(0).max(2160).optional(),
      cooldownMinutes: z.number().int().min(1).max(129600).optional(),
      maintenanceWindowOnly: z.boolean().optional(), // accepted for compatibility; does nothing and is not offered (#8959 OD-4)
    }).optional(),
    isActive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    orgId: uuid.optional(),
  }).refine(
    (data) => !['get', 'update'].includes(data.action) || !!data.policyId,
    { message: 'policyId is required for get/update actions' }
  ).refine(
    (data) => data.action !== 'create' || (!!data.name && !!data.mode),
    { message: 'name and mode are required for create action' }
  ),

  manage_peripheral_policies: z.object({
    action: z.enum(['list', 'get', 'create', 'update']),
    policyId: uuid.optional(),
    name: z.string().min(1).max(200).optional(),
    deviceClass: z.enum(peripheralDeviceClassEnum.enumValues).optional(),
    action_type: z.enum(peripheralPolicyActionEnum.enumValues).optional(),
    exceptions: z.array(z.object({
      vendor: z.string().max(255).optional(),
      product: z.string().max(255).optional(),
      serialNumber: z.string().max(255).optional(),
      allow: z.boolean().optional(),
      reason: z.string().max(2000).optional(),
      expiresAt: z.string().datetime({ offset: true }).optional(),
    })).max(500).optional(),
    isActive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    orgId: uuid.optional(),
  }).refine(
    (data) => !['get', 'update'].includes(data.action) || !!data.policyId,
    { message: 'policyId is required for get/update actions' }
  ).refine(
    (data) => data.action !== 'create' || (!!data.name && !!data.deviceClass && !!data.action_type),
    { message: 'name, deviceClass, and action_type are required for create action' }
  ),

  // Fleet orchestration tools
  ...fleetToolInputSchemas,

  // Microsoft 365 typed Graph read-query tools (extracted to aiToolSchemasM365.ts)
  ...m365ToolSchemas,
};

/** The answer for an input refused only because pattern checks were busy (retryable). */
export const PATTERN_CHECK_BUSY_MESSAGE = 'Pattern checks are busy. Try again in a moment with the same input.';

/**
 * Validate tool input against the registered schema.
 * Returns { success: true } if valid, or { success: false, error } with details.
 */
export function validateToolInput(
  toolName: string,
  input: Record<string, unknown>
): { success: true } | { success: false; error: string } {
  const schema = toolInputSchemas[toolName];
  if (!schema) {
    console.warn(`[AI] No input schema defined for tool "${toolName}" — rejecting input`);
    return { success: false, error: `No input schema registered for tool "${toolName}"` };
  }

  // #11861: a plain z.object STRIPS a key it does not define, so an invented
  // argument used to pass here and be ignored by the handler. Refuse it, naming
  // the key and the accepted ones (aiToolUnknownKeys.ts says which objects are
  // checked: plain and strict objects and discriminated unions; records,
  // passthrough objects and plain unions stay open by design).
  const unknown = findUnknownInputKeys(schema, input);
  const result = schema.safeParse(input);
  if (result.success && unknown.length === 0) {
    return { success: true };
  }

  // A strict schema reports the same keys as `unrecognized_keys`; the finding
  // above already names them (with the accepted list), so drop that duplicate —
  // only when the finding at the same path covers every key it names.
  const zodIssues = result.success
    ? []
    : result.error.issues.filter((i) => !(i.code === 'unrecognized_keys' && unknownKeysCovered(unknown, i.path, i.keys)));

  // A pattern check refused only because the shared per-turn probe budget was
  // spent says nothing about the input: the same call can pass in a moment.
  if (unknown.length === 0 && onlyRetryablePatternCheckIssues(zodIssues)) {
    return { success: false, error: PATTERN_CHECK_BUSY_MESSAGE };
  }

  // Object-level refinements (e.g. "install requires patchIds and deviceIds")
  // carry an empty `path`, so prefixing every message with `${path}: ` yields a
  // dangling `: message` and, once joined onto the banner, a doubled colon
  // ("Invalid input: : ..."). Only prefix the path when there is one.
  const issues = [
    ...unknown.map(formatUnknownKeyFinding),
    ...zodIssues.map(i => {
      const path = i.path.join('.');
      return path ? `${path}: ${i.message}` : i.message;
    }),
  ].join('; ');
  return { success: false, error: `Invalid input: ${issues}` };
}

/**
 * The input refusal for a call about to be filed as an approval, or null.
 * #9854 (chat) and #14490 (background agent runs): a call this check refuses
 * can never run, because `executeTool` applies the same `validateToolInput`
 * when the approved action is released, so it must not be put to a human.
 *
 * A tool with no registered schema returns null: tenant (BYO MCP), extension,
 * flow and session-aware (Microsoft 365, Google Workspace) tools validate on
 * their own path, as in chat. Release keeps its own check either way.
 */
export function preApprovalToolInputRefusal(toolName: string, input: Record<string, unknown>): string | null {
  if (!Object.hasOwn(toolInputSchemas, toolName)) return null;
  const validation = validateToolInput(toolName, input);
  return validation.success ? null : validation.error;
}
