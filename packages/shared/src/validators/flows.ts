import { z } from 'zod';
import { isStructurallyValidCron } from '../utils/cron';
import {
  JOB_TRIGGER_CRON_MAX,
  JOB_TRIGGER_EVENT_TYPE_MAX,
  JOB_TRIGGER_TIMEZONE_MAX,
  MAX_TRIGGERS,
  QUIET_PERIOD_MINUTES,
  isFiveFieldCron,
  quietPeriodMinutesSchema,
  refineJobTriggerList,
} from './automationTriggers';
import { FLOW_LIMIT_CEILINGS } from './flowBudgets';
import type { FlowAdmissionRefusal, FlowUsageDto } from './flowBudgets';
import { FLOW_WEBHOOK_AUTH_MODES } from './flowWebhooks';
import type { FlowWebhookInfoDto } from './flowWebhooks';

/**
 * Flow documents (tool catalog W3, #5218). Stored as `flows.definition jsonb`.
 * Catalog-aware validation lives on the API; this module is browser safe.
 *
 * Two versions are read (#13824 B2a, contract C8):
 *  - v1 has one `trigger`. Nothing rewrites a v1 document: published versions
 *    are immutable, and it behaves exactly as it did (no quiet period).
 *  - v2 has `triggers` (0 to 5; none means on demand only) and
 *    `quietPeriodMinutes`.
 * Code that runs a flow parses with `flowDocumentSchema` and reads the
 * triggers through `flowTriggersOf`, which gives a v1 trigger as a one-item list.
 */

export const FLOW_DOCUMENT_VERSION = 2;

export const FLOW_LIMITS = {
  maxSteps: 50,
  maxInputs: 20,
  maxForEachItems: 500,
  maxConcurrency: 10,
  defaultTimeoutSec: 300,
  maxTimeoutSec: 3600,
  maxExprLength: 2048,
  maxDocumentBytes: 262_144,
  maxInputDepth: 16,
  maxTemplates: 500,
} as const;

export const FLOW_SLUG_RE = /^[a-z][a-z0-9_]{1,47}$/;
export const FLOW_STEP_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const FLOW_INPUT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

export function isValidFlowSlug(s: string): boolean {
  return FLOW_SLUG_RE.test(s) && !s.includes('__');
}

export function slugifyFlowName(name: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (s.length === 0) s = 'flow';
  if (!/^[a-z]/.test(s) || s.length < 2) s = `f_${s}`;
  s = s.slice(0, 48).replace(/_+$/g, '');
  // Defensive: the replace above cannot produce '__', but the contract is "never".
  s = s.replace(/_{2,}/g, '_');
  return s.length >= 2 ? s : 'f_flow';
}

const EVENT_FILTER_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.]{0,127}$/;

/**
 * Webhook org resolver path (W5, Decision 5): a dotted own-property path into the
 * request body, `body.<seg>(.<seg>)*`, at most 8 segments. Segments are identifiers
 * only (no brackets, no dashes) so the path cannot express anything but a plain read.
 */
export const FLOW_WEBHOOK_RESOLVER_PATH_RE = /^body(\.[A-Za-z_][A-Za-z0-9_]{0,63}){1,8}$/;
/** `organization_external_links.system` value a resolver names. */
export const FLOW_WEBHOOK_RESOLVER_SYSTEM_RE = /^[a-z0-9_]{1,64}$/;

const resolverPath = z.string().max(600).regex(FLOW_WEBHOOK_RESOLVER_PATH_RE);

export const flowWebhookOrgResolverSchema = z.union([
  z.object({ path: resolverPath, system: z.string().regex(FLOW_WEBHOOK_RESOLVER_SYSTEM_RE) }).strict(),
  z.object({ path: resolverPath, kind: z.literal('breeze_org_id') }).strict(),
]);
export type FlowWebhookOrgResolver = z.infer<typeof flowWebhookOrgResolverSchema>;

const eventFilterSchema = z
  .record(z.string().regex(EVENT_FILTER_KEY_RE), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .refine((f) => Object.keys(f).length <= 20, { message: 'filter may have at most 20 keys' })
  .default({});

/** The single trigger of a v1 document. */
export const flowTriggerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('schedule'),
    cron: z.string().min(1).max(100).refine(isStructurallyValidCron, { message: 'Invalid cron expression' }),
    timezone: z.string().min(1).max(64),
  }).strict(),
  z.object({
    type: z.literal('event'),
    event: z.string().min(1).max(64),
    filter: eventFilterSchema,
  }).strict(),
  z.object({
    type: z.literal('webhook'),
    auth: z.enum(FLOW_WEBHOOK_AUTH_MODES).default('hmac'),
    // Required on partner-wide flows, refused on org flows (catalog-aware validator).
    orgResolver: flowWebhookOrgResolverSchema.optional(),
  }).strict(),
  z.object({ type: z.literal('manual') }).strict(),
]);

export const flowInputDeclSchema = z.object({
  name: z.string().regex(FLOW_INPUT_NAME_RE),
  type: z.enum(['string', 'number', 'boolean', 'uuid']),
  required: z.boolean().default(false),
  description: z.string().max(500).optional(),
}).strict();

/**
 * Step fields the schema fills in when a document omits them. The flow detail
 * page reads the stored definition as-is, so it shows these for a step saved
 * without them (#9937) — the same values the runner gets from the parse.
 */
export const FLOW_STEP_DEFAULTS = {
  onFailure: 'stop',
  timeoutSec: FLOW_LIMITS.defaultTimeoutSec,
} as const;

export const flowStepSchema = z.object({
  id: z.string().regex(FLOW_STEP_ID_RE),
  tool: z.string().min(1).max(64),
  input: z.record(z.string(), z.unknown()).default({}),
  when: z.string().min(1).max(FLOW_LIMITS.maxExprLength).optional(),
  forEach: z.object({
    items: z.string().min(1).max(FLOW_LIMITS.maxExprLength),
    as: z.literal('item').default('item'),
    maxItems: z.number().int().min(1).max(FLOW_LIMITS.maxForEachItems).default(100),
    concurrency: z.number().int().min(1).max(FLOW_LIMITS.maxConcurrency).default(1),
  }).strict().optional(),
  approval: z.enum(['default', 'pre_approved']).default('default'),
  onFailure: z.enum(['stop', 'continue']).default(FLOW_STEP_DEFAULTS.onFailure),
  timeoutSec: z.number().int().min(1).max(FLOW_LIMITS.maxTimeoutSec).default(FLOW_STEP_DEFAULTS.timeoutSec),
}).strict();

/** The fields before and after the trigger(s): the same in both versions. */
const flowDocumentHead = {
  name: z.string().min(1).max(120),
  description: z.string().max(2000).optional(),
};
const flowDocumentTail = {
  inputs: z.array(flowInputDeclSchema).max(FLOW_LIMITS.maxInputs).default([]),
  steps: z.array(flowStepSchema).min(1).max(FLOW_LIMITS.maxSteps),
  /** W5 (Decision 15): lowers the owner's per-flow monthly cap; snapshotted by the publication. */
  limits: z.object({
    monthlyRuns: z.number().int().min(1).max(FLOW_LIMIT_CEILINGS.monthlyRunsPerFlow).optional(),
  }).strict().optional(),
  /** W5 (Decision 14): where pause, unknown-outcome and cap notices go besides the delegator's in-app notice. */
  notices: z.object({ channelId: z.string().uuid() }).strict().optional(),
};

export const flowDocumentV1Schema = z.object({
  version: z.literal(1),
  ...flowDocumentHead,
  trigger: flowTriggerSchema,
  ...flowDocumentTail,
}).strict();

export type FlowDocumentV1 = z.infer<typeof flowDocumentV1Schema>;

/**
 * A v2 trigger: the shared job trigger (automationTriggers.ts) plus what only a
 * flow has — the cron rule of the flow schedule, the event filter's shape, and
 * the webhook's authentication, organization resolver and device path.
 */
function flowJobTriggerShapes<Id extends z.ZodTypeAny>(id: Id) {
  return [
    z.object({
      id,
      kind: z.literal('schedule'),
      cron: z.string().min(1).max(JOB_TRIGGER_CRON_MAX).refine((c) => isFiveFieldCron(c) && isStructurallyValidCron(c), { message: 'Invalid cron expression (five fields)' }),
      timezone: z.string().min(1).max(JOB_TRIGGER_TIMEZONE_MAX),
    }).strict(),
    z.object({
      id,
      kind: z.literal('event'),
      eventType: z.string().min(1).max(JOB_TRIGGER_EVENT_TYPE_MAX),
      filter: eventFilterSchema,
    }).strict(),
    z.object({
      id,
      kind: z.literal('webhook'),
      auth: z.enum(FLOW_WEBHOOK_AUTH_MODES).default('hmac'),
      orgResolver: flowWebhookOrgResolverSchema.optional(),
      /**
       * Where the body names devices (one id or a list). A delivery that has a
       * value there runs each step only on those of the step's own devices; it
       * never adds a device. A delivery without one runs on the whole target.
       */
      devicePath: resolverPath.optional(),
    }).strict(),
  ] as const;
}

const flowTriggerId = z.string().uuid();
const flowJobTriggerSchema = z.discriminatedUnion('kind', [...flowJobTriggerShapes(flowTriggerId)]);
const flowJobTriggerInputSchema = z.discriminatedUnion('kind', [...flowJobTriggerShapes(flowTriggerId.optional())]);

export type FlowJobTrigger = z.infer<typeof flowJobTriggerSchema>;

/** Minutes in which one device runs at most once for the flow, whichever trigger started the run; 0 runs every occurrence. */
const flowQuietPeriod = quietPeriodMinutesSchema.default(QUIET_PERIOD_MINUTES.default);

/** A stored v2 document: every trigger has its id. */
export const flowDocumentV2Schema = z.object({
  version: z.literal(2),
  ...flowDocumentHead,
  triggers: z.array(flowJobTriggerSchema).superRefine((t, ctx) => refineJobTriggerList(t, ctx, 'flow', MAX_TRIGGERS)),
  quietPeriodMinutes: flowQuietPeriod,
  ...flowDocumentTail,
}).strict();

/** A v2 document as a caller sends it: a trigger's `id` is optional (the server mints it). */
export const flowDocumentV2InputSchema = z.object({
  version: z.literal(2),
  ...flowDocumentHead,
  triggers: z.array(flowJobTriggerInputSchema).superRefine((t, ctx) => refineJobTriggerList(t, ctx, 'flow', MAX_TRIGGERS)),
  quietPeriodMinutes: flowQuietPeriod,
  ...flowDocumentTail,
}).strict();

export type FlowDocumentV2 = z.infer<typeof flowDocumentV2Schema>;

/** A stored document of either version, each in its own shape. */
export const flowDocumentSchema = z.discriminatedUnion('version', [flowDocumentV1Schema, flowDocumentV2Schema]);
export type FlowDocument = FlowDocumentV1 | FlowDocumentV2;

/** The id a v1 document's trigger is read with; unique within its flow, which is all a trigger id has to be. */
export const FLOW_V1_TRIGGER_ID = '00000000-0000-4000-8000-000000000001';

/** A document's triggers as a list: a v1 trigger is one item, v1 `manual` is none. */
export function flowTriggersOf(doc: FlowDocument): FlowJobTrigger[] {
  if (doc.version === 2) return doc.triggers;
  const t = doc.trigger;
  switch (t.type) {
    case 'schedule': return [{ id: FLOW_V1_TRIGGER_ID, kind: 'schedule', cron: t.cron, timezone: t.timezone }];
    case 'event': return [{ id: FLOW_V1_TRIGGER_ID, kind: 'event', eventType: t.event, filter: t.filter }];
    case 'webhook': return [{ id: FLOW_V1_TRIGGER_ID, kind: 'webhook', auth: t.auth, ...(t.orgResolver ? { orgResolver: t.orgResolver } : {}) }];
    case 'manual': return [];
  }
}

/** The flow's webhook trigger, when it has one (at most one in either version). */
export function flowWebhookTriggerOf(doc: FlowDocument): Extract<FlowJobTrigger, { kind: 'webhook' }> | null {
  return flowTriggersOf(doc).find((t) => t.kind === 'webhook') ?? null;
}

/** Minutes in which a device runs at most once for this flow; 0 for a v1 document, which has no quiet period. */
export function flowQuietPeriodMinutes(doc: FlowDocument): number {
  return doc.version === 2 ? doc.quietPeriodMinutes : 0;
}

/** Every trigger in the single-trigger display shape; an on-demand flow gives one `manual`. */
export function flowTriggerViews(doc: FlowDocument): Array<FlowDocumentV1['trigger']> {
  if (doc.version !== 2) return [doc.trigger];
  if (doc.triggers.length === 0) return [{ type: 'manual' }];
  return doc.triggers.map((t) => {
    switch (t.kind) {
      case 'schedule': return { type: 'schedule', cron: t.cron, timezone: t.timezone };
      case 'event': return { type: 'event', event: t.eventType, filter: t.filter };
      case 'webhook': return { type: 'webhook', auth: t.auth, ...(t.orgResolver ? { orgResolver: t.orgResolver } : {}) };
    }
  });
}

export type FlowStatus = 'draft' | 'enabled' | 'paused' | 'disabled';

export type FlowIssueCode =
  | 'schema' | 'duplicate_step_id' | 'unknown_step_reference' | 'forward_reference'
  | 'item_outside_foreach' | 'unknown_root' | 'undeclared_input' | 'expr_parse_error' | 'template_parse_error'
  | 'tool_not_found' | 'tool_not_allowed' | 'builtin_not_available' | 'trigger_not_available' | 'input_invalid'
  | 'input_not_supported' | 'action_not_literal' | 'tier_input_not_literal' | 'tool_blocked'
  | 'pre_approval_not_available' | 'reference_not_owned' | 'device_not_owned' | 'device_in_partner_flow' | 'group_in_partner_flow'
  | 'event_unknown' | 'document_too_large' | 'input_too_deep' | 'too_many_templates'
  | 'event_dispatch_not_durable' | 'foreach_concurrency_not_available' | 'pre_approval_not_eligible'
  // W5 (#5220)
  | 'webhook_org_resolver_required' | 'webhook_org_resolver_not_allowed' | 'flow_step_not_supported'
  | 'http_origin_not_literal' | 'http_origin_not_allowed' | 'http_method_not_literal' | 'http_header_not_allowed'
  | 'secret_in_document' | 'ai_tool_not_tier1' | 'ai_output_schema_invalid' | 'notify_channel_not_literal'
  | 'notify_channel_not_owned' | 'channel_type_not_supported'
  // A step's target filter matches on fields the device reports about itself; `fields` names them.
  | 'target_filter_refused';

/** Where a flow step's tool comes from. Defined here (not flowRuns.ts) so flows.ts never imports flowRuns.ts. */
export type FlowToolSource = 'core' | 'tenant' | 'builtin';

/** Why an enabled flow was paused. Re-exported from flowRuns.ts. */
export const FLOW_PAUSED_REASONS = ['drift', 'binding_drift', 'delegator_inactive', 'org_merged', 'event_dispatch_not_durable'] as const;
export type FlowPausedReason = (typeof FLOW_PAUSED_REASONS)[number];

export type PreApprovalEligibility =
  | { eligible: true }
  | {
      eligible: false;
      reason:
        | 'not_tier3' | 'tool_not_supported' | 'script_not_literal' | 'run_context_not_literal' | 'group_target'
        | 'variable_dependent' | 'script_not_found' | 'four_eyes' | 'tenant_tool'
        // W6 (#5221) fleet lane
        | 'for_each' | 'run_as_elevated' | 'selector_not_literal' | 'max_targets_invalid';
    };

export interface FlowIssue {
  code: FlowIssueCode;
  severity: 'error' | 'warning';
  message: string;
  stepId?: string;
  pointer?: string;
  /** `target_filter_refused` only: the filter fields that cannot be used. */
  fields?: string[];
}

/**
 * A step's source as the validator reports it: a catalog source, or `unknown`
 * when the tool name resolves to nothing this owner can run (#9937). Display
 * only — run pins keep `FlowToolSource`.
 */
export type FlowStepSource = FlowToolSource | 'unknown';

export interface FlowStepSummary {
  id: string;
  tool: string;
  source: FlowStepSource;
  tier: 1 | 2 | 3 | null;
  approval: 'default' | 'pre_approved';
}

export interface FlowValidationResult {
  valid: boolean;
  effectiveTier: 1 | 2 | 3 | null;
  steps: FlowStepSummary[];
  issues: FlowIssue[];
}

export interface FlowSummaryDto extends FlowArchiveInfo {
  id: string;
  slug: string;
  name: string;
  ownerScope: 'organization' | 'partner';
  orgId: string | null;
  partnerId: string | null;
  status: FlowStatus;
  effectiveTier: 1 | 2 | 3;
  /** The first trigger's kind, or `manual` for an on-demand flow. */
  triggerType: string;
  /** Every trigger's kind, in order; `['manual']` for an on-demand flow. Absent from an older API's answer. */
  triggerTypes?: string[];
  definitionVersion: number;
  updatedAt: string;
  /** W5: the last admission refusal (a monthly cap or the active queue), for the list badge and the detail banner. */
  lastAdmissionRefusal: { at: string; code: FlowAdmissionRefusal } | null;
}

export interface FlowDetailDto extends FlowSummaryDto {
  description: string | null;
  definition: FlowDocument;
  createdByUserId: string | null;
  aiSessionId: string | null;
  createdAt: string;
  enabledPublicationSeq: number | null;
  enabledAt: string | null;
  enabledByUserId: string | null;
  pausedReason: FlowPausedReason | null;
  preApprovalEligibility: Record<string, PreApprovalEligibility>;
  preApprovedStepIds: string[];
  /** W5: set for flows whose draft trigger is a webhook, else null. */
  webhook: FlowWebhookInfoDto | null;
  /** W5: this month's run counts against the effective caps; null when not computed. */
  usage: FlowUsageDto | null;
  /**
   * W6 (#5221) C3: the legacy Job this flow was converted from, or null. One
   * conversion generation owns exactly one flow (`flow_automation_conversions_flow_uq`).
   */
  convertedFrom: FlowConvertedFromDto | null;
}

/** W6 (#5221): "Moved from Job <name>" on the flow detail. `state` is the generation's state. */
export interface FlowConvertedFromDto {
  automationId: string;
  name: string;
  conversionId: string;
  state: 'shadow' | 'switched' | 'reverted';
}

// ── Archive (#14905) ───────────────────────────────────────────────────────

/** On every flow, in the list and in the detail. Absent from an older API's answer. */
export interface FlowArchiveInfo {
  /** When the flow was archived; null when it is not. An archived flow is `draft` or `disabled`. */
  archivedAt?: string | null;
  /** Who archived it; null when it is not archived, or that user no longer exists. */
  archivedByUserId?: string | null;
}

/** `GET /flows?archived=`: only archived flows, or both. Without it the list leaves archived flows out. */
export const FLOW_ARCHIVED_FILTERS = ['only', 'include'] as const;
export type FlowArchivedFilter = (typeof FLOW_ARCHIVED_FILTERS)[number];

/** The 200 of `POST /flows/:id/archive` and `/unarchive`. `changed` is false when the flow already was as asked. */
export interface FlowArchiveResultDto {
  ok: true;
  changed: boolean;
  archivedAt: string | null;
}

/**
 * Item codes of `POST /flows/bulk` that archiving adds to `FlowBulkCode`: the
 * outcomes of `archive` and `unarchive`, and `FLOW_ARCHIVED` for an `enable`.
 */
export type FlowArchiveBulkCode =
  | 'ALREADY_ARCHIVED' | 'NOT_ARCHIVED' | 'FLOW_ARCHIVED' | 'FLOW_NOT_DISABLED' | 'FLOW_HAS_NO_HISTORY';
