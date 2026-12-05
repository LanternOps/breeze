/**
 * AI Ticketing Tools
 *
 * Provides the `manage_tickets` AI tool for searching, viewing, creating,
 * commenting on, assigning, and changing the status of support tickets.
 * All mutations delegate to ticketService — this file is a thin adapter.
 */

import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import { and, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { deviceHardware, devices, organizations, ticketDrafts, tickets } from '../db/schema';
import { getTicketApprovalSummary } from './ticketApproval/summary';
import type { AuthContext } from '../middleware/auth';
import { isAiAgentPrincipal } from '../middleware/auth';
import { isFlowPrincipal } from '../middleware/principalKind';
import { deviceInSiteScope, ticketCounterpartScopeCondition, ticketListReachConditions } from '../routes/tickets/siteScope';
import { deviceIdSiteDenied } from './aiToolsSiteScope';
// One implementation of alert-by-id access, not a twin (#6096 I6). aiToolsAlerts
// does not import this module, so the edge is acyclic.
import { findAlertWithAccess } from './aiToolsAlerts';
import type { AiTool, AiToolTier } from './aiTools';
import type { ToolExecutionContext } from './toolExecutionContext';
import {
  createTicket,
  changeTicketStatus,
  assignTicket,
  addTicketComment,
  addAiTriageNote,
  applyAiFieldUpdates,
  TicketServiceError,
  updateTicketFields,
  linkAlertToTicket,
  unlinkAlertFromTicket,
  createTicketFromAlert,
  editTicketComment,
  deleteTicketComment,
  moveTicketOrg,
  revalidateTicketAssignee,
  type CreateTicketInput,
  type TicketStatus,
  type UpdateTicketFieldsInput,
  type TicketActor,
} from './ticketService';
import {
  listTimeEntries,
  getRunningTimer,
  getTimesheet,
  createTimeEntry,
  startTimer,
  stopTimer,
  updateTimeEntry,
  readTimeEntryById,
  TimeEntryServiceError
} from './timeEntryService';
import { TICKET_LINK_TYPES, TICKET_REPLY_CLASSES, TICKET_TYPES, isTicketReplyClass, ticketLinkTypeSchema, ticketTypeSchema, updateTimeEntrySchema, type TicketType } from '@breeze/shared';
import { z } from 'zod';
import { findStatusByName, listActiveStatusNames } from './ticketConfigService';
import { TicketMoveCurrencyBlockedError } from './ticketMoveCurrencyGuard';
import { TicketMoveHourBlockError } from './ticketMoveHourBlockGuard';
import { TicketMoveApprovalPendingError } from './ticketMoveApprovalGuard';
import { getUserPermissions, hasPermission, PERMISSIONS } from './permissions';
import { canManageTimeEntryBilling } from './timeEntryBillingPermission';
import {
  addChecklistItem,
  deleteChecklistItem,
  getChecklistItemOr404,
  isChecklistItemTickedForUpdate,
  listChecklist,
  patchChecklistItem,
  reorderChecklist,
} from './ticketChecklistService';
import {
  applyChecklistTemplateToTicket,
  createChecklistTemplateFromTicket,
  duplicateChecklistTemplate,
  getChecklistTemplate,
  listChecklistTemplates,
  type ChecklistTemplateActor,
} from './ticketChecklistTemplateService';
import { PartnerWideWriteDeniedError, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from './partnerWideAccess';
import { bulkUpdateTickets } from './aiToolsTicketBulk';
import { listWorkTypes } from './workTypeService';
import { lockTicketForWrite } from './ticketRowLock';
import { assertTicketNotMerged, MergeRefusedError, TicketMergedError } from './ticketMerge/errors';
import { mergeTickets } from './ticketMerge/execute';
import { previewMerge } from './ticketMerge/preview';
import { loadMergeTicketRows, type MergeEligibilityContext, type MergeTicketRow } from './ticketMerge/eligibility';
import {
  addTicketLink,
  findTicketIdByNumber,
  getTicketLinkForTicket,
  listTicketLinks,
  removeTicketLink,
  TicketLinkError,
} from './ticketLinkService';

type ParseResult<T> = { value: T } | { error: string };

function actorFrom(auth: AuthContext): TicketActor {
  // An autonomous AI operator agent acts as ITSELF: its `auth.user.id` is the
  // agent's id (agentAuthContext.ts), never a users row, so it must never be
  // labelled a person — that is what lets the TicketActor accessors (no users
  // FK, ai_agent audit identity, humanUserId refusals) apply to it.
  const principal = auth.principal;
  if (principal?.kind === 'ai_agent') {
    return { kind: 'ai_agent', agentId: principal.agentId, runId: principal.runId, name: auth.user.name };
  }
  // A human-owned API key (or an attended chat) is delegation: the write is
  // credited to the key's owner / the session user, never to the credential.
  return { kind: 'user', userId: auth.user.id, name: auth.user.name };
}

/**
 * P2-4 (#4191): the run id behind an autonomous ai_agent-principal call —
 * the ONLY reliable signal that this manage_tickets invocation is executing
 * under the ticket-triage release path (durable Tier-3 release, or an
 * inline Tier-2 auto-exec dispatch) rather than a live human's attended-chat
 * session. An attended-chat session always executes as the human's own
 * `user_session` AuthContext (auth.user.id is a real users.id row) even when
 * the AI proposed the values — `actorFrom`'s userId is only ever safe to
 * write into `ticket_comments.user_id` (an FK to `users`) for that case.
 * `principal.kind === 'ai_agent'` means `auth.user.id` is the AGENT's
 * synthetic id (agentAuthContext.ts), never a real users row, which is
 * exactly why update_fields/comment route to the dedicated AI-safe
 * executors below instead of the shared human-actor ticketService functions.
 */
function agentRunIdFrom(auth: AuthContext): string | null {
  return isAiAgentPrincipal(auth) && auth.principal.kind === 'ai_agent' ? auth.principal.runId : null;
}

/** The acting agent (aiAgents.id) — the origin principal of what the run writes. */
function agentIdFrom(auth: AuthContext): string | null {
  return isAiAgentPrincipal(auth) && auth.principal.kind === 'ai_agent' ? auth.principal.agentId : null;
}

/**
 * #4209 (W03): the refusal the three users-FK actions return for an ai_agent
 * principal.
 *
 * `assign` writes `tickets.assigned_to`; `update_status` and `create` write
 * `created_by`/actor columns and emit `actorUserId`. Before `actorFrom`
 * learned the ai_agent kind, an agent's `auth.user.id` (an `aiAgents.id`,
 * never a `users` row — agentAuthContext.ts) went into those columns and
 * failed at runtime with a 23503 the agent could not interpret.
 *
 * `link_alert`, `unlink_alert` and `create_from_alert` refuse for the same
 * reason (Partner API tickets wave 1, #7490 review). They used to fail on the
 * same users FK (`ticket_alert_links.created_by`, the feed comment's
 * `user_id`); with a typed ai_agent actor those columns would now be null and
 * the write would SUCCEED — silently widening what an autonomous agent may
 * do. Whether it may is the same product decision as the three above.
 *
 * The `comment`, `update_fields` and `draft` branches each got a real
 * agent-principal design (addAiTriageNote, applyAiFieldUpdates, ticket_drafts);
 * these three did not, so they refuse rather than guess. Supporting them means
 * designing agent attribution for assignment, status and creation — a product
 * decision, tracked separately. A stable, typed error code is what lets the
 * agent's tool loop relay the limitation instead of retrying a 23503.
 *
 * Review finding: the payload carries NO `success` key, on purpose. The SDK's
 * error classifier (`aiAgentSdkTools.ts`, "Detect error responses returned as
 * JSON strings by tool handlers") flags a result as a tool error only when
 * `'error' in parsed && !('success' in parsed) && !('data' in parsed) &&
 * !('configured' in parsed)`. Adding `success: false` would EXEMPT the refusal
 * from that check, so it would be recorded by `safePostToolUse` as an ordinary
 * successful tool call and the MCP content block would omit `isError: true` —
 * a policy refusal indistinguishable from a success in the execution log,
 * which is precisely the observability this wave exists to add. The bare
 * `{ error, … }` shape is also what every other refusal in this file uses.
 */
function refuseAgentPrincipal(action: string): string {
  return JSON.stringify({ error: 'agent_principal_unsupported_action', action });
}

/**
 * Tool catalog W04 (#5219): `manage_tickets` actions that write nothing and
 * credit no actor (the Tier-1 reads, aiGuardrails.ts TIER1_ACTIONS).
 */
const FLOW_TICKET_READ_ACTIONS: ReadonlySet<string> = new Set([
  'list', 'get', 'list_work_types', 'list_links', 'merge_preview',
]);

/**
 * Tool catalog W04 (#5219): a flow principal has neither an agent id (the
 * ai_agent TicketActor, the agent-run triage lane) nor a users row behind its
 * synthetic `auth.user.id` (the user TicketActor). No flow attribution design
 * exists for ticket writes, so they refuse rather than mislabel the flow as a
 * person or substitute its run id for an agent id. Same bare `{ error, … }`
 * shape as refuseAgentPrincipal, for the same classifier reason.
 */
function refuseFlowPrincipal(action: string): string {
  return JSON.stringify({ error: 'flow_principal_unsupported_action', action });
}

/** Postgres unique-violation, however the driver happens to wrap it (mirrors ticketService.ts's isUniqueViolation). */
function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '23505') return true;
  return isUniqueViolation((err as { cause?: unknown }).cause);
}

function serviceErrorToJson(err: unknown): string | null {
  if (err instanceof TicketServiceError) {
    return JSON.stringify({ error: err.message, code: err.code });
  }
  // Cross-currency move block (#3776). The AI never passes
  // acceptCurrencyMismatch — a human accepts a mismatch, with invoices:write.
  if (err instanceof TicketMoveCurrencyBlockedError) {
    return JSON.stringify({ error: err.message, code: err.code, details: err.details });
  }
  // #8181: block-drawn time cannot change org; nothing the AI can override.
  // #4617: a pending customer approval request blocks the move the same way.
  if (err instanceof TicketMoveHourBlockError || err instanceof TicketMoveApprovalPendingError) {
    return JSON.stringify({ error: err.message, code: err.code, details: err.details });
  }
  // Ticket-to-ticket links (#8596): cycle, cross-org, cap, duplicate rules.
  // The details never name a third ticket (ticketLinkService.ts).
  if (err instanceof TicketLinkError) {
    return JSON.stringify({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) });
  }
  // Ticket merge (#8972): a refusal names the rule (and which ticket) that
  // blocked it; a tombstone write names the survivor.
  if (err instanceof MergeRefusedError) {
    return JSON.stringify({ error: err.message, code: err.code, side: err.side });
  }
  if (err instanceof TicketMergedError) {
    return JSON.stringify({ error: err.message, code: err.code, mergedIntoTicketId: err.mergedIntoTicketId });
  }
  return null;
}

export async function timeEntryActorFrom(auth: AuthContext) {
  const userBacked = auth.principal?.kind === 'user_session' || auth.principal?.kind === 'oauth_grant';
  const permissions = userBacked && !auth.user.isPlatformAdmin ? await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId ?? undefined,
    orgId: auth.orgId ?? undefined,
    scope: auth.scope,
  }) : null;
  return {
    userId: auth.user.id,
    name: auth.user.name,
    partnerId: auth.partnerId,
    accessibleOrgIds: auth.accessibleOrgIds,
    // AI tools always operate on the calling user's own entries — never admin-manage others'.
    manageAll: false as const,
    manageBilling: canManageTimeEntryBilling(auth, permissions),
  };
}

/**
 * Preserve undefined on omission so the service applies the category default.
 *
 * A well-formed UUID is NOT trusted. It used to short-circuit the lookup, but a
 * model hallucinates syntactically valid ids as readily as names, and an id the
 * partner does not own reached the composite FK `(work_type_id, partner_id)`
 * unchecked -- a 23503 raised inside the request transaction, which aborts it,
 * so this function's own caller could only surface a raw 500. Both an id and a
 * name are now matched against the partner's ACTIVE list and a miss returns the
 * same enumerated refusal, which is also what steers the model to a real value.
 */
async function resolveWorkTypeId(raw: string | undefined, partnerId: string): Promise<string | undefined> {
  if (!raw) return undefined;
  const active = await listWorkTypes(partnerId, { includeInactive: false });
  const needle = raw.trim().toLowerCase();
  const match = active.find((w) => w.id.toLowerCase() === needle || w.name.toLowerCase() === needle);
  if (!match) {
    throw new TimeEntryServiceError(
      `Unknown work type "${raw}". Valid work types: ${active.map((w) => w.name).join(', ') || '(none configured)'}`,
      400,
    );
  }
  return match.id;
}

/**
 * The currency an entry's money is expressed in — the row's own snapshot
 * (`time_entries.currency_code`, stamped once at creation / first money;
 * null only for a standalone entry that carries no rate).
 */
function entryCurrency(entry: { currencyCode?: string | null }): string | null {
  return entry.currencyCode ?? null;
}

/**
 * Defense-in-depth app-layer scope check for by-id ticket actions.
 * RLS is the primary isolation layer; this mirrors the house pattern from
 * aiToolsAlerts.ts (findAlertWithAccess) and the tickets route
 * (getScopedTicketOr404) — build orgCondition-scoped conditions so neither
 * a cross-org nor a cross-partner ticket ID resolves.
 *
 * Site axis: RLS enforces only the org axis, so a site-restricted
 * org user must also be gated on the SITE axis here. After the org-scoped load,
 * a device-bound ticket is resolved only when its device is in the caller's
 * exact-device allowlist AND its site is in the caller's site allowlist
 * (deviceInSiteScope enforces both axes independently, #6086 finding 6);
 * deviceless (org-level) tickets stay accessible at org scope — they are not
 * device-attributable — matching getScopedTicketOr404 in the HTTP route.
 *
 * Returns the ticket row, or null when not found / out of the caller's scope.
 * `includeDeleted` is for the one caller that must reach a soft-deleted
 * ticket: the counterpart of a link being removed (#8679). Scope still applies.
 */
export async function findTicketWithAccess(ticketId: string, auth: AuthContext, opts: { includeDeleted?: boolean } = {}) {
  const conditions: SQL[] = [eq(tickets.id, ticketId)];
  if (!opts.includeDeleted) conditions.push(isNull(tickets.deletedAt));
  const orgCond = auth.orgCondition(tickets.orgId);
  if (orgCond) conditions.push(orgCond);
  const [ticket] = await db.select().from(tickets).where(and(...conditions)).limit(1);
  if (!ticket) return null;
  if (ticket.deviceId && !(await deviceInSiteScope(auth, ticket.deviceId))) {
    return null;
  }
  return ticket;
}

async function canManageAnyTicketComment(auth: AuthContext): Promise<boolean> {
  const userPerms = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
  });
  if (!userPerms) return false;
  return hasPermission(userPerms, PERMISSIONS.TICKETS_MANAGE.resource, PERMISSIONS.TICKETS_MANAGE.action);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** One ticket type (create / update_fields). Absent stays undefined so the service default applies. */
function ticketTypeField(record: Record<string, unknown>, key: string, label: string): ParseResult<TicketType | undefined> {
  if (!hasOwn(record, key) || record[key] === undefined) return { value: undefined };
  const parsed = ticketTypeSchema.safeParse(record[key]);
  return parsed.success ? { value: parsed.data } : { error: `${label} must be one of ${TICKET_TYPES.join(', ')}` };
}

/** The list filter: one type or a non-empty array of types. */
function ticketTypeFilter(value: unknown): ParseResult<TicketType[] | undefined> {
  if (value === undefined) return { value: undefined };
  const list = Array.isArray(value) ? value : [value];
  const parsed = ticketTypeSchema.array().min(1).safeParse(list);
  return parsed.success
    ? { value: parsed.data }
    : { error: `ticketType must be one of ${TICKET_TYPES.join(', ')}, or a non-empty array of them` };
}

function stringField(record: Record<string, unknown>, key: string, label: string): ParseResult<string | undefined> {
  if (!hasOwn(record, key)) return { value: undefined };
  const value = record[key];
  if (typeof value === 'string') return { value };
  return { error: `${label} must be a string` };
}

function stringOrNullField(record: Record<string, unknown>, key: string, label: string): ParseResult<string | null | undefined> {
  if (!hasOwn(record, key)) return { value: undefined };
  const value = record[key];
  if (value === null) return { value: null };
  if (typeof value === 'string') return { value };
  return { error: `${label} must be a string or null` };
}

function numberOrNullField(record: Record<string, unknown>, key: string, label: string): ParseResult<number | null | undefined> {
  if (!hasOwn(record, key)) return { value: undefined };
  const value = record[key];
  if (value === null) return { value: null };
  if (typeof value === 'number' && Number.isFinite(value)) return { value };
  return { error: `${label} must be a number or null` };
}

function priorityField(record: Record<string, unknown>, label: string): ParseResult<UpdateTicketFieldsInput['priority'] | undefined> {
  if (!hasOwn(record, 'priority')) return { value: undefined };
  const value = record.priority;
  if (value === 'low' || value === 'normal' || value === 'high' || value === 'urgent') {
    return { value };
  }
  return { error: `${label} must be one of low, normal, high, urgent` };
}

function dueDateField(record: Record<string, unknown>, label: string): ParseResult<Date | null | undefined> {
  if (!hasOwn(record, 'dueDate')) return { value: undefined };
  const value = record.dueDate;
  if (value === null) return { value: null };
  if (value instanceof Date && !Number.isNaN(value.getTime())) return { value };
  if (typeof value === 'string') {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return { value: date };
  }
  return { error: `${label} must be an ISO datetime string or null` };
}

function parseUpdateFields(value: unknown): ParseResult<UpdateTicketFieldsInput> {
  if (!isRecord(value)) return { error: 'fields object is required for update_fields action' };
  const fields: UpdateTicketFieldsInput = {};

  for (const key of ['subject', 'description'] as const) {
    const parsed = stringField(value, key, `fields.${key}`);
    if ('error' in parsed) return { error: parsed.error };
    if (parsed.value !== undefined) fields[key] = parsed.value;
  }

  for (const key of ['categoryId', 'deviceId', 'submittedBy', 'submitterName', 'submitterEmail'] as const) {
    const parsed = stringOrNullField(value, key, `fields.${key}`);
    if ('error' in parsed) return { error: parsed.error };
    if (parsed.value !== undefined) fields[key] = parsed.value;
  }

  const priority = priorityField(value, 'fields.priority');
  if ('error' in priority) return { error: priority.error };
  if (priority.value !== undefined) fields.priority = priority.value;

  const ticketType = ticketTypeField(value, 'ticketType', 'fields.ticketType');
  if ('error' in ticketType) return { error: ticketType.error };
  if (ticketType.value !== undefined) fields.ticketType = ticketType.value;

  const dueDate = dueDateField(value, 'fields.dueDate');
  if ('error' in dueDate) return { error: dueDate.error };
  if (dueDate.value !== undefined) fields.dueDate = dueDate.value;

  const responseSlaMinutes = numberOrNullField(value, 'responseSlaMinutes', 'fields.responseSlaMinutes');
  if ('error' in responseSlaMinutes) return { error: responseSlaMinutes.error };
  if (responseSlaMinutes.value !== undefined) fields.responseSlaMinutes = responseSlaMinutes.value;

  const resolutionSlaMinutes = numberOrNullField(value, 'resolutionSlaMinutes', 'fields.resolutionSlaMinutes');
  if ('error' in resolutionSlaMinutes) return { error: resolutionSlaMinutes.error };
  if (resolutionSlaMinutes.value !== undefined) fields.resolutionSlaMinutes = resolutionSlaMinutes.value;

  if (hasOwn(value, 'tags')) {
    if (!Array.isArray(value.tags) || !value.tags.every((tag): tag is string => typeof tag === 'string')) {
      return { error: 'fields.tags must be an array of strings' };
    }
    fields.tags = value.tags;
  }

  if (Object.keys(fields).length === 0) return { error: 'At least one update field is required' };
  return { value: fields };
}

function parseAlertOverrides(value: unknown): ParseResult<Partial<Pick<CreateTicketInput, 'subject' | 'description' | 'categoryId' | 'priority' | 'assigneeId'>>> {
  if (value === undefined) return { value: {} };
  if (!isRecord(value)) return { error: 'overrides must be an object' };

  const overrides: Partial<Pick<CreateTicketInput, 'subject' | 'description' | 'categoryId' | 'priority' | 'assigneeId'>> = {};
  const subject = stringField(value, 'subject', 'overrides.subject');
  if ('error' in subject) return { error: subject.error };
  if (subject.value !== undefined) overrides.subject = subject.value;
  const description = stringField(value, 'description', 'overrides.description');
  if ('error' in description) return { error: description.error };
  if (description.value !== undefined) overrides.description = description.value;
  const categoryId = stringField(value, 'categoryId', 'overrides.categoryId');
  if ('error' in categoryId) return { error: categoryId.error };
  if (categoryId.value !== undefined) overrides.categoryId = categoryId.value;
  const assigneeId = stringField(value, 'assigneeId', 'overrides.assigneeId');
  if ('error' in assigneeId) return { error: assigneeId.error };
  if (assigneeId.value !== undefined) overrides.assigneeId = assigneeId.value;
  const priority = priorityField(value, 'overrides.priority');
  if ('error' in priority) return { error: priority.error };
  if (priority.value !== undefined) overrides.priority = priority.value;
  return { value: overrides };
}

// Read-filter only (list_time_entries); no AI tool writes billingStatus. 'awaiting_approval' is
// owned by the customer-approval gate and must never be added to a write path.
const TIME_BILLING_STATUSES = ['not_billed', 'billed', 'no_charge', 'contract', 'awaiting_approval'] as const;

function timeScopeRefusal(auth: AuthContext): string | null {
  // GET /time-entries is requireScope('partner','system') (timeEntries.ts:23) — no org axis on time_entries (spec D4).
  return auth.scope === 'partner' || auth.scope === 'system' ? null
    : JSON.stringify({ error: 'Time entries are readable with a partner or system token only', code: 'PARTNER_SCOPE_REQUIRED' });
}
/** Stricter than timeActorFrom: wildcard grants are unavailable here; only platform admins manage other users. */
const managesAllTime = (auth: AuthContext) => auth.user?.isPlatformAdmin === true;
const orgAllowlist = (auth: AuthContext): string[] | null => (auth.scope === 'system' ? null : (auth.accessibleOrgIds ?? []));

function jsonError(error: string): string {
  return JSON.stringify({ error });
}

/**
 * Customer work approval (#8196). The writers return `approvalHold` when the
 * entry was recorded but is held from billing (`awaiting_approval`). The model
 * is told so it does not report the time as billable or retry.
 */
function timeWriteResult(entry: { currencyCode?: string | null; approvalHold?: { requestId: string; trigger: string } | null }): string {
  const hold = entry.approvalHold;
  return JSON.stringify({
    timeEntry: entry,
    currencyCode: entryCurrency(entry),
    ...(hold ? {
      approvalHold: hold,
      note: `Recorded; held pending customer approval (request ${hold.requestId}). It is not billed until the customer approves or staff record consent.`,
    } : {}),
  });
}

/** APPROVAL_REQUIRED (hard-mode timer start) is a refusal the model can act on; other service errors stay plain. */
function timeServiceErrorResult(err: TimeEntryServiceError): string {
  if (err.code === 'APPROVAL_REQUIRED') {
    return JSON.stringify({
      error: 'Customer approval is required before billable time can start on this ticket. Retry with isBillable=false to log it as non-billable, or ask a human to request customer approval. Use get_ticket_approval_status to see any pending request.',
      code: 'APPROVAL_REQUIRED',
      ...(err.details ? { details: err.details } : {}),
    });
  }
  return JSON.stringify({ error: err.message });
}

const CHECKLIST_ACTIONS = [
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
] as const;

/** Mirrors routes/ticketChecklistTemplates.ts templateActorFrom — the service needs scope AND partnerOrgAccess. */
function checklistTemplateActorFrom(auth: AuthContext): ChecklistTemplateActor {
  return {
    userId: auth.user?.id ?? null,
    scope: auth.scope,
    partnerId: auth.partnerId ?? null,
    partnerOrgAccess: auth.partnerOrgAccess ?? null,
    accessibleOrgIds: auth.accessibleOrgIds,
  };
}

/**
 * The ONE error envelope this tool returns: `{ error }` and nothing else.
 * routes/mcpServer.ts pureReturnedToolError classifies a returned payload as a
 * failed call (isError: true, failure audit outcome) only when `error` is its
 * sole key, so a `{ error, code }` refusal would be recorded as a SUCCESS. The
 * stable code and any details ride inside the message instead.
 */
function checklistError(message: string, code?: string, details?: unknown): string {
  const suffix = [code ? `[${code}]` : '', details !== undefined ? JSON.stringify(details) : '']
    .filter(Boolean)
    .join(' ');
  return JSON.stringify({ error: suffix ? `${message} ${suffix}` : message });
}

/**
 * The checklist and template services throw ChecklistServiceError,
 * ChecklistTemplateServiceError and (delete of an Operator-bound step)
 * HumanWorkStepWaitingError — all `{ status, code, message }`. Matched
 * STRUCTURALLY, like handleChecklistTemplateError in the templates route: one
 * shape check covers all three, and this file needs no direct import of the
 * aiOperator error class (it still reaches that tree transitively through
 * ticketChecklistService -> humanWorkService).
 */
function checklistErrorToJson(err: unknown): string | null {
  if (err instanceof PartnerWideWriteDeniedError) {
    return checklistError(PARTNER_WIDE_WRITE_DENIED_MESSAGE, 'PARTNER_WIDE_WRITE_DENIED');
  }
  if (
    err && typeof err === 'object' &&
    typeof (err as { status?: unknown }).status === 'number' &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    const e = err as { code: string; message?: string; details?: unknown };
    return checklistError(e.message || e.code, e.code, e.details);
  }
  return null;
}

/**
 * A ticked step is a human attestation (spec #5783 §4.1). The HTTP route gates
 * the `done` branch on isInteractiveUserSession; this tool never offers `done`
 * at all. It ALSO refuses to delete, or edit the LABEL of, a step that is
 * already ticked: patchChecklistItem's RULE 3 clears the attestation on a label
 * edit of a done item, and a delete removes it outright, so either would let an
 * agent withdraw a person's sign-off. A detail-only (note) edit keeps the tick
 * (#9180) and is allowed. A human does that from the ticket page.
 */
function refuseTickedItem(action: string): string {
  return checklistError(
    `Checklist step is ticked; ${action} of a ticked step requires a signed-in user on the ticket page`,
    'CHECKLIST_TICKED_ITEM_REQUIRES_USER',
  );
}

export function registerTicketingTools(aiTools: Map<string, AiTool>): void {
  aiTools.set('list_time_entries', {
    tier: 1 as AiToolTier,
    domain: 'tickets',
    searchHint: 'logged time, time entries, timesheet hours by ticket, user or customer; billable vs unbilled',
    deviceArgs: [],
    definition: {
      name: 'list_time_entries',
      description: 'List time entries (logged work) with ticket, user, duration, billable flag and billing status. Filters: ticket, user, organization, date range, running, approval. Read-back for manage_tickets log_time_entry/start_timer/stop_timer.',
      input_schema: {
        type: 'object' as const,
        properties: {
          orgId: { type: 'string', description: 'Organization UUID' },
          ticketId: { type: 'string', description: 'Ticket UUID' },
          userId: { type: 'string', description: 'User UUID (admins only; others always see their own)' },
          from: { type: 'string', description: 'ISO-8601 start (inclusive)' },
          to: { type: 'string', description: 'ISO-8601 end (exclusive)' },
          running: { type: 'boolean', description: 'Only entries with no end time' },
          billingStatus: { type: 'string', enum: [...TIME_BILLING_STATUSES], description: 'Billing status: not_billed, billed, no_charge, contract, awaiting_approval (held until the customer approves)' },
          approved: { type: 'boolean' },
          limit: { type: 'number', description: 'Max rows (default 50, max 200)' },
          offset: { type: 'number', description: 'Rows to skip (default 0)' },
        },
        required: [],
      },
    },
    handler: async (input, auth) => {
      const refusal = timeScopeRefusal(auth); if (refusal) return refusal;
      if (!auth.user?.id) return jsonError('list_time_entries requires a user session');
      const orgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (orgId && !auth.canAccessOrg(orgId)) return jsonError('Access to this organization denied');
      const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
      const offset = Math.max(0, Number(input.offset) || 0);
      const parseDate = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v) : undefined);
      try {
        const { entries, total } = await listTimeEntries({
          userId: managesAllTime(auth) ? (typeof input.userId === 'string' ? input.userId : undefined) : auth.user?.id,
          ticketId: typeof input.ticketId === 'string' ? input.ticketId : undefined,
          orgId,
          accessibleOrgIds: orgAllowlist(auth),
          from: parseDate(input.from), to: parseDate(input.to),
          running: typeof input.running === 'boolean' ? input.running : undefined,
          billingStatus: TIME_BILLING_STATUSES.includes(input.billingStatus as never) ? (input.billingStatus as (typeof TIME_BILLING_STATUSES)[number]) : undefined,
          approved: typeof input.approved === 'boolean' ? input.approved : undefined,
          limit, offset,
        });
        return JSON.stringify({ entries, total, limit, offset });
      } catch (err) { console.error('[list_time_entries]', err); return jsonError('Operation failed. Check server logs for details.'); }
    },
  });

  aiTools.set('get_running_timer', {
    tier: 1 as AiToolTier, domain: 'tickets', searchHint: 'is my timer running, current running time entry, what am I clocked on', deviceArgs: [],
    definition: { name: 'get_running_timer', description: 'Return the caller\'s currently running time entry (started, no end time), or null. Read-back for manage_tickets start_timer.', input_schema: { type: 'object' as const, properties: {}, required: [] } },
    handler: async (_input, auth) => {
      const refusal = timeScopeRefusal(auth); if (refusal) return refusal;
      if (!auth.user?.id) return jsonError('get_running_timer requires a user session');
      try { return JSON.stringify({ running: (await getRunningTimer(auth.user.id)) ?? null }); }
      catch (err) { console.error('[get_running_timer]', err); return jsonError('Operation failed. Check server logs for details.'); }
    },
  });

  aiTools.set('get_timesheet', {
    tier: 1 as AiToolTier, domain: 'tickets', searchHint: 'weekly timesheet, hours per day this week, billable totals for a technician', deviceArgs: [],
    definition: {
      name: 'get_timesheet',
      description: 'Weekly timesheet for one user: per-day entries and totals (total minutes, billable minutes, billable amounts by currency). Other users\' sheets need an admin.',
      input_schema: { type: 'object' as const, properties: { weekStart: { type: 'string', description: 'ISO date of the week start (e.g. 2026-09-14)' }, userId: { type: 'string', description: 'User UUID (admins only)' } }, required: ['weekStart'] },
    },
    handler: async (input, auth) => {
      const refusal = timeScopeRefusal(auth); if (refusal) return refusal;
      if (!auth.user?.id) return jsonError('get_timesheet requires a user session');
      const weekStart = typeof input.weekStart === 'string' ? new Date(input.weekStart) : new Date(NaN);
      if (Number.isNaN(weekStart.getTime())) return jsonError('weekStart must be an ISO-8601 date');
      const target = typeof input.userId === 'string' ? input.userId : auth.user.id;
      if (target !== auth.user.id && !managesAllTime(auth)) return jsonError('Viewing other timesheets requires an admin role');
      try { return JSON.stringify({ timesheet: await getTimesheet(target, weekStart, orgAllowlist(auth)) }); }
      catch (err) { console.error('[get_timesheet]', err); return jsonError('Operation failed. Check server logs for details.'); }
    },
  });

  // #8196 W05 — read-only. Same read model as GET /tickets/:id/approval-summary.
  // There is deliberately NO decide / on-behalf / write-off / budget tool: consent
  // is a person's act (spec §6.5), so an agent can only look, never grant.
  aiTools.set('get_ticket_approval_status', {
    tier: 1 as AiToolTier, domain: 'tickets', searchHint: 'ticket budget, customer approval pending, held time awaiting approval, why is time not billable', deviceArgs: [],
    definition: {
      name: 'get_ticket_approval_status',
      description: 'Ticket budget and customer-approval status: budget, consumed and held (awaiting_approval) time, approved extensions, and requests with their state. Read-only.',
      input_schema: { type: 'object' as const, properties: { ticketId: { type: 'string', description: 'Ticket UUID' } }, required: ['ticketId'] },
    },
    handler: async (input, auth) => {
      const refusal = timeScopeRefusal(auth); if (refusal) return refusal;
      if (typeof input.ticketId !== 'string' || !input.ticketId) return jsonError('ticketId is required');
      try {
        const ticket = await findTicketWithAccess(input.ticketId, auth);
        if (!ticket) return jsonError('Ticket not found');
        // Same partner resolution as GET /tickets/:id/approval-summary.
        let partnerId: string | null = ticket.partnerId ?? null;
        if (!partnerId) {
          const [org] = await db.select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, ticket.orgId)).limit(1);
          partnerId = org?.partnerId ?? null;
        }
        if (!partnerId) return jsonError('Ticket not found');
        return JSON.stringify({ approval: await getTicketApprovalSummary(db, { ticketId: ticket.id, partnerId, orgId: ticket.orgId }) });
      } catch (err) { console.error('[get_ticket_approval_status]', err); return jsonError('Operation failed. Check server logs for details.'); }
    },
  });

  aiTools.set('manage_tickets', {
    tier: 1 as AiToolTier,
    deviceArgs: ['deviceId'],
    domain: 'tickets',
    searchHint: 'tickets: list, get, create, update, assign, comment, link tickets, alerts or devices, log time, start/stop timer',
    definition: {
      name: 'manage_tickets',
      description:
        // Budget: 300 chars and every action named (aiTools.descriptionBudget.contract.test.ts).
        "list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update",
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: [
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
              'link_device',
              'draft',
              'list_links',
              'link_ticket',
              'unlink_ticket',
              'merge_preview',
              'merge',
              'bulk_update'
            ],
            description: 'The action to perform'
          },
          ticketId: {
            type: 'string',
            description: 'Ticket UUID (required for every action on one ticket: get, comment, assign, update_*, link_*/unlink_*, move_org, link_device, draft, list_links)'
          },
          ticketType: {
            anyOf: [
              { type: 'string', enum: [...TICKET_TYPES] },
              { type: 'array', items: { type: 'string', enum: [...TICKET_TYPES] } },
            ],
            description: 'create: ticket type (default incident). list: one type or an array. Change it via update_fields fields.ticketType.'
          },
          targetTicketId: {
            type: 'string',
            description: 'link_ticket: UUID of the other ticket (same organization). Give this or targetTicketNumber.'
          },
          targetTicketNumber: {
            type: 'string',
            description: 'link_ticket: the other ticket\'s number, looked up in this ticket\'s organization. Give this or targetTicketId.'
          },
          linkType: {
            type: 'string',
            enum: [...TICKET_LINK_TYPES],
            description: 'link_ticket: how this ticket relates to the target (this ticket <linkType> target): caused_by, resolves, related, duplicate_of.'
          },
          linkId: {
            type: 'string',
            description: 'Link UUID from list_links (required for unlink_ticket)'
          },
          alertId: {
            type: 'string',
            description: 'Alert UUID (required for link_alert/unlink_alert/create_from_alert)'
          },
          commentId: {
            type: 'string',
            description: 'Comment UUID (required for edit_comment/delete_comment)'
          },
          orgId: {
            type: 'string',
            description: 'Organization UUID (required for create; optional filter for list)'
          },
          deviceId: {
            type: 'string',
            description: 'Device UUID (optional create field; filter for list)'
          },
          subject: { type: 'string', description: 'Ticket subject (create)' },
          description: {
            type: 'string',
            description:
              'Text by action. create: the ticket description. log_time_entry/start_timer/stop_timer/update_time_entry: the work note (what was done), which is printed on the customer invoice line when the time is billed, so write it for the customer with no internal commentary.',
          },
          timeEntryId: { type: 'string', description: 'Time entry UUID (required for update_time_entry)' },
          priority: {
            type: 'string',
            enum: ['low', 'normal', 'high', 'urgent']
          },
          status: {
            type: 'string',
            enum: ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'],
            description: 'Target core status (update_status) or filter (list). Mutually exclusive with statusName — provide only one.'
          },
          statusName: {
            type: 'string',
            description: "Partner-configured custom status name for update_status (e.g. Waiting on vendor). Mutually exclusive with status."
          },
          resolutionNote: {
            type: 'string',
            description: 'Required when resolving a ticket'
          },
          content: { type: 'string', description: 'Comment body (comment/edit_comment)' },
          expectedTicketId: {
            type: 'string',
            description: 'Parent ticket UUID for edit_comment/delete_comment scope verification'
          },
          targetOrgId: {
            type: 'string',
            description: 'Target organization UUID for move_org'
          },
          intoTicketId: {
            type: 'string',
            description: 'Survivor ticket UUID for merge_preview/merge (ticketId is the source; same org)'
          },
          notifyRequester: {
            type: 'boolean',
            description: 'merge: email the source requester about the merge (omit for the default: on when requesters differ)'
          },
          fields: {
            type: 'object',
            description: 'Field patch for update_fields'
          },
          hostname: {
            type: 'string',
            description: 'Exact device hostname to link (link_device) — resolved within the ticket\'s org'
          },
          serial: {
            type: 'string',
            description: 'Exact device serial number to link (link_device) — resolved within the ticket\'s org'
          },
          kind: {
            type: 'string',
            enum: ['reply', 'resolution_note'],
            description: 'Draft for human review: customer-facing reply or internal resolution note'
          },
          replyClass: {
            type: 'string',
            enum: [...TICKET_REPLY_CLASSES],
            description: 'Reply draft type (draft, kind reply); defaults to other'
          },
          overrides: {
            type: 'object',
            description: 'Optional create_from_alert ticket overrides (subject, description, categoryId, priority, assigneeId)'
          },
          isPublic: {
            type: 'boolean',
            description: 'Comment visibility — true = customer-visible reply, requires explicit opt-in and approval (default false = internal note)'
          },
          assigneeId: {
            type: ['string', 'null'],
            description: 'User UUID to assign; omit to unassign (bulk_update: null unassigns)'
          },
          ticketIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'bulk_update: 1-50 ticket UUIDs of ONE organization, with exactly one of assigneeId, status (not resolved) or priority'
          },
          ...pageParamSchema(18, 100),
          pendingReason: {
            type: 'string',
            description: 'Optional reason when setting status to pending (update_status)'
          },
          startedAt: {
            type: 'string',
            description: 'ISO 8601 start (required: log_time_entry; optional: start_timer, update_time_entry). start_timer auto-stops any existing timer.'
          },
          endedAt: {
            type: 'string',
            description: 'ISO 8601 datetime — end of the time block (required for log_time_entry; optional: update_time_entry)'
          },
          isBillable: {
            type: 'boolean',
            description: 'Billable to customer (log_time_entry/start_timer/stop_timer; category default). Over-budget time is held as awaiting_approval: see get_ticket_approval_status'
          },
          workType: {
            type: 'string',
            description:
              "Work type name or ID (log_time_entry/start_timer); defaults from ticket category. Options: list_work_types. Immutable at stop_timer; editable on the time entry.",
          },
          hourlyRate: {
            type: 'number',
            description: "Hourly rate in ticket organization's currency (log_time_entry); defaults from billing profile. Overrides require time_entries:manage_billing."
          }
        },
        required: ['action']
      }
    },

    handler: async (input, auth, context?: ToolExecutionContext) => {
      const action = input.action as string;
      if (isFlowPrincipal(auth) && !FLOW_TICKET_READ_ACTIONS.has(action)) return refuseFlowPrincipal(action);
      const actor = actorFrom(auth);

      // ── list ──────────────────────────────────────────────────────────────
      if (action === 'list') {
        // Never a soft-deleted ticket; the org axis; the site axis, mirroring
        // the HTTP list route (routes/tickets/tickets.ts): a site-restricted
        // caller must not see device-bound tickets outside their allowed sites;
        // and the exact-device axis (#6086 finding 6): a device-bound agent run
        // must not enumerate a SIBLING device's tickets. The two axes are
        // independent — a device-less analysis run carries allowedDeviceIds with
        // no allowedSiteIds. Deviceless (org-level) tickets stay visible on both:
        // they are not device-attributable (same carve-out as
        // findTicketWithAccess). Shared with Wisp's standing state (#11677).
        const conditions: SQL[] = ticketListReachConditions(auth);
        if (input.orgId) conditions.push(eq(tickets.orgId, input.orgId as string));
        if (input.deviceId) conditions.push(eq(tickets.deviceId, input.deviceId as string));
        if (input.status) conditions.push(eq(tickets.status, input.status as TicketStatus));
        const typeFilter = ticketTypeFilter(input.ticketType);
        if ('error' in typeFilter) return JSON.stringify({ error: typeFilter.error });
        if (typeFilter.value) {
          conditions.push(typeFilter.value.length === 1
            ? eq(tickets.ticketType, typeFilter.value[0]!)
            : inArray(tickets.ticketType, typeFilter.value));
        }

        const page = readPageArgs('manage_tickets', input, { defaultLimit: 18, maxLimit: 100 });
        if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
        const { limit, offset, fingerprint } = page;

        const results = await db
          .select({
            id: tickets.id,
            internalNumber: tickets.internalNumber,
            subject: tickets.subject,
            status: tickets.status,
            priority: tickets.priority,
            ticketType: tickets.ticketType,
            assignedTo: tickets.assignedTo,
            orgId: tickets.orgId,
            deviceId: tickets.deviceId,
            createdAt: tickets.createdAt
          })
          .from(tickets)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(tickets.createdAt), desc(tickets.id))
          .limit(limit + 1)
          .offset(offset);

        return JSON.stringify(pageEnvelope({ key: 'tickets', items: results, limit, offset, fingerprint }));
      }

      // ── get ───────────────────────────────────────────────────────────────
      if (action === 'get') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for get action' });

        // Org-scoped select — orgCondition adds the scope WHERE clause so RLS
        // defense-in-depth is folded into the single query (no extra round-trip).
        const ticket = await findTicketWithAccess(String(input.ticketId), auth);
        if (!ticket) return JSON.stringify({ error: 'Ticket not found' });
        // #5808 W03 — READ ONLY. Labels and progress, so "summarise where this
        // ticket stands" works. No per-step detail and no doneByUserId: the
        // attestation is a compliance record, not context for a summary. There
        // is deliberately NO tick-off action (spec §6.5, OD-7 A) — an agent
        // ticking a box it did not perform is a falsified record. The control
        // that actually enforces that is W01's isInteractiveUserSession gate on
        // the `done` branch, not the absence of a tool here: an MCP API key
        // carries its creator's real user id.
        const checklist = await listChecklist(ticket.id);
        return JSON.stringify({
          ticket,
          checklist: checklist.total === 0 ? null : {
            done: checklist.done,
            total: checklist.total,
            items: checklist.items.map((i) => ({ label: i.label, done: i.done })),
          },
        });
      }

      // ── create ────────────────────────────────────────────────────────────
      if (action === 'create') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.subject) return JSON.stringify({ error: 'subject is required for create action' });
        if (!input.orgId) return JSON.stringify({ error: 'orgId is required for create action' });
        // auth.canAccessOrg is pre-computed from accessibleOrgIds (system → true,
        // org → own org only, partner → partner's orgs). Mirror the tickets route's
        // POST / handler which calls auth.canAccessOrg(body.orgId).
        if (!auth.canAccessOrg(String(input.orgId))) {
          return JSON.stringify({ error: 'Access to this organization denied' });
        }
        const createType = ticketTypeField(input, 'ticketType', 'ticketType');
        if ('error' in createType) return JSON.stringify({ error: createType.error });
        // deviceId is centrally gated via the deviceArgs field on the tool
        // registration (aiTools.ts device gate) — no additional check needed here.
        try {
          const ticket = await createTicket(
            {
              orgId: String(input.orgId),
              subject: String(input.subject),
              description: input.description ? String(input.description) : undefined,
              deviceId: input.deviceId ? String(input.deviceId) : undefined,
              // W03: the AI chose the device, even in an attended chat whose
              // actor is the user (W00 C5).
              deviceLinkSource: 'ai',
              priority: input.priority as 'low' | 'normal' | 'high' | 'urgent' | undefined,
              // Omitted, not undefined-valued: the service picks the source default.
              ...(createType.value !== undefined ? { ticketType: createType.value } : {}),
              source: 'ai'
            },
            actor
          );
          return JSON.stringify({ ticket });
        } catch (err) {
          // #5075 W04 — Service Management 'off' refuses new-ticket creation with
          // a TicketServiceError(409, 'service_management_off'). Every other
          // mutating action in this file converts a thrown TicketServiceError to
          // JSON via serviceErrorToJson instead of letting it escape as an
          // unhandled rejection; create previously did not, which meant the AI's
          // tool-call loop received a raw thrown error instead of a message it
          // could relay to the user.
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── comment ───────────────────────────────────────────────────────────
      if (action === 'comment') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for comment action' });
        if (!input.content) return JSON.stringify({ error: 'content is required for comment action' });
        // Scoped pre-check: ensure ticket is visible in caller's org scope before mutating.
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        // P2-4 (#4191): an ai_agent-principal call is the first real writer of
        // the 6.3 loop-guard columns — route through addAiTriageNote, never
        // addTicketComment (whose userId FK would reject the agent's
        // synthetic id). Always internal/private, regardless of `isPublic`.
        const agentRunId = agentRunIdFrom(auth);
        if (agentRunId) {
          const result = await addAiTriageNote(String(input.ticketId), agentRunId, String(input.content), found.orgId, undefined, agentIdFrom(auth));
          return JSON.stringify({ comment: result.comment });
        }
        // Default private: a customer-visible reply must be explicitly
        // requested (`isPublic: true`), not merely not-set-to-false. This
        // matches the autonomous-agent branch above, which is always
        // private regardless of `isPublic`. An explicit request for a
        // public comment is escalated to a separate approval tier — see
        // TIER3_INPUT_AWARE_ACTIONS in aiGuardrails.ts.
        const result = await addTicketComment(
          String(input.ticketId),
          {
            content: String(input.content),
            isPublic: input.isPublic === true
          },
          actor
        );
        return JSON.stringify({ comment: result.comment });
      }

      // ── bulk_update (W06, #6776) ─────────────────────────────────────────
      // assign / status / priority over up to 50 tickets of ONE organization. Never
      // a delete. Refuses an ai_agent principal for the same users-FK reason as
      // assign and update_status above. Logic: aiToolsTicketBulk.ts.
      if (action === 'bulk_update') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        return bulkUpdateTickets(input, {
          actor,
          auth: { scope: auth.scope, partnerId: auth.partnerId ?? null },
          findTicket: (id) => findTicketWithAccess(id, auth),
        });
      }

      // ── assign ────────────────────────────────────────────────────────────
      if (action === 'assign') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for assign action' });
        // Scoped pre-check: ensure ticket is visible in caller's org scope before mutating.
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        const ticket = await assignTicket(
          String(input.ticketId),
          input.assigneeId ? String(input.assigneeId) : null,
          actor
        );
        return JSON.stringify({ ticket });
      }

      // ── update_status ─────────────────────────────────────────────────────
      if (action === 'update_status') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for update_status action' });
        if (!input.status && !input.statusName) return JSON.stringify({ error: 'status or statusName is required for update_status action' });
        // Exactly one of status / statusName must be provided.
        if (input.status && input.statusName) {
          return JSON.stringify({ error: 'Provide only one of status or statusName, not both' });
        }
        // Scoped pre-check: ensure ticket is visible in caller's org scope before mutating.
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });

        let changeTarget: { status: TicketStatus } | { statusId: string };

        if (input.statusName) {
          // Resolve custom status name to a statusId. auth.partnerId may be null for
          // org-scope callers — fall back to the ticket's partner via found.partnerId
          // (tickets row has a partnerId column set at create time).
          const partnerId = auth.partnerId ?? found.partnerId;
          if (!partnerId) {
            return JSON.stringify({ error: 'Cannot resolve statusName: partner context unavailable' });
          }
          const statusRow = await findStatusByName(partnerId, String(input.statusName));
          if (!statusRow) {
            const activeNames = await listActiveStatusNames(partnerId);
            let nameList: string;
            if (activeNames.length === 0) {
              nameList = '(none)';
            } else {
              const names = activeNames.slice(0, 20).map((n) => `"${n}"`).join(', ');
              nameList = activeNames.length > 20
                ? `${names}, …and ${activeNames.length - 20} more`
                : names;
            }
            return JSON.stringify({
              error: `Unknown status name "${input.statusName}". Active status names for this partner: ${nameList}`
            });
          }
          changeTarget = { statusId: statusRow.id };
        } else {
          changeTarget = { status: input.status as TicketStatus };
        }

        const ticket = await changeTicketStatus(
          String(input.ticketId),
          changeTarget,
          {
            resolutionNote: input.resolutionNote ? String(input.resolutionNote) : undefined,
            pendingReason: input.pendingReason ? String(input.pendingReason) : undefined
          },
          actor
        );
        return JSON.stringify({ ticket });
      }

      // ── update_fields ────────────────────────────────────────────────────
      if (action === 'update_fields') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for update_fields action' });
        const parsedFields = parseUpdateFields(input.fields);
        if ('error' in parsedFields) return JSON.stringify({ error: parsedFields.error });
        // Scoped pre-check: ensure ticket is visible before the service mutates by id.
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        if (typeof parsedFields.value.deviceId === 'string' && !(await deviceInSiteScope(auth, parsedFields.value.deviceId))) {
          return JSON.stringify({ error: 'Device not found or access denied' });
        }
        // P2-4 (#4191): an ai_agent-principal call routes through the
        // CAS-guarded applyAiFieldUpdates — never updateTicketFields, whose
        // audit-comment insert writes actor.userId into ticket_comments'
        // users-FK column (the agent's synthetic id is not a users.id row).
        // Attended-chat (a live human's user_session) is unaffected — this
        // branch is unreachable for it.
        const agentRunId = agentRunIdFrom(auth);
        if (agentRunId) {
          const updates: Parameters<typeof applyAiFieldUpdates>[2] = {};
          if (typeof parsedFields.value.categoryId === 'string') {
            updates.categoryId = { value: parsedFields.value.categoryId, expectedCurrent: found.categoryId };
          }
          if (parsedFields.value.priority !== undefined) {
            updates.priority = { value: parsedFields.value.priority, expectedCurrent: found.priority };
          }
          if (Object.keys(updates).length === 0) {
            return JSON.stringify({ error: 'An AI agent may only update categoryId and priority via update_fields' });
          }
          try {
            const result = await applyAiFieldUpdates(String(input.ticketId), found.orgId, updates, agentRunId);
            return JSON.stringify({ fields: result });
          } catch (err) {
            const json = serviceErrorToJson(err);
            if (json) return json;
            throw err;
          }
        }
        try {
          // W03: an attended chat writes as the user, but the AI chose any
          // device it sets (W00 C5).
          const ticket = await updateTicketFields(String(input.ticketId), parsedFields.value, actor, undefined, {
            deviceLinkSource: 'ai',
          });
          return JSON.stringify({ ticket });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── list_links (#8596) ────────────────────────────────────────────────
      // Read-only. Same view and the same counterpart scope as
      // GET /tickets/:id/links: a link whose other ticket the caller cannot
      // see is omitted; a soft-deleted counterpart is listed, flagged.
      if (action === 'list_links') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for list_links action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        // A trashed counterpart's subject is manager-only (#8747), as in the route.
        const links = await listTicketLinks(found.id, {
          counterpartFilter: ticketCounterpartScopeCondition(auth),
          canManage: await canManageAnyTicketComment(auth),
        });
        return JSON.stringify({ links });
      }

      // ── link_ticket / unlink_ticket (#8596) ───────────────────────────────
      // Mirror routes/tickets/links.ts: BOTH tickets resolve through the
      // caller's org + site + exact-device scope before the service runs, and
      // an out-of-scope ticket is "not found", never a distinct refusal. The
      // service re-checks org, soft delete, cycles, duplicate depth and the
      // cap under its own lock. Unlike link_alert, an ai_agent principal is
      // NOT refused: every column the link service writes takes the typed
      // actor (actorUserFk → null, actorAuthorFields / actorAuditIdentity →
      // ai_agent), so the agent is recorded as itself. Ticket-triggered runs
      // still cannot reach these: both are TIER2_ACTIONS mutations, denied for
      // a device-less run (aiGuardrails.ts, ticketShadowGuardrail contract).
      if (action === 'link_ticket') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for link_ticket action' });
        const hasId = typeof input.targetTicketId === 'string' && input.targetTicketId.length > 0;
        const hasNumber = typeof input.targetTicketNumber === 'string' && input.targetTicketNumber.trim().length > 0;
        if (hasId === hasNumber) {
          return JSON.stringify({ error: 'Provide exactly one of targetTicketId or targetTicketNumber for link_ticket action' });
        }
        const linkType = ticketLinkTypeSchema.safeParse(input.linkType);
        if (!linkType.success) {
          return JSON.stringify({ error: `linkType must be one of ${TICKET_LINK_TYPES.join(', ')}` });
        }
        const source = await findTicketWithAccess(String(input.ticketId), auth);
        if (!source) return JSON.stringify({ error: 'Ticket not found' });
        const targetId = hasId
          ? String(input.targetTicketId)
          : await findTicketIdByNumber(source.orgId, String(input.targetTicketNumber).trim());
        const target = targetId ? await findTicketWithAccess(targetId, auth) : null;
        if (!target) return JSON.stringify({ error: 'Ticket not found' });
        try {
          const link = await addTicketLink(
            { source: { id: source.id, orgId: source.orgId }, target: { id: target.id, orgId: target.orgId }, linkType: linkType.data },
            actor,
          );
          return JSON.stringify({ link });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      if (action === 'unlink_ticket') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for unlink_ticket action' });
        if (!input.linkId) return JSON.stringify({ error: 'linkId is required for unlink_ticket action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        const link = await getTicketLinkForTicket(found.id, String(input.linkId));
        // A link whose other ticket the caller cannot see is as invisible here
        // as in list_links. A soft-deleted counterpart still resolves (#8679).
        if (!link || !(await findTicketWithAccess(link.otherTicketId, auth, { includeDeleted: true }))) {
          return JSON.stringify({ error: 'Link not found' });
        }
        try {
          await removeTicketLink(found.id, String(input.linkId), actor);
          return JSON.stringify({ unlinked: true });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── link_alert ────────────────────────────────────────────────────────
      if (action === 'link_alert') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for link_alert action' });
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required for link_alert action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        const alert = await findAlertWithAccess(String(input.alertId), auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found' });
        try {
          const link = await linkAlertToTicket(String(input.ticketId), String(input.alertId), actor);
          return JSON.stringify({ link });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── unlink_alert ──────────────────────────────────────────────────────
      if (action === 'unlink_alert') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for unlink_alert action' });
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required for unlink_alert action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        try {
          const result = await unlinkAlertFromTicket(String(input.ticketId), String(input.alertId), actor);
          return JSON.stringify({ unlinked: result });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── create_from_alert ─────────────────────────────────────────────────
      if (action === 'create_from_alert') {
        if (agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required for create_from_alert action' });
        const alert = await findAlertWithAccess(String(input.alertId), auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found' });
        const parsedOverrides = parseAlertOverrides(input.overrides);
        if ('error' in parsedOverrides) return JSON.stringify({ error: parsedOverrides.error });
        try {
          const ticket = await createTicketFromAlert(String(input.alertId), actor, parsedOverrides.value);
          return JSON.stringify({ ticket });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── edit_comment ──────────────────────────────────────────────────────
      if (action === 'edit_comment') {
        if (!input.commentId) return JSON.stringify({ error: 'commentId is required for edit_comment action' });
        if (!input.expectedTicketId) return JSON.stringify({ error: 'expectedTicketId is required for edit_comment action' });
        if (!input.content) return JSON.stringify({ error: 'content is required for edit_comment action' });
        const found = await findTicketWithAccess(String(input.expectedTicketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        const canManageAny = await canManageAnyTicketComment(auth);
        try {
          const comment = await editTicketComment(
            String(input.commentId),
            { content: String(input.content) },
            actor,
            { canManageAny, expectedTicketId: String(input.expectedTicketId) }
          );
          return JSON.stringify({ comment });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── delete_comment ────────────────────────────────────────────────────
      if (action === 'delete_comment') {
        if (!input.commentId) return JSON.stringify({ error: 'commentId is required for delete_comment action' });
        if (!input.expectedTicketId) return JSON.stringify({ error: 'expectedTicketId is required for delete_comment action' });
        const found = await findTicketWithAccess(String(input.expectedTicketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        const canManageAny = await canManageAnyTicketComment(auth);
        try {
          const deleted = await deleteTicketComment(
            String(input.commentId),
            actor,
            { canManageAny, expectedTicketId: String(input.expectedTicketId) }
          );
          return JSON.stringify({ deleted });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── move_org ──────────────────────────────────────────────────────────
      if (action === 'move_org') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for move_org action' });
        if (!input.targetOrgId) return JSON.stringify({ error: 'targetOrgId is required for move_org action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });
        if (!auth.canAccessOrg(String(input.targetOrgId))) {
          return JSON.stringify({ error: 'Access to target organization denied' });
        }
        try {
          // P2-4 final review (C1, #4191): the scope_ticket_id tombstone AND
          // the ticket_drafts cleanup now live INSIDE moveTicketOrg's own
          // transaction (ticketService.ts) — the one path both this AI-tool
          // executor and the HTTP route (routes/tickets/moveOrg.ts, which
          // called moveTicketOrg directly and never ran the old tombstone
          // here) go through. The tombstone previously done here covered
          // neither ticket_drafts nor terminal-status intents; both were
          // fixed at the source instead of patched here.
          const ticket = await moveTicketOrg(String(input.ticketId), String(input.targetOrgId), actor);
          return JSON.stringify({ ticket });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── merge_preview / merge (#8972) ────────────────────────────────────
      if (action === 'merge_preview' || action === 'merge') {
        if (!input.ticketId) return JSON.stringify({ error: `ticketId is required for ${action} action` });
        if (!input.intoTicketId) return JSON.stringify({ error: `intoTicketId is required for ${action} action` });
        const sourceId = String(input.ticketId);
        const intoId = String(input.intoTicketId);
        // Both tickets must be visible to the caller (org + site/device axis);
        // otherwise the same "not found" a missing ticket gets.
        const srcVisible = await findTicketWithAccess(sourceId, auth);
        const dstVisible = srcVisible && (sourceId === intoId ? srcVisible : await findTicketWithAccess(intoId, auth));
        if (!srcVisible || !dstVisible) return JSON.stringify({ error: 'Ticket not found' });
        const mergeCtx: MergeEligibilityContext = {
          // Same site/device rule findTicketWithAccess applies, re-checked under the merge locks.
          canAccessTicket: async (t: Pick<MergeTicketRow, 'deviceId'>) =>
            t.deviceId ? deviceInSiteScope(auth, t.deviceId) : true,
        };
        try {
          if (action === 'merge_preview') {
            const rows = await loadMergeTicketRows(db, [sourceId, intoId]);
            const src = rows.get(sourceId);
            const dst = rows.get(intoId);
            if (!src || !dst) return JSON.stringify({ error: 'Ticket not found' });
            return JSON.stringify(await previewMerge(db, src, dst, mergeCtx));
          }
          const result = await mergeTickets(
            {
              sourceTicketId: sourceId,
              intoTicketId: intoId,
              notifyRequester: typeof input.notifyRequester === 'boolean' ? input.notifyRequester : undefined,
            },
            actor,
            mergeCtx,
          );
          return JSON.stringify({ survivorId: result.survivorId, counts: result.counts, droppedLinks: result.droppedLinks });
        } catch (err) {
          const json = serviceErrorToJson(err);
          if (json) return json;
          throw err;
        }
      }

      // ── link_device (P2-4, #4191) ────────────────────────────────────────
      if (action === 'link_device') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for link_device action' });
        const hostname = typeof input.hostname === 'string' ? input.hostname : undefined;
        const serial = typeof input.serial === 'string' ? input.serial : undefined;
        if (!hostname && !serial) {
          return JSON.stringify({ error: 'hostname or serial is required for link_device action' });
        }
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });

        // Resolve by exact hostname OR serial number, within the ticket's org,
        // never an ephemeral (Quick Support) device, never decommissioned
        // (devices carries no deleted_at — offboarding retires a device via
        // status='decommissioned' rather than a soft-delete column, and a
        // decommissioned device is not a sane link target). Zero or multiple
        // matches is a completed no-op, never an error — the agent's
        // proposal was ambiguous, not malformed.
        const identityConditions: SQL[] = [];
        if (hostname) identityConditions.push(eq(devices.hostname, hostname));
        if (serial) identityConditions.push(eq(deviceHardware.serialNumber, serial));
        const matches = await db
          .select({ id: devices.id })
          .from(devices)
          .leftJoin(deviceHardware, eq(deviceHardware.deviceId, devices.id))
          .where(and(
            eq(devices.orgId, found.orgId),
            eq(devices.isEphemeral, false),
            ne(devices.status, 'decommissioned'),
            or(...identityConditions)
          ))
          .limit(2);

        if (matches.length === 0) return JSON.stringify({ linked: false, reason: 'no_match' });
        if (matches.length > 1) return JSON.stringify({ linked: false, reason: 'multiple_matches' });
        if (found.deviceId !== null) return JSON.stringify({ linked: false, reason: 'already_linked' });

        const deviceId = matches[0]!.id;
        // Exact-device/site axes (#6086 finding 6): the identity match above is
        // org-only, so without this a device-bound run could link (and then
        // pivot through) a device outside its allowlist. Fails closed on an
        // unresolvable device; a no-op for unrestricted callers.
        if (await deviceIdSiteDenied(auth, deviceId)) {
          return JSON.stringify({ linked: false, reason: 'device_out_of_scope' });
        }
        // #8972: the ticket row lock first, so the tombstone guard runs under
        // it (a tombstone has device_id NULL, so the CAS below would not refuse it).
        assertTicketNotMerged(await lockTicketForWrite(db, String(input.ticketId)));
        // The `device_id IS NULL` guard in the WHERE (not just the read above)
        // is the actual CAS — closes the race between two concurrent
        // link_device calls both passing the "not yet linked" read.
        const updated = await db
          .update(tickets)
          .set({
            deviceId,
            // W03 (W00 C5): the AI chose this device; unconfirmed until a
            // technician confirms it.
            deviceLinkSource: 'ai',
            fieldProvenance: sql`${tickets.fieldProvenance} || '{"deviceId":"ai_agent"}'::jsonb`,
            updatedAt: new Date()
          })
          .where(and(eq(tickets.id, String(input.ticketId)), eq(tickets.orgId, found.orgId), isNull(tickets.deviceId)))
          .returning({ id: tickets.id });

        if (updated.length === 0) {
          return JSON.stringify({ linked: false, reason: 'already_linked' });
        }
        await revalidateTicketAssignee(String(input.ticketId), actor);
        return JSON.stringify({ linked: true, deviceId });
      }

      // ── draft (P2-4, #4191) ───────────────────────────────────────────────
      if (action === 'draft') {
        if (!input.ticketId) return JSON.stringify({ error: 'ticketId is required for draft action' });
        const kind = input.kind === 'reply' || input.kind === 'resolution_note' ? input.kind : undefined;
        if (!kind) return JSON.stringify({ error: 'kind (reply or resolution_note) is required for draft action' });
        if (!input.content) return JSON.stringify({ error: 'content is required for draft action' });
        const found = await findTicketWithAccess(String(input.ticketId), auth);
        if (!found) return JSON.stringify({ error: 'Ticket not found' });

        const ticketId = String(input.ticketId);
        const content = String(input.content);
        const runId = agentRunIdFrom(auth);
        // W01 (#4176): a reply draft always carries a class; an intent minted
        // before W01 has none and stores 'other'. Never on a resolution note.
        const replyClass = kind === 'reply'
          ? (isTicketReplyClass(input.replyClass) ? input.replyClass : 'other')
          : null;

        // One transaction: SELECT ... FOR UPDATE the current active draft of
        // this kind (serializes concurrent writers on the SAME ticket+kind —
        // ticket_drafts_active_uq is a plain, non-deferrable partial unique on
        // (ticket_id, kind) WHERE state='active'), SUPERSEDE it first, THEN
        // insert the new active row — never the reverse. Superseding first is
        // load-bearing: inserting the new active row before flipping the old
        // one off 'active' collides with ticket_drafts_active_uq on every
        // normal supersession (there would be TWO 'active' rows for an
        // instant), not just the genuine concurrent race below. The new
        // row's id is minted client-side (crypto.randomUUID(), matching the
        // house pattern — see clientAiTools.ts/streamingSessionManager.ts)
        // so the UPDATE can stamp `supersededBy` before the row exists.
        const insertDraft = async (): Promise<{ id: string }> =>
          db.transaction(async (tx) => {
            const [existingActive] = await tx
              .select({ id: ticketDrafts.id })
              .from(ticketDrafts)
              .where(and(
                eq(ticketDrafts.ticketId, ticketId),
                eq(ticketDrafts.kind, kind),
                eq(ticketDrafts.state, 'active')
              ))
              .limit(1)
              .for('update');
            // #8972 W1: the ticket row after the draft (#3778 order: drafts
            // are pre-ticket children), so no draft lands on a merged tombstone.
            assertTicketNotMerged(await lockTicketForWrite(tx, ticketId));

            const newDraftId = crypto.randomUUID();

            if (existingActive) {
              await tx.update(ticketDrafts)
                // No outcomeBy: no person decided a supersede.
                .set({ state: 'superseded', supersededBy: newDraftId, outcome: 'superseded', outcomeAt: new Date() })
                .where(eq(ticketDrafts.id, existingActive.id));
            }

            const [inserted] = await tx.insert(ticketDrafts).values({
              id: newDraftId,
              orgId: found.orgId,
              ticketId,
              runId,
              content,
              kind,
              replyClass,
            }).returning({ id: ticketDrafts.id });
            if (!inserted) throw new TicketServiceError('Failed to store draft', 500);

            return inserted;
          });

        try {
          const draft = await insertDraft();
          return JSON.stringify({ draft });
        } catch (err) {
          // Two concurrent writers both read "no active row" under FOR UPDATE
          // serialization and both tried to insert — the partial unique index
          // (ticket_drafts_active_uq) catches the loser; retry once so it
          // supersedes the winner instead of erroring out.
          if (isUniqueViolation(err)) {
            const draft = await insertDraft();
            return JSON.stringify({ draft });
          }
          throw err;
        }
      }

      if (action === 'list_work_types' ||
          ((action === 'log_time_entry' || action === 'start_timer' || action === 'update_time_entry') && input.workType !== undefined)) {
        if (auth.scope !== 'partner' || !auth.partnerId) {
          return JSON.stringify({ error: 'Work types require partner scope' });
        }
      }

      if (action === 'list_work_types') {
        const rows = await listWorkTypes(auth.partnerId!, { includeInactive: false });
        return JSON.stringify({ workTypes: rows.map(({ id, name }) => ({ id, name })) });
      }

      // ── log_time_entry ────────────────────────────────────────────────────
      if (action === 'log_time_entry') {
        // #4177 (W04): an agent may PROPOSE a time entry (an action_intents
        // row, see services/aiTimeEntryProposal.ts) but never create one
        // inline — the row needs a real `users` owner, which only the release
        // path (executing as `decided_by_user_id`) can supply. Distinct code
        // from `agent_principal_unsupported_action` because the correct route
        // EXISTS; the agent's loop should relay "propose it", not "can't".
        if (agentRunIdFrom(auth)) {
          return JSON.stringify({ error: 'agent_principal_requires_intent_release', action });
        }
        // A released proposal arrives with the APPROVER's auth and their id
        // in the context bag (intentReleaseWorker.ts). Refuse rather than
        // trust if the two ever disagree — the entry's owner is the one
        // thing this branch must never get wrong.
        if (context?.approverRelease && context.approverRelease.approverUserId !== auth.user.id) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!input.startedAt) return JSON.stringify({ error: 'startedAt is required for log_time_entry action' });
        if (!input.endedAt) return JSON.stringify({ error: 'endedAt is required for log_time_entry action' });
        // Site-scope parity: if a ticketId is given, pre-check the ticket is in scope
        // (mirrors the #1261 pattern used by comment/assign/update_status above).
        if (input.ticketId) {
          const found = await findTicketWithAccess(String(input.ticketId), auth);
          if (!found) return JSON.stringify({ error: 'Ticket not found' });
        }
        try {
          const entry = await createTimeEntry(
            {
              workTypeId: await resolveWorkTypeId(
                typeof input.workType === 'string' ? input.workType : undefined,
                auth.partnerId!,
              ),
              ticketId: input.ticketId ? String(input.ticketId) : undefined,
              startedAt: new Date(String(input.startedAt)),
              endedAt: new Date(String(input.endedAt)),
              description: input.description ? String(input.description) : undefined,
              isBillable: typeof input.isBillable === 'boolean' ? input.isBillable : undefined,
              hourlyRate: typeof input.hourlyRate === 'number' ? input.hourlyRate : undefined
            },
            await timeEntryActorFrom(auth),
            // Provenance: a released AI proposal is `ai_suggested` (#4177) so
            // invoiceAssembly / time-saved reporting can tell it apart; a
            // human's own tool call stays the column default.
            { source: context?.approverRelease ? 'ai_suggested' : 'manual' }
          );
          return timeWriteResult(entry);
        } catch (err) {
          if (err instanceof TimeEntryServiceError) {
            return timeServiceErrorResult(err);
          }
          throw err;
        }
      }

      // ── start_timer ───────────────────────────────────────────────────────
      if (action === 'start_timer') {
        // Site-scope parity: if a ticketId is given, pre-check the ticket is in scope.
        if (input.ticketId) {
          const found = await findTicketWithAccess(String(input.ticketId), auth);
          if (!found) return JSON.stringify({ error: 'Ticket not found' });
        }
        try {
          const entry = await startTimer(
            {
              workTypeId: await resolveWorkTypeId(
                typeof input.workType === 'string' ? input.workType : undefined,
                auth.partnerId!,
              ),
              ticketId: input.ticketId ? String(input.ticketId) : undefined,
              description: input.description ? String(input.description) : undefined,
              // The non-billable retry after a 409 APPROVAL_REQUIRED (#8196).
              isBillable: typeof input.isBillable === 'boolean' ? input.isBillable : undefined
            },
            await timeEntryActorFrom(auth)
          );
          return timeWriteResult(entry);
        } catch (err) {
          if (err instanceof TimeEntryServiceError) {
            return timeServiceErrorResult(err);
          }
          throw err;
        }
      }

      // ── stop_timer ────────────────────────────────────────────────────────
      if (action === 'stop_timer') {
        // Spec §3.7: work types are stamped at start; stopping does not take
        // the ticket lock needed for a work-type edit and its pricing changes.
        if (input.workType !== undefined) {
          return JSON.stringify({
            error: 'Work type is set at timer start. Stop without workType, then edit the time entry to change it.',
          });
        }
        try {
          const entry = await stopTimer(
            {
              description: input.description ? String(input.description) : undefined,
              isBillable: typeof input.isBillable === 'boolean' ? input.isBillable : undefined
            },
            await timeEntryActorFrom(auth)
          );
          return timeWriteResult(entry);
        } catch (err) {
          if (err instanceof TimeEntryServiceError) {
            return timeServiceErrorResult(err);
          }
          throw err;
        }
      }

      // ── update_time_entry ─────────────────────────────────────────────────
      if (action === 'update_time_entry') {
        // Same posture as log_time_entry: an unattended agent never rewrites a
        // human's timesheet; the correct route (intent release) is named.
        if (agentRunIdFrom(auth)) {
          return JSON.stringify({ error: 'agent_principal_requires_intent_release', action });
        }
        if (typeof input.timeEntryId !== 'string' || !input.timeEntryId) {
          return JSON.stringify({ error: 'timeEntryId is required for update_time_entry action' });
        }
        // A hallucinated non-UUID id would make Postgres raise 22P02 and abort the request transaction.
        if (!z.string().guid().safeParse(input.timeEntryId).success) {
          return JSON.stringify({ error: 'timeEntryId must be a time entry UUID' });
        }
        // Rate edits stay behind time_entries:manage_billing in REST/UI.
        if (input.hourlyRate !== undefined) {
          return JSON.stringify({ error: 'hourlyRate cannot be changed through update_time_entry; edit the rate in the Breeze UI' });
        }
        // Sparse patch: only fields the caller actually sent.
        const patch: Record<string, unknown> = {};
        if (input.description !== undefined) patch.description = input.description;
        if (input.startedAt !== undefined) patch.startedAt = input.startedAt;
        if (input.endedAt !== undefined) patch.endedAt = input.endedAt;
        if (input.isBillable !== undefined) patch.isBillable = input.isBillable;
        if (Object.keys(patch).length === 0 && input.workType === undefined) {
          return JSON.stringify({ error: 'update_time_entry needs at least one field to change (description, startedAt, endedAt, isBillable, workType)' });
        }
        // Same validator as PATCH /time-entries/:id (future-start, description length).
        const data: Record<string, unknown> = {};
        if (Object.keys(patch).length > 0) {
          const parsed = updateTimeEntrySchema.safeParse(patch);
          if (!parsed.success) {
            return JSON.stringify({ error: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') });
          }
          for (const [k, v] of Object.entries(parsed.data)) if (v !== undefined) data[k] = v;
        }
        // Scope: pre-check the entry's ticket like log_time_entry. The service
        // still enforces ownership and the billed lock.
        const existing = await readTimeEntryById(input.timeEntryId);
        if (!existing) return JSON.stringify({ error: 'Time entry not found' });
        if (existing.ticketId) {
          const found = await findTicketWithAccess(String(existing.ticketId), auth);
          if (!found) return JSON.stringify({ error: 'Ticket not found' });
        }
        try {
          const workTypeId = await resolveWorkTypeId(
            typeof input.workType === 'string' ? input.workType : undefined,
            auth.partnerId!,
          );
          if (workTypeId !== undefined) data.workTypeId = workTypeId;
          if (Object.keys(data).length === 0) {
            // e.g. a blank workType: nothing to change, and the service would still clear approval.
            return JSON.stringify({ error: 'update_time_entry needs at least one field to change (description, startedAt, endedAt, isBillable, workType)' });
          }
          const entry = await updateTimeEntry(
            input.timeEntryId,
            data as Parameters<typeof updateTimeEntry>[1],
            await timeEntryActorFrom(auth),
          );
          return timeWriteResult(entry);
        } catch (err) {
          if (err instanceof TimeEntryServiceError) {
            return timeServiceErrorResult(err);
          }
          throw err;
        }
      }

      throw new Error(`Unknown action: ${action}`);
    }
  });

  // #8972: any manage_tickets write that reaches a merged tombstone (comment,
  // assign, status, draft, time, …) answers the model with the survivor to
  // retry on, instead of failing the tool call.
  {
    const tool = aiTools.get('manage_tickets')!;
    const inner = tool.handler;
    tool.handler = async (input, auth, context) => {
      try {
        return await inner(input, auth, context);
      } catch (err) {
        if (err instanceof TicketMergedError) return serviceErrorToJson(err)!;
        throw err;
      }
    };
  }

  // #6930 — the MCP/AI surface for routes/tickets/checklist.ts and the
  // read side of routes/ticketChecklistTemplates.ts. Same services, same
  // partner/system-only posture (checklists are internal MSP procedure).
  //
  // There is deliberately NO way to tick or untick a step here (spec #5783
  // §6.5, OD-7 A): `done` is not in the schema, and editing or deleting an
  // already-ticked step is refused (refuseTickedItem). The route's
  // isInteractiveUserSession gate stays the enforcing control for `done`.
  aiTools.set('manage_ticket_checklist', {
    tier: 1 as AiToolTier,
    deviceArgs: [],
    domain: 'tickets',
    searchHint: 'ticket checklist steps and templates: list, edit, reorder, apply, save ticket steps as template, duplicate',
    definition: {
      name: 'manage_ticket_checklist',
      description:
        'Ticket checklist steps and templates. Actions: list, add_item, update_item, delete_item, reorder, apply_template, list_templates, get_template, save_as_template, duplicate_template. ' +
        'Ticking needs a signed-in user; a ticked step cannot be deleted or relabeled here.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: [...CHECKLIST_ACTIONS], description: 'The action to perform' },
          ticketId: { type: 'string', description: 'Ticket UUID (required for list/add_item/reorder/apply_template)' },
          itemId: { type: 'string', description: 'Checklist item UUID (required for update_item/delete_item)' },
          label: { type: 'string', description: 'Step text, 1-500 chars (add_item required; update_item optional)' },
          detail: { type: ['string', 'null'], description: 'Optional step note, up to 2000 chars; null clears it (add_item/update_item)' },
          itemIds: {
            type: 'array',
            items: { type: 'string' },
            description: "reorder: the ticket's COMPLETE checklist item id list in the new order, each exactly once",
          },
          templateId: { type: 'string', description: 'Checklist template UUID (apply_template/get_template/duplicate_template)' },
          name: { type: 'string', description: 'save_as_template: template name (required). duplicate_template: optional copy name' },
          description: { type: ['string', 'null'], description: 'save_as_template: optional template description' },
          ownerScope: { type: 'string', enum: ['organization', 'partner'], description: "save_as_template: 'organization' (default, ticket's org) or 'partner' (all orgs)" },
          mode: {
            type: 'string',
            enum: ['append', 'replace_unticked'],
            description: 'apply_template: append after existing steps (default) or replace only the unticked steps. Ticked steps are never removed.',
          },
          orgId: { type: 'string', description: 'list_templates: limit to templates usable for this organization' },
          includeInactive: { type: 'boolean', description: 'list_templates: include inactive templates (default false)' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },

    handler: async (input, auth) => {
      const action = input.action as (typeof CHECKLIST_ACTIONS)[number];

      // routes/tickets/checklist.ts and ticketChecklistTemplates.ts are both
      // requireScope('partner', 'system').
      if (auth.scope !== 'partner' && auth.scope !== 'system') {
        return checklistError('Ticket checklists require a partner or system token', 'PARTNER_SCOPE_REQUIRED');
      }

      const reads = new Set<string>(['list', 'list_templates', 'get_template']);
      // Writes stamp created_by / template actor ids with auth.user.id, which
      // for an ai_agent principal is an aiAgents id, not a users row (see
      // refuseAgentPrincipal). No agent attribution design exists for these.
      if (!reads.has(action) && agentRunIdFrom(auth)) return refuseAgentPrincipal(action);
      if (!reads.has(action) && isFlowPrincipal(auth)) return refuseFlowPrincipal(action);

      try {
        // ── template reads ──────────────────────────────────────────────────
        if (action === 'list_templates') {
          const templates = await listChecklistTemplates(checklistTemplateActorFrom(auth), {
            orgId: typeof input.orgId === 'string' ? input.orgId : undefined,
            includeInactive: input.includeInactive === true,
          });
          return JSON.stringify({ templates });
        }
        if (action === 'get_template') {
          if (typeof input.templateId !== 'string') return jsonError('templateId is required for get_template');
          return JSON.stringify({ template: await getChecklistTemplate(input.templateId, checklistTemplateActorFrom(auth)) });
        }

        if (action === 'duplicate_template') {
          if (typeof input.templateId !== 'string') return jsonError('templateId is required for duplicate_template');
          const template = await duplicateChecklistTemplate(
            input.templateId,
            typeof input.name === 'string' ? { name: input.name } : {},
            checklistTemplateActorFrom(auth),
          );
          return JSON.stringify({ template });
        }

        // ── by-item actions: scope through the item's OWN ticket ────────────
        if (action === 'update_item' || action === 'delete_item') {
          if (typeof input.itemId !== 'string') return jsonError(`itemId is required for ${action}`);
          // The schema is strict and has no `done`; this is the handler-level
          // backstop for a caller that skips validation.
          if (hasOwn(input, 'done')) return refuseTickedItem('ticking');
          const item = await getChecklistItemOr404(input.itemId);
          if (!(await findTicketWithAccess(item.ticketId, auth))) return jsonError('Checklist item not found');

          // Row-locked read, so a concurrent human tick cannot land between
          // this check and the write below and then be cleared by it.
          const ticked = await isChecklistItemTickedForUpdate(item.id);
          if (ticked === null) return jsonError('Checklist item not found');
          // A ticked step can still take a NOTE edit (#9180): patchChecklistItem
          // keeps the tick for a detail-only change. Delete and any label edit
          // (which would clear the attestation) stay refused.
          const labelEdit = action === 'update_item' && typeof input.label === 'string';
          if (ticked && (action === 'delete_item' || labelEdit)) return refuseTickedItem(action);

          if (action === 'delete_item') {
            await deleteChecklistItem(item.id);
            return JSON.stringify({ deleted: true, itemId: item.id });
          }

          const patch: { label?: string; detail?: string | null } = {};
          if (typeof input.label === 'string') patch.label = input.label;
          if (hasOwn(input, 'detail')) patch.detail = (input.detail as string | null);
          if (Object.keys(patch).length === 0) return jsonError('update_item needs label and/or detail');
          return JSON.stringify({ item: await patchChecklistItem(item.id, patch, { userId: auth.user.id }) });
        }

        // ── by-ticket actions ───────────────────────────────────────────────
        if (typeof input.ticketId !== 'string') return jsonError(`ticketId is required for ${action}`);
        const ticket = await findTicketWithAccess(input.ticketId, auth);
        if (!ticket) return jsonError('Ticket not found');

        if (action === 'list') {
          return JSON.stringify({ checklist: await listChecklist(ticket.id) });
        }
        if (action === 'add_item') {
          if (typeof input.label !== 'string') return jsonError('label is required for add_item');
          const item = await addChecklistItem(
            { id: ticket.id, orgId: ticket.orgId },
            { label: input.label, ...(hasOwn(input, 'detail') ? { detail: input.detail as string | null } : {}) },
            { userId: auth.user.id },
          );
          return JSON.stringify({ item });
        }
        if (action === 'reorder') {
          if (!Array.isArray(input.itemIds)) return jsonError('itemIds is required for reorder');
          return JSON.stringify({ checklist: await reorderChecklist(ticket.id, input.itemIds as string[]) });
        }
        if (action === 'save_as_template') {
          if (typeof input.name !== 'string') return jsonError('name is required for save_as_template');
          const saved = await createChecklistTemplateFromTicket(
            { id: ticket.id, orgId: ticket.orgId },
            {
              name: input.name,
              ownerScope: input.ownerScope === 'partner' ? 'partner' : 'organization',
              ...(hasOwn(input, 'description') ? { description: input.description as string | null } : {}),
            },
            checklistTemplateActorFrom(auth),
          );
          return JSON.stringify(saved);
        }
        if (action === 'apply_template') {
          if (typeof input.templateId !== 'string') return jsonError('templateId is required for apply_template');
          const checklist = await applyChecklistTemplateToTicket(
            { id: ticket.id, orgId: ticket.orgId },
            { templateId: input.templateId, mode: input.mode === 'replace_unticked' ? 'replace_unticked' : 'append' },
            checklistTemplateActorFrom(auth),
          );
          return JSON.stringify({ checklist });
        }
      } catch (err) {
        const mapped = checklistErrorToJson(err);
        if (mapped) return mapped;
        throw err;
      }

      throw new Error(`Unknown action: ${action}`);
    },
  });
}
