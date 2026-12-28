/**
 * Tool Catalog W05 (#5220), plan Task B1 — save/enable validation of built-in
 * flow steps (moved out of flowValidator.ts; the W03 `wait`/`set` checks are
 * their schema checks and live here too).
 *
 *  - every built-in: rule 2 against its shared Zod schema, template-aware;
 *  - `notify` (Decision 14): `channelId` literal, the channel visible to the
 *    owner (rule 6: a partner-wide flow only a partner-wide channel) and of a
 *    supported type;
 *  - `http_request` (Decision 12): method and origin literal, HTTPS (http only
 *    with the self-hosted private-egress flag), not Breeze's own origin,
 *    literal header names outside the deny-list, no credential-looking literal
 *    header/query value or URL userinfo;
 *  - `ai` (Decision 13): every allowlisted tool is Tier 1 in the owner's live
 *    catalog (never a flow tool, `run_flow` or a built-in); `output` is a
 *    literal object JSON Schema that compiles, ≤ 16 KB and depth ≤ 8.
 *
 * `builtinStepTier` is the tier a built-in step pins and is revalidated
 * against: `tierFor(input)`, and for `ai` the max LIVE tier of its tools
 * (transitive — a tool whose tier rises makes the step drift instead of
 * hiding a higher-tier effect behind a Tier-1 step; quorum top risk 3).
 */
import {
  FLOW_BUILTIN_STEPS,
  FLOW_RUN_LIMITS,
  flowBuiltinTierFor,
  type FlowBuiltinName,
  type FlowDocument,
  type FlowIssue,
} from '@breeze/shared';
import { checkGuardrails } from '../aiGuardrails';
import { reviewedGroupsExecute } from '../executionGroupMembers';
import { FilterQueryTimeoutError } from '../filterEngine';
import { fleetFilterRefusedFieldsPresent } from '../fleetFilter';
import { isChannelMessageType } from '../notificationSenders/channelMessageTypes';
import { refusedFilterFieldsReason, refusedTargetFilterFields, sameTargetFilter } from '../targetFilterRefusal';
import { guardrailCheckForTenantTool } from '../toolSources/guardrails';
import { compileTenantInputSchema, type ToolOwnerRef } from '../toolSources/resolver';
import {
  isAllowedHeaderName,
  isAllowedHttpProtocol,
  isBreezeOwnHostname,
  literalOriginOf,
  literalUrlQueryPairs,
  looksLikeCredential,
} from './builtins/httpPolicy';
import type { FlowCatalog } from './catalog';
import { GROUP_CHECK_DOCUMENT_BUDGET_MS, judgeFleetFilterGroups, type FleetFilterGroupVerdict } from './fleetFilterGroupGate';
import {
  findOwnedDeviceGroupIds,
  findOwnedDeviceIds,
  findOwnedNotificationChannel,
  findOwnedPartnerDeviceGroupIds,
  findOwnedScriptIds,
  findPartnerOrgDeviceGroupIds,
  ownedPartnerGroupExecutionKinds,
  withOwnedDeviceGroupReads,
  type ReferenceCallerReach,
  type ScriptReadExecutor,
} from './ownedReferences';
import { fleetApprovalScope } from './builtins/fleetApprovalScope';
import { containsTemplate, escapePointerSegment, issue, utf8Bytes, zodInputIssues } from './validationIssues';

type FlowStep = FlowDocument['steps'][number];

export interface BuiltinValidationContext {
  owner: ToolOwnerRef;
  catalog: FlowCatalog;
  /** W6: the document's steps before this one (a fleet step's `fromStep` must name one). */
  earlierSteps?: readonly FlowStep[];
  /** W6 B3: the conversion switch's transaction, for the script-ownership read only (ownedReferences.ts). */
  scriptReadExecutor?: ScriptReadExecutor;
  /** #12418 W02: the document's `fleetFilter` and legacy `group` condition groups, judged together for this validation (`checkFleetFilterGroups`). */
  fleetGroupChecks?: FleetGroupChecks;
  /** The saving or validating caller's reach, when narrower than the owner organization (flowValidator.ts). */
  callerReach?: ReferenceCallerReach;
  /** The step targets the flow holds now, when an existing draft is saved or validated (flowValidator.ts `storedDefinition`). */
  storedTargets?: readonly unknown[];
}

/** A flow tool (`flow__<slug>`, W5 Decision 7) — never a step, never an `ai` tool. */
export const FLOW_TOOL_PREFIX = 'flow__';
export function isFlowToolName(name: string): boolean {
  return name.startsWith(FLOW_TOOL_PREFIX);
}

/** Tools an `ai` step may never allowlist, whatever their tier. */
const AI_NEVER_TOOLS: ReadonlySet<string> = new Set(['run_flow']);

const AI_OUTPUT_MAX_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonDepth(value: unknown, depth = 0): number {
  if (Array.isArray(value)) return value.reduce<number>((m, v) => Math.max(m, jsonDepth(v, depth + 1)), depth + 1);
  if (isRecord(value)) return Object.values(value).reduce<number>((m, v) => Math.max(m, jsonDepth(v, depth + 1)), depth + 1);
  return depth;
}

/**
 * The live tier of one tool an `ai` step allowlists, or null when it is not
 * allowed at all (missing, a flow tool, `run_flow`, a built-in, blocked).
 */
export function aiAllowlistedToolTier(name: string, catalog: FlowCatalog): 1 | 2 | 3 | null {
  if (name.includes('{{') || isFlowToolName(name) || AI_NEVER_TOOLS.has(name)) return null;
  const entry = catalog.get(name);
  if (!entry || entry.source === 'builtin') return null;
  if (entry.source === 'tenant') return guardrailCheckForTenantTool(entry.descriptor).tier as 1 | 2 | 3;
  // A core tool's base tier (no action): the tier of the tool as a whole. A
  // model call's own input is re-checked against Tier 1 at call time.
  const check = checkGuardrails(name, {});
  if (!check.allowed || check.tier >= 4) return null;
  return check.tier as 1 | 2 | 3;
}

/**
 * The approval scope a Tier-3 built-in step pins: one supervised approver,
 * except `run_script_on_targets`, whose scope follows its script (W6 #5221,
 * Decision 5 — core run_script's classification of the same script).
 */
export function builtinApprovalScope(name: string, input: Record<string, unknown>): 'supervised' | 'four_eyes' {
  return name === 'run_script_on_targets' ? fleetApprovalScope(input) : 'supervised';
}

/** The tier a built-in step pins (and is revalidated against at run time). */
export function builtinStepTier(step: Pick<FlowStep, 'tool' | 'input'>, catalog: FlowCatalog): 1 | 2 | 3 {
  const name = step.tool as FlowBuiltinName;
  const own = flowBuiltinTierFor(name, step.input);
  if (name !== 'ai') return own;
  const tools = Array.isArray(step.input.tools) ? step.input.tools : [];
  let tier: 1 | 2 | 3 = own;
  for (const t of tools) {
    // Fail closed: anything that is not a live, allowed tool counts as Tier 3.
    const live = typeof t === 'string' ? aiAllowlistedToolTier(t, catalog) ?? 3 : 3;
    if (live > tier) tier = live;
  }
  return tier;
}

// ── notify ──────────────────────────────────────────────────────────────────

async function channelIssues(channelId: unknown, owner: ToolOwnerRef, at: { stepId?: string; pointer: string }): Promise<FlowIssue[]> {
  if (containsTemplate(channelId)) {
    return [issue('notify_channel_not_literal', 'The channel must be chosen in the flow, not from a template.', at)];
  }
  if (typeof channelId !== 'string') return []; // rule 2 reports the shape
  const channel = await findOwnedNotificationChannel(owner, channelId);
  if (!channel) {
    return [issue('notify_channel_not_owned', owner.orgId
      ? 'This notification channel is not available to the flow\'s organization.'
      : 'A partner-wide flow can only use a partner-wide notification channel.', at)];
  }
  if (!isChannelMessageType(channel.type)) {
    return [issue('channel_type_not_supported', `A flow cannot send notices to a ${channel.type} channel; use email, Slack, Teams, SMS, Pushover, webhook or PagerDuty.`, at)];
  }
  return [];
}

/** The document's `notices.channelId` (Decision 14), checked like a `notify` channel. */
export function validateNoticesChannel(channelId: string, owner: ToolOwnerRef): Promise<FlowIssue[]> {
  return channelIssues(channelId, owner, { pointer: '/notices/channelId' });
}

// ── http_request ────────────────────────────────────────────────────────────

function httpRequestIssues(input: Record<string, unknown>, stepId: string, base: string): FlowIssue[] {
  const out: FlowIssue[] = [];
  const at = (field: string) => ({ stepId, pointer: `${base}/${escapePointerSegment(field)}` });

  if (containsTemplate(input.method)) {
    out.push(issue('http_method_not_literal', 'The HTTP method must be literal, not a template.', at('method')));
  } else if ((input.method === 'GET' || input.method === 'HEAD') && input.body !== undefined) {
    out.push(issue('input_invalid', `A ${input.method} request carries no body.`, at('body')));
  }

  if (typeof input.url === 'string') {
    const origin = literalOriginOf(input.url);
    if (!origin.ok) {
      out.push(origin.reason === 'userinfo'
        ? issue('secret_in_document', 'Credentials cannot be written into the URL.', at('url'))
        : issue('http_origin_not_literal', 'The URL must start with a literal https:// origin; only the path and query may use templates.', at('url')));
    } else if (!isAllowedHttpProtocol(origin.protocol)) {
      out.push(issue('http_origin_not_literal', 'Only https:// URLs are allowed.', at('url')));
    } else if (isBreezeOwnHostname(origin.hostname)) {
      out.push(issue('http_origin_not_allowed', 'A flow cannot call Breeze itself.', at('url')));
    }
    if (literalUrlQueryPairs(input.url).some(([k, v]) => looksLikeCredential(k, v))) {
      out.push(issue('secret_in_document', 'The URL carries what looks like a credential; requests are anonymous.', at('url')));
    }
  } else if (containsTemplate(input.url)) {
    out.push(issue('http_origin_not_literal', 'The URL must start with a literal https:// origin.', at('url')));
  }

  if (isRecord(input.headers)) {
    for (const [name, value] of Object.entries(input.headers)) {
      const pointer = `${base}/headers/${escapePointerSegment(name)}`;
      if (!isAllowedHeaderName(name)) {
        out.push(issue('http_header_not_allowed', `Header '${name}' cannot be set by a flow.`, { stepId, pointer }));
      } else if (typeof value === 'string' && looksLikeCredential(name, value)) {
        out.push(issue('secret_in_document', `Header '${name}' carries what looks like a credential; requests are anonymous.`, { stepId, pointer }));
      }
    }
  }
  if (isRecord(input.query)) {
    for (const [name, value] of Object.entries(input.query)) {
      if (typeof value === 'string' && looksLikeCredential(name, value)) {
        out.push(issue('secret_in_document', `Query parameter '${name}' carries what looks like a credential; requests are anonymous.`, {
          stepId, pointer: `${base}/query/${escapePointerSegment(name)}`,
        }));
      }
    }
  }
  return out;
}

// ── ai ──────────────────────────────────────────────────────────────────────

function aiIssues(input: Record<string, unknown>, stepId: string, base: string, catalog: FlowCatalog): FlowIssue[] {
  const out: FlowIssue[] = [];
  if (Array.isArray(input.tools)) {
    input.tools.forEach((t, idx) => {
      if (typeof t !== 'string') return; // rule 2 reports the shape
      if (aiAllowlistedToolTier(t, catalog) !== 1) {
        out.push(issue('ai_tool_not_tier1', `'${t}' cannot be given to an AI step; only Tier-1 read tools available to this flow can.`, {
          stepId, pointer: `${base}/tools/${idx}`,
        }));
      }
    });
  }
  if (input.output !== undefined) {
    const output = input.output;
    const at = { stepId, pointer: `${base}/output` };
    if (!isRecord(output) || output.type !== 'object') {
      out.push(issue('ai_output_schema_invalid', 'The result must be described by a JSON Schema of type "object".', at));
    } else if (containsTemplate(output)) {
      out.push(issue('ai_output_schema_invalid', 'The result schema must be literal.', at));
    } else if (utf8Bytes(output) > FLOW_RUN_LIMITS.aiOutputSchemaMaxBytes) {
      out.push(issue('ai_output_schema_invalid', `The result schema is larger than ${FLOW_RUN_LIMITS.aiOutputSchemaMaxBytes} bytes.`, at));
    } else if (jsonDepth(output) > AI_OUTPUT_MAX_DEPTH) {
      out.push(issue('ai_output_schema_invalid', `The result schema is nested deeper than ${AI_OUTPUT_MAX_DEPTH} levels.`, at));
    } else if (!compileTenantInputSchema(output)) {
      out.push(issue('ai_output_schema_invalid', 'The result schema is not a valid JSON Schema.', at));
    }
  }
  return out;
}

// ── W6 fleet built-ins (#5221) ──────────────────────────────────────────────

/** Built-ins whose output is a fleet device set a later step may chain on (`fromStep`). */
export const FLEET_SET_BUILTINS: ReadonlySet<string> = new Set(['resolve_targets', 'run_script_on_targets']);

const FLEET_FILTER_GROUP_PATH = '/fleetFilter/groupId';
const CONDITION_GROUP_PATH = /^\/conditions\/\d+\/value$/;

/**
 * A group whose members decide where the step runs, judged at save as an
 * execution target: `fleetFilter.groupId`, and the group a legacy `group`
 * condition names (any operator: a condition that excludes a group is decided
 * by its members too). A `target`'s groups are judged when the step resolves.
 */
const isJudgedGroupPath = (path: string): boolean => path === FLEET_FILTER_GROUP_PATH || CONDITION_GROUP_PATH.test(path);

const TARGET_GROUP_PATH = /^\/target\/groupIds\/\d+$/;

/**
 * #14682: where a partner-wide flow may name a device group of its own partner:
 * a `target`'s groups and `fleetFilter.groupId`. A legacy `group` condition
 * may not, as on a partner-wide automation. Run-time revalidation
 * (flowValidator.ts) reads the same paths.
 */
export const isPartnerGroupPath = (path: string): boolean => path === FLEET_FILTER_GROUP_PATH || TARGET_GROUP_PATH.test(path);

export interface FleetReference {
  kind: 'script' | 'group' | 'device';
  value: unknown;
  /** JSON pointer below the step's `input`. */
  path: string;
}

/**
 * Every script, device group and device a fleet built-in's input names, with
 * where it sits. The generic owned-reference checks (FLOW_OWNED_REFERENCE_FIELDS,
 * `deviceArgs`) cover core tools only, so each W6 built-in lists its own: the
 * `run_script_on_targets` script; a `target`'s groups and devices; a legacy
 * `group` condition's value (the group id); literal `deviceIds`; a
 * `fleetFilter`'s group (#12418); the `create_alert` device. Shared by save (literals only) and run-time
 * revalidation (rendered values).
 */
export function fleetBuiltinReferences(name: string, input: Record<string, unknown>): FleetReference[] {
  const out: FleetReference[] = [];
  const target = (t: unknown) => {
    if (!isRecord(t)) return;
    if (Array.isArray(t.groupIds)) t.groupIds.forEach((v, i) => out.push({ kind: 'group', value: v, path: `/target/groupIds/${i}` }));
    if (Array.isArray(t.deviceIds)) t.deviceIds.forEach((v, i) => out.push({ kind: 'device', value: v, path: `/target/deviceIds/${i}` }));
  };
  const conditions = (c: unknown) => {
    if (!Array.isArray(c)) return;
    c.forEach((cond, i) => {
      if (isRecord(cond) && cond.type === 'group') out.push({ kind: 'group', value: cond.value, path: `/conditions/${i}/value` });
    });
  };
  switch (name) {
    case 'run_script_on_targets':
      out.push({ kind: 'script', value: input.scriptId, path: '/scriptId' });
      target(input.target);
      conditions(input.conditions);
      if (Array.isArray(input.deviceIds)) input.deviceIds.forEach((v, i) => out.push({ kind: 'device', value: v, path: `/deviceIds/${i}` }));
      if (isRecord(input.fleetFilter) && input.fleetFilter.groupId !== undefined) {
        out.push({ kind: 'group', value: input.fleetFilter.groupId, path: FLEET_FILTER_GROUP_PATH });
      }
      break;
    case 'resolve_targets':
      target(input.target);
      conditions(input.conditions);
      if (Array.isArray(input.deviceIds)) input.deviceIds.forEach((v, i) => out.push({ kind: 'device', value: v, path: `/deviceIds/${i}` }));
      break;
    case 'create_alert':
      out.push({ kind: 'device', value: input.deviceId, path: '/deviceId' });
      break;
    default:
      break;
  }
  return out;
}

/**
 * The verdicts of one validation call, by org and group. A group with no entry
 * was not judged (the check ran out of time, or it is not this org's check) and
 * is refused.
 */
export type FleetGroupChecks = ReadonlyMap<string, FleetGroupCheck>;

/**
 * A verdict as one validation keeps it. `reviewed`: a reviewed group that runs
 * on its admitted devices; a `fleetFilter` may name it, a legacy condition may
 * not (inline conditions that reference a reviewed group stay refused).
 */
export type FleetGroupCheck = FleetFilterGroupVerdict['verdict'] | 'reviewed';

const fleetGroupKey = (orgId: string, groupId: string): string => `${orgId}:${groupId.toLowerCase()}`;

const GROUP_NOT_OWNED_MESSAGE = 'This device group is not available to the flow\'s owner.';
const GROUP_REFUSED_MESSAGE = 'This device group is defined by field(s) a device reports about itself, or by rules or members that cannot be checked; a script cannot be targeted by it.';
const GROUP_IN_PARTNER_FLOW_MESSAGE = 'A partner-wide flow cannot name one organization\'s device group.';

/**
 * #14682: the literal groups of a partner-wide flow's step. A `target`'s
 * groups and `fleetFilter.groupId` may name a group of the flow's own partner
 * (in the caller's reach: a caller limited to sites or devices reaches none).
 * An organization group of the partner is `group_in_partner_flow`; anything
 * else (another partner's group, a missing id) is `reference_not_owned`, one
 * message for both. A legacy `group` condition stays `group_in_partner_flow`.
 * A `fleetFilter` group is judged as an execution target here; a `target`'s
 * groups are judged when the step resolves, as for an organization flow.
 */
async function partnerFlowGroupIssues(
  groups: FleetReference[],
  ctx: BuiltinValidationContext,
  at: (path: string) => { stepId: string; pointer: string },
): Promise<FlowIssue[]> {
  const out: FlowIssue[] = [];
  const partnerId = ctx.owner.partnerId;
  const selectorRefs = groups.filter((r) => isPartnerGroupPath(r.path));
  for (const r of groups) {
    if (!isPartnerGroupPath(r.path)) out.push(issue('group_in_partner_flow', GROUP_IN_PARTNER_FLOW_MESSAGE, at(r.path)));
  }
  if (selectorRefs.length === 0) return out;
  const ids = selectorRefs.map((r) => r.value as string);
  const own = ctx.callerReach
    ? await findOwnedPartnerDeviceGroupIds(partnerId, ids, { reach: ctx.callerReach })
    : await findOwnedPartnerDeviceGroupIds(partnerId, ids);
  const notOwn = selectorRefs.filter((r) => !own.has(r.value as string));
  const orgGroups = notOwn.length > 0 ? await findPartnerOrgDeviceGroupIds(partnerId, notOwn.map((r) => r.value as string)) : new Set<string>();
  for (const r of notOwn) {
    out.push(orgGroups.has(r.value as string)
      ? issue('group_in_partner_flow', GROUP_IN_PARTNER_FLOW_MESSAGE, at(r.path))
      : issue('reference_not_owned', GROUP_NOT_OWNED_MESSAGE, at(r.path)));
  }
  const judged = selectorRefs.filter((r) => r.path === FLEET_FILTER_GROUP_PATH && own.has(r.value as string));
  if (judged.length > 0) {
    const kinds = await ownedPartnerGroupExecutionKinds(judged.map((r) => r.value as string));
    for (const r of judged) {
      const kind = kinds.get((r.value as string).toLowerCase());
      // A reviewed group runs on its admitted devices only while reviewed groups run; until then it is refused at run too.
      const runs = kind === 'members' || (kind === 'admissions' && reviewedGroupsExecute());
      if (!runs) out.push(issue('input_invalid', GROUP_REFUSED_MESSAGE, at(r.path)));
    }
  }
  return out;
}

/**
 * Judges the groups the steps' `fleetFilter`s and legacy `group` conditions
 * name (literals; one per filter, and at most the schema's condition limit per
 * step) in one transaction under one time budget, each group once. The result
 * is for the calling validation only: a run judges again when the step resolves.
 */
export async function checkFleetFilterGroups(orgId: string, steps: ReadonlyArray<Pick<FlowStep, 'tool' | 'input'>>): Promise<FleetGroupChecks> {
  const ids = steps
    .flatMap((s) => fleetBuiltinReferences(s.tool, s.input))
    .filter((r) => isJudgedGroupPath(r.path) && typeof r.value === 'string' && !containsTemplate(r.value))
    .map((r) => r.value as string);
  if (ids.length === 0) return new Map();
  try {
    const judged = await withOwnedDeviceGroupReads(orgId, GROUP_CHECK_DOCUMENT_BUDGET_MS, (reads) => judgeFleetFilterGroups(orgId, ids, reads));
    return new Map([...judged].map(([id, v]) => [fleetGroupKey(orgId, id), v.verdict === 'ok' && v.reviewed ? 'reviewed' : v.verdict]));
  } catch (error) {
    if (!(error instanceof FilterQueryTimeoutError)) throw error;
    return new Map();
  }
}

function fleetFilterGroupIssues(check: FleetGroupCheck | undefined, path: string, at: { stepId: string; pointer: string }): FlowIssue[] {
  const verdict = check === 'reviewed' ? (path === FLEET_FILTER_GROUP_PATH ? 'ok' : 'refused') : check;
  if (verdict === undefined) {
    return [issue('input_invalid', 'This device group could not be checked in time. Try again, or name the devices or another filter field.', at)];
  }
  if (verdict === 'missing') return [issue('reference_not_owned', 'This device group is not available to the flow\'s owner.', at)];
  return verdict === 'ok'
    ? []
    : [issue('input_invalid', 'This device group is defined by field(s) a device reports about itself, or by rules or members that cannot be checked; a script cannot be targeted by it.', at)];
}

async function fleetIssues(step: FlowStep, base: string, ctx: BuiltinValidationContext): Promise<FlowIssue[]> {
  const out: FlowIssue[] = [];
  const at = (path: string) => ({ stepId: step.id, pointer: `${base}${path}` });
  const refs = fleetBuiltinReferences(step.tool, step.input);
  const scripts: FleetReference[] = [];
  const groups: FleetReference[] = [];
  const devices: FleetReference[] = [];
  for (const r of refs) {
    if (r.kind === 'script' && containsTemplate(r.value)) {
      // The script is what the approver and any pre-approval bind: never a run-time value.
      out.push(issue('reference_not_owned', 'The script must be chosen in the flow, not from a template.', at(r.path)));
      continue;
    }
    // Templated groups/devices are run-time values, checked against the run org at execution.
    if (typeof r.value !== 'string' || containsTemplate(r.value)) continue;
    (r.kind === 'script' ? scripts : r.kind === 'group' ? groups : devices).push(r);
  }
  if (scripts.length > 0) {
    const ids = scripts.map((r) => r.value as string);
    const ok = ctx.scriptReadExecutor
      ? await findOwnedScriptIds(ctx.owner, ids, { executor: ctx.scriptReadExecutor })
      : await findOwnedScriptIds(ctx.owner, ids);
    for (const r of scripts) {
      if (!ok.has(r.value as string)) out.push(issue('reference_not_owned', 'This script is not available to the flow\'s owner.', at(r.path)));
    }
  }
  if (groups.length > 0) {
    if (!ctx.owner.orgId) {
      out.push(...await partnerFlowGroupIssues(groups, ctx, at));
    } else {
      const ids = groups.map((r) => r.value as string);
      const ok = ctx.callerReach
        ? await findOwnedDeviceGroupIds(ctx.owner.orgId, ids, { reach: ctx.callerReach })
        : await findOwnedDeviceGroupIds(ctx.owner.orgId, ids);
      for (const r of groups) {
        if (!ok.has(r.value as string)) out.push(issue('reference_not_owned', 'This device group is not available to the flow\'s owner.', at(r.path)));
      }
      // #12418 W02, Decision 10: a group a fleetFilter or a legacy condition
      // names is gated like every other execution target. Checked again when
      // the step resolves.
      const judgedGroups = groups.filter((r) => isJudgedGroupPath(r.path) && ok.has(r.value as string));
      if (judgedGroups.length > 0) {
        const orgId = ctx.owner.orgId;
        const checks = ctx.fleetGroupChecks ?? await checkFleetFilterGroups(orgId, [step]);
        for (const r of judgedGroups) out.push(...fleetFilterGroupIssues(checks.get(fleetGroupKey(orgId, r.value as string)), r.path, at(r.path)));
      }
    }
  }
  // A target filter the step would refuse when it resolves (targetFilterRefusal.ts). One the
  // flow already holds stays savable, so the rest of the draft can be edited; enable refuses it.
  const refusedFilterFields = refusedTargetFilterFields(step.input.target);
  if (refusedFilterFields.length > 0) {
    const kept = ctx.storedTargets?.some((stored) => sameTargetFilter(step.input.target, stored)) ?? false;
    out.push({
      ...issue('target_filter_refused', refusedFilterFieldsReason(refusedFilterFields), { ...at('/target'), severity: kept ? 'warning' : 'error' }),
      fields: refusedFilterFields,
    });
  }
  if (step.tool === 'run_script_on_targets') {
    // #12418 W02: a field a device reports about itself counts devices, never selects script targets.
    const { fleetFilter } = step.input;
    if (isRecord(fleetFilter) && Object.values(fleetFilter).every((v) => v === undefined)) {
      // An empty filter would select every device. Checked again when the step resolves.
      out.push(issue('input_invalid', 'fleetFilter names no field, so it would select every device. Name at least one field.', at('/fleetFilter')));
    }
    const refused = fleetFilterRefusedFieldsPresent(fleetFilter);
    if (refused.length > 0) {
      out.push(issue('input_invalid', `fleetFilter matches on field(s) a device reports about itself (${refused.join(', ')}); a script cannot be targeted by them.`, at('/fleetFilter')));
    }
  }
  if (devices.length > 0) {
    if (!ctx.owner.orgId) {
      for (const r of devices) out.push(issue('device_in_partner_flow', 'A partner-wide flow cannot name a specific device; use a template such as {{trigger.device.id}}.', at(r.path)));
    } else {
      const ids = devices.map((r) => r.value as string);
      const ok = ctx.callerReach
        ? await findOwnedDeviceIds(ctx.owner.orgId, ids, { reach: ctx.callerReach })
        : await findOwnedDeviceIds(ctx.owner.orgId, ids);
      for (const r of devices) {
        if (!ok.has(r.value as string)) out.push(issue('device_not_owned', 'This device is not in the flow\'s organization.', at(r.path)));
      }
    }
  }
  if (step.tool === 'run_script_on_targets' && step.forEach) {
    // Its per-device claims are ledger rows keyed by device position; a for-each
    // unit row uses the same key. Fan out with the step's own selector instead.
    out.push(issue('input_invalid', 'run_script_on_targets cannot run inside a for-each; it already runs on every target device.', { stepId: step.id, pointer: base.replace(/\/input$/, '/forEach') }));
  }
  const from = step.input.fromStep;
  if (isRecord(from) && typeof from.stepId === 'string') {
    const earlier = (ctx.earlierSteps ?? []).find((s) => s.id === from.stepId);
    if (!earlier || !FLEET_SET_BUILTINS.has(earlier.tool) || earlier.forEach) {
      out.push(issue('input_invalid', 'fromStep must name an earlier resolve_targets or run_script_on_targets step (not one inside a for-each).', at('/fromStep/stepId')));
    }
  }
  return out;
}

// ── entry point ─────────────────────────────────────────────────────────────

/** Every save/enable issue of one built-in step (`index` is its position in `steps`). */
export async function validateBuiltinStep(step: FlowStep, index: number, ctx: BuiltinValidationContext): Promise<FlowIssue[]> {
  const name = step.tool as FlowBuiltinName;
  const base = `/steps/${index}/input`;
  const input = step.input;
  const issues: FlowIssue[] = [...zodInputIssues(FLOW_BUILTIN_STEPS[name].inputSchema, input, step.id, base)];
  switch (name) {
    case 'resolve_targets':
    case 'create_alert':
    case 'run_script_on_targets':
      issues.push(...await fleetIssues(step, base, ctx));
      break;
    case 'notify':
      issues.push(...await channelIssues(input.channelId, ctx.owner, { stepId: step.id, pointer: `${base}/channelId` }));
      break;
    case 'http_request':
      issues.push(...httpRequestIssues(input, step.id, base));
      break;
    case 'ai':
      issues.push(...aiIssues(input, step.id, base, ctx.catalog));
      break;
    case 'wait':
    case 'set':
      break;
    default: {
      const exhaustive: never = name;
      throw new Error(`unhandled built-in ${String(exhaustive)}`);
    }
  }
  return issues;
}
