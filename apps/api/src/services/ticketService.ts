import { and, asc, desc, eq, getTableColumns, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { matchContactByEmail } from './contacts/crud';
import { assistRequests, auditLogs, tickets, ticketComments, ticketAlertLinks, organizations, alerts, devices, users, ticketCategories, portalUsers, contacts, ticketStatusEnum, ticketSourceEnum, ticketOutbox, ticketDrafts, actionIntents, aiAgentRuns, deviceVulnerabilities, type TicketOutboxEvent } from '../db/schema';
import { serviceDeliverableOccurrences } from '../db/schema/serviceDeliverables';
import { allocateInternalTicketNumber } from './ticketNumbers';
import { emitTicketEvent } from './ticketEvents';
import { createAuditLogAsync } from './auditService';
import { HUMAN_AUTHORITATIVE_PROVENANCE_SQL_LIST, isHumanAuthoritativeProvenance } from './ticketProvenance';
import { resolveSlaTargets, type TicketSlaPriority } from './ticketSla';
import { getOrgSlaOverride, getPartnerPrioritySla, getSystemStatusId, getTicketStatusById } from './ticketConfigService';
import { readOrgStampingDefaults, readOrgStampingDefaultsMany, OrgCurrencyServiceError } from './orgCurrencyCore';
import { emitTicketTriageFeedback } from './mlFeedbackEmitters';
import { applyIntakeForm, getTicketFormForOrg, TicketFormError } from './ticketFormService';
import { assertTicketMoveCurrencyCompatible, type MoveCurrencyGuardDetails } from './ticketMoveCurrencyGuard';
import { assertNoPendingApprovalRequest } from './ticketMoveApprovalGuard';
import { assertNoHourBlockDrawnTime } from './ticketMoveHourBlockGuard';
import { TICKET_ORG_DENORMALIZED_TABLES } from './ticketOrgMoveLockOrder';
import { removedTicketLinksFromRows, scheduleTicketLinkRemovalNotes, type RemovedTicketLink } from './ticketLinkMoveNotes';
import { lockOrgTicketLinks } from './ticketLinkLock';
import { lockTicketForWrite, type LockedTicketRow } from './ticketRowLock';
import { assertTicketNotMerged, isMergedTombstone } from './ticketMerge/errors';
import { carryMergedTombstonesInTx } from './ticketMerge/movers';
import { detachHumanWorkLinksForTicket } from './aiOperator/humanWorkService';
import { ServiceManagementOffError, assertTicketCreationAllowed } from './serviceManagement';
import { isEligibleTicketRecipient } from './ticketPush';
import type { AiDraftOutboxClaim } from './aiTimeEntryProposal';
import { noteAssistStaffActivity } from './assistRequests/activity';
import { touchTicketForPublicReply } from './ticketReplyActivity';
import type { AddinTicketSummary, AiPrivateNotePurpose, DeviceLinkSource, RequesterVerification, TicketReplyClass, TicketType } from '@breeze/shared';
import { defaultTicketTypeForSource } from './ticketType';
import { fromMinorUnits, TICKET_ATTACHMENT_LIMITS, TICKET_STATUS_TRANSITIONS, toMinorUnits } from '@breeze/shared';
import { markRequestAuditWritten } from './auditRequestTracking';
import { scrubAlertText } from '../utils/endpointDisplay';
import { LIVE_TICKET_WRITE, isImportWrite, type ImportTicketWriteMode, type TicketWriteMode } from './ticketWriteMode';
import {
  accruePauseEnd,
  computeSlaDeadlines,
  freezeResponse,
  loadTicketCalendar,
  slaClockRowOf,
} from './ticketSlaDeadlines';
import { resolveBusinessCalendar } from './businessCalendars/resolve';
import { evaluateRoutingRules, type RoutingOutcome } from './ticketRouting/evaluate';
import { calendarPatchForOrgMove } from './businessCalendars/reresolve';
import { classifyDraftSend } from './ticketDraftOutcome';
import { deviceLinkStampFor, derivedRequesterVerification } from './ticketLinkProvenance';

export type { OpenWindow, TicketWriteMode } from './ticketWriteMode';

export type TicketStatus = (typeof ticketStatusEnum.enumValues)[number];
export type TicketSource = (typeof ticketSourceEnum.enumValues)[number];

// Moved to @breeze/shared so the web status select offers the same targets; re-exported for existing importers.
export { TICKET_STATUS_TRANSITIONS };

export type TicketServiceErrorStatus = 400 | 403 | 404 | 409 | 422 | 500;

/**
 * Machine-readable error codes for callers that aggregate outcomes (e.g. the
 * bulk route's skippedReasons tally) instead of surfacing the message string.
 */
export type TicketServiceErrorCode =
  | 'ASSIGNEE_NOT_FOUND'
  | 'ASSIGNEE_WRONG_PARTNER'
  | 'ASSIGNEE_NOT_ELIGIBLE'
  | 'REQUESTER_NOT_FOUND'
  | 'REQUESTER_WRONG_ORG'
  // #3258 W03: the requester CONTACT (the canonical person), distinct from the
  // portal LOGIN codes above so a caller can tell which of the two it fumbled.
  | 'REQUESTER_CONTACT_NOT_FOUND'
  | 'REQUESTER_CONTACT_WRONG_ORG'
  // AI-run helpdesk loop W03: a device confirm whose device changed since the
  // technician saw it (confirmTicketDevice's compare-and-set).
  | 'TICKET_DEVICE_CHANGED'
  | 'CATEGORY_NOT_FOUND'
  | 'CATEGORY_WRONG_PARTNER'
  | 'TICKET_PARTNER_UNRESOLVABLE'
  | 'INVALID_TRANSITION'
  | 'CONCURRENT_MODIFICATION'
  // A portal customer's edit or delete of their own reply after support (or
  // anyone other than the customer) has answered it.
  | 'STAFF_REPLIED'
  | 'STATUS_NOT_FOUND'
  | 'STATUS_INACTIVE'
  // A status that the ticket has already, for a caller that asked to be told.
  | 'UNCHANGED'
  | 'INVALID_INPUT'
  // W08 #3902: one or more attachmentIds were not pending, not this user's,
  // or not on this ticket. The comment transaction is rolled back.
  | 'ATTACHMENT_NOT_CLAIMABLE'
  // #5075 W04 — the partner has Service Management switched off; no new
  // tickets. Lowercase to match the wire code the web/AI surfaces branch on
  // (`ServiceManagementOffError.code`), unlike the UPPER_SNAKE codes above,
  // which are internal to the ticket service.
  | 'service_management_off'
  // #5573 W02 — the ticket is a service deliverable's work item; it cannot
  // leave the deliverable's org.
  | 'DELIVERABLE_TICKET_PINNED'
  // A machine actor asked for something only a human session may do (soft
  // delete, AI drafts, attachment claims, proposal notes).
  | 'HUMAN_SESSION_REQUIRED'
  // #8313 import mode (spec §4.2, §4.4): a historic time in the future or
  // before the ticket was created, or a write outside the window's orgs.
  | 'IMPORT_TIME_INVALID'
  | 'MIGRATION_WINDOW_ORG_NOT_ALLOWED'
  // #9960: an edit/delete aimed at a system-generated or system-authored row.
  | 'SYSTEM_COMMENT_READ_ONLY'
  // #8313 W1: an imported file claimed with a stored type outside the
  // allowlist and application/octet-stream (spec 2026-10-19 §4.4).
  | 'IMPORT_ATTACHMENT_TYPE_INVALID'
  // AI-run helpdesk loop W06 (#4176): a reply intent on anything but a public
  // AI reply by its run; a public AI comment without one; an edit of a sent
  // AI reply.
  | 'REPLY_INTENT_NOT_ALLOWED'
  | 'REPLY_INTENT_REQUIRED'
  | 'AI_REPLY_IMMUTABLE'
  // Partner API alert-origin create errors, thrown inside the create transaction.
  | 'partner_alert_not_found'
  | 'partner_ticket_alert_org_mismatch';

export class TicketServiceError extends Error {
  constructor(
    message: string,
    public status: TicketServiceErrorStatus = 400,
    public code?: TicketServiceErrorCode,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'TicketServiceError';
  }
}

/** Where a `'system'` ticket write comes from — a pipeline, never a person. */
export type TicketSystemSource = 'inbound_email' | 'caller_verification' | 'planned_work' | 'ai_operator' | 'scheduler' | 'trust_center' | 'assist';

/**
 * Who is behind a ticket write — a discriminated union, so every consumer
 * says what it means through one of the accessors below and the compiler
 * finds any site that still assumes a person.
 *
 * - `'user'`: a human session. This INCLUDES a human-owned `brz_` API key and
 *   the MCP `manage_tickets` tool — those are delegation, so the write is
 *   credited to the key's owner (`userId = createdBy`) and only the internal
 *   audit row (`mcp.*`, actor_type 'api_key') tells the two apart.
 * - `'ai_agent'`: an AI agent run.
 * - `'system'`: a pipeline with no principal (inbound email, caller
 *   verification, planned-work sweeps).
 * - `'service_principal'`: a partner service principal (`brz_sp_` key) on the
 *   Partner API. It has NO human owner, so it acts as ITSELF, identified by
 *   the PRINCIPAL id (stable across key rotations); the key id is credential
 *   detail for audit rows only. `keyId` is null for the keyless principal of
 *   a migration window, which writes only through the import writer (#8313).
 *
 * No member but `'user'` carries a `userId`.
 */
export type TicketActor =
  | {
      kind: 'user';
      userId: string;
      name?: string;
      email?: string;
      triageFeedbackSource?: 'manual' | 'suggestion';
      triageFeedbackMetadata?: Record<string, unknown>;
    }
  | { kind: 'ai_agent'; agentId: string; runId?: string; name?: string }
  // A customer-portal login (`portal_users`, not `users`): today only
  // createTicket is reached with one; portal comments are written directly by
  // the portal route with `portal_user_id`.
  | { kind: 'portal_user'; portalUserId: string; name?: string; email?: string }
  | { kind: 'system'; source: TicketSystemSource; name?: string }
  | { kind: 'service_principal'; principalId: string; keyId: string | null; name: string };

export type TicketActorKind = TicketActor['kind'];

const SYSTEM_AUDIT_ACTOR_ID = '00000000-0000-0000-0000-000000000000';

/**
 * #6689: the value to write into a column FK'd to `users(id)` for this actor.
 * Only a `'user'` is a users row; every machine kind (`ticket_comments.user_id`,
 * `tickets.closed_by`, `ml_feedback_events.actor_user_id`, the event's
 * `actorUserId`, …) gets null. `audit_logs.actor_id` has no FK and takes the
 * kind-appropriate id from `actorAuditIdentity` instead.
 */
export function actorUserFk(actor: TicketActor): string | null {
  return actor.kind === 'user' ? actor.userId : null;
}

/**
 * The users(id) behind an action only a human session may perform (draft
 * consumption, attachment claims, soft delete, proposal notes): a machine
 * actor is refused with 403 HUMAN_SESSION_REQUIRED rather than written into a
 * users FK by accident.
 */
export function humanUserId(actor: TicketActor, what: string): string {
  if (actor.kind !== 'user') {
    throw new TicketServiceError(`${what} requires a human session`, 403, 'HUMAN_SESSION_REQUIRED');
  }
  return actor.userId;
}

/**
 * The `audit_logs` actor columns for this actor. A `'user'` keeps the
 * `createAuditLogAsync` defaults (actor_type 'user'); a service principal is
 * recorded as `actorType: 'api_key'` (the existing enum value for machine
 * credentials) with `actorId` = the PRINCIPAL id and `initiatedBy:
 * 'integration'` — the key id goes to `actorAuditDetails`, never into the
 * identity, so one integration stays one actor across key rotations.
 */
export function actorAuditIdentity(actor: TicketActor): {
  actorId: string;
  actorType?: 'ai_agent' | 'system' | 'api_key';
  initiatedBy?: 'ai' | 'automation' | 'integration';
} {
  switch (actor.kind) {
    case 'user': return { actorId: actor.userId };
    // Parity with the pre-union portal path: the portal login id under the
    // default 'user' actor_type (audit_logs.actor_id has no FK).
    case 'portal_user': return { actorId: actor.portalUserId };
    case 'ai_agent': return { actorId: actor.agentId, actorType: 'ai_agent', initiatedBy: 'ai' };
    case 'system': return { actorId: SYSTEM_AUDIT_ACTOR_ID, actorType: 'system', initiatedBy: 'automation' };
    case 'service_principal': return { actorId: actor.principalId, actorType: 'api_key', initiatedBy: 'integration' };
  }
}

/**
 * Audit `details` extras naming the credential/pipeline behind a machine
 * write. Spread AFTER the call site's own details so route-specific keys are
 * never shadowed. Never the key itself.
 */
export function actorAuditDetails(actor: TicketActor): Record<string, unknown> {
  switch (actor.kind) {
    case 'user': return {};
    case 'portal_user': return { portalUserId: actor.portalUserId };
    case 'ai_agent': return actor.runId ? { agentRunId: actor.runId } : {};
    case 'system': return { systemSource: actor.source };
    case 'service_principal': return {
      partnerServicePrincipalId: actor.principalId,
      partnerServicePrincipalName: actor.name,
      keyId: actor.keyId,
    };
  }
}

/** The actor columns of a ticket lifecycle event (`services/ticketEvents.ts`). */
export function actorEventIdentity(actor: TicketActor): { actorUserId: string | null; actorPrincipalId: string | null } {
  return {
    actorUserId: actorUserFk(actor),
    actorPrincipalId: actor.kind === 'service_principal' ? actor.principalId : null,
  };
}

/**
 * Author columns for a `ticket_comments` row (comment or feed entry) written
 * by this actor.
 *
 * `authorType` stays `'internal'` for a service principal — the portal and the
 * comment edit-window logic branch on `authorType !== 'portal'` — and
 * `origin_principal_kind` + `origin_principal_id` name the machine author, so
 * a mirroring integration can suppress exactly its own echo.
 *
 * A `'system'` actor keeps the `'user'` origin default on purpose: the inbound
 * reopen writes its status-change feed row in the same transaction (same
 * `created_at`) as the customer's comment, and before #13952 any non-'user'
 * row counted as agent activity in the helpdesk loop guard
 * (`humanCommentIsNewerThanAgentActivity`, strict `>`) and would have
 * suppressed the helpdesk agent's reply to that customer comment. Since
 * #13952 the guard also ignores a run-less 'system' row, so that coupling no
 * longer forces the choice; the 'user' origin is kept so this change stays
 * scoped to the guard. A service principal has no
 * such coupling and IS tagged — suppressing the helpdesk agent after an
 * external system's write is the intended fail-closed default.
 */
export function actorAuthorFields(actor: TicketActor): {
  userId: string | null;
  authorName: string | null;
  authorType: 'internal' | 'ai_agent' | 'portal';
  originPrincipalKind: 'user' | 'ai_agent' | 'service_principal';
  originPrincipalId: string | null;
} {
  switch (actor.kind) {
    case 'user':
      return { userId: actor.userId, authorName: actor.name ?? null, authorType: 'internal', originPrincipalKind: 'user', originPrincipalId: null };
    case 'ai_agent':
      return { userId: null, authorName: actor.name ?? null, authorType: 'ai_agent', originPrincipalKind: 'ai_agent', originPrincipalId: actor.agentId };
    case 'portal_user':
      // Never reached by a comment writer today (the portal route writes
      // portal_user_id itself); kept total so the switch stays exhaustive.
      return { userId: null, authorName: actor.name ?? null, authorType: 'portal', originPrincipalKind: 'user', originPrincipalId: null };
    case 'system':
      return { userId: null, authorName: actor.name ?? null, authorType: 'internal', originPrincipalKind: 'user', originPrincipalId: null };
    case 'service_principal':
      return { userId: null, authorName: actor.name, authorType: 'internal', originPrincipalKind: 'service_principal', originPrincipalId: actor.principalId };
  }
}

function actorCommentRole(actor: TicketActor) {
  switch (actor.kind) {
    case 'ai_agent': return 'ai_assistant';
    case 'system': return 'system';
    case 'portal_user': return 'participant';
    case 'user':
    case 'service_principal': return 'technician';
  }
}

/**
 * The `tickets.field_provenance` value an actor stamps on the fields it sets.
 * Provenance records whose AUTHORITY set a field (a person, an integration
 * acting as system of record, an AI agent, a pipeline), not the author's role,
 * so a portal requester stamps 'user' like staff: a person chose the value and
 * AI triage must not overwrite it (HUMAN_AUTHORITATIVE_PROVENANCE).
 */
export function actorProvenance(actor: TicketActor): NonNullable<typeof tickets.$inferSelect['fieldProvenance']>[string] {
  switch (actor.kind) {
    case 'user':
    case 'portal_user':
      return 'user';
    case 'ai_agent': return 'ai_agent';
    case 'system': return 'system';
    case 'service_principal': return 'service_principal';
  }
}

/** Comment authorship for edit/delete: exact for humans and for service principals. */
export function actorOwnsComment(
  actor: TicketActor,
  comment: { userId: string | null; originPrincipalId?: string | null },
): boolean {
  if (actor.kind === 'user') return comment.userId != null && comment.userId === actor.userId;
  if (actor.kind === 'service_principal') return comment.originPrincipalId != null && comment.originPrincipalId === actor.principalId;
  return false;
}

export { HUMAN_AUTHORITATIVE_PROVENANCE, isHumanAuthoritativeProvenance } from './ticketProvenance';

/** SQL predicate: the stamp for `field` is NOT a human-authoritative one (see ticketProvenance.ts). */
function provenanceNotHumanSql(field: string) {
  return sql`COALESCE(${tickets.fieldProvenance}->>${sql.raw(`'${field}'`)}, '') NOT IN ${sql.raw(HUMAN_AUTHORITATIVE_PROVENANCE_SQL_LIST)}`;
}

// Legacy display identifier (NOT NULL UNIQUE), retry loop dropped when creation
// moved into the service — internalNumber is canonical; a nanoid(10) collision
// surfaces as a unique-violation insert error.
function generateLegacyTicketNumber(): string {
  return nanoid(10).toUpperCase();
}

async function getTicketOrThrow(ticketId: string) {
  const rows = await db.select().from(tickets).where(eq(tickets.id, ticketId)).limit(1);
  const ticket = rows[0];
  if (!ticket) throw new TicketServiceError('Ticket not found', 404);
  return ticket;
}

/**
 * #8972 W0: take the ticket row lock (services/ticketRowLock.ts) after the
 * writer's unlocked read, answering a ticket that vanished meanwhile with
 * getTicketOrThrow's 404. Ticket-first writers call it before their first
 * child-row write; re-locking a row the transaction holds is a no-op.
 */
async function lockTicketOrThrow(ticketId: string, exec: Pick<typeof db, 'select'> = db) {
  const locked = await lockTicketForWrite(exec, ticketId);
  if (!locked) throw new TicketServiceError('Ticket not found', 404);
  // #8972 W1: a tombstone is read-only (409 TICKET_MERGED), checked under the lock.
  assertTicketNotMerged(locked);
  return locked;
}

/**
 * Transactional outbox write (#3828 wave-6-3 task 2 —
 * docs/superpowers/plans/ai-mcp/2026-08-28-ai-agents-wave6-3-ticket-shadow.md).
 * Deliberately a PLAIN `db.insert` through the ambient `db` handle — the same
 * one every other write in this file uses — so the row lands in whatever
 * transaction the caller is already inside (the request's `withDbAccessContext`
 * transaction). It must NEVER be wrapped in `runOutsideDbContext` /
 * `withSystemDbAccessContext` (that is what `createAuditLogAsync` does, and is
 * exactly why an audit row survives a request rollback while this one must
 * NOT): if the surrounding transaction later rolls back, this row must roll
 * back with it, or a published event could announce a ticket mutation that
 * never actually committed.
 *
 * `payload` is id-only by construction (never subject/description/content/
 * resolutionNote — see ticketOutbox.ts's export-policy note) — callers pass
 * only structured ids/enum labels, never ticket free-text.
 */
async function writeTicketOutbox(
  orgId: string,
  ticketId: string,
  eventType: TicketOutboxEvent,
  payload: Record<string, unknown> = {}
): Promise<void> {
  await db.insert(ticketOutbox).values({ orgId, ticketId, eventType, payload });
}

/**
 * Every side effect the five Partner API writes (createTicket,
 * updateTicketFields, changeTicketStatus, assignTicket, addTicketComment) can
 * produce, behind one mode-aware switch (#8313; spec §4.5). In import mode
 * each is a no-op: no queue event (requester email, ticket.updated), no outbox
 * row (assignee notifications, webhooks, automations, AI triage, deliverable
 * status), no per-write audit row (the window's opened/closed rows and the
 * window id on every row are the audit trail) and no ML triage feedback.
 *
 * Those five functions call these ONLY through this object;
 * ticketService.sideEffects.test.ts fails on a direct call inside them, so a
 * side effect added there later cannot fire during an import by accident.
 */
export interface TicketSideEffects {
  emitTicketEvent: typeof emitTicketEvent;
  writeTicketOutbox: typeof writeTicketOutbox;
  createAuditLogAsync: typeof createAuditLogAsync;
  emitTicketTriageFeedback: typeof emitTicketTriageFeedback;
}

const IMPORT_SIDE_EFFECTS: TicketSideEffects = Object.freeze({
  emitTicketEvent: async () => {},
  writeTicketOutbox: async () => {},
  createAuditLogAsync: async () => {},
  emitTicketTriageFeedback: async () => {},
});

export function ticketSideEffects(mode: TicketWriteMode): TicketSideEffects {
  if (isImportWrite(mode)) return IMPORT_SIDE_EFFECTS;
  return { emitTicketEvent, writeTicketOutbox, createAuditLogAsync, emitTicketTriageFeedback };
}

/**
 * Preconditions of every import write (spec §4.2, §4.4): the actor is the
 * window's principal, the ticket's org is one of the window's (RLS bounds the
 * same set: the import transaction runs with the window's orgs only), and the
 * historic time is not in the future nor before the ticket was created.
 * Also used by `addTicketLink` in import mode (ticketLinkService.ts, W2).
 */
export function assertImportWrite(
  mode: ImportTicketWriteMode,
  actor: TicketActor,
  target: { orgId: string; createdAt?: Date | null },
): void {
  if (actor.kind !== 'service_principal' || actor.principalId !== mode.window.principalId) {
    throw new Error('an import write must act as its migration window principal');
  }
  if (!mode.window.orgIds.has(target.orgId)) {
    throw new TicketServiceError('Organization is not part of the migration window', 403, 'MIGRATION_WINDOW_ORG_NOT_ALLOWED');
  }
  const at = mode.at.getTime();
  if (!Number.isFinite(at) || at > Date.now()) {
    throw new TicketServiceError('An imported time cannot be in the future', 400, 'IMPORT_TIME_INVALID');
  }
  if (target.createdAt && at < target.createdAt.getTime()) {
    throw new TicketServiceError('An imported time cannot precede the ticket creation', 400, 'IMPORT_TIME_INVALID');
  }
}

/**
 * `tickets.updated_at` for an import write: advanced to the historic time,
 * never moved backwards (spec §4.2). The column has no time zone and holds
 * UTC wall-clock time, as every Date write here does; the zone suffix of the
 * ISO literal is ignored by the cast.
 */
function importUpdatedAt(at: Date) {
  return sql`GREATEST(${tickets.updatedAt}, ${at.toISOString()}::timestamp)`;
}

/** The ticket_comments stamp of an import write (feed rows and comments): historic time and window. */
export function importRowStamp(mode: TicketWriteMode): { createdAt?: Date; migrationWindowId?: string } {
  return isImportWrite(mode) ? { createdAt: mode.at, migrationWindowId: mode.window.id } : {};
}

/**
 * The `ticket.commented` outbox row for a customer's reply inserted outside
 * this file. Assist replies write this row before scheduling their inbound
 * event. Email and portal replies use `announceCustomerComment` below. Same
 * payload as every comment writer here: ids only, with the origin read off the
 * stored row so the webhook says what the Partner API feed says. Same
 * transaction rule as `writeTicketOutbox`: call it on the ambient `db`, inside
 * the transaction that inserted the comment.
 */
export async function writeTicketCommentedOutbox(input: {
  orgId: string;
  ticketId: string;
  commentId: string;
  isPublic: boolean;
  originPrincipalKind: string;
  originPrincipalId: string | null;
}): Promise<void> {
  await writeTicketOutbox(input.orgId, input.ticketId, 'ticket.commented', {
    commentId: input.commentId,
    isPublic: input.isPublic,
    originPrincipalKind: input.originPrincipalKind,
    originPrincipalId: input.originPrincipalId,
  });
}

/** Internal reply signal. Write on the ambient transaction with the message, using only ids and the channel. */
export async function writeRequesterRepliedOutbox(input: {
  orgId: string;
  ticketId: string;
  commentId: string | null;
  previousTicketId: string | null;
  channel: 'assist' | 'email' | 'portal';
  liveUserId: string | null;
}): Promise<void> {
  const { orgId, ticketId, commentId, previousTicketId, channel, liveUserId } = input;
  await writeTicketOutbox(orgId, ticketId, 'ticket.requester_replied', {
    commentId, previousTicketId, channel, liveUserId,
  });
}

/**
 * The two signals a customer-authored public comment raises (#4176 W02): the
 * queue event marked inbound, which the notify worker never echoes back to the
 * requester, and the `ticket.commented` outbox row, which reaches AI triage,
 * webhooks, automations and flows. Used by the email-authored writer and the
 * portal comment route.
 *
 * The outbox row is written on the ambient `db`, so call this inside the
 * transaction that inserted the comment: the row commits or rolls back with it.
 * The queue event is enqueued at once, is not transactional, and swallows its
 * own errors (`emitTicketEvent`); the notify worker does nothing for an inbound
 * `ticket.commented` beyond skipping the echo. `orgId` is the ticket row's org.
 * Callers pass the origin the stored row carries (for a portal insert, the
 * column defaults).
 */
export async function announceCustomerComment(input: {
  ticketId: string;
  orgId: string;
  partnerId: string | null;
  commentId: string;
  originPrincipalKind: string;
  originPrincipalId: string | null;
}): Promise<void> {
  await emitTicketEvent({
    type: 'ticket.commented',
    ticketId: input.ticketId,
    orgId: input.orgId,
    partnerId: input.partnerId,
    actorUserId: null,
    payload: { commentId: input.commentId, isPublic: true, inbound: true },
  });
  await writeTicketCommentedOutbox({
    orgId: input.orgId,
    ticketId: input.ticketId,
    commentId: input.commentId,
    isPublic: true,
    originPrincipalKind: input.originPrincipalKind,
    originPrincipalId: input.originPrincipalId,
  });
}

/** The target moved between the unlocked read and the lock (a merge committed meanwhile). */
class CallerVerificationTargetMoved extends Error {}

/**
 * #8972 W1 (Gate B6): lock the ONE ticket a caller-verification note goes to —
 * the snapshotted ticket, or its survivor when it has been merged.
 *
 * Exactly one ticket row is ever held, so this cannot form a cycle with a
 * merge (which locks a survivor and its tombstones in one ascending batch) or
 * with a mover (which holds the survivor and then carries its tombstones).
 * The pointer is read unlocked, the target is locked inside a savepoint, and
 * the pointer is re-checked under that lock: once the survivor is locked no
 * merge of it can commit, so the tombstone's pointer is stable. If the target
 * moved meanwhile, the savepoint rolls back — releasing its lock — and the
 * read repeats. Returns `{ row: null, exhausted }` when the ticket is gone or
 * invisible, or (`exhausted`) the pointer kept moving.
 */
async function lockCallerVerificationTarget(ticketId: string): Promise<{ row: LockedTicketRow | null; exhausted: boolean }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const [peek] = await db.select({ mergedIntoTicketId: tickets.mergedIntoTicketId })
      .from(tickets).where(eq(tickets.id, ticketId)).limit(1);
    if (!peek) return { row: null, exhausted: false };
    const targetId = peek.mergedIntoTicketId ?? ticketId;
    try {
      const row = await db.transaction(async (tx) => {
        const locked = await lockTicketForWrite(tx, targetId);
        if (!locked) return null;
        if (targetId === ticketId) {
          // Merged after the read: the note belongs on the survivor instead.
          if (locked.mergedIntoTicketId) throw new CallerVerificationTargetMoved();
          return locked;
        }
        const [again] = await tx.select({ mergedIntoTicketId: tickets.mergedIntoTicketId })
          .from(tickets).where(eq(tickets.id, ticketId)).limit(1);
        if (again?.mergedIntoTicketId !== targetId) throw new CallerVerificationTargetMoved();
        return locked;
      });
      return { row, exhausted: false };
    } catch (err) {
      if (!(err instanceof CallerVerificationTargetMoved)) throw err;
    }
  }
  return { row: null, exhausted: true };
}

/**
 * Caller verification (#6354): a system comment on the ticket the
 * verification snapshotted, written in the CALLER's transaction after a
 * successful status CAS (that CAS is the idempotency boundary — a retry that
 * loses the CAS never reaches here). Returns silently when the ticket has
 * since been deleted or moved out of the org: ticket movement must never
 * block a security rejection. Reuses the private outbox writer so the
 * notify path stays the single outbound code path.
 */
export async function addCallerVerificationSystemComment(input: {
  orgId: string; ticketId: string; verificationId: string; event: string;
}): Promise<void> {
  // #8972 W0: the ticket row lock IS the read (ticket first, then the comment).
  // #8972 W1 (Gate B6): `caller_verifications.ticket_ref` stays on a merged
  // tombstone as history, but the note goes to its SURVIVOR and this never
  // throws TICKET_MERGED (a merge must never roll back a security decision).
  const target = await lockCallerVerificationTarget(input.ticketId);
  const ticket = target.row && target.row.orgId === input.orgId ? target.row : null;
  if (!ticket) {
    // Deleted, moved out of the org, or invisible in this RLS context. The
    // decision itself is never lost — audit_logs carries it
    // (services/callerVerification/effects.ts) — but a silently dropped note
    // would be invisible to anyone reading the ticket, so say so.
    console.warn(target.exhausted
      ? `[caller-verification] ticket ${input.ticketId} kept being merged while locking its survivor; skipping system note for verification ${input.verificationId}`
      : `[caller-verification] ticket ${input.ticketId} not reachable in org ${input.orgId}; skipping system note for verification ${input.verificationId}`);
    return;
  }
  const [comment] = await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId: ticket.id,
    userId: null,
    portalUserId: null,
    authorName: 'Breeze',
    authorType: 'internal',
    commentType: 'system',
    originPrincipalKind: 'system',
    content: `Caller verification ${input.event} (${input.verificationId})`,
    isPublic: false,
  }).returning({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId });
  // The row's STORED origin, so the webhook says what the feed says.
  await writeTicketOutbox(input.orgId, ticket.id, 'ticket.commented', {
    commentId: comment!.id, isPublic: false, originPrincipalKind: comment!.originPrincipalKind, originPrincipalId: comment!.originPrincipalId, verificationId: input.verificationId, partnerId: ticket.partnerId, event: input.event,
  });
}

/**
 * Resolve the partner a ticket belongs to. tickets.partner_id is stamped on
 * every create since Phase 1a but is nullable for legacy rows — fall back to
 * the org's partner for those. A null return means the ticket's partner is
 * unresolvable (broken legacy data or a missing org) — callers fail closed.
 */
async function resolveTicketPartnerId(ticket: { partnerId: string | null; orgId: string }): Promise<string | null> {
  if (ticket.partnerId) return ticket.partnerId;
  const rows = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, ticket.orgId))
    .limit(1);
  const partnerId = rows[0]?.partnerId ?? null;
  if (!partnerId) {
    console.error(`[tickets] partner unresolvable for ticket in org ${ticket.orgId} — legacy data or missing org row`);
  }
  return partnerId;
}

/**
 * Look up a prospective assignee for tenant validation. Runs in a system-scope
 * DB context: this is an existence/ownership read, not an access check — an
 * org-scoped request context has empty accessiblePartnerIds, which hides
 * partner-level staff (org_id IS NULL) under the users RLS policy and would
 * turn legitimate assignments into misleading 404s. The security decision is
 * the explicit partner comparison the caller makes against the ticket's
 * partner. (Same rationale as allocateInternalTicketNumber's system context.)
 *
 * Exported for the bulk route's request-level pre-validation.
 */
export async function getAssigneeForValidation(assigneeId: string): Promise<{ id: string; partnerId: string; orgId?: string | null; status?: string; email?: string | null } | null> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: users.id, partnerId: users.partnerId, orgId: users.orgId, status: users.status, email: users.email })
        .from(users)
        .where(eq(users.id, assigneeId))
        .limit(1)
    )
  );
  return rows[0] ?? null;
}

function throwIfPartnerUnresolvable(partnerId: string | null): asserts partnerId is string {
  if (!partnerId) {
    throw new TicketServiceError('Ticket partner could not be resolved', 500, 'TICKET_PARTNER_UNRESOLVABLE');
  }
}

/**
 * Tenant guard: an assignee must be a user of the same partner as the ticket.
 * users.partner_id is NOT NULL (every user belongs to exactly one MSP). The
 * explicit partner comparison preserves the cross-tenant boundary before the
 * active/read/org/current-site eligibility check below.
 */
export async function assertAssigneeEligible(
  assigneeId: string,
  partnerId: string | null,
  orgId: string,
  deviceId?: string | null
) {
  const assignee = await getAssigneeForValidation(assigneeId);
  if (!assignee) throw new TicketServiceError('Assignee not found', 404, 'ASSIGNEE_NOT_FOUND');
  throwIfPartnerUnresolvable(partnerId);
  if (assignee.partnerId !== partnerId) {
    throw new TicketServiceError('Assignee must belong to the same partner as the ticket', 400, 'ASSIGNEE_WRONG_PARTNER');
  }
  const eligible = await isEligibleTicketRecipient(
    {
      userId: assignee.id,
      partnerId: assignee.partnerId,
      status: assignee.status ?? '',
      email: assignee.email ?? null,
    },
    partnerId,
    orgId,
    deviceId
  );
  if (!eligible) {
    throw new TicketServiceError('Assignee is not eligible for this ticket', 400, 'ASSIGNEE_NOT_ELIGIBLE');
  }
}

/**
 * The assignee check of an import write (spec §4.2). Kept: the user exists,
 * belongs to the ticket's partner, and is partner staff or a user of the
 * ticket's org. Relaxed: their status and current-role authorisation — the
 * assignment is historic, the role is today's, so a deactivated agent can be
 * the assignee. Another partner's user, or another org's user, is still
 * ASSIGNEE_NOT_ELIGIBLE.
 */
async function assertImportAssigneeEligible(assigneeId: string, partnerId: string | null, orgId: string) {
  const assignee = await getAssigneeForValidation(assigneeId);
  if (!assignee) throw new TicketServiceError('Assignee not found', 404, 'ASSIGNEE_NOT_FOUND');
  throwIfPartnerUnresolvable(partnerId);
  if (assignee.partnerId !== partnerId || (assignee.orgId != null && assignee.orgId !== orgId)) {
    throw new TicketServiceError('Assignee is not eligible for this ticket', 400, 'ASSIGNEE_NOT_ELIGIBLE');
  }
}

/** Clear a retained assignment when a ticket's org or device scope changes. */
export async function revalidateTicketAssignee(
  ticketId: string,
  actor: TicketActor,
  connection: Pick<typeof db, 'select' | 'update' | 'insert'> = db,
  currentTicket?: typeof tickets.$inferSelect
): Promise<typeof tickets.$inferSelect> {
  const ticket = currentTicket ?? (await connection.select().from(tickets).where(eq(tickets.id, ticketId)).limit(1))[0];
  if (!ticket) throw new TicketServiceError('Ticket not found', 404);
  if (!ticket.assignedTo) return ticket;
  const assignee = await getAssigneeForValidation(ticket.assignedTo);
  const partnerId = await resolveTicketPartnerId(ticket);
  if (assignee && partnerId && await isEligibleTicketRecipient({
    userId: assignee.id,
    partnerId: assignee.partnerId,
    status: assignee.status ?? '',
    email: assignee.email ?? null,
  }, partnerId, ticket.orgId, ticket.deviceId, { bypassCache: true })) return ticket;

  // #8972 W0: ticket first. Movers already hold it (a no-op re-lock).
  const lockedRow = await lockTicketForWrite(connection, ticketId);
  if (!lockedRow) throw new TicketServiceError('Ticket not found', 404);
  // #8972 W1: a tombstone keeps its assignee as history — skip rather than
  // fail the caller (a tombstone is never worked, so its assignee grants
  // nothing). The movers' tombstone carrier clears it only when the tombstone
  // changes partner (services/ticketMerge/movers.ts).
  if (isMergedTombstone(lockedRow)) return ticket;
  const [updated] = await connection.update(tickets)
    .set({ assignedTo: null, updatedAt: new Date() })
    .where(and(
      eq(tickets.id, ticketId),
      eq(tickets.assignedTo, ticket.assignedTo),
      eq(tickets.orgId, ticket.orgId),
      ticket.deviceId ? eq(tickets.deviceId, ticket.deviceId) : isNull(tickets.deviceId),
    )).returning();
  if (!updated) throw new TicketServiceError('Ticket was modified concurrently', 409, 'CONCURRENT_MODIFICATION');
  const audit = actorAuditIdentity(actor);
  await connection.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'assignment',
    content: 'Assignee no longer eligible after ticket scope change',
    isPublic: false,
    oldValue: ticket.assignedTo,
    newValue: null,
  });
  // Same shape as assignTicket's row: the actor and partner ride it, so a
  // webhook consumer reads actorPrincipalId here too. assigneeId is null, so
  // ticketOutboxPublisher queues no notification for it.
  await connection.insert(ticketOutbox).values({
    orgId: ticket.orgId, ticketId, eventType: 'ticket.assigned',
    payload: { assigneeId: null, ...actorEventIdentity(actor), partnerId: partnerId ?? null },
  });
  // Keep the audit in the mutation transaction: org merge holds an org row
  // lock, so a separate audit connection's FK check would wait on this writer.
  await connection.insert(auditLogs).values({
    orgId: ticket.orgId,
    actorId: audit.actorId,
    actorType: audit.actorType ?? 'user',
    initiatedBy: audit.initiatedBy ?? 'manual',
    action: 'ticket.assign', resourceType: 'ticket', resourceId: ticketId,
    details: {
      from: ticket.assignedTo, to: null, reason: 'assignee_no_longer_eligible',
      ...actorAuditDetails(actor),
    },
    result: 'success',
  });
  markRequestAuditWritten();
  return updated;
}

/**
 * Look up a prospective requester (portal user) for tenant validation. Runs in
 * a system-scope DB context for the same reason as getAssigneeForValidation:
 * portal_users is org-axis RLS, and the security boundary is the explicit
 * org comparison the caller makes — not the read. Exported for the route's
 * pre-validation if ever needed.
 */
export async function getPortalUserForValidation(
  portalUserId: string
): Promise<{ id: string; orgId: string; name: string | null; email: string; contactId: string | null } | null> {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        // contactId (#3258 W03): a portal login is a login ATTACHED to a
        // contact, and the ticket's canonical requester is that contact — so
        // every path that resolves a portal user for a ticket write also
        // carries the link it should stamp.
        .select({ id: portalUsers.id, orgId: portalUsers.orgId, name: portalUsers.name, email: portalUsers.email, contactId: portalUsers.contactId })
        .from(portalUsers)
        .where(eq(portalUsers.id, portalUserId))
        .limit(1)
    )
  );
  return rows[0] ?? null;
}

/**
 * List the selectable requesters (active portal users) for an org. Runs in a
 * system-scope DB context — the security boundary is the caller's canAccessOrg
 * check plus the explicit org filter here, mirroring the validation reads above.
 * Capped at 500; the picker is a convenience, not an exhaustive directory.
 */
export async function listRequestersForOrg(
  orgId: string
): Promise<Array<{ id: string; name: string | null; email: string }>> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: portalUsers.id, name: portalUsers.name, email: portalUsers.email })
        .from(portalUsers)
        .where(and(eq(portalUsers.orgId, orgId), eq(portalUsers.status, 'active')))
        .orderBy(asc(portalUsers.name))
        .limit(500)
    )
  );
}

const ADDIN_OPEN_STATUSES: TicketStatus[] = ['new', 'open', 'pending', 'on_hold'];
const ADDIN_TICKET_LIST_LIMIT = 10;

// Wire shape shared with the Outlook add-in client (@breeze/shared
// types/officeAddin.ts) — updatedAt is serialized to an ISO string here so the
// service output IS the wire contract, not a Date-carrying near-miss of it.
export type { AddinTicketSummary } from '@breeze/shared';

export function toAddinTicketSummary(
  row: {
    id: string;
    internalNumber: string | null;
    subject: string;
    status: string;
    priority: string | null;
    ticketType?: TicketType;
    updatedAt: Date;
    submitterEmail: string | null;
  },
  submitterEmail?: string | null
): AddinTicketSummary {
  const matchesSubmitter = Boolean(
    submitterEmail && row.submitterEmail && row.submitterEmail.toLowerCase() === submitterEmail.toLowerCase()
  );
  return { ...row, updatedAt: row.updatedAt.toISOString(), matchesSubmitter };
}

/**
 * Outlook add-in ticket lookup for the current email's org: an "open" list
 * (active statuses, most-recently-updated first) and a "recent" list (any
 * status, most-recently-created first), both hard-scoped by org AND partner.
 * matchesSubmitter is computed here (not filtered) so the add-in can highlight
 * the caller's own tickets — it is a service-level annotation, not a public
 * list filter.
 */
export async function listOrgTicketsForAddin(input: {
  orgId: string;
  partnerId: string;
  submitterEmail?: string | null;
}): Promise<{ openTickets: AddinTicketSummary[]; recentTickets: AddinTicketSummary[] }> {
  const selectCols = {
    id: tickets.id,
    internalNumber: tickets.internalNumber,
    subject: tickets.subject,
    status: tickets.status,
    priority: tickets.priority,
    ticketType: tickets.ticketType,
    updatedAt: tickets.updatedAt,
    submitterEmail: tickets.submitterEmail
  };

  const [openRows, recentRows] = await Promise.all([
    db
      .select(selectCols)
      .from(tickets)
      .where(
        and(
          eq(tickets.orgId, input.orgId),
          eq(tickets.partnerId, input.partnerId),
          inArray(tickets.status, ADDIN_OPEN_STATUSES),
          isNull(tickets.deletedAt)
        )
      )
      .orderBy(desc(tickets.updatedAt))
      .limit(ADDIN_TICKET_LIST_LIMIT),
    db
      .select(selectCols)
      .from(tickets)
      .where(and(eq(tickets.orgId, input.orgId), eq(tickets.partnerId, input.partnerId), isNull(tickets.deletedAt)))
      .orderBy(desc(tickets.createdAt))
      .limit(ADDIN_TICKET_LIST_LIMIT)
  ]);

  return {
    openTickets: openRows.map((row) => toAddinTicketSummary(row, input.submitterEmail)),
    recentTickets: recentRows.map((row) => toAddinTicketSummary(row, input.submitterEmail))
  };
}

/**
 * Tenant guard: a requester (portal user) must belong to the ticket's org.
 * portal_users.org_id scopes every portal account to exactly one organization,
 * so a same-org equality check is the complete cross-tenant boundary.
 */
async function assertRequesterInOrg(portalUserId: string, orgId: string) {
  const portalUser = await getPortalUserForValidation(portalUserId);
  if (!portalUser) throw new TicketServiceError('Requester not found', 404, 'REQUESTER_NOT_FOUND');
  if (portalUser.orgId !== orgId) {
    throw new TicketServiceError('Requester must belong to the ticket organization', 400, 'REQUESTER_WRONG_ORG');
  }
  return portalUser;
}

/**
 * Tenant guard: a requester CONTACT must belong to the ticket's org (#3258 W03).
 *
 * Deliberately the same shape as assertRequesterInOrg above — a same-org
 * equality check on a system-context read, 404 for missing and 400 for the
 * wrong org. `contacts.org_id` scopes a contact to exactly one organization,
 * so the equality IS the complete cross-tenant boundary. The composite FK
 * `tickets_requester_contact_org_fk` makes a cross-org link unrepresentable at
 * the DB level too; this check exists so the caller gets a typed 400 instead
 * of a raw constraint violation.
 *
 * Deliberately reads on the CURRENT DB context, NOT through the
 * `runOutsideDbContext(withSystemDbAccessContext(...))` escape the portal-user
 * guard above uses. That escape opens a second pooled connection, which cannot
 * see rows written by the caller's still-open transaction — and the inbound
 * path creates the contact and the ticket in ONE transaction, so the escape
 * would fail every emailed ticket from a first-time sender with a spurious
 * "Requester contact not found". (It did: the integration suite caught it.)
 *
 * Reading in-context is also no weaker. `contacts` is org-axis RLS, so a
 * system context sees everything and a request context sees exactly the orgs
 * the caller can reach; an invisible row degrades to 404 rather than a wrong-org
 * 400, which is the stricter of the two. The explicit comparison below remains
 * the security boundary either way.
 */
async function assertRequesterContactInOrg(contactId: string, orgId: string) {
  const rows = await db
    .select({ id: contacts.id, orgId: contacts.orgId, name: contacts.name, email: contacts.email })
    .from(contacts)
    .where(eq(contacts.id, contactId))
    .limit(1);
  const contact = rows[0];
  if (!contact) throw new TicketServiceError('Requester contact not found', 404, 'REQUESTER_CONTACT_NOT_FOUND');
  if (contact.orgId !== orgId) {
    throw new TicketServiceError('Requester contact must belong to the ticket organization', 400, 'REQUESTER_CONTACT_WRONG_ORG');
  }
  return contact;
}

/**
 * The CONTACT behind a portal LOGIN, and the login's org (#3258 W03).
 *
 * Reads on the CURRENT DB context for exactly the reason
 * `assertRequesterContactInOrg` above spells out, and which
 * `getPortalUserForValidation` violates: that helper wraps its read in
 * `runOutsideDbContext(withSystemDbAccessContext(...))`, which opens a SECOND
 * pooled connection. A second connection cannot see rows the caller's
 * still-open transaction has written — and the create paths that reach this
 * derivation (inbound email, the portal) write inside one transaction. Using
 * the escape here would make the derivation depend on commit timing.
 *
 * Reading in-context is not weaker: `portal_users` is org-axis RLS, so a
 * system context sees everything and a request context sees exactly the orgs
 * the caller can reach — an invisible row degrades to "no link", which is the
 * stricter outcome. The explicit org comparison at the call site remains the
 * security boundary either way.
 *
 * `contactId` needs no org of its own: `portal_users_contact_org_fk`
 * (contact_id, org_id) -> contacts (id, org_id) makes the contact's org
 * IDENTICAL to the `orgId` returned here (#3258 follow-up), so comparing that
 * one value against the ticket's org settles both.
 */
async function readPortalUserContactLink(
  portalUserId: string
): Promise<{ orgId: string; contactId: string | null } | null> {
  const rows = await db
    .select({ orgId: portalUsers.orgId, contactId: portalUsers.contactId })
    .from(portalUsers)
    .where(eq(portalUsers.id, portalUserId))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Re-resolve a ticket's requester CONTACT from a free-text email address
 * (#3258 W03). Exactly one contact on that address in the ticket's org links;
 * zero, several (a shared mailbox) or an unusable address leave the ticket
 * unlinked — the same rule inbound email applies, through the same core
 * (`matchContactByEmail`).
 *
 * Deliberately takes NO advisory lock, unlike the inbound path. That lock
 * exists to stop two concurrent first-time senders from each CREATING a
 * contact for the same address; nothing is created here (a staff requester
 * edit is not an onboarding action, and silently minting a contact from a
 * typed-in address would be a surprise), so there is nothing to serialise.
 */
async function resolveRequesterContactByEmail(
  orgId: string,
  email: string | null | undefined
): Promise<string | null> {
  const match = await matchContactByEmail(db, orgId, email);
  return match.kind === 'contact' ? match.contactId : null;
}

/**
 * Tenant guard: a ticket's category must belong to the ticket's partner.
 * The read runs in a system-scope DB context for the same reason as
 * getAssigneeForValidation: ticket_categories is partner-axis RLS, invisible
 * to org-scoped request contexts — the explicit partner comparison below is
 * the security boundary, not the read.
 */
/**
 * Category row as the SLA chain and the partner guard need it. System-scope
 * read (partner-axis table) — the tenant decision is the caller's explicit
 * partner comparison, never this read. `null` when the row does not exist.
 */
async function readTicketCategory(categoryId: string) {
  const rows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({
          id: ticketCategories.id,
          partnerId: ticketCategories.partnerId,
          responseSlaMinutes: ticketCategories.responseSlaMinutes,
          resolutionSlaMinutes: ticketCategories.resolutionSlaMinutes
        })
        .from(ticketCategories)
        .where(eq(ticketCategories.id, categoryId))
        .limit(1)
    )
  );
  return rows[0] ?? null;
}

export async function assertCategoryInPartner(categoryId: string, partnerId: string | null) {
  const category = await readTicketCategory(categoryId);
  if (!category) throw new TicketServiceError('Category not found', 404, 'CATEGORY_NOT_FOUND');
  throwIfPartnerUnresolvable(partnerId);
  if (category.partnerId !== partnerId) {
    throw new TicketServiceError('Category must belong to the same partner as the ticket', 400, 'CATEGORY_WRONG_PARTNER');
  }
  return category;
}

interface BaseCreateTicketInput {
  orgId: string;
  /** Service-only. A technician starting an Assist request owes no first response. */
  responseTarget?: 'none';
  /**
   * The canonical requester PERSON (#3258 W03). Independent of `submittedBy`,
   * which names the optional portal LOGIN: an inbound email has a contact and
   * no login at all, a portal submission has both, and a manual ticket may
   * have neither. When omitted and a portal user IS named, it is DERIVED from
   * that login's `contact_id` — so a ticket never silently loses the person.
   */
  requesterContactId?: string;
  subject?: string;
  description?: string;
  deviceId?: string;
  categoryId?: string;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  dueDate?: Date;
  assigneeId?: string;
  formId?: string;
  formResponses?: Record<string, unknown>;
  /**
   * #5573 spec §4.8 (D3/D14). Planned work is typed, not tagged. Defaults to
   * 'support'; only the deliverable sweep and the key-date reminder set
   * anything else today. Non-'support' gets NO SLA — see
   * resolveSlaTargetsForWorkKind.
   */
  workKind?: TicketWorkKind;
  /**
   * #7900: the ITIL type. Omitted -> defaultTicketTypeForSource (incident;
   * service_request for planned work), with NO field provenance. An explicit
   * value is the caller's decision and is stamped with its provenance.
   */
  ticketType?: TicketType;
  /** Import mode only (#8313): the source ticket's tags. Ignored on a live create. */
  tags?: string[];
  /**
   * #8883 W5 (Gate B14): the id of the closed ticket this one continues (an
   * inbound reply to a closed thread, an Office add-in follow-up). Explicit
   * provenance — never inferred from the subject or description. A
   * continuation skips routing and copies nothing from its predecessor
   * (today's behaviour). Service-internal: not on any HTTP schema.
   */
  continuationOfTicketId?: string;
  /**
   * AI-run helpdesk loop W03 (W00 C5): how `deviceId` was chosen. Absent with a
   * deviceId stamps 'unknown' (fail closed); import mode always stamps
   * 'import'. Never derived from the actor kind: an attended Wisp chat runs as
   * a 'user' actor but passes 'ai'. Service-internal: not on any HTTP schema.
   */
  deviceLinkSource?: DeviceLinkSource;
  /**
   * W03: only the portal create route ('portal_user') and inbound email pass
   * this. Absent -> derivedRequesterVerification (staff_selected or none).
   * Service-internal: not on any HTTP schema.
   */
  requesterVerification?: RequesterVerification;
}

export type TicketWorkKind = 'support' | 'deliverable' | 'project_task';

/**
 * #5573 W02. Planned work carries no SLA. The SLA worker clocks from
 * `created_at` (jobs/ticketSlaWorker.ts), so a deliverable ticket opened
 * `lead_days` before its due date would breach before the work was due. This
 * is the SINGLE place category/org/partner defaults are dropped; the worker's
 * own `work_kind = 'support'` predicate is defence in depth.
 */
export function resolveSlaTargetsForWorkKind(
  workKind: TicketWorkKind,
  targets: { responseMinutes: number | null; resolutionMinutes: number | null },
  responseTarget?: 'none',
): { responseMinutes: number | null; resolutionMinutes: number | null } {
  if (workKind !== 'support') return { responseMinutes: null, resolutionMinutes: null };
  return responseTarget === 'none' ? { ...targets, responseMinutes: null } : targets;
}

export interface ResolveEffectiveSlaTargetsInput {
  orgId: string;
  responseTarget?: 'none';
  /** Null only for broken legacy data; the partner link of the chain is then skipped. */
  partnerId: string | null;
  priority: TicketSlaPriority;
  /** The ticket's category row (null = uncategorised). */
  category: { responseSlaMinutes: number | null; resolutionSlaMinutes: number | null } | null;
  workKind: TicketWorkKind;
}

/**
 * The ONE resolution of a ticket's stamped SLA minute targets: category → org
 * override → partner priority setting → hardcoded default (resolveSlaTargets),
 * then the work-kind drop. Shared by createTicket and the pre-first-response
 * restamp on a category/priority change (#6691) so the two cannot disagree.
 */
export async function resolveEffectiveSlaTargetsForTicket(
  input: ResolveEffectiveSlaTargetsInput
): Promise<{ responseMinutes: number | null; resolutionMinutes: number | null }> {
  const [orgSla, partnerSla] = await Promise.all([
    getOrgSlaOverride(input.orgId, input.priority),
    input.partnerId
      ? getPartnerPrioritySla(input.partnerId, input.priority)
      : Promise.resolve({ responseMinutes: null, resolutionMinutes: null }),
  ]);
  const slaTargets = resolveSlaTargets({
    categoryResponseMinutes: input.category?.responseSlaMinutes ?? null,
    categoryResolutionMinutes: input.category?.resolutionSlaMinutes ?? null,
    orgResponseMinutes: orgSla.responseMinutes,
    orgResolutionMinutes: orgSla.resolutionMinutes,
    partnerResponseMinutes: partnerSla.responseMinutes,
    partnerResolutionMinutes: partnerSla.resolutionMinutes,
    priority: input.priority
  });
  return resolveSlaTargetsForWorkKind(input.workKind, slaTargets, input.responseTarget);
}

type SlaTargetField = 'responseSlaMinutes' | 'resolutionSlaMinutes';
const SLA_TARGET_FIELDS: readonly SlaTargetField[] = ['responseSlaMinutes', 'resolutionSlaMinutes'];
const SLA_RESTAMP_CLOSED_STATUSES: readonly TicketStatus[] = ['resolved', 'closed'];

/**
 * #6691 (amends SLA-engine plan D2): a category/priority change restamps the
 * SLA targets only while the customer has not yet seen a commitment — no
 * first response, and core status not resolved/closed. After that the stamp
 * stands.
 */
function slaRestampAllowed(ticket: { firstResponseAt: Date | null; status: TicketStatus }): boolean {
  return ticket.firstResponseAt == null && !SLA_RESTAMP_CLOSED_STATUSES.includes(ticket.status);
}

/**
 * The per-target restamp for a ticket that passed `slaRestampAllowed`. A
 * target is left alone when a human set it (`field_provenance = 'user'`), when
 * the caller writes it explicitly in the same change (`explicit` — that value
 * wins and the caller stamps it 'user'), or when the value would not move.
 */
function computeSlaRestamp(
  current: {
    responseSlaMinutes: number | null;
    resolutionSlaMinutes: number | null;
    fieldProvenance: Record<string, string> | null;
  },
  targets: { responseMinutes: number | null; resolutionMinutes: number | null },
  explicit: ReadonlySet<SlaTargetField> = new Set()
): Partial<Record<SlaTargetField, number | null>> {
  const next: Record<SlaTargetField, number | null> = {
    responseSlaMinutes: targets.responseMinutes,
    resolutionSlaMinutes: targets.resolutionMinutes,
  };
  const out: Partial<Record<SlaTargetField, number | null>> = {};
  for (const field of SLA_TARGET_FIELDS) {
    if (explicit.has(field)) continue;
    if (isHumanAuthoritativeProvenance(current.fieldProvenance?.[field])) continue;
    if ((current[field] ?? null) === next[field]) continue;
    out[field] = next[field];
  }
  return out;
}

// portal source carries the requester; the worker emails submitterEmail on public replies/resolution.
// email source also carries the sender address so outbound replies/autoresponses (PR3) have a recipient.
// Other sources (manual/alert/api/ai) may OPTIONALLY name a requester: pick a
// portal user (submittedBy) and/or supply a free-text name/email. When none are
// given the requester defaults to the acting staff member's name (no email).
export type CreateTicketInput =
  | (BaseCreateTicketInput & { source: 'portal'; submittedBy: string; submitterEmail: string; submitterName?: string })
  | (BaseCreateTicketInput & { source: 'email'; submitterEmail: string; submitterName?: string; submittedBy?: string })
  | (BaseCreateTicketInput & { source: Exclude<TicketSource, 'portal' | 'email'>; submittedBy?: string; submitterEmail?: string; submitterName?: string });

/** Assist publishes this audit after the ticket, request and fold have committed together. */
export interface PendingTicketCreateAudit {
  publish?: () => Promise<void>;
}

// NOTE: createAuditLogAsync below is called while the surrounding request
// transaction is still open. If the transaction later rolls back, a phantom
// audit row survives — this is an accepted codebase pattern (see
// auditService.ts). The `ticket.created` job is NOT queued here any more: it is
// queued from the committed outbox row (see the note at writeTicketOutbox).
// A caller that passes `pendingAudit` publishes the audit itself, after commit.
//
// Import mode (#8313 §4.2): created_at = updated_at = the source's time; null
// SLA targets with both SLA fields' provenance 'service_principal', so the
// restamp never gives them a clock (§4.3); the number takes the UTC year of
// that time; the assignee check is the relaxed import one; the window id is
// stamped; no outbox or audit row.
export async function createTicket(input: CreateTicketInput, actor: TicketActor, mode: TicketWriteMode = LIVE_TICKET_WRITE,
  pendingAudit?: PendingTicketCreateAudit) {
  const fx = ticketSideEffects(mode);
  const importMode = isImportWrite(mode) ? mode : null;
  const orgRows = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, input.orgId))
    .limit(1);
  const org = orgRows[0];
  if (!org) throw new TicketServiceError('Organization not found', 404);
  if (importMode) {
    assertImportWrite(importMode, actor, { orgId: input.orgId });
    if (org.partnerId !== importMode.window.partnerId) {
      throw new TicketServiceError('Organization is not part of the migration window', 403, 'MIGRATION_WINDOW_ORG_NOT_ALLOWED');
    }
  }

  // #5075 W04 — Service Management 'off' withdraws NEW ticket creation for the
  // whole partner. This is the ONE gate: every native creation surface (the
  // alert dialog, the manage_tickets AI tool, the portal, the Office add-in,
  // email-to-ticket) routes through createTicket, so no per-route mode check is
  // needed — nor wanted, since a second check could drift from this one.
  // Placed after the org resolve (it needs org.partnerId) but before any
  // ticket-number allocation, so a refused create burns no counter value.
  try {
    await assertTicketCreationAllowed(org.partnerId);
  } catch (err) {
    if (err instanceof ServiceManagementOffError) {
      throw new TicketServiceError(err.message, 409, 'service_management_off');
    }
    throw err;
  }

  // Intake form (spec 2026-07-10): resolve + validate first so the composed
  // category feeds the existing assertCategoryInPartner guard below.
  let intake: ReturnType<typeof applyIntakeForm> | null = null;
  if (input.formId) {
    try {
      const form = await getTicketFormForOrg(
        input.formId,
        { id: org.id, partnerId: org.partnerId },
        { requirePortalVisible: input.source === 'portal' }
      );
      intake = applyIntakeForm(form, input.formResponses ?? {});
    } catch (err) {
      if (err instanceof TicketFormError) throw new TicketServiceError(err.message, err.status);
      throw err;
    }
  }

  const rawSubject = input.subject?.trim() || intake?.subjectFromForm;
  if (!rawSubject) throw new TicketServiceError('Subject is required', 400);
  // DB column is varchar(255) — a form's rendered title template can exceed it
  // (long field responses interpolated into the title); truncate before insert
  // rather than let the DB reject the create.
  const subject = rawSubject.slice(0, 255);

  // Cross-org guard: a deviceId must reference a device in the ticket's org.
  // Mirrors the same-org check in linkAlertToTicket. Validated before number
  // allocation so a rejected create doesn't burn a counter value.
  if (input.deviceId) {
    const deviceRows = await db
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.id, input.deviceId))
      .limit(1);
    const device = deviceRows[0];
    if (!device) throw new TicketServiceError('Device not found', 404);
    if (device.orgId !== input.orgId) {
      throw new TicketServiceError('Device must belong to the same organization as the ticket', 400);
    }
  }

  if (input.assigneeId) {
    if (importMode) await assertImportAssigneeEligible(input.assigneeId, org.partnerId, input.orgId);
    else await assertAssigneeEligible(input.assigneeId, org.partnerId, input.orgId, input.deviceId);
  }

  const effectiveCategoryId = input.categoryId ?? intake?.categoryId ?? undefined;
  let category: Awaited<ReturnType<typeof assertCategoryInPartner>> | null = null;
  if (effectiveCategoryId) {
    category = await assertCategoryInPartner(effectiveCategoryId, org.partnerId);
  }

  // Resolve the requester before number allocation (a rejected requester must
  // not burn a counter value). Portal/email sources carry it via their required
  // fields. Other sources may name one: a picked portal user (validated same-org,
  // backfills name/email), a named CONTACT (`namedContact` below — the #3258 W03
  // requesterContactId input, tenant-validated first and used to backfill the
  // name/email snapshot when there is no login), and/or free text; otherwise the
  // acting staff member's name is stamped with NO email (preserves "no external
  // requester" semantics — the notify worker emails submitterEmail on every
  // public comment/resolution).
  const isPortalOrEmail = input.source === 'portal' || input.source === 'email';

  // #3258 W03: an explicitly named contact is tenant-validated FIRST, before
  // number allocation and any write, so a cross-org link is rejected without
  // burning a counter value (same ordering rationale as the device guard).
  const namedContact = input.requesterContactId
    ? await assertRequesterContactInOrg(input.requesterContactId, input.orgId)
    : null;

  let resolvedSubmittedBy: string | null;
  let resolvedSubmitterName: string | null;
  let resolvedSubmitterEmail: string | null;
  // Non-null only on the branch that already loaded it, so the contact
  // derivation below never issues a second read for the same row.
  let validatedPortalUser: Awaited<ReturnType<typeof assertRequesterInOrg>> | null = null;
  // Assist carries the requester's own display copy. Its system actor identifies the pipeline.
  if (isPortalOrEmail || (input.source === 'assist' && actor.kind === 'system' && actor.source === 'assist')) {
    resolvedSubmittedBy = input.submittedBy ?? null;
    resolvedSubmitterName = input.submitterName ?? null;
    resolvedSubmitterEmail = input.submitterEmail ?? null;
  } else if (input.submittedBy) {
    const portalUser = await assertRequesterInOrg(input.submittedBy, input.orgId);
    validatedPortalUser = portalUser;
    resolvedSubmittedBy = portalUser.id;
    resolvedSubmitterName = input.submitterName ?? portalUser.name ?? null;
    resolvedSubmitterEmail = input.submitterEmail ?? portalUser.email ?? null;
  } else if (input.submitterName || input.submitterEmail || namedContact) {
    // `namedContact` joins this branch so a contact-backed ticket with no free
    // text does NOT fall through to the acting staff member's name below — it
    // has a real requester, and the snapshot is backfilled from them.
    resolvedSubmittedBy = null;
    resolvedSubmitterName = input.submitterName ?? null;
    resolvedSubmitterEmail = input.submitterEmail ?? null;
  } else {
    resolvedSubmittedBy = null;
    resolvedSubmitterName = actor.name ?? null;
    resolvedSubmitterEmail = null;
  }

  // Derive the person from the login when the caller named no contact. A
  // portal login IS a contact's login, so this is the link the ticket should
  // have carried all along — it makes `requester_contact_id` the one column
  // every person-backed ticket has, whatever the source.
  let resolvedRequesterContactId: string | null = namedContact?.id ?? null;
  if (!resolvedRequesterContactId && resolvedSubmittedBy) {
    // `validatedPortalUser` was already read (and org-checked) by
    // assertRequesterInOrg on the staff branch; the portal/email branch trusts
    // its caller's submittedBy and has not read anything yet.
    const link = validatedPortalUser ?? (await readPortalUserContactLink(resolvedSubmittedBy));
    // A login from another org carries a contact from that other org —
    // `portal_users_contact_org_fk` makes login-org and contact-org provably
    // equal (#3258 follow-up), so this ONE comparison is the complete
    // cross-tenant boundary for the derived link, not an approximation of it.
    // Kept as an explicit guard rather than left to the database: without it
    // the write reaches `tickets_requester_contact_org_fk` and comes back as a
    // raw 23503 (a 500 carrying a Postgres message) instead of the typed 400
    // every other requester tenant guard returns. A MISSING login is not an
    // error — it simply yields no link, matching the pre-existing behaviour.
    if (link && link.orgId !== input.orgId) {
      throw new TicketServiceError(
        'Requester contact must belong to the ticket organization',
        400,
        'REQUESTER_CONTACT_WRONG_ORG'
      );
    }
    resolvedRequesterContactId = link?.contactId ?? null;
  }

  // Snapshot backfill from the contact, only when there is no portal login to
  // take it from (that branch already backfilled). The snapshot is what the
  // notify worker mails and what threadMatcher binds on, so it stays a
  // point-in-time copy — never re-read from the contact later.
  if (namedContact && !resolvedSubmittedBy) {
    resolvedSubmitterName = resolvedSubmitterName ?? namedContact.name ?? null;
    resolvedSubmitterEmail = resolvedSubmitterEmail ?? namedContact.email ?? null;
  }

  // #8883 W5 (spec §5.2): routing rules, after the requester is resolved (the
  // domain condition sees the final address) and before the priority, initial
  // status, SLA targets and number. Skipped for import mode and continuations
  // (Gate B14). A rule fills only what the caller — or the intake form, a
  // configured choice — did not set; the explicit-assignee check above stays
  // the caller's, the evaluator re-checks a rule assignee itself.
  const routing: RoutingOutcome | null = importMode || input.continuationOfTicketId || !org.partnerId
    ? null
    : await evaluateRoutingRules(
      db,
      { partnerId: org.partnerId, orgId: input.orgId, deviceId: input.deviceId ?? null },
      {
        source: input.source,
        priority: input.priority ?? intake?.defaultPriority ?? null,
        categoryId: effectiveCategoryId ?? null,
        subject,
        requesterEmail: resolvedSubmitterEmail,
      },
      {
        priority: input.priority !== undefined || intake?.defaultPriority != null,
        categoryId: effectiveCategoryId !== undefined,
        assigneeId: input.assigneeId !== undefined,
        statusId: false,
      },
    );
  const routed = routing?.ruleId ? routing : null;
  const finalCategoryId = effectiveCategoryId ?? routed?.applied.categoryId;
  if (!effectiveCategoryId && routed?.applied.categoryId) {
    category = await assertCategoryInPartner(routed.applied.categoryId, org.partnerId);
  }
  const finalAssigneeId = input.assigneeId ?? routed?.applied.assigneeId;

  const priority = input.priority ?? intake?.defaultPriority ?? routed?.applied.priority ?? 'normal';
  // A rule's status overrides the assignee derivation (spec §5.2).
  const initialCoreStatus: TicketStatus = routed?.appliedStatusCore ?? (finalAssigneeId ? 'open' : 'new');

  const workKind: TicketWorkKind = input.workKind ?? 'support';
  const ticketType: TicketType =
    input.ticketType ?? defaultTicketTypeForSource(input.source, { plannedWork: workKind !== 'support' });
  const [effectiveSla, statusId] = await Promise.all([
    // §4.3: an imported ticket carries null targets, open or closed — the
    // existing "no SLA" representation, which the breach sweep skips and the
    // SLA report counts as no_target.
    importMode
      ? Promise.resolve({ responseMinutes: null, resolutionMinutes: null })
      : resolveEffectiveSlaTargetsForTicket({
          orgId: input.orgId, partnerId: org.partnerId, priority, category, workKind, responseTarget: input.responseTarget,
        }),
    routed?.applied.statusId ? Promise.resolve(routed.applied.statusId) : getSystemStatusId(org.partnerId, initialCoreStatus),
  ]);

  // An imported 2021 ticket is T-2021-NNNN: the UTC year of its source time.
  const internalNumber = importMode
    ? await allocateInternalTicketNumber(org.partnerId, importMode.at, { utcYear: true })
    : await allocateInternalTicketNumber(org.partnerId);

  // #8973 W3 (spec §4.3): the deadlines are anchored on created_at, so the
  // insert carries an explicit created_at (= updated_at, as before) instead of
  // the column default, and the stored due/warn are computed from it.
  // W4 (spec §4.2): the org's business calendar is resolved on the caller's
  // connection (org override → partner default → none, Gate B1) and its
  // current revision is snapshotted on the ticket; later hours edits apply to
  // new tickets only. An imported ticket carries null targets (§4.3 of the
  // import spec) and keeps the 24×7 snapshot.
  const createdAt = importMode ? importMode.at : new Date();
  // A routed pending / on_hold status starts the SLA clock paused (spec §5.2).
  const slaPausedAt = initialCoreStatus === 'pending' || initialCoreStatus === 'on_hold' ? createdAt : null;
  const slaCalendarRevisionId = importMode
    ? null
    : (await resolveBusinessCalendar(db, { partnerId: org.partnerId, orgId: input.orgId })).revisionId;
  const slaDeadlines = computeSlaDeadlines(
    slaClockRowOf({
      createdAt,
      responseSlaMinutes: effectiveSla.responseMinutes,
      resolutionSlaMinutes: effectiveSla.resolutionMinutes,
      slaPausedAt,
      slaPausedBusinessMinutes: 0,
      firstResponseAt: null,
      resolvedAt: null,
      slaBreachReason: null,
    }),
    await loadTicketCalendar(db, slaCalendarRevisionId),
  );

  // Provenance keys follow the update path's field names (camelCase).
  const fieldProvenance: NonNullable<typeof tickets.$inferSelect['fieldProvenance']> = {};
  if (input.ticketType !== undefined) fieldProvenance.ticketType = actorProvenance(actor);
  if (importMode) {
    // Import: both SLA fields are stamped human-authoritative so the
    // pre-first-response restamp skips them (§4.3).
    fieldProvenance.responseSlaMinutes = 'service_principal';
    fieldProvenance.resolutionSlaMinutes = 'service_principal';
  } else if (input.responseTarget === 'none') {
    // Keep the response target off through later category and priority changes.
    fieldProvenance.responseSlaMinutes = 'user';
  }

  const insertValues = {
    orgId: input.orgId,
    partnerId: org.partnerId,
    ticketNumber: generateLegacyTicketNumber(),
    internalNumber,
    subject,
    description: [input.description?.trim(), intake?.descriptionBlock].filter(Boolean).join('\n\n') || null,
    deviceId: input.deviceId ?? null,
    categoryId: finalCategoryId ?? null,
    priority,
    dueDate: input.dueDate ?? null,
    assignedTo: finalAssigneeId ?? null,
    status: initialCoreStatus,
    statusId: statusId ?? null,
    slaPausedAt,
    routingRuleId: routed?.ruleId ?? null,
    source: input.source,
    submittedBy: resolvedSubmittedBy,
    requesterContactId: resolvedRequesterContactId,
    submitterEmail: resolvedSubmitterEmail,
    submitterName: resolvedSubmitterName,
    category: null,
    responseSlaMinutes: effectiveSla.responseMinutes,
    resolutionSlaMinutes: effectiveSla.resolutionMinutes,
    slaCalendarRevisionId,
    workKind,
    ticketType,
    // W03: how the device and the requester were chosen. Separate from
    // fieldProvenance, which records who has authority over a value.
    ...(input.deviceId
      ? deviceLinkStampFor(importMode ? 'import' : input.deviceLinkSource ?? 'unknown', actorUserFk(actor), createdAt)
      : {}),
    // An imported ticket is never a verified requester (its person was not
    // authenticated by Breeze).
    requesterVerification: importMode ? 'none' : input.requesterVerification
      ?? derivedRequesterVerification(actor.kind, { submittedBy: resolvedSubmittedBy, requesterContactId: resolvedRequesterContactId }),
    fieldProvenance: Object.keys(fieldProvenance).length ? fieldProvenance : undefined,
    tags: importMode && input.tags?.length
      ? input.tags
      : mergeRoutedTags(intake?.defaultTags ?? [], routed?.applied.tags ?? []),
    customFields: intake ? intake.intakeSnapshot : undefined,
    ...slaDeadlines,
    createdAt,
    updatedAt: createdAt,
    ...(importMode ? { migrationWindowId: importMode.window.id } : {}),
  } satisfies typeof tickets.$inferInsert;

  const inserted = await db
    .insert(tickets)
    .values(insertValues)
    .returning();
  const ticket = inserted[0];
  if (!ticket) throw new TicketServiceError('Failed to create ticket', 500);

  // No emitTicketEvent here (#7963's rule, applied to creates). A job queued
  // now survives a rollback of this transaction — a Partner API create that
  // answers 409 EXTERNAL_ID_CONFLICT, or any later failure in the request —
  // and would notify the assignee of a ticket that never existed. The outbox
  // row commits (or rolls back) with the ticket, and ticketOutboxPublisher
  // queues the `ticket.created` job from it; the actor and partner ride the
  // row so the worker can still skip a self-assign.
  //
  // Ids and enum labels only (never subject/description). No external id:
  // that key is namespaced per Partner API principal (ticket_external_refs)
  // and an org webhook has no single principal to answer for.
  // #8883 W5 (spec §5.4): the routing explanation is a snapshot on the
  // ticket, written in this transaction, so renaming or deleting the rule
  // never erases it.
  if (routed) await writeRoutingNote(ticket.id, routed);

  await fx.writeTicketOutbox(input.orgId, ticket.id, 'ticket.created', {
    internalNumber,
    source: input.source,
    // The FINAL assignee: a rule's assignment is part of the insert, so no
    // separate ticket.assigned row (spec §5.2).
    assigneeId: finalAssigneeId ?? null,
    ...actorEventIdentity(actor),
    partnerId: org.partnerId ?? null,
  });
  const publishAudit = () => fx.createAuditLogAsync({
    orgId: input.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.create',
    resourceType: 'ticket',
    resourceId: ticket.id,
    resourceName: internalNumber,
    details: {
      source: input.source,
      ...(routed ? { routingRuleId: routed.ruleId, routingActions: { applied: routed.applied, skipped: routed.skipped } } : {}),
      ...actorAuditDetails(actor),
    },
    result: 'success'
  });
  if (pendingAudit) pendingAudit.publish = publishAudit;
  else await publishAudit();
  return ticket;
}

/** Intake-form default tags, then a rule's tags not already present. Undefined when empty (column default). */
function mergeRoutedTags(base: readonly string[], routed: readonly string[]): string[] | undefined {
  const merged = [...base, ...routed.filter((t) => !base.includes(t))];
  return merged.length > 0 ? merged : undefined;
}

const ROUTING_ACTION_LABELS: Record<RoutingOutcome['skipped'][number]['action'], string> = {
  set_assignee: 'assignee',
  set_category: 'category',
  set_status: 'status',
};
const ROUTING_SKIP_LABELS: Record<RoutingOutcome['skipped'][number]['reason'], string> = {
  assignee_ineligible: 'not eligible for this ticket',
  assignee_deleted: 'user no longer exists',
  category_foreign: 'category is not available to this organization',
  status_foreign: 'status is not available to this organization',
  status_inactive: 'status is inactive',
  status_core_not_allowed: 'a new ticket cannot start in that status',
};

/** Plain-text routing explanation: rule name snapshot, applied and skipped actions. */
export function routingNoteContent(outcome: Pick<RoutingOutcome, 'ruleName' | 'applied' | 'skipped'>): string {
  const applied: string[] = [];
  if (outcome.applied.assigneeId) applied.push('assignee');
  if (outcome.applied.priority) applied.push(`priority (${outcome.applied.priority})`);
  if (outcome.applied.categoryId) applied.push('category');
  if (outcome.applied.statusId) applied.push('status');
  if (outcome.applied.tags?.length) applied.push(`tags (${outcome.applied.tags.join(', ')})`);
  const lines = [
    `Routing rule "${outcome.ruleName ?? ''}" matched${applied.length ? ` and set: ${applied.join(', ')}` : ' (no action applied)'}.`,
  ];
  if (outcome.skipped.length) {
    lines.push(`Skipped: ${outcome.skipped.map((s) => `${ROUTING_ACTION_LABELS[s.action]} — ${ROUTING_SKIP_LABELS[s.reason]}`).join('; ')}.`);
  }
  return lines.join('\n');
}

/**
 * The routing system note of a just-created ticket. Registered in
 * ticketChildWriters.ts as `maintenance`: the ticket row was inserted by this
 * same transaction moments earlier and no other transaction can see it, so no
 * ticket lock is needed to order this write and none can form a cycle; and a
 * brand-new ticket cannot be a merge tombstone.
 */
async function writeRoutingNote(ticketId: string, outcome: RoutingOutcome): Promise<void> {
  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    userId: null,
    portalUserId: null,
    authorName: 'Breeze',
    authorType: 'internal',
    commentType: 'system',
    originPrincipalKind: 'system',
    content: routingNoteContent(outcome),
    isPublic: false,
  });
}

export interface ChangeStatusOptions {
  resolutionNote?: string;
  /**
   * Keeps the stored note out of the customer portal. For a caller whose
   * author was not told that the requester sees the note, and whose note does
   * not reach the requester by e-mail either.
   */
  resolutionNoteStaffOnly?: boolean;
  pendingReason?: string;
  /**
   * Refuse with `UNCHANGED` when the ticket has this status already and nothing
   * would be written, for a caller that counts what was changed. Without it
   * the ticket comes back as it is.
   */
  refuseUnchanged?: boolean;
  /**
   * P2-4 (#4191), Task A10 — an active `resolution_note`-kind `ticket_drafts`
   * row to apply as the resolution note (the web resolve modal's "use the AI
   * draft" prefill, PR B). Only valid alongside a resolve (`status:
   * 'resolved'`/a statusId resolving to `resolved`) — the schema-level
   * refinement in `changeTicketStatusSchema` also relaxes `resolutionNote`'s
   * required-ness whenever this is present, since the draft supplies the
   * text. Locked and consumed (`state: 'consumed'`) in the SAME per-request
   * transaction as the ticket's status CAS update below, via `SELECT ... FOR
   * UPDATE` (mirrors `sendTicketDraft`'s locking contract) — a draft that is
   * missing, the wrong kind, or no longer `active` fails the whole resolve
   * with a 404/409 rather than silently resolving without it.
   *
   * Review fix (#4191 final review, C1) — this draft is ALWAYS consumed when
   * supplied, but it does not always win: a non-empty `resolutionNote` on the
   * same call is the technician's (possibly edited) text and takes priority
   * over the draft's content. The draft is treated as a fallback/default,
   * never a silent override of caller-supplied text.
   */
  aiDraftId?: string;
}

export interface ChangeStatusTarget {
  status?: TicketStatus;
  statusId?: string;
}

/**
 * P2-4 (#4191) — shared by every `changeTicketStatus` branch that can apply
 * an `aiDraftId` (the full FSM transition AND the same-core-status paths
 * that skip FSM validation — a review fix: those used to return before ever
 * looking at `aiDraftId`, silently dropping it). Locks the draft row for
 * the rest of this transaction (`for('update')`) so a concurrent
 * send/discard/resolve racing the SAME draft blocks here until this
 * transaction commits or rolls back, then observes the now-committed state.
 */
async function lockAndValidateResolutionDraft(
  ticketId: string,
  draftId: string
): Promise<{ id: string; content: string; runId: string | null }> {
  const [draft] = await db
    .select()
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.ticketId, ticketId)))
    .limit(1)
    .for('update');
  if (!draft) throw new TicketServiceError('Draft not found', 404);
  if (draft.kind !== 'resolution_note') {
    throw new TicketServiceError('Only resolution-note drafts can be applied when resolving', 409);
  }
  if (draft.state !== 'active') {
    throw new TicketServiceError('Draft is no longer active', 409);
  }
  return { id: draft.id, content: draft.content, runId: draft.runId ?? null };
}

/** Companion to `lockAndValidateResolutionDraft` — CAS `active -> consumed` in the
 *  SAME transaction as the caller's ticket update, so a failure here rolls back
 *  that update too (defense-in-depth: unreachable while the lock above holds). */
async function consumeResolutionDraft(
  draftId: string,
  consumedBy: string,
  draftContent: string,
  appliedNote: string,
): Promise<void> {
  // W01 (#4176): the outcome is stamped in the same statement as the state
  // change, measured against the note this resolve actually writes.
  // reply_class stays NULL on a resolution note, so it never enters rates.
  const now = new Date();
  const { outcome, editSimilarity } = classifyDraftSend(draftContent, appliedNote);
  const consumed = await db
    .update(ticketDrafts)
    .set({
      state: 'consumed', consumedBy, consumedAt: now,
      outcome, outcomeBy: consumedBy, outcomeAt: now, editSimilarity,
    })
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.state, 'active')))
    .returning({ id: ticketDrafts.id });
  if (consumed.length === 0) {
    throw new TicketServiceError('Draft was already consumed', 409);
  }
}

/**
 * #4177 (W04): an AI-drafted reply sent / an AI resolution note applied is
 * billable work the technician just did. The time-entry PROPOSAL (a Tier-2,
 * human-reviewed action intent — never a write) is minted by
 * `services/aiAgents/ticketHelpdeskSubscriber.ts` from the `ticket_outbox`
 * event this service already writes, so the claim rides in the outbox
 * payload:
 *
 *  - it commits atomically with the send/resolve and is published only
 *    AFTER that transaction commits (jobs/ticketOutboxPublisher.ts) — a
 *    failed proposal can never roll back or fail the technician's action;
 *  - this service stays clear of the action-intent import graph
 *    (intentService → aiTools → … → routes/agentWs.ts), which
 *    the `global`-placement workers that import ticketService must never
 *    reach (workerEntrypointClosure.contract.test.ts);
 *  - the subscriber re-verifies every claim against the draft row before
 *    minting — the payload is a pointer, not a fact.
 *
 * A draft with no run (hand-written, or predating the run pointer) carries
 * no claim: there is no AI-assisted work to bill.
 */
function aiDraftOutboxClaim(
  draft: { id: string; runId: string | null },
  trigger: AiDraftOutboxClaim['trigger'],
): { aiDraft: AiDraftOutboxClaim } | Record<string, never> {
  if (!draft.runId) return {};
  return { aiDraft: { draftId: draft.id, runId: draft.runId, trigger } };
}

/**
 * tickets.resolution_note_portal_visible for a write that stores `note`: the
 * portal shows the requester a non-empty note only. An imported note was
 * written in another desk, not for this portal's requester.
 */
function resolutionNoteVisibleInPortal(
  note: string | undefined,
  opts: ChangeStatusOptions,
  importing: boolean,
): boolean {
  return !importing && !opts.resolutionNoteStaffOnly && (note?.trim().length ?? 0) > 0;
}

/**
 * Import mode (#8313 §4.2): the same transition table, but `resolved` may
 * omit the note; resolved/closed times come from the source; no SLA pause
 * bookkeeping (an imported ticket has no targets); the feed row is stamped at
 * the source time with the window id; nothing is emitted, queued or audited.
 */
export async function changeTicketStatus(
  ticketId: string,
  target: ChangeStatusTarget,
  opts: ChangeStatusOptions,
  actor: TicketActor,
  mode: TicketWriteMode = LIVE_TICKET_WRITE
) {
  const fx = ticketSideEffects(mode);
  const importMode = isImportWrite(mode) ? mode : null;
  const ticket = await getTicketOrThrow(ticketId);
  if (importMode) assertImportWrite(importMode, actor, ticket);
  const fromStatus = ticket.status as TicketStatus;

  // Validate target: exactly one of status/statusId must be set
  const hasStatus = target.status !== undefined;
  const hasStatusId = target.statusId !== undefined;
  if ((hasStatus && hasStatusId) || (!hasStatus && !hasStatusId)) {
    throw new TicketServiceError('Provide exactly one of status or statusId', 400, 'INVALID_INPUT');
  }

  let toStatus: TicketStatus;
  let resolvedStatusId: string | null | undefined;
  let customStatusName: string | undefined;

  const partnerId = await resolveTicketPartnerId(ticket);

  if (hasStatusId) {
    const row = await getTicketStatusById(target.statusId!);
    if (!row) throw new TicketServiceError('Status not found', 404, 'STATUS_NOT_FOUND');
    if (row.partnerId !== partnerId) throw new TicketServiceError('Status not found', 404, 'STATUS_NOT_FOUND');
    if (!row.isActive) throw new TicketServiceError('Status is inactive', 400, 'STATUS_INACTIVE');
    toStatus = row.coreStatus;
    resolvedStatusId = target.statusId;
    customStatusName = row.name;
  } else {
    toStatus = target.status!;
    resolvedStatusId = partnerId ? await getSystemStatusId(partnerId, toStatus) : null;
    customStatusName = undefined;
  }

  // Review fix (#4191): this must run BEFORE every early-return branch below
  // (no-op, same-status statusId relabel, AND the full FSM transition) — an
  // aiDraftId on a non-resolve target must always 400, never be silently
  // swallowed by a branch that returns before reaching a later check.
  if (opts.aiDraftId && toStatus !== 'resolved') {
    throw new TicketServiceError('aiDraftId is only accepted when resolving a ticket', 400, 'INVALID_INPUT');
  }
  // A draft is a technician's artifact (consumed_by is a users FK); a machine
  // principal supplies its own resolution text instead.
  if (opts.aiDraftId) humanUserId(actor, 'Applying an AI draft');

  // Review fix (#4191): the same-core-status branches below (no-op and the
  // statusId-only relabel) skip FSM validation entirely and used to return
  // BEFORE the full-transition path's aiDraftId handling ever ran — an
  // aiDraftId supplied while relabeling an ALREADY-resolved ticket (or
  // no-op-resolving it) was silently dropped: no error, no consumption, no
  // resolutionNote write. Lock + validate it HERE, unconditionally, whenever
  // the target core status is 'resolved' and the core status isn't changing.
  let sameStatusDraft: { id: string; content: string; runId: string | null } | null = null;
  if (toStatus === fromStatus && toStatus === 'resolved' && opts.aiDraftId) {
    sameStatusDraft = await lockAndValidateResolutionDraft(ticketId, opts.aiDraftId);
  }

  // No-op: same core status AND same statusId AND nothing else to apply —
  // a draft still needing to be applied/consumed is real, explicit intent,
  // never a silent no-op.
  if (toStatus === fromStatus && resolvedStatusId === ticket.statusId && !sameStatusDraft) {
    if (opts.refuseUnchanged) throw new TicketServiceError('The ticket has this status already', 409, 'UNCHANGED');
    return ticket;
  }

  // Same core status but a statusId change and/or a draft to apply — update
  // statusId/resolutionNote only (skip FSM validation; core status is
  // unchanged either way).
  if (toStatus === fromStatus) {
    const now = importMode ? importMode.at : new Date();
    const patch: Partial<typeof tickets.$inferInsert> = { statusId: resolvedStatusId ?? null, updatedAt: now };
    if (importMode) (patch as Record<string, unknown>).updatedAt = importUpdatedAt(importMode.at);
    // C1 (#4191 final review): a non-empty caller-supplied resolutionNote
    // (e.g. the technician edited the prefilled AI draft before submitting)
    // wins over the draft's content — the draft is still consumed below.
    const appliedResolutionNote = sameStatusDraft
      ? (opts.resolutionNote?.trim() ? opts.resolutionNote : sameStatusDraft.content)
      : undefined;
    if (sameStatusDraft) {
      patch.resolutionNote = appliedResolutionNote;
      patch.resolutionNotePortalVisible = resolutionNoteVisibleInPortal(appliedResolutionNote, opts, importMode !== null);
    }
    // #8972 W0: after the draft (a pre-ticket child), before the ticket write.
    await lockTicketOrThrow(ticketId);
    const updated = await db
      .update(tickets)
      .set(patch)
      .where(and(
        eq(tickets.id, ticketId),
        eq(tickets.status, fromStatus),
        ticket.statusId ? eq(tickets.statusId, ticket.statusId) : isNull(tickets.statusId)
      ))
      .returning();
    if (updated.length === 0) {
      throw new TicketServiceError('Ticket was modified concurrently', 409, 'CONCURRENT_MODIFICATION');
    }

    // Consume in the SAME transaction as the ticket update above — a failure
    // here rolls the whole thing back (mirrors the full-transition path).
    if (sameStatusDraft) {
      await consumeResolutionDraft(
        sameStatusDraft.id,
        humanUserId(actor, 'Applying an AI draft'),
        sameStatusDraft.content,
        appliedResolutionNote ?? sameStatusDraft.content,
      );
    }

    // Only write a feed entry when there is meaningful content — i.e. the
    // caller supplied a custom status name (statusId path) or an aiDraftId
    // was applied. A legacy {status} call that happens to resolve to the
    // same core value but swaps the statusId back to the system row (and
    // carries no draft) produces an empty content and identical
    // oldValue/newValue, which would be a no-op noise row in the feed.
    const feedContent = sameStatusDraft ? appliedResolutionNote : customStatusName;
    if (feedContent) {
      await db.insert(ticketComments).values({
        channel: 'console', authorRole: 'system',
        ticketId,
        ...actorAuthorFields(actor),
        commentType: 'status_change',
        content: feedContent,
        isPublic: false,
        oldValue: fromStatus,
        newValue: toStatus,
        ...importRowStamp(mode)
      });
    }
    // Do NOT emit ticket.status_changed — core status is unchanged; only the
    // custom-status label (statusId) and/or resolutionNote differ.  Emitting
    // with identical from/to would produce noise and confuse downstream
    // consumers.
    await fx.createAuditLogAsync({
      orgId: ticket.orgId,
      ...actorAuditIdentity(actor),
      action: 'ticket.status_change',
      resourceType: 'ticket',
      resourceId: ticketId,
      details: { from: fromStatus, to: toStatus, ...actorAuditDetails(actor) },
      result: 'success'
    });
    // #4177: no time-entry proposal on this path — it deliberately emits no
    // `ticket.status_changed` outbox event (core status is unchanged), and
    // the proposal rides on that event. Relabeling an already-resolved
    // ticket with a resolution draft is the documented residue; see the
    // W04 PR's follow-ups.
    return updated[0];
  }

  if (!TICKET_STATUS_TRANSITIONS[fromStatus]?.includes(toStatus)) {
    throw new TicketServiceError(`Cannot transition ticket from ${fromStatus} to ${toStatus}`, 409, 'INVALID_TRANSITION');
  }
  // An imported ticket may have been resolved without a note in its source.
  if (toStatus === 'resolved' && !opts.resolutionNote && !opts.aiDraftId && !importMode) {
    throw new TicketServiceError('A resolution note is required to resolve a ticket', 400);
  }

  // Lock + validate the `resolution_note` draft BEFORE the ticket's own CAS
  // update below: a missing/wrong-kind/inactive draft must fail the whole
  // resolve, not silently resolve without it.
  let resolutionNote = opts.resolutionNote;
  let draftToConsume: { id: string; runId: string | null; content: string } | null = null;
  if (toStatus === 'resolved' && opts.aiDraftId) {
    const draft = await lockAndValidateResolutionDraft(ticketId, opts.aiDraftId);
    // C1 (#4191 final review): a non-empty caller-supplied resolutionNote
    // (e.g. the technician edited the prefilled AI draft before submitting)
    // wins over the draft's content — the draft is still consumed below.
    resolutionNote = opts.resolutionNote?.trim() ? opts.resolutionNote : draft.content;
    draftToConsume = { id: draft.id, runId: draft.runId, content: draft.content };
  }

  // #8972 W0: ticket row lock first (after any draft lock), then the CAS.
  // Everything the patch below derives from the row (stamps, the pause fold,
  // the #8973 SLA recompute) is read UNDER that lock: a first response or a
  // breach stamped while this waited freezes an arm, and the recompute must
  // see it rather than overwrite the frozen deadline from the unlocked
  // pre-read. A status change meanwhile still fails the CAS below (409).
  await lockTicketOrThrow(ticketId);
  const current = await getTicketOrThrow(ticketId);

  const now = importMode ? importMode.at : new Date();
  const patch: Partial<typeof tickets.$inferInsert> = { status: toStatus, statusId: resolvedStatusId ?? null, updatedAt: now };
  if (importMode) (patch as Record<string, unknown>).updatedAt = importUpdatedAt(importMode.at);

  if (toStatus === 'resolved') {
    patch.resolvedAt = current.resolvedAt ?? now;
    patch.resolutionNote = resolutionNote;
    patch.resolutionNotePortalVisible = resolutionNoteVisibleInPortal(resolutionNote, opts, importMode !== null);
    patch.pendingReason = null;
  } else if (toStatus === 'closed') {
    patch.closedAt = now;
    patch.closedBy = actorUserFk(actor);
    patch.resolvedAt = current.resolvedAt ?? now;
    patch.pendingReason = null;
  } else if (toStatus === 'open' && (fromStatus === 'resolved' || fromStatus === 'closed')) {
    // Reopen: clear resolution/close stamps (and recompute the resolution
    // deadline below, #8973). The note itself stays for staff, but it describes
    // a resolution that no longer holds: only the next resolve may show one,
    // so a direct close after this does not bring the old note back.
    patch.resolvedAt = null;
    patch.resolutionNotePortalVisible = false;
    patch.closedAt = null;
    patch.closedBy = null;
    patch.pendingReason = null;
  } else if (toStatus === 'pending' || toStatus === 'on_hold') {
    patch.pendingReason = opts.pendingReason ?? null;
  } else {
    patch.pendingReason = null;
  }

  // SLA clock pause/resume (spec §3, decision D4): the clock pauses while the
  // ticket sits in pending/on_hold. Fold elapsed pause time on ANY exit —
  // including resolve/close — so reopen resumes from a consistent ledger.
  // Import mode skips it: an imported ticket has no targets to pause (§4.2).
  const wasPaused = !importMode && (fromStatus === 'pending' || fromStatus === 'on_hold');
  const willBePaused = !importMode && (toStatus === 'pending' || toStatus === 'on_hold');
  const reopening = !importMode && toStatus === 'open' && (fromStatus === 'resolved' || fromStatus === 'closed');
  if (!wasPaused && willBePaused) {
    patch.slaPausedAt = now;
  } else if (wasPaused && !willBePaused) {
    if (current.slaPausedAt) {
      const elapsedMinutes = Math.max(0, Math.floor((now.getTime() - new Date(current.slaPausedAt).getTime()) / 60_000));
      patch.slaPausedMinutes = (current.slaPausedMinutes ?? 0) + elapsedMinutes;
    }
    patch.slaPausedAt = null;
  }

  // #8973 W3 (spec §4.3): pause end accrues business minutes, then the
  // unfrozen targets are recomputed — in this same CAS statement. The
  // freeze is judged on the row BEFORE this write, except that a reopen
  // has already cleared resolved_at (it unfreezes resolution), so a resolve
  // or close out of a pause still recomputes resolution with the accrued
  // pause before resolved_at freezes it.
  if ((wasPaused && !willBePaused) || reopening) {
    const calendar = await loadTicketCalendar(db, current.slaCalendarRevisionId);
    const clock = slaClockRowOf(current);
    const accrued = wasPaused && !willBePaused ? accruePauseEnd(clock, calendar, now) : null;
    if (accrued) patch.slaPausedBusinessMinutes = accrued.slaPausedBusinessMinutes;
    Object.assign(patch, computeSlaDeadlines({
      ...clock,
      ...(accrued ?? {}),
      slaPausedAt: null,
      resolvedAt: reopening ? null : clock.resolvedAt,
    }, calendar));
  }

  // Compare-and-swap: include fromStatus in the WHERE so a concurrent update is detected.
  const updated = await db
    .update(tickets)
    .set(patch)
    .where(and(eq(tickets.id, ticketId), eq(tickets.status, fromStatus)))
    .returning();

  if (updated.length === 0) {
    throw new TicketServiceError('Ticket was modified concurrently', 409, 'CONCURRENT_MODIFICATION');
  }

  // Consume the draft in the SAME transaction as the ticket's own CAS update
  // above — a failure here throws and rolls back the whole request
  // transaction, including the status change just written.
  if (draftToConsume) {
    await consumeResolutionDraft(
      draftToConsume.id,
      humanUserId(actor, 'Applying an AI draft'),
      draftToConsume.content,
      resolutionNote ?? draftToConsume.content,
    );
  }

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'status_change',
    content: resolutionNote ?? opts.pendingReason ?? customStatusName ?? '',
    isPublic: false,
    oldValue: fromStatus,
    newValue: toStatus,
    ...importRowStamp(mode)
  });

  if (!importMode && !(actor.kind === 'system' && actor.source === 'assist')) {
    await noteAssistStaffActivity(db, ticketId);
  }

  // Only for a change that is kept: a job queued here would stay after a rollback.
  runAfterDbContextCommit('ticket.status_changed event', () => fx.emitTicketEvent({
    type: 'ticket.status_changed',
    ticketId,
    orgId: ticket.orgId,
    partnerId: ticket.partnerId ?? null,
    ...actorEventIdentity(actor),
    payload: { from: fromStatus, to: toStatus }
  }));
  await fx.writeTicketOutbox(ticket.orgId, ticketId, 'ticket.status_changed', {
    from: fromStatus,
    to: toStatus,
    // The partner's custom status row the core status was set through, if any.
    statusId: resolvedStatusId ?? null,
    // #4177: the consumed AI resolution draft, for the time-entry proposal.
    ...(draftToConsume ? aiDraftOutboxClaim(draftToConsume, 'resolved_with_ai_note') : {}),
  });
  await fx.createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.status_change',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { from: fromStatus, to: toStatus, ...actorAuditDetails(actor) },
    result: 'success'
  });

  // #6697: ML triage feedback — resolution outcomes were declared on
  // emitTicketTriageFeedback but no caller ever emitted them. `wasResolved`/
  // `willBeResolved` treat 'resolved' and 'closed' as the same closed-ish
  // state so a resolved -> closed relabel (already resolved, resolvedAt
  // preserved above) does not double-count as a fresh resolution, and the FSM
  // transition table only ever allows leaving {resolved, closed} for 'open',
  // so willBeResolved=false here always means toStatus === 'open'.
  const wasResolved = fromStatus === 'resolved' || fromStatus === 'closed';
  const willBeResolved = toStatus === 'resolved' || toStatus === 'closed';
  if (!wasResolved && willBeResolved) {
    await fx.emitTicketTriageFeedback({
      orgId: ticket.orgId,
      ticketId,
      eventType: 'ticket.resolved',
      // #6697 review: `ticketTriageDedupeKey('status', fromStatus, toStatus)`
      // alone would collide across repeat resolve/reopen/resolve cycles on the
      // SAME ticket (identical fromStatus/toStatus each time), and the
      // ON CONFLICT target is (orgId, sourceType, sourceId, eventType,
      // dedupeKey) — a collision silently drops the second, genuine
      // resolution signal via onConflictDoNothing. Folding `now` in makes
      // each transition's key unique while still deduping true retries of
      // the SAME transaction (same `now`, captured once above).
      dedupeKey: ticketTriageDedupeKey('status', fromStatus, `${toStatus}@${now.toISOString()}`),
      outcome: 'resolved',
      ...actorEventIdentity(actor),
      metadata: ticketTriageFeedbackMetadata(actor, {
        fromStatus,
        toStatus,
        minutesOpen: Math.max(0, Math.floor((now.getTime() - new Date(ticket.createdAt).getTime()) / 60_000)),
      }),
    });
  } else if (wasResolved && !willBeResolved) {
    await fx.emitTicketTriageFeedback({
      orgId: ticket.orgId,
      ticketId,
      eventType: 'ticket.reopened',
      dedupeKey: ticketTriageDedupeKey('status', fromStatus, `${toStatus}@${now.toISOString()}`),
      outcome: 'reopened',
      ...actorEventIdentity(actor),
      metadata: ticketTriageFeedbackMetadata(actor, {
        fromStatus,
        toStatus,
        minutesOpen: Math.max(0, Math.floor((now.getTime() - new Date(ticket.createdAt).getTime()) / 60_000)),
      }),
    });
  }

  return updated[0];
}

export interface UpdateTicketFieldsInput {
  subject?: string;
  description?: string;
  categoryId?: string | null;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  dueDate?: Date | null;
  responseSlaMinutes?: number | null;
  resolutionSlaMinutes?: number | null;
  deviceId?: string | null;
  tags?: string[];
  /**
   * #7900: reclassify. A classification edit only: it does NOT restamp SLA
   * targets or re-run category rules (those key off category/priority).
   */
  ticketType?: TicketType;
  // Requester edit. Handled outside UPDATE_FIELD_LABELS' generic diff loop:
  // picking a portal user (submittedBy) backfills name/email, and the three
  // columns surface as one "requester" change in the feed. submittedBy=null
  // clears the portal link (free-text requester).
  submittedBy?: string | null;
  submitterName?: string | null;
  submitterEmail?: string | null;
  /**
   * #5367: name the requester CONTACT explicitly, instead of letting the link
   * be derived from the login/address rules below. Tenant-validated against
   * the ticket's org before any write; `null` clears the link.
   */
  requesterContactId?: string | null;
  /**
   * #4617 spec §4.2 — the ticket budget (a document value). `budgetAmount` is
   * stamped with the org's currency (`budget_currency_code`) at write time;
   * `null` clears the amount AND its currency. Handled outside the generic
   * diff loop: one "budget" feed label, and the org currency read under the
   * org SHARE lock before the ticket row is written.
   */
  budgetMinutes?: number | null;
  budgetAmount?: string | null;
}

// Fields handled by the generic diff loop. The requester and budget fields are
// excluded — they're resolved/diffed separately (portal-user backfill, single
// "requester" label; currency stamp, single "budget" label).
type DiffFieldKey = Exclude<
  keyof UpdateTicketFieldsInput,
  'submittedBy' | 'submitterName' | 'submitterEmail' | 'requesterContactId' | 'budgetMinutes' | 'budgetAmount'
>;

type BudgetPatch = { budgetMinutes?: number | null; budgetAmount?: string | null; budgetCurrencyCode?: string | null };

/**
 * The budget half of a ticket PATCH. When an amount is set, the org currency
 * is read with `readOrgStampingDefaults` (organizations FOR SHARE) — the same
 * lock the approval gate and the time-entry writers take FIRST, before the
 * ticket row — so a concurrent org currency change cannot leave a budget
 * stamped in the old currency, and this path cannot deadlock against them.
 * MUST run before any ticket-row lock in the caller's transaction.
 */
async function resolveBudgetPatch(
  ticket: { orgId: string; budgetMinutes?: number | null; budgetAmount?: string | null; budgetCurrencyCode?: string | null },
  fields: Pick<UpdateTicketFieldsInput, 'budgetMinutes' | 'budgetAmount'>,
): Promise<BudgetPatch> {
  const patch: BudgetPatch = {};
  if (fields.budgetMinutes !== undefined && (fields.budgetMinutes ?? null) !== (ticket.budgetMinutes ?? null)) {
    patch.budgetMinutes = fields.budgetMinutes;
  }
  if (fields.budgetAmount === null) {
    if (ticket.budgetAmount != null || ticket.budgetCurrencyCode != null) {
      patch.budgetAmount = null;
      patch.budgetCurrencyCode = null;
    }
  } else if (fields.budgetAmount !== undefined) {
    let currencyCode: string;
    try {
      ({ currencyCode } = await readOrgStampingDefaults(db, ticket.orgId));
    } catch (err) {
      if (err instanceof OrgCurrencyServiceError) throw new TicketServiceError('Ticket not found', 404);
      throw err;
    }
    const minor = toMinorUnits(fields.budgetAmount, currencyCode);
    const normalized = fromMinorUnits(minor, currencyCode);
    // A currency with no minor unit (e.g. JPY) cannot carry '100.50'; refuse
    // rather than silently round the customer's ceiling.
    if (minor <= 0 || Number(normalized) !== Number(fields.budgetAmount)) {
      throw new TicketServiceError(`The budget amount is not a valid ${currencyCode} amount`, 400);
    }
    const sameAmount = ticket.budgetAmount != null && Number(ticket.budgetAmount) === Number(normalized);
    if (!sameAmount || ticket.budgetCurrencyCode !== currencyCode) {
      patch.budgetAmount = normalized;
      patch.budgetCurrencyCode = currencyCode;
    }
  }
  return patch;
}

/** Humanized labels for the system feed entry, in canonical field order. */
const UPDATE_FIELD_LABELS: Record<DiffFieldKey, string> = {
  subject: 'subject',
  description: 'description',
  categoryId: 'category',
  priority: 'priority',
  dueDate: 'due date',
  responseSlaMinutes: 'response SLA',
  resolutionSlaMinutes: 'resolution SLA',
  deviceId: 'device',
  tags: 'tags',
  ticketType: 'type'
};

function ticketFieldChanged(key: DiffFieldKey, oldValue: unknown, newValue: unknown): boolean {
  if (key === 'dueDate') {
    const oldMs = oldValue instanceof Date ? oldValue.getTime() : null;
    const newMs = newValue instanceof Date ? newValue.getTime() : null;
    return oldMs !== newMs;
  }
  if (key === 'tags') {
    return JSON.stringify(oldValue ?? []) !== JSON.stringify(newValue ?? []);
  }
  return (oldValue ?? null) !== (newValue ?? null);
}

function ticketTriageFeedbackMetadata(actor: TicketActor, extra: Record<string, unknown>): Record<string, unknown> {
  const acceptedSuggestion = actor.kind === 'user' && actor.triageFeedbackSource === 'suggestion';
  return {
    source: acceptedSuggestion ? 'ticket_triage_v0' : 'manual_update',
    acceptedSuggestion,
    ...(acceptedSuggestion && actor.kind === 'user' ? actor.triageFeedbackMetadata ?? {} : {}),
    ...extra,
  };
}

function ticketTriageDedupeKey(field: string, oldValue: unknown, newValue: unknown): string {
  return `${field}:${JSON.stringify(oldValue ?? null)}:${JSON.stringify(newValue ?? null)}`;
}

/**
 * The fields an import write may set on an existing ticket: what the import
 * writer converges from the source (#8313). Everything else (device,
 * requester, SLA targets, budget, due date) has side paths of its own and is
 * refused in import mode.
 */
const IMPORT_UPDATABLE_FIELDS: ReadonlySet<keyof UpdateTicketFieldsInput> = new Set([
  'subject', 'description', 'categoryId', 'priority', 'tags', 'ticketType',
]);

/**
 * Import mode (#8313 §4.2): only IMPORT_UPDATABLE_FIELDS; no SLA restamp;
 * updated_at advanced to the source time, never backwards; the feed row is
 * stamped at that time with the window id; nothing is emitted, queued or
 * audited. Provenance is stamped as for any service principal.
 */
export async function updateTicketFields(
  ticketId: string,
  fields: UpdateTicketFieldsInput,
  actor: TicketActor,
  mode: TicketWriteMode = LIVE_TICKET_WRITE,
  /**
   * W03 (W00 C5): how a new deviceId was chosen. Absent stamps 'unknown'.
   * Never derived from the actor kind.
   */
  opts: { deviceLinkSource?: DeviceLinkSource } = {},
) {
  const fx = ticketSideEffects(mode);
  const importMode = isImportWrite(mode) ? mode : null;
  const ticket = await getTicketOrThrow(ticketId);
  if (importMode) {
    assertImportWrite(importMode, actor, ticket);
    const refused = (Object.keys(fields) as Array<keyof UpdateTicketFieldsInput>)
      .filter((key) => fields[key] !== undefined && !IMPORT_UPDATABLE_FIELDS.has(key));
    if (refused.length > 0) {
      throw new TicketServiceError(`An import cannot set ${refused.join(', ')}`, 400, 'INVALID_INPUT', { fields: refused });
    }
  }

  // Cross-org guard: a deviceId reassignment must reference a device in the
  // ticket's org (mirrors the same-org device check in createTicket).
  // null clears the device and needs no lookup.
  let newDeviceName: string | null = null;
  if (typeof fields.deviceId === 'string') {
    const deviceRows = await db
      .select({ id: devices.id, orgId: devices.orgId, hostname: devices.hostname, displayName: devices.displayName })
      .from(devices)
      .where(eq(devices.id, fields.deviceId))
      .limit(1);
    const device = deviceRows[0];
    if (!device) throw new TicketServiceError('Device not found', 404);
    if (device.orgId !== ticket.orgId) {
      throw new TicketServiceError('Device must belong to the same organization as the ticket', 400);
    }
    newDeviceName = device.displayName ?? device.hostname ?? null;
  }

  // #8962: name the device on the feed entry (internal, non-public system
  // comment), not the bare "device". Read before the write.
  let oldDeviceName: string | null = null;
  if (fields.deviceId !== undefined && ticket.deviceId && fields.deviceId !== ticket.deviceId) {
    const [oldDevice] = await db
      .select({ hostname: devices.hostname, displayName: devices.displayName })
      .from(devices)
      .where(eq(devices.id, ticket.deviceId))
      .limit(1);
    oldDeviceName = oldDevice ? (oldDevice.displayName ?? oldDevice.hostname ?? null) : null;
  }

  // Kept for the SLA restamp below: a validated new category is the first link
  // of the chain, so it is not read twice.
  let newCategory: Awaited<ReturnType<typeof assertCategoryInPartner>> | null = null;
  if (typeof fields.categoryId === 'string') {
    newCategory = await assertCategoryInPartner(fields.categoryId, await resolveTicketPartnerId(ticket));
  }

  // Requester edit: resolve (and tenant-validate) before the change diff so a
  // cross-org portal user is rejected even when nothing else changed. The client
  // sends a coherent triple — a uuid submittedBy links a portal user (same-org,
  // backfills name/email); null clears the link for a free-text requester.
  const requesterEdit =
    fields.submittedBy !== undefined ||
    fields.submitterName !== undefined ||
    fields.submitterEmail !== undefined ||
    fields.requesterContactId !== undefined;
  //
  // #3258 W03: `requester_contact_id` is kept COHERENT with that triple rather
  // than editable on its own — a requester edit either names a portal login
  // (re-derive the person from that login's contact_id) or replaces the
  // requester with free text (the ticket no longer points at a contact). A
  // stale link left behind would silently keep the old person's portal
  // ownership over the ticket (routes/portal/tickets.ts reads it).
  const requesterPatch: {
    submittedBy?: string | null;
    submitterName?: string | null;
    submitterEmail?: string | null;
    requesterContactId?: string | null;
  } = {};
  const tRow = ticket as Record<string, unknown>;
  if (requesterEdit) {
    if (typeof fields.submittedBy === 'string') {
      const portalUser = await assertRequesterInOrg(fields.submittedBy, ticket.orgId);
      requesterPatch.submittedBy = portalUser.id;
      requesterPatch.requesterContactId = portalUser.contactId ?? null;
      requesterPatch.submitterName = fields.submitterName !== undefined ? fields.submitterName : (portalUser.name ?? null);
      requesterPatch.submitterEmail = fields.submitterEmail !== undefined ? fields.submitterEmail : (portalUser.email ?? null);
    } else {
      if (fields.submittedBy === null) requesterPatch.submittedBy = null;
      if (fields.submitterName !== undefined) requesterPatch.submitterName = fields.submitterName;
      if (fields.submitterEmail !== undefined) requesterPatch.submitterEmail = fields.submitterEmail;

      // The link is NOT cleared just because this branch was taken. The old
      // rule did exactly that, and it is how a customer's emailed ticket
      // disappeared from their portal: the web requester editor renders an
      // emailed ticket as "someone else" (there is no portal login to select)
      // and its Save posts this exact shape, so opening the editor and saving
      // it UNCHANGED silently unlinked the requester, with no way back through
      // the UI. `requester_contact_id` now moves only when something that
      // actually determines it moved.
      const hadLogin = (tRow.submittedBy ?? null) !== null;
      const losesLogin = hadLogin && fields.submittedBy === null;
      const emailChanged =
        fields.submitterEmail !== undefined &&
        (fields.submitterEmail ?? null) !== (tRow.submitterEmail ?? null);

      if (!hadLogin || losesLogin) {
        // No login owns the link after this patch, so the ADDRESS is the only
        // thing left that identifies the person.
        if (emailChanged) {
          requesterPatch.requesterContactId = await resolveRequesterContactByEmail(
            ticket.orgId,
            fields.submitterEmail
          );
        } else if (losesLogin) {
          // The link was DERIVED from the login being removed and nothing
          // replaces it.
          requesterPatch.requesterContactId = null;
        }
        // else: nothing that determines the link changed — leave it absent
        // from the patch entirely, so a concurrent re-link is not clobbered.
      }
      // A ticket that KEEPS its portal login keeps the link derived from it;
      // an address correction does not re-attribute a login-backed ticket.
    }

    // #5367: an explicitly named CONTACT overrides whatever the login/address
    // rules above derived — the caller is stating who the requester IS, which
    // is strictly more information than either derivation. Same precedence
    // createTicket gives `namedContact`, and tenant-validated the same way
    // (before any write, so a cross-org link never reaches the update).
    if (fields.requesterContactId !== undefined) {
      if (fields.requesterContactId === null) {
        // Only the link is dropped. The name/email snapshot is what the notify
        // worker mails and what threadMatcher binds on, so unlinking a person
        // must not silently strip the ticket's reply-to identity as well.
        requesterPatch.requesterContactId = null;
      } else {
        const contact = await assertRequesterContactInOrg(fields.requesterContactId, ticket.orgId);
        requesterPatch.requesterContactId = contact.id;
        // Backfill mirrors createTicket exactly: the snapshot comes from the
        // contact only when no portal login owns it, and never over free text
        // the caller supplied in the same patch.
        const keepsLogin =
          'submittedBy' in requesterPatch
            ? requesterPatch.submittedBy !== null
            : (tRow.submittedBy ?? null) !== null;
        if (!keepsLogin) {
          if (fields.submitterName === undefined) requesterPatch.submitterName = contact.name ?? null;
          if (fields.submitterEmail === undefined) requesterPatch.submitterEmail = contact.email ?? null;
        }
      }
    }
  }
  const requesterChanged =
    ('submittedBy' in requesterPatch && (requesterPatch.submittedBy ?? null) !== (tRow.submittedBy ?? null)) ||
    ('submitterName' in requesterPatch && (requesterPatch.submitterName ?? null) !== (tRow.submitterName ?? null)) ||
    ('submitterEmail' in requesterPatch && (requesterPatch.submitterEmail ?? null) !== (tRow.submitterEmail ?? null)) ||
    // A re-derivation that changes ONLY the contact link is still a change:
    // without this the coherence rule above would compute the right value and
    // then discard it as a no-op edit.
    ('requesterContactId' in requesterPatch && (requesterPatch.requesterContactId ?? null) !== (tRow.requesterContactId ?? null));
  // W03: the PERSON changed (the three columns the provenance trigger watches).
  // A name-only edit is not one: verified values are INSERT-only, so treating
  // a typo fix as a new person would unverify the ticket for good.
  const requesterPersonChanged =
    ('submittedBy' in requesterPatch && (requesterPatch.submittedBy ?? null) !== (tRow.submittedBy ?? null)) ||
    ('submitterEmail' in requesterPatch && (requesterPatch.submitterEmail ?? null) !== (tRow.submitterEmail ?? null)) ||
    ('requesterContactId' in requesterPatch && (requesterPatch.requesterContactId ?? null) !== (tRow.requesterContactId ?? null));

  // Compute the actually-changed fields; ignore no-op keys so the feed and
  // event stream don't accumulate noise from idempotent saves.
  const changed: DiffFieldKey[] = [];
  for (const key of Object.keys(UPDATE_FIELD_LABELS) as DiffFieldKey[]) {
    if (fields[key] === undefined) continue;
    if (ticketFieldChanged(key, (ticket as Record<string, unknown>)[key], fields[key])) {
      changed.push(key);
    }
  }
  // #4617: org SHARE (when an amount is set) is taken here, before the ticket
  // row is written below — the gate's lock order.
  const budgetPatch = await resolveBudgetPatch(ticket, fields);
  const budgetChanged = Object.keys(budgetPatch).length > 0;
  if (changed.length === 0 && !requesterChanged && !budgetChanged) return ticket;

  // #8972 W0: ticket row lock (after the org SHARE above) before the ticket
  // write and its feed comment, and before every SLA decision below: the
  // #6691 restamp gate (no first response yet), the human-provenance check and
  // the #8973 deadline recompute all read `current`, the row re-read under the
  // lock when this change can touch SLA — a first response, breach or override
  // that committed while this waited must win, not be overwritten from the
  // pre-read.
  await lockTicketOrThrow(ticketId);
  const slaTouched = !importMode && changed.some((k) =>
    k === 'categoryId' || k === 'priority' || (SLA_TARGET_FIELDS as readonly string[]).includes(k));
  // W03: a device change also re-reads under the lock, so the device-link
  // stamp below is written only when the device really moves from the locked
  // row (the provenance trigger refuses a source change on an unchanged device).
  const settingDevice = changed.includes('deviceId') && typeof fields.deviceId === 'string';
  const current = slaTouched || settingDevice ? await getTicketOrThrow(ticketId) : ticket;

  // #6691 — amends SLA-engine plan D2 (originally "category changes after
  // create do not restamp"). When categoryId or priority ACTUALLY changes
  // while the ticket has no first response and its core status is not
  // resolved/closed, re-run the create-time chain (category → org override →
  // partner priority → default, then work kind) and restamp the minute
  // targets. Otherwise the stamp stands: the customer already saw it. A target
  // stamped 'user' in field_provenance survives, and an explicit SLA value in
  // this same patch wins (it is in `changed` and gets 'user' provenance
  // below); restamped targets are deliberately NOT stamped 'user'. Deadlines
  // stay anchored to created_at (the SLA worker computes created_at + target
  // + paused minutes), so only the targets move; sla_breached_at /
  // sla_breach_reason are left untouched — a breach under the earlier
  // commitment stands.
  const restamped: SlaTargetField[] = [];
  const slaRestampPatch: Partial<Record<SlaTargetField, number | null>> = {};
  // Never in import mode: an imported ticket keeps its null targets (§4.3).
  if (!importMode && (changed.includes('categoryId') || changed.includes('priority')) && slaRestampAllowed(current)) {
    const categoryId = changed.includes('categoryId') ? fields.categoryId ?? null : ticket.categoryId;
    const category = changed.includes('categoryId')
      ? newCategory
      : categoryId
        ? await readTicketCategory(categoryId)
        : null;
    const targets = await resolveEffectiveSlaTargetsForTicket({
      orgId: ticket.orgId,
      partnerId: await resolveTicketPartnerId(ticket),
      priority: changed.includes('priority') ? fields.priority! : ticket.priority,
      category,
      workKind: ticket.workKind,
    });
    const explicit = new Set(SLA_TARGET_FIELDS.filter((field) => fields[field] !== undefined));
    Object.assign(slaRestampPatch, computeSlaRestamp(current, targets, explicit));
    restamped.push(...SLA_TARGET_FIELDS.filter((field) => field in slaRestampPatch));
  }

  // Feed/event labels: typed field keys plus a single "requester" token.
  // Restamped SLA targets ride the same diff so the timeline shows them.
  const changedForLog: string[] = [
    ...changed, ...restamped, ...(requesterChanged ? ['requester'] : []), ...(budgetChanged ? ['budget'] : []),
  ];
  const changedLabels: string[] = [
    ...changed.map((k) => UPDATE_FIELD_LABELS[k]),
    ...restamped.map((k) => UPDATE_FIELD_LABELS[k]),
    ...(requesterChanged ? ['requester'] : []),
    ...(budgetChanged ? ['budget'] : []),
  ];

  const patch: Partial<typeof tickets.$inferInsert> = { updatedAt: new Date() };
  if (importMode) (patch as Record<string, unknown>).updatedAt = importUpdatedAt(importMode.at);
  for (const key of changed) {
    (patch as Record<string, unknown>)[key] = fields[key] ?? null;
  }
  Object.assign(patch, slaRestampPatch);
  // #8973 W3 (spec §4.3): a #6691 restamp or an explicit SLA override
  // recomputes the unfrozen deadlines from the new target, in this statement.
  // A frozen arm (answered / resolved / already breached) keeps its deadline.
  if ('responseSlaMinutes' in patch || 'resolutionSlaMinutes' in patch) {
    const clock = slaClockRowOf(current);
    Object.assign(patch, computeSlaDeadlines({
      ...clock,
      responseSlaMinutes: 'responseSlaMinutes' in patch ? patch.responseSlaMinutes ?? null : clock.responseSlaMinutes,
      resolutionSlaMinutes: 'resolutionSlaMinutes' in patch ? patch.resolutionSlaMinutes ?? null : clock.resolutionSlaMinutes,
    }, await loadTicketCalendar(db, current.slaCalendarRevisionId)));
  }
  if (requesterChanged) Object.assign(patch, requesterPatch);
  if (budgetChanged) Object.assign(patch, budgetPatch);
  // W03 (W00 C5): a new device carries how it was chosen, in this statement. A
  // cleared device needs nothing: the trigger clears the stamps.
  if (settingDevice && fields.deviceId !== current.deviceId) {
    Object.assign(patch, deviceLinkStampFor(opts.deviceLinkSource ?? 'unknown', actorUserFk(actor), new Date()));
  }
  // A staff user naming a different person selected them; clearing the
  // requester names nobody (none). Any other actor leaves the value alone and
  // the trigger demotes a verified one to none.
  if (requesterPersonChanged && actor.kind === 'user') {
    const after = { ...tRow, ...requesterPatch } as Record<string, unknown>;
    const namesSomeone = (after.submittedBy ?? null) !== null
      || (after.requesterContactId ?? null) !== null
      || (after.submitterEmail ?? null) !== null;
    patch.requesterVerification = namesSomeone ? 'staff_selected' : 'none';
  }

  // P2-4 (#4191): stamp field_provenance, in the SAME transaction/statement
  // as the field write itself — the human-set-field authority the release-
  // time CAS in applyAiFieldUpdates relies on. A human write here (the only
  // caller today; principalKind defaults 'user') ALWAYS overwrites whatever
  // was there before, including an 'ai_agent' stamp — humans always win, no
  // CAS needed on this path (unlike applyAiFieldUpdates, which is the one
  // that must never overwrite a 'user' stamp).
  if (changed.length > 0) {
    const stamp = actorProvenance(actor);
    const provenanceStamp = Object.fromEntries(
      changed.map((field) => [field, stamp]),
    );
    (patch as Record<string, unknown>).fieldProvenance =
      sql`${tickets.fieldProvenance} || ${JSON.stringify(provenanceStamp)}::jsonb`;
  }

  const updated = await db
    .update(tickets)
    .set(patch)
    .where(eq(tickets.id, ticketId))
    .returning();
  if (updated.length === 0) {
    throw new TicketServiceError('Ticket not found', 404);
  }

  if (changed.includes('deviceId')) {
    updated[0] = await revalidateTicketAssignee(ticketId, actor, db, updated[0]);
  }

  if (changed.includes('deviceId')) {
    const was = ticket.deviceId ? `was ${oldDeviceName ?? 'unknown device'}` : null;
    const now = `now ${typeof fields.deviceId === 'string' ? (newDeviceName ?? 'unknown device') : 'none'}`;
    const idx = changedLabels.indexOf('device');
    if (idx >= 0) changedLabels[idx] = `device (${[was, now].filter(Boolean).join(', ')})`;
  }

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'system',
    content: `Updated ${changedLabels.join(', ')}`,
    isPublic: false,
    // #7900: the one field whose old/new the feed records on this entry — a
    // reclassification is reportable history (incident -> problem).
    ...(changed.includes('ticketType')
      ? { oldValue: ticket.ticketType ?? null, newValue: fields.ticketType ?? null }
      : {}),
    ...importRowStamp(mode)
  });

  // After the commit, as in changeTicketStatus.
  runAfterDbContextCommit('ticket.updated event', () => fx.emitTicketEvent({
    type: 'ticket.updated',
    ticketId,
    orgId: ticket.orgId,
    partnerId: ticket.partnerId ?? null,
    ...actorEventIdentity(actor),
    payload: { changed: changedForLog }
  }));
  // Field NAMES only — never the values.
  await fx.writeTicketOutbox(ticket.orgId, ticketId, 'ticket.updated', { changed: changedForLog });
  await fx.createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.update',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { changed: changedForLog, ...actorAuditDetails(actor) },
    result: 'success'
  });
  if (changed.includes('categoryId')) {
    await fx.emitTicketTriageFeedback({
      orgId: ticket.orgId,
      ticketId,
      eventType: 'ticket.category_changed',
      dedupeKey: ticketTriageDedupeKey('categoryId', ticket.categoryId ?? null, updated[0]?.categoryId ?? null),
      outcome: 'category_changed',
      ...actorEventIdentity(actor),
      metadata: ticketTriageFeedbackMetadata(actor, {
        oldValue: ticket.categoryId ?? null,
        newValue: updated[0]?.categoryId ?? null,
      }),
    });
  }
  if (changed.includes('priority')) {
    await fx.emitTicketTriageFeedback({
      orgId: ticket.orgId,
      ticketId,
      eventType: 'ticket.priority_changed',
      dedupeKey: ticketTriageDedupeKey('priority', ticket.priority, updated[0]?.priority ?? null),
      outcome: 'priority_changed',
      ...actorEventIdentity(actor),
      metadata: ticketTriageFeedbackMetadata(actor, {
        oldValue: ticket.priority,
        newValue: updated[0]?.priority ?? null,
      }),
    });
  }
  return updated[0];
}

/**
 * Import mode (#8313 §4.2): the relaxed import assignee check (a deactivated
 * agent can be the historic assignee; the partner and org boundary is kept);
 * updated_at advanced to the source time; the feed row stamped at that time
 * with the window id; nobody is notified, nothing is published or audited.
 */
export async function assignTicket(
  ticketId: string,
  assigneeId: string | null,
  actor: TicketActor,
  mode: TicketWriteMode = LIVE_TICKET_WRITE
) {
  const fx = ticketSideEffects(mode);
  const importMode = isImportWrite(mode) ? mode : null;
  const ticket = await getTicketOrThrow(ticketId);
  if (importMode) assertImportWrite(importMode, actor, ticket);
  const prevAssignedTo = ticket.assignedTo;

  if (assigneeId) {
    if (importMode) await assertImportAssigneeEligible(assigneeId, await resolveTicketPartnerId(ticket), ticket.orgId);
    else await assertAssigneeEligible(assigneeId, await resolveTicketPartnerId(ticket), ticket.orgId, ticket.deviceId);
  }

  const patch: Partial<typeof tickets.$inferInsert> = { assignedTo: assigneeId, updatedAt: new Date() };
  if (importMode) (patch as Record<string, unknown>).updatedAt = importUpdatedAt(importMode.at);
  const implicitOpen = Boolean(assigneeId) && ticket.status === 'new';
  if (implicitOpen) {
    patch.status = 'open';
    // Keep statusId in step with status (as changeTicketStatus does), so the
    // row and the ticket.status_changed payload below agree.
    const partnerId = await resolveTicketPartnerId(ticket);
    patch.statusId = partnerId ? await getSystemStatusId(partnerId, 'open') : null;
  }

  // #8972 W0: ticket row lock first; the CAS below stays the re-check.
  await lockTicketOrThrow(ticketId);
  // Compare-and-swap: include the previously-read assignedTo in the WHERE.
  const updated = await db
    .update(tickets)
    .set(patch)
    .where(and(
      eq(tickets.id, ticketId),
      prevAssignedTo === null ? isNull(tickets.assignedTo) : eq(tickets.assignedTo, prevAssignedTo)
    ))
    .returning();

  if (updated.length === 0) {
    throw new TicketServiceError('Ticket was modified concurrently', 409, 'CONCURRENT_MODIFICATION');
  }

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'assignment',
    content: '',
    isPublic: false,
    oldValue: prevAssignedTo ?? null,
    newValue: assigneeId,
    ...importRowStamp(mode)
  });

  // #7963: no emitTicketEvent here. A job queued now could run before this
  // transaction commits; the worker would read the previous assignee, treat it
  // as "reassigned since" and drop the notification for good. The outbox row
  // commits (or rolls back) with the assignment, and ticketOutboxPublisher
  // queues the `ticket.assigned` job from it. The actor and partner ride the
  // row so the worker can still skip a self-assign.
  await fx.writeTicketOutbox(ticket.orgId, ticketId, 'ticket.assigned', {
    assigneeId,
    ...actorEventIdentity(actor),
    partnerId: ticket.partnerId ?? null,
  });
  // #8367: assigning a `new` ticket also moves it to `open`. Webhook / Partner
  // API consumers only see the outbox, so announce that transition too, in the
  // same transaction as `ticket.assigned`. Payload mirrors changeTicketStatus.
  if (implicitOpen) {
    await fx.writeTicketOutbox(ticket.orgId, ticketId, 'ticket.status_changed', {
      from: 'new',
      to: 'open',
      statusId: updated[0]?.statusId ?? null,
    });
  }
  await fx.createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.assign',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { from: prevAssignedTo ?? null, to: assigneeId, ...actorAuditDetails(actor) },
    result: 'success'
  });
  await fx.emitTicketTriageFeedback({
    orgId: ticket.orgId,
    ticketId,
    eventType: 'ticket.assignee_changed',
    dedupeKey: ticketTriageDedupeKey('assignedTo', prevAssignedTo ?? null, assigneeId),
    outcome: 'assignee_changed',
    ...actorEventIdentity(actor),
    metadata: ticketTriageFeedbackMetadata(actor, {
      oldValue: prevAssignedTo ?? null,
      newValue: assigneeId,
    }),
  });
  return updated[0];
}

export interface AddCommentInput {
  content: string;
  isPublic: boolean;
  /**
   * W08 #3902 — pending attachment ids to claim for this comment (spec D2).
   * They are claimed inside the SAME transaction as the comment insert, so a
   * foreign/already-claimed id rolls the comment back rather than posting a
   * comment whose photos silently vanished.
   */
  attachmentIds?: string[];
  /**
   * Import mode only, and required there (#8313 §4.2): the source comment's
   * id (the resume key, unique per principal) and its original author,
   * display-only — no user or contact is created or linked. Refused on a
   * live write.
   */
  imported?: ImportedCommentAuthorship;
  /**
   * AI-run helpdesk loop W06 (#4176, W00 C8): the approved `ticket_ai_reply`
   * intent this AI reply consumes. Accepted only for an `ai_agent` actor with
   * a runId, a public live comment and no attachments; the database guard
   * `ticket_comments_ai_reply_guard` validates the intent itself. A public AI
   * comment without one is refused here before the CHECK would refuse it.
   */
  replyIntentId?: string;
  /**
   * W07 (#4176, W00 C4/C7): the reply draft an AI reply was released from,
   * and its note purpose (`reply`, so it never takes its run's triage slot).
   * Accepted only together with `replyIntentId`.
   */
  sourceDraftId?: string;
  aiNotePurpose?: 'reply';
}

/**
 * The one rule every first-response writer uses (AI-run helpdesk spec §4.4,
 * §9 call 6): a public comment counts unless an AI agent wrote it. The
 * response clock measures when a person first answered. Import mode
 * additionally requires a staff author.
 */
export function countsAsFirstResponse(comment: { isPublic: boolean; originPrincipalKind: string }): boolean {
  return comment.isPublic && comment.originPrincipalKind !== 'ai_agent';
}

export async function isTechnicianStartedTicket(tx: Pick<typeof db, 'select'>, ticketId: string): Promise<boolean> {
  const [request] = await tx.select({ entryPoint: assistRequests.entryPoint })
    .from(assistRequests)
    .where(eq(assistRequests.ticketId, ticketId))
    .limit(1);
  return request?.entryPoint === 'technician';
}

async function shouldStampLiveFirstResponse(
  tx: Pick<typeof db, 'select'>,
  ticket: Pick<typeof tickets.$inferSelect, 'id' | 'source' | 'firstResponseAt'>,
  comment: { isPublic: boolean; originPrincipalKind: string },
): Promise<boolean> {
  if (ticket.firstResponseAt || !countsAsFirstResponse(comment)) return false;
  return ticket.source !== 'assist' || !(await isTechnicianStartedTicket(tx, ticket.id));
}

export interface ImportedCommentAuthorship {
  sourceId: string;
  author: { kind: 'staff' | 'requester'; name: string; email?: string | null };
  /**
   * #8313 W1 (spec 2026-10-19 §4.3.1): the files of this comment that the
   * import writer reserved and stored, claimed in this comment's transaction
   * (the import claim below). Each carries the real metadata that replaces
   * the reservation's provisional one. No count cap: the live cap of 5 lives
   * in the upload route's validator, and a historic email keeps every file.
   */
  attachments?: ImportedAttachmentClaim[];
}

/**
 * The stored types an import claim accepts (#8313 W1, spec 2026-10-19 §4.4):
 * the sniffed allowlist, or application/octet-stream for everything else.
 */
const IMPORTED_ATTACHMENT_TYPES: ReadonlySet<string> = new Set([...TICKET_ATTACHMENT_LIMITS.allowedMimes, 'application/octet-stream']);

/** A reserved import file and its real metadata (sniffed type, size, sha256 hex). */
export interface ImportedAttachmentClaim {
  id: string;
  contentType: string;
  byteSize: number;
  sha256: string;
}

/**
 * Import mode (#8313 §4.2): created_at = the source time; author_name is the
 * original author's, with original_author_email/kind beside it and
 * author_type 'internal' for staff, 'email' for requesters (user_id and
 * portal_user_id stay null, as the principal INSERT policy requires);
 * import_source_id and the window id are stamped. Only a public STAFF comment
 * stamps first_response_at, at its source time (the earliest one wins on a
 * resume), and advances updated_at with it, never backwards — as on a live
 * comment, no other comment touches updated_at. Nothing is emitted, queued or
 * audited.
 *
 * Import mode claims `input.imported.attachments`, never `attachmentIds`
 * (#8313 W1, spec 2026-10-19 §4.3.1): the owner predicate is the import's
 * (no uploader, this window's principal, a source id), so neither mode can
 * claim the other's rows; attached_at and created_at take the source time,
 * and the real metadata replaces the provisional one. A shortfall is still
 * 409 ATTACHMENT_NOT_CLAIMABLE and rolls the comment back.
 */
export async function addTicketComment(
  ticketId: string,
  input: AddCommentInput,
  actor: TicketActor,
  mode: TicketWriteMode = LIVE_TICKET_WRITE
) {
  const fx = ticketSideEffects(mode);
  const importMode = isImportWrite(mode) ? mode : null;
  const imported = input.imported ?? null;
  if (!importMode && imported) {
    throw new TicketServiceError('Imported authorship is only accepted by an import', 400, 'INVALID_INPUT');
  }
  if (importMode && !imported) {
    throw new TicketServiceError('An imported comment needs its source id and original author', 400, 'INVALID_INPUT');
  }
  const attachmentIds = input.attachmentIds ?? [];
  // #8313 W1: an import claims its reservations, never uploads.
  if (importMode && attachmentIds.length > 0) {
    throw new TicketServiceError('An imported comment claims its imported attachments only', 400, 'INVALID_INPUT');
  }
  // W06 (#4176): an AI-origin public comment is a reply, and a reply consumes
  // exactly one approved ticket_ai_reply intent. Refused before any write.
  const replyIntentId = input.replyIntentId ?? null;
  // The TicketActor discriminant (who authors the comment), not an
  // AuthContext principal branch.
  const aiAuthor = actor.kind === 'ai_agent' ? actor : null;
  const sourceDraftId = input.sourceDraftId ?? null;
  const aiNotePurpose = input.aiNotePurpose ?? null;
  if (replyIntentId === null && (sourceDraftId !== null || aiNotePurpose !== null)) {
    throw new TicketServiceError(
      'A source draft or note purpose is accepted only on an AI reply with its reply intent',
      400,
      'REPLY_INTENT_NOT_ALLOWED'
    );
  }
  if (replyIntentId !== null) {
    if (!(aiAuthor?.runId && input.isPublic && !importMode && attachmentIds.length === 0)) {
      throw new TicketServiceError(
        'A reply intent is accepted only on a public AI reply written by its run, with no attachments',
        400,
        'REPLY_INTENT_NOT_ALLOWED'
      );
    }
  } else if (aiAuthor && input.isPublic) {
    throw new TicketServiceError('A public AI comment needs an approved reply intent', 400, 'REPLY_INTENT_REQUIRED');
  }
  const importedAttachments = importMode ? imported?.attachments ?? [] : [];
  // §4.4: an imported file is stored as one of the sniffed allowlisted types
  // or application/octet-stream, nothing else (the routes serve the stored
  // type; anything rendering inline must have passed the sniff).
  const badType = importedAttachments.find((a) => !IMPORTED_ATTACHMENT_TYPES.has(a.contentType));
  if (badType) {
    throw new TicketServiceError(
      `An imported attachment cannot be stored as ${JSON.stringify(badType.contentType)}`,
      400,
      'IMPORT_ATTACHMENT_TYPE_INVALID'
    );
  }

  // W08 #3902: this used to be four separate writes on the global `db`. The
  // attachment claim must roll back with the comment, so the comment insert,
  // the firstResponseAt stamp and the claim now share one transaction.
  // emitTicketEvent / writeTicketOutbox / createAuditLogAsync stay AFTER the
  // commit — publishing ticket.commented for a comment that may still roll
  // back would be worse than a late event.
  //
  // #8972 W0: the transaction opens FIRST and locks the ticket row before the
  // ticket is read, so the firstResponseAt decision below is made on the
  // locked row (not a stale pre-read) and the comment insert never waits on
  // the ticket while holding anything (services/ticketRowLock.ts).
  const { ticket, comment, firstResponseStamped, attachments } = await db.transaction(async (tx) => {
    const lockedRow = await lockTicketForWrite(tx, ticketId);
    if (!lockedRow) throw new TicketServiceError('Ticket not found', 404);
    // #8972 W1: a tombstone is read-only, checked under the lock.
    assertTicketNotMerged(lockedRow);
    const ticket = await getTicketOrThrow(ticketId);
    if (importMode) assertImportWrite(importMode, actor, ticket);
    // The claim below matches on uploaded_by_user_id; a machine principal has
    // no uploads to claim. Rejected up front rather than failing the claim.
    const uploaderId = attachmentIds.length > 0 ? humanUserId(actor, 'Attaching uploads') : null;

    const channel = imported?.author.kind === 'requester' ? 'email' : 'console';
    const authorRole = imported
      ? (imported.author.kind === 'requester' ? 'requester' : 'technician')
      : actorCommentRole(actor);
    const inserted = await tx.insert(ticketComments).values({
      channel, authorRole,
      ticketId,
      ...actorAuthorFields(actor),
      commentType: input.isPublic ? 'comment' : 'internal',
      content: input.content,
      isPublic: input.isPublic,
      // W06: the guard binds this row to the intent's ticket, run and text.
      // agent_run_id falls under ticket_comments_one_ai_note_per_run_purpose_uq;
      // W07's releaseTicketReply passes ai_note_purpose = 'reply' (W00 C7).
      ...(replyIntentId !== null && aiAuthor
        ? {
            replyIntentId,
            agentRunId: aiAuthor.runId,
            // W07: the per-purpose index gives a reply its own slot on its run.
            ...(sourceDraftId !== null ? { sourceDraftId } : {}),
            ...(aiNotePurpose !== null ? { aiNotePurpose } : {}),
          }
        : {}),
      ...(importMode && imported
        ? {
            authorName: imported.author.name.slice(0, 255),
            authorType: imported.author.kind === 'staff' ? 'internal' : 'email',
            originalAuthorEmail: imported.author.email ?? null,
            originalAuthorKind: imported.author.kind,
            importSourceId: imported.sourceId,
            ...importRowStamp(mode),
          }
        : {})
    }).returning();
    const row = inserted[0];
    if (!row) throw new TicketServiceError('Failed to add comment', 500);

    // First PUBLIC technician response stamps firstResponseAt (spec §2).
    // Internal notes do NOT stamp it, and neither does an AI reply (W06,
    // countsAsFirstResponse): read off the stored row.
    let stamped = false;
    if (importMode && imported) {
      // Only a STAFF reply is a first response; a requester's own public
      // message is not. LEAST keeps the earliest one when a resume inserts a
      // comment older than the stamp. An import moves updated_at only with
      // that stamp (never backwards); other imported comments leave it, unlike
      // a live public reply (#14083).
      if (countsAsFirstResponse({ isPublic: input.isPublic, originPrincipalKind: row.originPrincipalKind }) && imported.author.kind === 'staff') {
        const at = importMode.at.toISOString();
        await tx.update(tickets)
          .set({
            firstResponseAt: sql`LEAST(COALESCE(${tickets.firstResponseAt}, ${at}::timestamp), ${at}::timestamp)`,
            updatedAt: importUpdatedAt(importMode.at),
            // #8973: every first-response writer freezes through freezeResponse.
            ...freezeResponse(slaClockRowOf(ticket), await loadTicketCalendar(tx as unknown as typeof db, ticket.slaCalendarRevisionId), importMode.at),
          } as unknown as Partial<typeof tickets.$inferInsert>)
          .where(eq(tickets.id, ticketId));
        stamped = !ticket.firstResponseAt;
      }
    } else if (await shouldStampLiveFirstResponse(tx, ticket, { isPublic: input.isPublic, originPrincipalKind: row.originPrincipalKind })) {
      const respondedAt = new Date();
      await tx.update(tickets)
        .set({
          firstResponseAt: respondedAt,
          updatedAt: respondedAt,
          // #8973: the response deadline freezes in the same statement.
          ...freezeResponse(slaClockRowOf(ticket), await loadTicketCalendar(tx as unknown as typeof db, ticket.slaCalendarRevisionId), respondedAt),
        })
        .where(eq(tickets.id, ticketId));
      stamped = true;
    } else if (input.isPublic && !importMode) {
      // #14083: every later public reply moves updated_at too (the stamp
      // above already did). Internal notes and imports leave it as it was.
      await touchTicketForPublicReply(tx, ticketId);
    }

    if (input.isPublic && !importMode) await noteAssistStaffActivity(tx, ticketId);

    // The claim. Every predicate is load-bearing:
    //   ticket_id           — cannot attach another ticket's file
    //   org_id              — belt with the RLS braces
    //   comment_id IS NULL  — cannot re-claim an already-attached file
    //   uploaded_by_user_id — cannot claim someone else's upload
    // RETURNING lists the META columns only: `data` (up to 10 MiB of bytea)
    // must never leave the row here (spec D10).
    let claimed: Array<{
      id: string; commentId: string | null; contentType: string;
      byteSize: number; originalFilename: string; createdAt: Date;
    }> = [];
    if (attachmentIds.length > 0) {
      const idList = sql.join(attachmentIds.map((aid) => sql`${aid}::uuid`), sql`, `);
      const result = await tx.execute(sql`
        UPDATE ticket_attachments
           SET comment_id = ${row.id}::uuid, attached_at = now()
         WHERE id IN (${idList})
           AND ticket_id = ${ticketId}::uuid
           AND org_id = ${ticket.orgId}::uuid
           AND comment_id IS NULL
           AND uploaded_by_user_id = ${uploaderId}::uuid
        RETURNING id,
                  comment_id        AS "commentId",
                  content_type      AS "contentType",
                  byte_size         AS "byteSize",
                  original_filename AS "originalFilename",
                  created_at        AS "createdAt"
      `);
      claimed = (Array.isArray(result) ? result : []) as typeof claimed;
      if (claimed.length !== attachmentIds.length) {
        throw new TicketServiceError(
          'One or more attachments could not be attached to this comment',
          409,
          'ATTACHMENT_NOT_CLAIMABLE'
        );
      }
    }

    // #8313 W1 (spec 2026-10-19 §4.3.1): the import claim. The live owner
    // predicate (uploaded_by_user_id = the human) becomes the import's: no
    // uploader, this window's principal, a source id. A NULL uploader never
    // equals a user and a human upload has no origin principal, so neither
    // claim can take the other's rows. The metadata travels as one JSON
    // parameter, however many files the comment has.
    if (importMode && importedAttachments.length > 0) {
      const at = importMode.at.toISOString();
      const metadata = JSON.stringify(importedAttachments.map((a) => ({
        id: a.id, content_type: a.contentType, byte_size: a.byteSize, sha256: a.sha256,
      })));
      const result = await tx.execute(sql`
        UPDATE ticket_attachments AS a
           SET comment_id = ${row.id}::uuid,
               attached_at = ${at}::timestamptz,
               created_at = ${at}::timestamptz,
               content_type = m.content_type,
               byte_size = m.byte_size,
               sha256 = m.sha256,
               migration_window_id = ${importMode.window.id}::uuid
          FROM jsonb_to_recordset(${metadata}::jsonb) AS m(id uuid, content_type varchar(64), byte_size integer, sha256 char(64))
         WHERE a.id = m.id
           AND a.ticket_id = ${ticketId}::uuid
           AND a.org_id = ${ticket.orgId}::uuid
           AND a.comment_id IS NULL
           AND a.uploaded_by_user_id IS NULL
           AND a.origin_principal_id = ${importMode.window.principalId}::uuid
           AND a.import_source_id IS NOT NULL
        RETURNING a.id,
                  a.comment_id        AS "commentId",
                  a.content_type      AS "contentType",
                  a.byte_size         AS "byteSize",
                  a.original_filename AS "originalFilename",
                  a.created_at        AS "createdAt"
      `);
      claimed = (Array.isArray(result) ? result : []) as typeof claimed;
      if (claimed.length !== importedAttachments.length) {
        throw new TicketServiceError(
          'One or more attachments could not be attached to this comment',
          409,
          'ATTACHMENT_NOT_CLAIMABLE'
        );
      }
    }

    return { ticket, comment: row, firstResponseStamped: stamped, attachments: claimed };
  });

  await fx.emitTicketEvent({
    type: 'ticket.commented',
    ticketId,
    orgId: ticket.orgId,
    partnerId: ticket.partnerId ?? null,
    ...actorEventIdentity(actor),
    // W07 (#4176, W00 C8): the notify worker recognises an AI reply by its
    // intent and mails the intent's pinned recipient, without reading the
    // comment.
    payload: { commentId: comment.id, isPublic: input.isPublic, ...(replyIntentId !== null ? { aiReplyIntentId: replyIntentId } : {}) }
  });
  // originPrincipalKind + originPrincipalId let a mirroring consumer skip
  // exactly the comments it authored itself (loop guard for PSA/ITSM syncs,
  // even when several integrations share one partner). Read off the stored
  // row, so the webhook always says what the feed says for this comment.
  await fx.writeTicketOutbox(ticket.orgId, ticketId, 'ticket.commented', {
    commentId: comment.id,
    isPublic: input.isPublic,
    originPrincipalKind: comment.originPrincipalKind,
    originPrincipalId: comment.originPrincipalId,
  });
  // Record the comment id + visibility only — the comment body can carry
  // sensitive/large content, so it stays out of the audit details (matching the
  // sibling pattern of keeping details lean).
  await fx.createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.comment',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { commentId: comment.id, isInternal: !input.isPublic, ...actorAuditDetails(actor) },
    result: 'success'
  });

  return { comment, firstResponseStamped, attachments };
}

/** Postgres unique-violation, however the driver happens to wrap it (mirrors tenantVariables.ts's isUniqueViolation). */
function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '23505') return true;
  return isUniqueViolation((err as { cause?: unknown }).cause);
}

/**
 * P2-4 (#4191): the first real writer of the 6.3 loop-guard columns
 * (`originPrincipalKind` / `agentRunId`) — an AI-authored INTERNAL ticket
 * note. `userId`/`portalUserId` are deliberately null: an ai_agent's identity
 * (`aiAgents.id`) is not a `users.id` row, so writing it into
 * `ticket_comments.user_id` (an FK to `users`) would violate the FK — the
 * agent's display name goes into `authorName` for attribution instead
 * (mirrors `remediationActResolver.ts`'s "never a synthetic users-FK id for
 * an agent actor" precedent).
 *
 * Emits the SAME `ticket.commented` event/outbox row `addTicketComment`
 * does — this does NOT re-trigger the 6.3 helpdesk subscriber's admission
 * loop: the subscriber's loop guard counts a comment as agent activity when
 * its origin is neither 'user' nor 'system' OR its `agent_run_id` is set
 * (`ticketHelpdeskSubscriber.ts`, #13952), and this row satisfies both arms
 * by construction ('ai_agent' plus the run id).
 *
 * A delegate of `addAiTicketNote` with purpose `triage` (#4176 W04).
 */
export async function addAiTriageNote(
  ticketId: string,
  runId: string,
  content: string,
  orgId: string,
  agentName = 'AI Agent',
  // The acting agent (aiAgents.id), stamped as the row's origin principal —
  // the RUN is `agent_run_id`. Null when the caller only knows the run.
  agentId: string | null = null
): Promise<{ comment: { id: string } }> {
  const { comment } = await addAiTicketNote({ ticketId, runId, orgId, content, purpose: 'triage', agentName, agentId });
  return { comment };
}

/**
 * The one writer of AI-authored internal ticket notes (#4176 W04, W00 C7),
 * keyed per (run, purpose): a ticket_work run's `findings` and `result`
 * notes sit beside its ticket's `triage` note.
 *
 * Idempotent per (run, purpose) via
 * `ticket_comments_one_ai_note_per_run_purpose_uq` (partial unique on
 * `(agent_run_id, COALESCE(ai_note_purpose, 'triage'))` WHERE `agent_run_id IS
 * NOT NULL AND origin_principal_kind = 'ai_agent'`): a retry after a partial
 * failure (the caller observed an error but the insert actually committed)
 * returns the EXISTING row for the same purpose, with `created: false`. A
 * legacy AI note with no purpose counts as `triage`.
 *
 * Must run inside a transaction (request or system context): the ticket row
 * lock below needs one.
 */
export async function addAiTicketNote(input: {
  ticketId: string;
  runId: string;
  orgId: string;
  content: string;
  purpose: AiPrivateNotePurpose;
  agentName?: string;
  agentId?: string | null;
}): Promise<{ comment: { id: string }; created: boolean }> {
  const { ticketId, runId, orgId, content, purpose } = input;
  const agentName = input.agentName ?? 'AI Agent';
  const agentId = input.agentId ?? null;
  const ticket = await getTicketOrThrow(ticketId);
  if (ticket.orgId !== orgId) {
    throw new TicketServiceError('Ticket not found', 404);
  }
  // #8972 W0: lock the ticket OUTSIDE the insert's savepoint (a rolled-back
  // savepoint would release it) and re-check the org on the locked row. A
  // concurrent retry then waits here and sees the committed note.
  if ((await lockTicketOrThrow(ticketId)).orgId !== orgId) {
    throw new TicketServiceError('Ticket not found', 404);
  }

  try {
    // #4209 (W03): the insert is wrapped in its own `db.transaction()` — a
    // SAVEPOINT, since this always runs inside the caller's own request/system
    // transaction. Without it the unique-violation recovery below does NOT
    // actually work: postgres.js marks the WHOLE surrounding transaction
    // aborted after a failed statement, so the recovery SELECT throws 25P02
    // ("current transaction is aborted") instead of returning the existing
    // row. PROVEN by aiAgentTicketTriage.integration.test.ts's retry case,
    // which red'd with exactly that error before this savepoint was added —
    // the same discovery postProposalNote's header records, which flagged this
    // function as sharing the unguarded shape.
    const inserted = await db.transaction((tx) => tx.insert(ticketComments).values({
      channel: 'console', authorRole: 'ai_assistant',
      ticketId,
      userId: null,
      portalUserId: null,
      authorName: agentName,
      authorType: 'ai_agent',
      commentType: 'internal',
      content,
      isPublic: false,
      originPrincipalKind: 'ai_agent',
      originPrincipalId: agentId,
      agentRunId: runId,
      aiNotePurpose: purpose
    }).returning({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId }));
    const comment = inserted[0];
    if (!comment) throw new TicketServiceError('Failed to add AI note', 500);

    // #4209 (W03) review: the audit write is FIRST among the post-insert side
    // effects, deliberately. Once the savepoint above commits, the comment row
    // is durable; the three side effects below are not transactional with it.
    // `writeTicketOutbox` is a plain insert that can throw for reasons that are
    // NOT unique violations (FK, connection drop) — and if it ran first, that
    // throw would skip the audit entirely, leaving a committed autonomous
    // comment with no compliance record, while a caller retry would hit the
    // one-note-per-run index and return the existing row as a clean success so
    // nothing ever noticed. Ordering the audit first shrinks that window to
    // nothing: `createAuditLogAsync` never throws (it swallows into its own
    // retry queue + Sentry), so it cannot in turn endanger emit/outbox.
    //
    // `audit_logs.actor_id` is uuid NOT NULL with NO FK, so the RUN id is legal
    // there — and it is the
    // right identifier: it is the thing an operator can open, whose policy
    // snapshot froze the gate that authorised this note. Deliberately NOT the
    // all-zero system sentinel other services use: that would erase the only
    // link back to the authorising run. Deliberately NOT the agent id either —
    // `aiAgents.id` is attribution-only and is not a `users` row, and the run is
    // the narrower, replayable handle (the agent id is reachable from it).
    await createAuditLogAsync({
      orgId: ticket.orgId,
      actorId: runId,
      actorType: 'ai_agent',
      action: 'ticket.comment',
      resourceType: 'ticket',
      resourceId: ticketId,
      details: { commentId: comment.id, agentRunId: runId, aiNotePurpose: purpose, isInternal: true, isPublic: false },
      result: 'success',
      initiatedBy: 'ai'
    });

    await emitTicketEvent({
      type: 'ticket.commented',
      ticketId,
      orgId: ticket.orgId,
      partnerId: ticket.partnerId ?? null,
      actorUserId: null,
      payload: { commentId: comment.id, isPublic: false }
    });
    await writeTicketOutbox(ticket.orgId, ticketId, 'ticket.commented', { commentId: comment.id, isPublic: false, originPrincipalKind: comment.originPrincipalKind, originPrincipalId: comment.originPrincipalId, aiNotePurpose: purpose });

    return { comment, created: true };
  } catch (err) {
    if (isUniqueViolation(err)) {
      // The same (run, purpose) key the unique index is on: a retried
      // findings write must get the findings row back, never the triage row.
      const existing = await db
        .select({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId })
        .from(ticketComments)
        .where(and(
          eq(ticketComments.agentRunId, runId),
          eq(ticketComments.originPrincipalKind, 'ai_agent'),
          sql`coalesce(${ticketComments.aiNotePurpose}, 'triage') = ${purpose}`,
        ))
        .limit(1);
      const row = existing[0];
      if (row) return { comment: row, created: false };
    }
    throw err;
  }
}

/**
 * #4211 (W01) — post an AI proposal's text as an INTERNAL note under the
 * CALLING technician's own identity. Posting is a human act, so this is
 * `originPrincipalKind: 'user'` + `userId: actor.userId` (contrast
 * `addAiTriageNote` directly above, which is the agent writing as itself).
 *
 * `agentRunId` stays NULL on purpose: that column means "an agent run wrote
 * this row", and the helpdesk loop guard ORs on it. The run is recorded in
 * `proposedByRunId` instead (#4211 migration header).
 *
 * `isPublic` is hardcoded false and takes no input — a proposal summary is a
 * private note by definition (`TicketTriageProposal.summary`'s own docstring:
 * "Private-note body"). There is deliberately no public variant here; a
 * customer-facing reply goes through the `reply` DRAFT path (`sendTicketDraft`).
 *
 * Audits the TECHNICIAN as the actor and the run in `details.fromAgentRunId`
 * — audit_logs has one actor column, so dual attribution is actor + details
 * (never a synthetic second actor row).
 */
export async function postProposalNote(
  ticketId: string,
  runId: string,
  content: string,
  actor: TicketActor
): Promise<{ comment: { id: string } }> {
  const ticket = await getTicketOrThrow(ticketId);

  const [run] = await db
    .select({ id: aiAgentRuns.id })
    .from(aiAgentRuns)
    .where(and(eq(aiAgentRuns.id, runId), eq(aiAgentRuns.ticketId, ticketId)))
    .limit(1);
  if (!run) throw new TicketServiceError('Proposal run not found for this ticket', 404);
  // #8972 W0: ticket lock outside the insert's savepoint (see addAiTriageNote).
  await lockTicketOrThrow(ticketId);

  // #4211 review: idempotent per run via ticket_comments_one_proposal_note_per_run_uq
  // (partial unique on proposed_by_run_id WHERE ... AND origin_principal_kind='user')
  // — a retry after a partial failure (the caller observed an error from
  // emitTicketEvent/writeTicketOutbox/createAuditLogAsync below, but the
  // ticket_comments insert had already committed) returns the EXISTING row
  // rather than creating a second, duplicate technician-attributed note.
  //
  // The insert is wrapped in its own `db.transaction()` — a SAVEPOINT, since
  // this function always runs inside the caller's own request/system
  // transaction (withDbAccessContext/withSystemDbAccessContext) — for the
  // SAME reason as clientAiExchange.ts's contact-link insert: postgres.js
  // marks the WHOLE surrounding transaction aborted after any failed
  // statement ("current transaction is aborted, commands ignored until end
  // of transaction block", 25P02). Catching the unique-violation below and
  // then running the recovery SELECT on that same poisoned transaction would
  // itself throw 25P02 — confirmed by a live-Postgres test before this
  // savepoint was added, an unguarded version of this catch block does NOT
  // actually recover. `addAiTriageNote` above predates this discovery and
  // shares the same unguarded shape; out of scope to fix here.
  let comment: { id: string; originPrincipalKind: string; originPrincipalId: string | null };
  let recoveredFromDuplicate = false;
  try {
    const inserted = await db.transaction((tx) =>
      tx.insert(ticketComments).values({
        channel: 'console', authorRole: 'technician',
        ticketId,
        userId: humanUserId(actor, 'Posting a proposal note'),
        authorName: actor.name ?? null,
        authorType: 'internal',
        commentType: 'internal',
        content,
        isPublic: false,
        originPrincipalKind: 'user',
        agentRunId: null,
        proposedByRunId: runId
      }).returning({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId })
    );
    const row = inserted[0];
    if (!row) throw new TicketServiceError('Failed to post proposal note', 500);
    comment = row;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const existing = await db
      .select({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId })
      .from(ticketComments)
      .where(and(eq(ticketComments.proposedByRunId, runId), eq(ticketComments.originPrincipalKind, 'user')))
      .limit(1);
    const row = existing[0];
    if (!row) throw err;
    comment = row;
    recoveredFromDuplicate = true;
  }

  // The side effects below (event/outbox/audit) already fired for the
  // ORIGINAL successful insert — a recovered duplicate must not re-fire them.
  if (!recoveredFromDuplicate) {
    await emitTicketEvent({
      type: 'ticket.commented',
      ticketId,
      orgId: ticket.orgId,
      partnerId: ticket.partnerId ?? null,
      ...actorEventIdentity(actor),
      payload: { commentId: comment.id, isPublic: false }
    });
    await writeTicketOutbox(ticket.orgId, ticketId, 'ticket.commented', { commentId: comment.id, isPublic: false, originPrincipalKind: comment.originPrincipalKind, originPrincipalId: comment.originPrincipalId });
    await createAuditLogAsync({
      orgId: ticket.orgId,
      actorId: humanUserId(actor, 'Posting a proposal note'),
      actorType: 'user',
      action: 'ticket.comment',
      resourceType: 'ticket',
      resourceId: ticketId,
      details: { commentId: comment.id, isInternal: true, fromAgentRunId: runId },
      result: 'success',
      initiatedBy: 'ai'
    });
  }

  return { comment };
}

export interface AiFieldUpdateSpec<T> {
  value: T;
  /** The value the caller last observed — the CAS predicate's comparison target. */
  expectedCurrent: T | null;
}

export interface ApplyAiFieldUpdatesInput {
  categoryId?: AiFieldUpdateSpec<string>;
  priority?: AiFieldUpdateSpec<'low' | 'normal' | 'high' | 'urgent'>;
}

export type AiFieldUpdateOutcome =
  | { applied: true }
  | { applied: false; skipped: 'human_set' | 'concurrent_change' };

/**
 * P2-4 (#4191): the AI-triage release-path counterpart to `updateTicketFields`
 * — CAS-guarded so an autonomous write can never clobber a field a human has
 * since touched, or one that changed concurrently since the caller last
 * observed it. One UPDATE, per-field `CASE WHEN <value unchanged since
 * expectedCurrent> AND <no human stamp on this field> AND <new value actually
 * differs> THEN <new value> ELSE <current value> END` — the CAS predicate is
 * evaluated by Postgres against the row under the UPDATE's own row lock, so
 * this is atomic without a separate `SELECT ... FOR UPDATE`. `field_provenance` is stamped to
 * 'ai_agent' with the SAME predicate, so a skipped field's provenance is left
 * exactly as it was (see `updateTicketFields`'s "AI writes never overwrite a
 * 'user' stamp" contract this implements).
 *
 * The predicate also requires the write to be a REAL change
 * (`<column> IS DISTINCT FROM <new value>`, #4466). The CAS half only proves
 * the field has not MOVED since the caller observed it, so without this an AI
 * that merely re-asserts the value already on the ticket satisfied the
 * predicate and stamped 'ai_agent' anyway — silently taking ownership of a
 * value a human had set through a path that left no provenance entry (an
 * absent stamp COALESCEs to '' and sails past the `<> 'user'` guard). The
 * guard sits in the shared predicate rather than only on the provenance arm so
 * the stamp and the field write can never drift apart; on the value arm it is
 * a no-op by construction, since writing a column the value it already holds
 * changes nothing. This mirrors the human path, where `updateTicketFields`
 * likewise stamps only the fields its own diff found changed.
 *
 * Read `applied: true` as "the field HOLDS the proposed value now", NOT as
 * "this call wrote it" — the outcome is derived from the RETURNING row, which
 * cannot distinguish a write from a field that already agreed. So a same-value
 * confirmation reports `applied: true` having written and stamped nothing, and
 * so does one against a field already stamped 'user' that happens to hold the
 * proposed value. Anything asking "did the AI take ownership of this field?"
 * must read `field_provenance`, never this flag.
 *
 * `categoryId`'s value is validated against `ticket_categories` for the
 * ticket's PARTNER before the UPDATE runs — a cross-partner categoryId must
 * fail closed exactly like the human `update_fields` path
 * (`assertCategoryInPartner`), not silently write an orphaned id.
 */
export async function applyAiFieldUpdates(
  ticketId: string,
  orgId: string,
  updates: ApplyAiFieldUpdatesInput,
  runId: string
): Promise<Partial<Record<'categoryId' | 'priority', AiFieldUpdateOutcome>>> {
  // Reserved for forthcoming audit/observability wiring — not written
  // anywhere yet (no brief-specified writer, and attributing an audit row
  // correctly needs the run's agentId, which this signature doesn't carry;
  // see the task report's Concerns).
  void runId;

  if (!updates.categoryId && !updates.priority) return {};

  const [ticket] = await db
    .select({
      id: tickets.id,
      orgId: tickets.orgId,
      partnerId: tickets.partnerId,
      // #6691 SLA restamp inputs.
      categoryId: tickets.categoryId,
      priority: tickets.priority,
      status: tickets.status,
      firstResponseAt: tickets.firstResponseAt,
      workKind: tickets.workKind,
      responseSlaMinutes: tickets.responseSlaMinutes,
      resolutionSlaMinutes: tickets.resolutionSlaMinutes,
      fieldProvenance: tickets.fieldProvenance,
      // #8973 deadline inputs for the restamp below.
      createdAt: tickets.createdAt,
      slaPausedAt: tickets.slaPausedAt,
      slaPausedBusinessMinutes: tickets.slaPausedBusinessMinutes,
      resolvedAt: tickets.resolvedAt,
      slaBreachReason: tickets.slaBreachReason,
      slaCalendarRevisionId: tickets.slaCalendarRevisionId,
    })
    .from(tickets)
    .where(and(eq(tickets.id, ticketId), eq(tickets.orgId, orgId)))
    .limit(1);
  if (!ticket) {
    throw new TicketServiceError('Ticket not found', 404);
  }

  let newCategory: Awaited<ReturnType<typeof assertCategoryInPartner>> | null = null;
  if (updates.categoryId) {
    newCategory = await assertCategoryInPartner(updates.categoryId.value, await resolveTicketPartnerId(ticket));
  }

  // Three conjuncts, and all three are load-bearing: the CAS half (the value
  // has not moved since the caller observed it), the human-stamp guard, and
  // the real-change guard (#4466 — an AI re-asserting the value already on
  // the ticket must not take ownership of it; see the doc block above).
  const categoryCond = updates.categoryId
    ? sql`(${tickets.categoryId} IS NOT DISTINCT FROM ${updates.categoryId.expectedCurrent} AND ${provenanceNotHumanSql('categoryId')} AND ${tickets.categoryId} IS DISTINCT FROM ${updates.categoryId.value}::uuid)`
    : null;
  const priorityCond = updates.priority
    ? sql`(${tickets.priority} IS NOT DISTINCT FROM ${updates.priority.expectedCurrent} AND ${provenanceNotHumanSql('priority')} AND ${tickets.priority} IS DISTINCT FROM ${updates.priority.value}::ticket_priority)`
    : null;

  const setClause: Record<string, unknown> = { updatedAt: new Date() };
  if (categoryCond) {
    setClause.categoryId = sql`CASE WHEN ${categoryCond} THEN ${updates.categoryId!.value}::uuid ELSE ${tickets.categoryId} END`;
  }
  if (priorityCond) {
    setClause.priority = sql`CASE WHEN ${priorityCond} THEN ${updates.priority!.value}::ticket_priority ELSE ${tickets.priority} END`;
  }

  const provenanceParts = [
    categoryCond ? sql`CASE WHEN ${categoryCond} THEN '{"categoryId":"ai_agent"}'::jsonb ELSE '{}'::jsonb END` : null,
    priorityCond ? sql`CASE WHEN ${priorityCond} THEN '{"priority":"ai_agent"}'::jsonb ELSE '{}'::jsonb END` : null,
  ].filter((part): part is NonNullable<typeof part> => part !== null);
  if (provenanceParts.length > 0) {
    setClause.fieldProvenance = sql.join([sql`${tickets.fieldProvenance}`, ...provenanceParts], sql` || `);
  }

  // #8972 W1: the ticket row lock (the UPDATE below would take it anyway) so
  // the tombstone guard runs under it: an AI never edits a merged ticket.
  await lockTicketOrThrow(ticketId);
  const [after] = await db
    .update(tickets)
    .set(setClause)
    .where(and(eq(tickets.id, ticketId), eq(tickets.orgId, orgId)))
    .returning({ categoryId: tickets.categoryId, priority: tickets.priority, fieldProvenance: tickets.fieldProvenance });

  if (!after) {
    throw new TicketServiceError('Ticket was modified concurrently', 409, 'CONCURRENT_MODIFICATION');
  }

  const result: Partial<Record<'categoryId' | 'priority', AiFieldUpdateOutcome>> = {};
  if (updates.categoryId) {
    result.categoryId = after.categoryId === updates.categoryId.value
      ? { applied: true }
      : { applied: false, skipped: isHumanAuthoritativeProvenance(after.fieldProvenance?.categoryId) ? 'human_set' : 'concurrent_change' };
  }
  if (updates.priority) {
    result.priority = after.priority === updates.priority.value
      ? { applied: true }
      : { applied: false, skipped: isHumanAuthoritativeProvenance(after.fieldProvenance?.priority) ? 'human_set' : 'concurrent_change' };
  }

  // #6691 — the AI-triage path categorises exactly the email / add-in / chat
  // tickets that arrive uncategorised on the default SLA, so it restamps under
  // the same rule as updateTicketFields: only a field this call reports
  // applied AND that actually moved (`applied` alone also covers "already held
  // the value"), only while unanswered and not resolved/closed, never over a
  // 'user'-stamped target, never stamping provenance itself. Breach columns
  // are left untouched. This path emits no feed/event for its own field writes
  // today, so the restamp adds none either.
  const categoryMoved = result.categoryId?.applied === true && (after.categoryId ?? null) !== (ticket.categoryId ?? null);
  const priorityMoved = result.priority?.applied === true && after.priority !== ticket.priority;
  if ((categoryMoved || priorityMoved) && slaRestampAllowed(ticket)) {
    const category = after.categoryId == null
      ? null
      : after.categoryId === updates.categoryId?.value
        ? newCategory
        : await readTicketCategory(after.categoryId);
    const targets = await resolveEffectiveSlaTargetsForTicket({
      orgId: ticket.orgId,
      partnerId: await resolveTicketPartnerId(ticket),
      priority: after.priority,
      category,
      workKind: ticket.workKind,
    });
    const restamp = computeSlaRestamp({ ...ticket, fieldProvenance: after.fieldProvenance }, targets);
    const restampFields = SLA_TARGET_FIELDS.filter((field) => field in restamp);
    if (restampFields.length > 0) {
      const restampSet: Record<string, unknown> = {};
      for (const field of restampFields) {
        // The 'user' guard and the gate are re-checked in SQL against the row
        // under the UPDATE's own lock, so a concurrent human override or first
        // response between the read above and this write wins.
        restampSet[field] = sql`CASE WHEN ${provenanceNotHumanSql(field)} THEN ${restamp[field] ?? null}::integer ELSE ${tickets[field]} END`;
      }
      // #8973 W3: a restamped target's deadlines follow it under the SAME
      // guard, so a target kept by a concurrent human override keeps its
      // deadline too. The WHERE below already pins "no first response, not
      // resolved/closed"; a stamped breach freezes its arm (one-shot rule).
      const deadlines = computeSlaDeadlines({
        ...slaClockRowOf({ ...ticket, firstResponseAt: null }),
        responseSlaMinutes: 'responseSlaMinutes' in restamp ? restamp.responseSlaMinutes ?? null : ticket.responseSlaMinutes,
        resolutionSlaMinutes: 'resolutionSlaMinutes' in restamp ? restamp.resolutionSlaMinutes ?? null : ticket.resolutionSlaMinutes,
      }, await loadTicketCalendar(db, ticket.slaCalendarRevisionId));
      const deadlineColumns = {
        responseSlaMinutes: ['responseDueAt', 'responseWarnAt'],
        resolutionSlaMinutes: ['resolutionDueAt', 'resolutionWarnAt'],
      } as const;
      for (const field of restampFields) {
        const arm = field === 'responseSlaMinutes' ? 'response' : 'resolution';
        for (const column of deadlineColumns[field]) {
          if (!(column in deadlines)) continue;
          restampSet[column] = sql`CASE WHEN ${provenanceNotHumanSql(field)}
            AND NOT (${arm} = ANY(string_to_array(COALESCE(${tickets.slaBreachReason}, ''), ',')))
            THEN ${deadlines[column]?.toISOString() ?? null}::timestamp ELSE ${tickets[column]} END`;
        }
      }
      await db
        .update(tickets)
        .set(restampSet)
        .where(and(
          eq(tickets.id, ticketId),
          eq(tickets.orgId, orgId),
          isNull(tickets.firstResponseAt),
          notInArray(tickets.status, [...SLA_RESTAMP_CLOSED_STATUSES]),
          // Still on the inputs the targets were resolved from.
          sql`${tickets.categoryId} IS NOT DISTINCT FROM ${after.categoryId}::uuid`,
          eq(tickets.priority, after.priority),
          // #8973: the deadlines above were computed from this pause total;
          // a pause that ended in between would make them stale.
          eq(tickets.slaPausedBusinessMinutes, ticket.slaPausedBusinessMinutes),
        ));
    }
  }
  return result;
}

// Task A10 (#4191) — human draft routes (list / send / discard)

export interface ActiveTicketDraftRow {
  id: string;
  kind: 'reply' | 'resolution_note';
  content: string;
  /**
   * W07 (#4176): the technician's saved edit, NULL when there is none. A
   * pending AI reply offer pins `editedBody ?? content`, so a card shows that.
   */
  editedBody: string | null;
  createdAt: Date;
  runId: string | null;
  /** W01 (#4176): reply drafts written after W01; NULL otherwise. */
  replyClass: TicketReplyClass | null;
}

/**
 * The active drafts for a ticket (at most one per `kind` —
 * `ticket_drafts_active_uq`). `runId` is a bare link to the producing
 * `ai_agent_runs` row (the run-detail page), never the run's own outcome.
 */
export async function listActiveTicketDrafts(ticketId: string): Promise<ActiveTicketDraftRow[]> {
  return db
    .select({
      id: ticketDrafts.id,
      kind: ticketDrafts.kind,
      content: ticketDrafts.content,
      editedBody: ticketDrafts.editedBody,
      createdAt: ticketDrafts.createdAt,
      runId: ticketDrafts.runId,
      replyClass: ticketDrafts.replyClass,
    })
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.ticketId, ticketId), eq(ticketDrafts.state, 'active')))
    .orderBy(desc(ticketDrafts.createdAt))
    // Defensive bound only — ticket_drafts_active_uq caps this at one active
    // row per (ticketId, kind), and there are two kinds, so the real result
    // is never more than 2 rows.
    .limit(10);
}

/**
 * Post a `reply`-kind draft as a PUBLIC comment under the CALLING
 * technician's own identity — sending is a human act, so this is
 * `originPrincipalKind: 'user'` and `userId: actor.userId`, never an
 * AI-attributed row (contrast `addAiTriageNote`). `content` overrides the
 * draft's stored text when the technician edited it before sending;
 * otherwise the draft's own content is posted verbatim.
 *
 * `SELECT ... FOR UPDATE` locks the draft row for the rest of this
 * transaction: a concurrent second send/discard call blocks on the same row
 * until this one commits or rolls back, then observes the now-committed
 * `state` — so a double-send under a race is a clean 409 with ZERO duplicate
 * comments, never two racing inserts. The final CAS `UPDATE ... WHERE
 * state='active'` is defense-in-depth (unreachable while the lock above
 * holds, since nothing else in this same transaction can have changed the
 * row) rather than the load-bearing guard.
 */
export async function sendTicketDraft(
  ticketId: string,
  draftId: string,
  content: string | undefined,
  actor: TicketActor
): Promise<{ comment: { id: string }; firstResponseStamped: boolean }> {
  const ticket = await getTicketOrThrow(ticketId);

  const [draft] = await db
    .select()
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.ticketId, ticketId)))
    .limit(1)
    .for('update');
  if (!draft) throw new TicketServiceError('Draft not found', 404);
  if (draft.kind !== 'reply') {
    throw new TicketServiceError('Only reply drafts can be sent — a resolution-note draft is consumed by resolving the ticket', 409);
  }
  if (draft.state !== 'active') {
    throw new TicketServiceError('Draft is no longer active', 409);
  }
  // #8972 W1: the ticket row after the draft (a pre-ticket child in the #3778
  // order), so the tombstone guard runs under the lock a merge also takes.
  // A merge deletes the source's drafts first, so this only trips on a draft
  // written after the merge's draft read; it must still never post there.
  await lockTicketOrThrow(ticketId);

  const body = content && content.trim().length > 0 ? content : draft.content;

  const inserted = await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'technician',
    ticketId,
    userId: humanUserId(actor, 'Sending an AI draft'),
    authorName: actor.name ?? null,
    authorType: 'internal',
    commentType: 'comment',
    content: body,
    isPublic: true,
    originPrincipalKind: 'user',
    // W01 (#4176): which draft this comment was sent from.
    sourceDraftId: draft.id,
  }).returning({ id: ticketComments.id, originPrincipalKind: ticketComments.originPrincipalKind, originPrincipalId: ticketComments.originPrincipalId });
  const comment = inserted[0];
  if (!comment) throw new TicketServiceError('Failed to send draft', 500);

  // W01 (#4176): the outcome is stamped in the same statement as the state
  // change. `body` is what was posted, so a trimmed or CRLF round-trip of an
  // untouched draft is still sent_unedited.
  const consumedBy = humanUserId(actor, 'Sending an AI draft');
  const consumedAt = new Date();
  const { outcome, editSimilarity } = classifyDraftSend(draft.content, body);
  const consumed = await db
    .update(ticketDrafts)
    .set({
      state: 'consumed', consumedBy, consumedAt,
      outcome, outcomeBy: consumedBy, outcomeAt: consumedAt, editSimilarity,
    })
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.state, 'active')))
    .returning({ id: ticketDrafts.id });
  if (consumed.length === 0) {
    throw new TicketServiceError('Draft was already consumed', 409);
  }

  // Same first-PUBLIC-response stamping rule as addTicketComment (W06:
  // countsAsFirstResponse; this row is the technician's own send, so it counts).
  let firstResponseStamped = false;
  if (await shouldStampLiveFirstResponse(db, ticket, { isPublic: true, originPrincipalKind: comment.originPrincipalKind })) {
    const respondedAt = new Date();
    await db.update(tickets)
      .set({
        firstResponseAt: respondedAt,
        updatedAt: respondedAt,
        // #8973: the response deadline freezes in the same statement.
        ...freezeResponse(slaClockRowOf(ticket), await loadTicketCalendar(db, ticket.slaCalendarRevisionId), respondedAt),
      })
      .where(eq(tickets.id, ticketId));
    firstResponseStamped = true;
  } else {
    await touchTicketForPublicReply(db, ticketId);
  }

  await emitTicketEvent({
    type: 'ticket.commented',
    ticketId,
    orgId: ticket.orgId,
    partnerId: ticket.partnerId ?? null,
    ...actorEventIdentity(actor),
    payload: { commentId: comment.id, isPublic: true }
  });
  await writeTicketOutbox(ticket.orgId, ticketId, 'ticket.commented', {
    commentId: comment.id,
    isPublic: true,
    originPrincipalKind: comment.originPrincipalKind,
    originPrincipalId: comment.originPrincipalId,
    // #4177: the consumed AI reply draft, for the time-entry proposal.
    ...aiDraftOutboxClaim({ id: draft.id, runId: draft.runId ?? null }, 'draft_sent'),
  });
  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.comment',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { commentId: comment.id, isInternal: false, fromAiDraft: draftId },
    result: 'success'
  });

  return { comment, firstResponseStamped };
}

/**
 * CAS `active -> discarded`. Distinguishes "no such draft for this ticket"
 * (404) from "found, but no longer active" (409) via a plain read before the
 * CAS write — the write's own `WHERE state='active'` is what actually
 * enforces the transition against a concurrent racer.
 */
export async function discardTicketDraft(
  ticketId: string,
  draftId: string,
  actor: TicketActor,
): Promise<{ id: string }> {
  // #8972 W1: the draft is locked FIRST (a pre-ticket child, #3778 order),
  // then the ticket row for the tombstone guard, then the CAS below.
  const [draft] = await db
    .select({ id: ticketDrafts.id, state: ticketDrafts.state })
    .from(ticketDrafts)
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.ticketId, ticketId)))
    .limit(1)
    .for('update');
  if (!draft) throw new TicketServiceError('Draft not found', 404);
  if (draft.state !== 'active') {
    throw new TicketServiceError('Draft is no longer active', 409);
  }
  await lockTicketOrThrow(ticketId);

  // W01 (#4176): a non-user actor is recorded with no person, not refused,
  // so no caller that discards today starts failing.
  const updated = await db
    .update(ticketDrafts)
    .set({
      state: 'discarded',
      outcome: 'discarded',
      outcomeBy: actor.kind === 'user' ? actor.userId : null,
      outcomeAt: new Date(),
    })
    .where(and(eq(ticketDrafts.id, draftId), eq(ticketDrafts.state, 'active')))
    .returning({ id: ticketDrafts.id });
  const row = updated[0];
  if (!row) {
    throw new TicketServiceError('Draft was already consumed or discarded', 409);
  }
  return row;
}

// Task 8 — Alert linking

/** Maps alert severity to ticket priority. Exported for use by AI tools and routes. */
export const SEVERITY_TO_PRIORITY: Record<string, 'low' | 'normal' | 'high' | 'urgent'> = {
  critical: 'urgent',
  high: 'high',
  medium: 'normal',
  low: 'low',
  info: 'low'
};

export async function linkAlertToTicket(
  ticketId: string,
  alertId: string,
  actor: TicketActor,
  linkType: 'created_from' | 'attached' | 'auto' = 'attached'
) {
  const ticket = await getTicketOrThrow(ticketId);
  const alertRows = await db.select().from(alerts).where(eq(alerts.id, alertId)).limit(1);
  const alert = alertRows[0];
  if (!alert) throw new TicketServiceError('Alert not found', 404);
  if (alert.orgId !== ticket.orgId) {
    throw new TicketServiceError('Alert and ticket must belong to the same organization', 400);
  }
  // #8972 W0: ticket row lock, then the same-org check again on the locked row.
  if ((await lockTicketOrThrow(ticketId)).orgId !== alert.orgId) {
    throw new TicketServiceError('Alert and ticket must belong to the same organization', 400);
  }

  // Idempotent insert: if the link already exists, onConflictDoNothing returns an empty array.
  const inserted = await db.insert(ticketAlertLinks).values({
    ticketId,
    orgId: ticket.orgId,
    alertId,
    linkType,
    createdBy: actorUserFk(actor)
  }).onConflictDoNothing().returning();

  if (inserted.length === 0) {
    throw new TicketServiceError('Alert is already linked to this ticket', 409);
  }

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'system',
    content: `Linked alert: ${alert.title ?? alertId}`,
    isPublic: false,
    newValue: alertId
  });

  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.alert_link',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { alertId },
    result: 'success'
  });

  return inserted[0];
}

export async function unlinkAlertFromTicket(ticketId: string, alertId: string, actor: TicketActor) {
  const ticket = await getTicketOrThrow(ticketId);
  // #8972 W0: ticket first. Deleting the link first and then writing the feed
  // comment (whose trigger updates the ticket) deadlocked against a
  // ticket-first writer of the same link.
  await lockTicketOrThrow(ticketId);
  const deleted = await db.delete(ticketAlertLinks).where(
    and(eq(ticketAlertLinks.ticketId, ticketId), eq(ticketAlertLinks.alertId, alertId))
  ).returning();

  if (deleted.length === 0) {
    throw new TicketServiceError('Alert link not found', 404);
  }

  await db.insert(ticketComments).values({
    channel: 'console', authorRole: 'system',
    ticketId,
    ...actorAuthorFields(actor),
    commentType: 'system',
    content: 'Unlinked alert',
    isPublic: false,
    oldValue: alertId
  });

  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.alert_unlink',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { alertId },
    result: 'success'
  });
  return { ticketId, alertId, orgId: ticket.orgId };
}

export async function createTicketFromAlert(
  alertId: string,
  actor: TicketActor,
  overrides: Partial<Pick<CreateTicketInput, 'subject' | 'description' | 'categoryId' | 'priority' | 'assigneeId'>> = {}
) {
  const alertRows = await db.select().from(alerts).where(eq(alerts.id, alertId)).limit(1);
  const alert = alertRows[0];
  if (!alert) throw new TicketServiceError('Alert not found', 404);

  const ticket = await createTicket({
    orgId: alert.orgId,
    // Text copied from the alert shows endpoints as scheme + host (#7920);
    // a subject or description the user supplied is kept as typed.
    subject: overrides.subject ?? scrubAlertText(alert.title, alert.context) ?? `Alert ${alertId}`,
    description: overrides.description ?? scrubAlertText(alert.message, alert.context) ?? undefined,
    deviceId: alert.deviceId ?? undefined,
    // W03: the alert chose the device; a trusted link (W00 C5).
    deviceLinkSource: 'alert',
    categoryId: overrides.categoryId,
    priority: overrides.priority ?? SEVERITY_TO_PRIORITY[alert.severity ?? ''] ?? 'normal',
    assigneeId: overrides.assigneeId,
    source: 'alert'
  }, actor);

  try {
    await linkAlertToTicket(ticket.id, alertId, actor, 'created_from');
  } catch (err) {
    throw new Error(
      `Ticket ${ticket.internalNumber} created but alert link failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return ticket;
}

// ─── Comment mutation primitives (Phase 6a) ───────────────────────────────────

/**
 * System-generated comment types that may never be edited or deleted by users.
 */
export const SYSTEM_COMMENT_TYPES = new Set(['status_change', 'assignment', 'time_entry', 'system']);

/**
 * #9960: true for any row Breeze wrote rather than a person — a system comment
 * TYPE, or a system-authored note that uses an ordinary type (the deliverable
 * instructions / awaiting-evidence / auto-evidence notes are commentType
 * 'internal' with authorType 'system' and originPrincipalKind 'system').
 * Such rows have no author to own them, so `canManageAny` must not unlock them.
 */
export function isSystemAuthoredComment(comment: {
  commentType: string;
  authorType?: string | null;
  originPrincipalKind?: string | null;
}): boolean {
  return SYSTEM_COMMENT_TYPES.has(comment.commentType)
    || comment.authorType === 'system'
    || comment.originPrincipalKind === 'system';
}

async function loadCommentWithTicket(commentId: string) {
  const rows = await db
    .select()
    .from(ticketComments)
    .where(eq(ticketComments.id, commentId))
    .limit(1);
  const comment = rows[0];
  if (!comment) throw new TicketServiceError('Comment not found', 404);
  const ticket = await getTicketOrThrow(comment.ticketId);
  return { comment, ticket };
}

function assertCommentEditable(
  comment: typeof ticketComments.$inferSelect,
  actor: TicketActor,
  canManageAny: boolean,
  mode: 'edit' | 'delete'
) {
  if (isSystemAuthoredComment(comment)) {
    throw new TicketServiceError('System-generated entries cannot be edited or deleted', 409, 'SYSTEM_COMMENT_READ_ONLY');
  }
  if (comment.deletedAt) {
    throw new TicketServiceError('Comment already deleted', 409);
  }
  // W06 (#4176): a sent AI reply is exactly the text a person approved; the
  // database guard freezes it too. A soft delete changes only deleted_at and
  // stays allowed.
  if (mode === 'edit' && comment.replyIntentId !== null && comment.replyIntentId !== undefined) {
    throw new TicketServiceError('A sent AI reply cannot be edited', 409, 'AI_REPLY_IMMUTABLE');
  }
  const isAuthor = actorOwnsComment(actor, comment);
  if (!isAuthor && !canManageAny) {
    throw new TicketServiceError('You can only edit or delete your own comments', 403);
  }
}

/**
 * #8972 W0 lock order for a comment edit or delete: the ticket row FIRST, then
 * the comment row, then re-check on the locked rows what
 * loadCommentWithTicket read unlocked. Locking the comment first deadlocked
 * (40P01) against any ticket-first writer of the same comment: the UPDATE's
 * feed trigger (breeze_ticket_comments_touch_parent_feed) then waits on the
 * ticket while holding the comment.
 *
 * The re-checks keep today's answers: a missing ticket is 404 'Ticket not
 * found', a missing comment or one now on another ticket is 404 'Comment not
 * found' (indistinguishable from missing), and assertCommentEditable runs
 * again on the locked row.
 */
async function lockCommentForWrite(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  commentId: string,
  ticketId: string,
  actor: TicketActor,
  canManageAny: boolean,
  mode: 'edit' | 'delete'
) {
  const lockedTicket = await lockTicketForWrite(tx, ticketId);
  if (!lockedTicket) throw new TicketServiceError('Ticket not found', 404);
  // #8972 W1: a tombstone's comments (the merge's own notes) are read-only.
  assertTicketNotMerged(lockedTicket);
  const [locked] = await tx
    .select()
    .from(ticketComments)
    .where(eq(ticketComments.id, commentId))
    .limit(1)
    .for('update');
  if (!locked || locked.ticketId !== ticketId) throw new TicketServiceError('Comment not found', 404);
  assertCommentEditable(locked, actor, canManageAny, mode);
  if (actor.kind === 'portal_user') {
    // The portal customer's own-reply window, checked again on the locked
    // rows. Every comment insert takes this ticket row (its feed trigger
    // updates it), so a reply either committed before this point and is seen
    // here, or waits until this write commits.
    if (locked.portalUserId !== actor.portalUserId) throw new TicketServiceError('Comment not found', 404);
    if (await hasLaterNonCustomerComment(tx, ticketId, locked.createdAt)) {
      throw new TicketServiceError('Support has already responded to this reply', 409, 'STAFF_REPLIED');
    }
  }
  return locked;
}

export async function editTicketComment(
  commentId: string,
  input: { content: string },
  actor: TicketActor,
  opts: { canManageAny: boolean; expectedTicketId?: string }
) {
  const { comment, ticket } = await loadCommentWithTicket(commentId);
  // Defense-in-depth: reject comment/ticket id mismatch before any
  // existence-revealing check so the response is indistinguishable from missing.
  if (opts.expectedTicketId !== undefined && comment.ticketId !== opts.expectedTicketId) {
    throw new TicketServiceError('Comment not found', 404);
  }
  assertCommentEditable(comment, actor, opts.canManageAny, 'edit');

  const { previousContent, row } = await db.transaction(async (tx) => {
    const locked = await lockCommentForWrite(tx, commentId, comment.ticketId, actor, opts.canManageAny, 'edit');
    const updated = await tx
      .update(ticketComments)
      .set({ content: input.content, editedAt: new Date() })
      .where(eq(ticketComments.id, commentId))
      .returning();
    return { previousContent: locked.content, row: updated[0] };
  });
  if (!row) throw new TicketServiceError('Comment not found', 404);

  // NOTE: no emitTicketEvent here — emitting 'ticket.commented' on an edit
  // would re-trigger the notify worker's "new reply" email to the portal
  // requester. The web UI re-fetches via load({background:true}) after edit.
  // A future 'ticket.comment_edited' event type can be added when automation
  // consumers need it.
  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.comment.edit',
    resourceType: 'ticket',
    resourceId: ticket.id,
    details: { commentId, previousContent },
    result: 'success'
  });
  return row;
}

export async function deleteTicketComment(
  commentId: string,
  actor: TicketActor,
  opts: { canManageAny: boolean; expectedTicketId?: string }
) {
  const { comment, ticket } = await loadCommentWithTicket(commentId);
  // Defense-in-depth: reject comment/ticket id mismatch before any
  // existence-revealing check so the response is indistinguishable from missing.
  if (opts.expectedTicketId !== undefined && comment.ticketId !== opts.expectedTicketId) {
    throw new TicketServiceError('Comment not found', 404);
  }
  assertCommentEditable(comment, actor, opts.canManageAny, 'delete');

  const { previousContent, deleted } = await db.transaction(async (tx) => {
    const locked = await lockCommentForWrite(tx, commentId, comment.ticketId, actor, opts.canManageAny, 'delete');
    const rows = await tx
      .update(ticketComments)
      .set({ deletedAt: new Date() })
      .where(eq(ticketComments.id, commentId))
      .returning();
    return { previousContent: locked.content, deleted: rows };
  });
  if (deleted.length === 0) {
    throw new TicketServiceError('Comment not found or already deleted', 409);
  }

  // NOTE: no emitTicketEvent here — emitting 'ticket.commented' on a delete
  // would send a ghost "new reply" email to the portal requester. The web UI
  // re-fetches via load({background:true}) after delete.
  // A future 'ticket.comment_deleted' event type can be added when automation
  // consumers need it.
  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.comment.delete',
    resourceType: 'ticket',
    resourceId: ticket.id,
    details: { commentId, previousContent },
    result: 'success'
  });
  return { id: commentId };
}

// ─── Soft-delete / restore (Phase 6, issue #2140) ─────────────────────────────

/**
 * Soft-delete a ticket. Stamps deleted_at/deleted_by so the ticket drops out of
 * every staff/portal list, stats count, and by-id mutation (getScopedTicketOr404
 * excludes deleted rows by default), while the row is preserved for audit and
 * admin restore. Deliberately emits NO ticket lifecycle event — deletion must
 * not send a portal notification (mirrors deleteTicketComment). Re-deleting an
 * already-deleted ticket is a 409 so a double-click can't overwrite deleted_by.
 * Gated at the route on tickets:manage.
 */
export async function softDeleteTicket(ticketId: string, actor: TicketActor): Promise<{ id: string }> {
  // deleted_by is a users FK and delete stays a human, tickets:manage action.
  const deletedBy = humanUserId(actor, 'Deleting a ticket');
  const ticket = await getTicketOrThrow(ticketId);
  if (ticket.deletedAt) throw new TicketServiceError('Ticket already deleted', 409);

  const now = new Date();
  const deleted = await db
    .update(tickets)
    .set({ deletedAt: now, deletedBy, updatedAt: now })
    .where(and(eq(tickets.id, ticketId), isNull(tickets.deletedAt)))
    .returning({ id: tickets.id });
  // CAS on deleted_at IS NULL: an empty result means we lost a race to a
  // concurrent delete — report it rather than emit a second audit entry.
  if (deleted.length === 0) throw new TicketServiceError('Ticket already deleted', 409);

  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.delete',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { ticketNumber: ticket.ticketNumber, subject: ticket.subject, status: ticket.status },
    result: 'success'
  });
  return { id: ticketId };
}

/**
 * Restore a soft-deleted ticket. Clears deleted_at/deleted_by. Restoring a
 * ticket that isn't deleted is a 409 (nothing to restore). Audited as
 * ticket.restore. Gated at the route on tickets:manage.
 */
export async function restoreTicket(ticketId: string, actor: TicketActor): Promise<typeof tickets.$inferSelect> {
  // Restore is the inverse of soft delete and, like it, a human tickets:manage
  // action (design doc §3.4) — no machine actor may undo a deletion.
  humanUserId(actor, 'Restoring a ticket');
  const ticket = await getTicketOrThrow(ticketId);
  if (!ticket.deletedAt) throw new TicketServiceError('Ticket is not deleted', 409);
  // #8972 W1: a tombstone cannot be restored (spec §3.2); checked under the lock.
  await lockTicketOrThrow(ticketId);

  const [updated] = await db
    .update(tickets)
    .set({ deletedAt: null, deletedBy: null, updatedAt: new Date() })
    .where(and(eq(tickets.id, ticketId), sql`${tickets.deletedAt} IS NOT NULL`))
    .returning();
  if (!updated) throw new TicketServiceError('Ticket is not deleted', 409);

  // No emitTicketEvent here (restore never had a legacy-queue event — the
  // notify worker has no ticket.restored branch). The outbox row is new for
  // this PR: it exists purely so the durable-subscriber path (Task 3) and any
  // future consumer can observe a restore, mirroring the other 5 sites.
  await writeTicketOutbox(ticket.orgId, ticketId, 'ticket.restored');

  await createAuditLogAsync({
    orgId: ticket.orgId,
    ...actorAuditIdentity(actor),
    action: 'ticket.restore',
    resourceType: 'ticket',
    resourceId: ticketId,
    details: { ticketNumber: ticket.ticketNumber, subject: ticket.subject },
    result: 'success'
  });
  return updated;
}

// ─── Org re-assignment (Phase 6a) ─────────────────────────────────────────────

// Child tables that denormalize org_id and reference a ticket, and the ORDER
// this transaction must lock them in. Both the list and its order — including
// which tables are deliberately absent (ticket_comments, invoice_lines) and
// why — live in services/ticketOrgMoveLockOrder.ts, because the order is a
// contract shared with the device-move path (routes/devices/moveOrg.ts,
// CUSTOM_ORG_REWRITE_TABLES) rather than a local choice: the two movers reach
// overlapping rows and deadlock with 40P01 if they disagree (#4657).
// ticketOrgMoveLockOrder.test.ts fails on drift.
//
// ticket_email_links (#4643) is included: cross-channel email<->ticket
// link/idempotency rows denormalize org_id from their ticket (shape 1, FORCE
// RLS) and have no device_id — same shape as ticket_attachments. Appended
// last, after ticket_attachments, on both axes.
// findTicketInPartner / findTicketIdsByMessageIds (threadMatcher.ts) resolve
// inbound-email threading by (partner_id, message_id) under a system context
// and take tenancy from the live tickets.org_id, never from this row's
// org_id, so re-stamping it here does not touch the idempotency contract.

/**
 * Reassigns a ticket to another organization of the SAME partner.
 * - Detaches any linked device (device belongs to the source org).
 * - Re-stamps org_id on all denormalized child tables.
 * - Writes a system feed comment and dual-org audit log entries.
 * - Emits ticket.updated.
 * Rejects cross-partner moves with 400; unknown target with 404; same-org is a no-op.
 */
export interface MoveTicketOrgOptions {
  /**
   * Multi-currency (#3776): allow a cross-currency move even though unbilled
   * monetary time entries / parts will keep their OLD-currency snapshot under
   * the new org. Route-gated on invoices:write; AI tools never set it.
   */
  acceptCurrencyMismatch?: boolean;
}

export const DELIVERABLE_TICKET_PINNED_MESSAGE =
  'This ticket is the work item for a service deliverable and cannot be moved to another organization. Unlink or reschedule the deliverable occurrence first.';

/**
 * #5573 spec §6. A deliverable occurrence pins its ticket to the
 * deliverable's org. Lives here, not in the route, because moveTicketOrg has
 * two doors (routes/tickets/moveOrg.ts and the manage_tickets AI tool).
 * Defence in depth only: sd_occ_ticket_org_fk (ticket_id, org_id) ->
 * tickets(id, org_id) has no ON UPDATE clause, so the move would raise 23503
 * anyway — this turns an opaque FK violation into an explainable 409. That is
 * also why service_deliverable_occurrences is deliberately NOT in
 * TICKET_ORG_DENORMALIZED_TABLES: a pinned ticket never moves, so there is
 * nothing to re-stamp.
 */
export async function assertTicketNotPinnedToDeliverable(
  tx: Pick<typeof db, 'select'>,
  ticketId: string,
  orgId: string
): Promise<void> {
  const linked = await tx
    .select({ id: serviceDeliverableOccurrences.id })
    .from(serviceDeliverableOccurrences)
    .where(and(
      eq(serviceDeliverableOccurrences.ticketId, ticketId),
      eq(serviceDeliverableOccurrences.orgId, orgId)
    ))
    .limit(1);
  if (linked.length > 0) {
    throw new TicketServiceError(DELIVERABLE_TICKET_PINNED_MESSAGE, 409, 'DELIVERABLE_TICKET_PINNED');
  }
}

/**
 * The DEVICE-move door onto the same invariant. `routes/devices/moveOrg.ts`
 * re-stamps `tickets.org_id` for every ticket bound to the moved device
 * (`tickets` is in getDeviceOrgDenormalizedTables()), which trips
 * sd_occ_ticket_org_fk exactly as a ticket-level move would — and that FK is
 * deliberately NOT in that route's `SET CONSTRAINTS ... DEFERRED` list, so it
 * fires the instant the UPDATE completes and surfaces as an opaque 500.
 * Checked before the rewrite so the operator gets the same explainable 409.
 */
export async function assertDeviceTicketsNotPinnedToDeliverable(
  tx: Pick<typeof db, 'select'>,
  deviceId: string,
  orgId: string
): Promise<void> {
  const linked = await tx
    .select({ id: serviceDeliverableOccurrences.id })
    .from(serviceDeliverableOccurrences)
    .innerJoin(tickets, eq(tickets.id, serviceDeliverableOccurrences.ticketId))
    .where(and(
      eq(tickets.deviceId, deviceId),
      eq(serviceDeliverableOccurrences.orgId, orgId)
    ))
    .limit(1);
  if (linked.length > 0) {
    throw new TicketServiceError(DELIVERABLE_TICKET_PINNED_MESSAGE, 409, 'DELIVERABLE_TICKET_PINNED');
  }
}

export async function moveTicketOrg(
  ticketId: string,
  targetOrgId: string,
  actor: TicketActor,
  opts: MoveTicketOrgOptions = {}
): Promise<typeof tickets.$inferSelect> {
  const userId = actorUserFk(actor);
  const auditActor = actorAuditIdentity(actor);
  // The CAS token is the row's CONTENT without the Partner API feed stamp, not
  // its xmin. Every comment write re-stamps the parent ticket's
  // partner_feed_xid (breeze_ticket_comments_touch_parent_feed), which
  // rewrites the row and so changes xmin; with an xmin token a comment landing
  // between this snapshot and the UPDATE below (a time-entry feed line, a
  // portal reply, an inbound email) would abort the move with a spurious 409.
  // Hashing to_jsonb(row) minus that one column still catches every real
  // concurrent change — any other column, including updated_at — and lets a
  // feed-only re-stamp through. Exercised by
  // ticketMoveOrgFeedRestamp.integration.test.ts.
  const snapshots = await db
    .select({
      ...getTableColumns(tickets),
      rowVersion: sql<string>`md5((to_jsonb(${tickets}) - 'partner_feed_xid')::text)`,
    })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1);
  const snapshot = snapshots[0];
  if (!snapshot) throw new TicketServiceError('Ticket not found', 404);
  // #8972 W1 (spec §3.9): a tombstone moves only with its survivor. A merge
  // committing after this read changes the row content, so the CAS UPDATE
  // below refuses it too; the guard after that UPDATE says which.
  assertTicketNotMerged(snapshot);
  const rowVersion = snapshot.rowVersion;
  // Keep the service's historical no-op contract: callers receive the exact
  // ticket object produced by Drizzle.  The content hash is an internal CAS
  // token, not part of the public ticket shape, so remove only that projected
  // helper field instead of cloning every selected column.
  delete (snapshot as Partial<typeof snapshot>).rowVersion;
  const ticket = snapshot as typeof tickets.$inferSelect;
  if (ticket.orgId === targetOrgId) return ticket;

  let updated: typeof tickets.$inferSelect | undefined;
  let guard: MoveCurrencyGuardDetails | null = null;
  let removedLinks: RemovedTicketLink[] = [];
  await db.transaction(async (tx) => {
    // #4596 W2. `time_entries_ticket_org_fk` and `ticket_parts_ticket_org_fk`
    // are composite (ticket_id, org_id) -> tickets(id, org_id) and DEFERRABLE
    // INITIALLY IMMEDIATE — i.e. checked at the end of EACH statement unless
    // deferred here. The `tx.update(tickets)` below changes `tickets.org_id`
    // while both children still point at the OLD org, so without this the
    // ticket UPDATE 23503s the instant it completes.
    //
    // The children are rewritten a few statements later (the
    // TICKET_ORG_DENORMALIZED_TABLES loop), so deferring to COMMIT is exactly
    // right: at commit time every (ticket_id, org_id) pair resolves again.
    //
    // BY NAME, never `ALL`: `tickets_requester_contact_org_fk`,
    // `ticket_drafts_ticket_org_fk` and `action_intents_scope_ticket_org_fk`
    // are deliberately left IMMEDIATE here — the pre-UPDATE tombstone/delete
    // statements below exist precisely so those fail fast and loudly if a new
    // referencing row type is ever added without its own cleanup.
    //
    // #5783 W01 adds ticket_checklist_items_ticket_org_fk — the third composite
    // (ticket_id, org_id) -> tickets(id, org_id) child FK, same shape and same
    // reason as the two above it — and the Partner API tickets surface adds
    // the fourth and fifth, ticket_external_refs_ticket_org_fk and
    // partner_api_idempotency_keys_ticket_org_fk. Still BY NAME, never `ALL`.
    // #7900 W02 adds ticket_links_source_org_fk / ticket_links_target_org_fk:
    // a link to or from this ticket is DELETED after the rewrite loop below
    // (TICKET_ORG_MOVE_DELETE_TABLES), so the ticket UPDATE must not check it
    // first; at COMMIT no such row remains.
    // #8972 W1 adds tickets_merged_into_org_fk: a survivor and its merged
    // tombstones are re-stamped one row at a time, so the self-FK is checked
    // at COMMIT, when every one of them carries the target org.
    //
    // Safe to precede the org lock below: SET CONSTRAINTS takes no table locks,
    // so it does not participate in the lock order this transaction documents.
    await tx.execute(
      sql`SET CONSTRAINTS time_entries_ticket_org_fk, ticket_parts_ticket_org_fk, assist_requests_ticket_org_fk, ticket_checklist_items_ticket_org_fk, ticket_external_refs_ticket_org_fk, partner_api_idempotency_keys_ticket_org_fk, ticket_approval_requests_ticket_org_fk, ticket_links_source_org_fk, ticket_links_target_org_fk, tickets_merged_into_org_fk DEFERRED`
    );
    // #7900 W02: the per-org ticket_links lock, SHARED, before any row lock —
    // so this move and a link add/remove of the same org never interleave
    // (they would lock ticket and link rows in opposite orders: 40P01). Moves
    // do not block each other. See services/ticketLinkLock.ts.
    await lockOrgTicketLinks(tx, ticket.orgId, 'shared');
    // Lock order (global, #3778): organizations FOR SHARE (BOTH orgs, ascending
    // UUID so two concurrent moves between the same pair cannot deadlock) →
    // action_intents → ticket_drafts → ai_agent_runs → ai_operator_task_targets
    // → tickets → ticket_comments
    // → the TICKET_ORG_DENORMALIZED_TABLES loop (time_entries, ticket_parts,
    // ticket_alert_links, ticket_outbox, ticket_attachments, ticket_email_links).
    //
    // ai_agent_runs sits ahead of tickets (#4524) to match
    // breeze_cascade_device_org_id(), which severs runs before re-stamping its
    // child tables — `tickets` among them; the two paths must agree on that pair
    // or a concurrent device-move and ticket-move over the same device-linked
    // ticket deadlocks. action_intents is ordered the other way round from the
    // device axis, which is safe only because the two can never contend for a
    // row: action_intents_scope_device_chk / _scope_ticket_chk make
    // scope_device_id and scope_ticket_id mutually exclusive, so the device
    // axis's `WHERE scope_device_id = D` and this path's `WHERE scope_ticket_id`
    // select disjoint rows.
    //
    // That disjointness argument does NOT cover ticket_alert_links: both axes
    // can reach the same link row (device-move via `alert_id IN (… WHERE
    // device_id = D)`, this path via `ticket_id = X`). #4657 closed that one by
    // moving the DEVICE path's ticket_alert_links rewrite to sit after its
    // time_entries/ticket_parts writes, matching the loop order here. The
    // agreed order for every table the two movers share, and why it resolves
    // this way round, is stated once in ./ticketOrgMoveLockOrder.ts — change it
    // there, and on both paths together, never on one axis alone.
    //
    // The org lock is the FIRST statement of this transaction and is held to
    // commit, so the source/target currency pair the guard compares cannot be
    // restamped mid-move.
    const lockedOrgs = await readOrgStampingDefaultsMany(tx, [ticket.orgId, targetOrgId]);
    const orgRows = await tx
      .select({ id: organizations.id, partnerId: organizations.partnerId, name: organizations.name })
      .from(organizations)
      .where(sql`${organizations.id} IN (${ticket.orgId}::uuid, ${targetOrgId}::uuid)`)
      .limit(2);
    const sourceMeta = orgRows.find((r) => r.id === ticket.orgId);
    const targetMeta = orgRows.find((r) => r.id === targetOrgId);
    if (!targetMeta) throw new TicketServiceError('Target organization not found', 404);
    if (!sourceMeta || sourceMeta.partnerId !== targetMeta.partnerId) {
      throw new TicketServiceError('Tickets can only be moved between organizations of the same partner', 400);
    }
    // #5573 W02: cheap precondition, before the ticket UPDATE burns anything.
    await assertTicketNotPinnedToDeliverable(tx, ticketId, ticket.orgId);
    // Present by construction: the metadata rows above resolved, so the locks did too.
    const sourceOrg = { ...sourceMeta, currencyCode: lockedOrgs.get(ticket.orgId)!.currencyCode };
    const targetOrg = { ...targetMeta, currencyCode: lockedOrgs.get(targetOrgId)!.currencyCode };
    // C1 fix (#4191 final review): both statements below MUST run BEFORE the
    // `tx.update(tickets)` UPDATE just below — not after, despite every
    // other cleanup here (the child-table org_id rewrites) following it.
    // Both composite FKs below are DEFERRABLE INITIALLY IMMEDIATE (checked
    // at the end of EACH statement, not deferred to COMMIT — the
    // `SET CONSTRAINTS ... DEFERRED` at the top of this transaction names ONLY
    // `time_entries_ticket_org_fk` and `ticket_parts_ticket_org_fk` (#4596 W2),
    // so the two below remain immediate and this ordering stays load-bearing), and
    // both reference `tickets(id, org_id)` — org_id is part of the key the
    // ticket UPDATE below changes. Running the ticket UPDATE first (as a
    // first attempt at this fix did) fails immediately with 23503 the
    // instant that statement completes: a still-live ticket_drafts/
    // action_intents row now points at (ticketId, OLD org_id), which no
    // longer matches any row in `tickets` (there is only one row per id).
    // These two must run first so no such row exists by the time the ticket
    // UPDATE's own FK check runs.
    //
    // Both must live HERE (inside this transaction) rather than on either
    // caller (the HTTP route at routes/tickets/moveOrg.ts, or the AI-tool
    // executor at aiToolsTicketing.ts's move_org action) — this is the one
    // path both call through, and the AI-tool path's own tombstone predates
    // this fix and covered neither table nor every status (see below).
    //
    // 1. action_intents.scope_ticket_id: composite FK (scope_ticket_id,
    // org_id) -> tickets(id, org_id) (action_intents_scope_ticket_org_fk,
    // migrations/2026-09-25-ai-agents-ticket-triage.sql). action_intents rows
    // keep the org_id of the actor who requested them — they do NOT move
    // with the ticket — so once the ticket UPDATE below changes tickets.org_id,
    // ANY remaining scope_ticket_id pointer (regardless of status) 23503s,
    // and permanently: the composite pair (scope_ticket_id, targetOrgId)
    // never resolves because the intent's own org_id never becomes
    // targetOrgId. The immutability trigger
    // (action_intents_block_content_update()) only special-cases a non-null
    // -> NULL transition, so tombstoning is the only legal move, and it must
    // cover every status, not just the live pre-release ones — a terminal
    // (completed/failed/expired) intent still carries the same FK and would
    // still 23503 on the next unrelated UPDATE to that row (audit backfills,
    // moveOrg's own UPDATE below). All statuses, unconditionally.
    await tx
      .update(actionIntents)
      .set({ scopeTicketId: null })
      .where(eq(actionIntents.scopeTicketId, ticketId));
    // 2. ticket_drafts: composite FK (ticket_id, org_id) -> tickets(id,
    // org_id) (ticket_drafts_ticket_org_fk) would break the same way UNLESS
    // we also repoint ticket_drafts.org_id — but ticket_drafts.run_id is
    // ALSO composite-FK'd (run_id, org_id) -> ai_agent_runs(id, org_id)
    // (ticket_drafts_run_org_fk), and the run stays behind in the source
    // org, so repointing org_id would just trade one 23503 for another.
    // Drafts are ephemeral (proposed content awaiting human
    // consumption/discard, never itself the ticket_comments record — see
    // ticketDrafts.ts's header comment), so deleting them on a cross-org
    // move is the same accepted ruling used by the org-merge custom
    // executor for the same run-pinning conflict.
    await tx.delete(ticketDrafts).where(eq(ticketDrafts.ticketId, ticketId));
    // #4524 — sever ai_agent_runs.ticket_id. Agent-run history stays with the
    // SOURCE org (owner decision 2026-08-23): ai_agent_runs.org_id is
    // trigger-immutable (ai_agent_runs_immutable_guard, 2026-09-06-a) and the
    // table is deliberately absent from TICKET_ORG_DENORMALIZED_TABLES below.
    // So a run that triggered on this ticket keeps org_id = SOURCE while the
    // ticket it names becomes the TARGET org's — a cross-tenant pointer, and
    // /ai-agents/:id/runs would serve that now-foreign ticket id back to the
    // source org. This is the ticket-axis twin of the device-axis statement
    // added by #4215.
    //
    // Nothing forces the issue the way it does for the two statements above:
    // ai_agent_runs.ticket_id is a PLAIN single-column FK to tickets(id) with
    // ON DELETE SET NULL (aiAgents.ts), not a composite (ticket_id, org_id)
    // tenant FK, so the ticket UPDATE below would complete happily and the
    // stale pointer would survive in silence. There is also no Postgres trigger
    // on `UPDATE OF org_id ON tickets` (the device axis has
    // breeze_cascade_device_org_id(); the ticket axis has no equivalent), so
    // this service is the ONLY place the contract is enforced — see the note
    // beside orgMergeRegistry's `tickets` entry for why the merge path is safe
    // without one.
    //
    // Ordering — this must run BEFORE the tickets UPDATE, and that is a lock
    // requirement, not a correctness one (the WHERE never reads `tickets`, and
    // the plain FK cannot 23503 either way). breeze_cascade_device_org_id()
    // severs ai_agent_runs FIRST and only then re-stamps its child tables, of
    // which `tickets` is one, so the device axis takes ai_agent_runs BEFORE
    // tickets. Taking them the other way round here would give a concurrent
    // device-move and ticket-move over the same device-linked ticket a circular
    // wait (each holding the lock the other needs) and one of them would die
    // with 40P01. Matching the device axis's order is what keeps the pair
    // consistent — see the global lock-order note at the top of this
    // transaction.
    await tx
      .update(aiAgentRuns)
      .set({ ticketId: null })
      .where(eq(aiAgentRuns.ticketId, ticketId));
    // AI Operator human-work links (recipe library E3, #6168). The ticket's
    // checklist items are re-stamped to the destination org by the
    // TICKET_ORG_DENORMALIZED_TABLES loop below; the Operator step rows that
    // point at them are NOT — `ai_operator_task_steps.org_id` is its task's
    // org and is immutable history, exactly like `ai_agent_runs.org_id` one
    // statement above. So after the move a live human-work step would be
    // waiting on a checklist item in another tenant, and, because the link FK
    // is plain and single-column ON DELETE SET NULL (migration
    // 2026-10-26-170100 header note A), NOTHING would raise: the task would
    // simply wait until its deadline with no error anywhere.
    //
    // DETACH, never re-stamp — E2's rule for task targets, one level down. The
    // helper also enqueues a `user_answer` wake per affected task, so the
    // coordinator's authoritative re-read turns this into a classified handoff
    // instead of a silent stall. It deliberately does NOT settle the task:
    // that is a leased transition and this transaction holds no lease.
    //
    // Placed here, before the tickets UPDATE, to match the lock order the
    // ai_agent_runs sever establishes on both axes (#4657). Takes `tx`, so a
    // rolled-back move detaches nothing.
    const detachedHumanWork = await detachHumanWorkLinksForTicket(tx, {
      ticketId,
      reason: `ticket moved to another organization (${targetOrgId})`,
    });
    if (detachedHumanWork > 0) {
      console.warn('[tickets] detached AI Operator human-work links on an org move',
        `ticketId=${ticketId}`, `count=${detachedHumanWork}`);
    }
    // Recipe library E2 (#6167) — the ticket-axis twin of the ai_agent_runs
    // statement above, and for the identical reason. An AI Operator target's
    // org_id is its TASK's org_id, which is immutable source-org history, so
    // the target does NOT travel with the ticket. Leaving the pointer would
    // give the source org a ticket id that now belongs to another tenant.
    //
    // ai_operator_task_targets.ticket_id is a PLAIN single-column FK to
    // tickets(id) ON DELETE SET NULL (migration 2026-10-26-160000 header note
    // A), NOT a composite (ticket_id, org_id) tenant FK, so — exactly like
    // ai_agent_runs.ticket_id — the UPDATE below would complete happily and
    // the stale pointer would survive in silence. The detach stamp is written
    // in the same statement because ai_operator_task_targets_one_pointer_chk
    // requires it once the only pointer is null.
    //
    // Ordering: after ai_agent_runs and before the tickets UPDATE, matching
    // breeze_cascade_device_org_id(), which severs targets after runs and
    // before its generic loop re-stamps `tickets` — same lock-order reason as
    // the statement above.
    await tx.execute(sql`
      UPDATE ai_operator_task_targets
         SET ticket_id = NULL,
             detached_at = COALESCE(detached_at, now()),
             detached_reason = COALESCE(detached_reason, 'scope_invalidated'),
             state = 'detached',
             updated_at = now()
       WHERE ticket_id = ${ticketId}`);
    // device_vulnerabilities.ticket_id (#4645): the finding's remediation
    // ticket link, the ticket-axis twin of #4642's ai_agent_runs detach just
    // above and the reverse of moveOrg.ts's own device_vulnerabilities
    // detach on the device axis (below). `device_vulnerabilities.org_id` is
    // the DEVICE's org and does NOT move with the ticket — findings are
    // device-scoped, and a device never moves as a side effect of a ticket
    // move — so once `tickets.org_id` changes below, any finding still
    // pointing at this ticket resolves to a now-foreign org under RLS (the
    // link renders as a dead `/tickets#...` URL client-side; nothing
    // dereferences it server-side today). Same plain single-column
    // `ON DELETE SET NULL` FK shape as ai_agent_runs.ticket_id (not composite
    // tenant-FK'd), so nothing here can 23503 — placed alongside the other
    // ticket_id detach for readability, not because ordering is
    // load-bearing.
    //
    // `org_id IS DISTINCT FROM targetOrgId` (device_vulnerabilities.org_id is
    // NOT NULL, so this is equivalent to `<>`, kept for consistency with the
    // identical guard on tickets.requester_contact_id below and on the
    // device-axis mirror in moveOrg.ts): a finding whose device's org
    // ALREADY equals the ticket's destination is not stale after the move
    // and its link is left intact.
    await tx
      .update(deviceVulnerabilities)
      .set({ ticketId: null })
      .where(and(eq(deviceVulnerabilities.ticketId, ticketId), ne(deviceVulnerabilities.orgId, targetOrgId)));
    // The UPDATE takes the ticket row lock; the currency guard then locks the
    // unbilled monetary children, and the org_id rewrites follow. A throw here
    // rolls this UPDATE back — nothing moves on a block.
    // `requesterContactId: null` (#3258 W03 final review C1) is part of THIS
    // statement, not a follow-up: `tickets_requester_contact_org_fk` is the
    // composite (requester_contact_id, org_id) -> contacts(id, org_id), and it
    // is DEFERRABLE INITIALLY IMMEDIATE and is NOT among the two constraints
    // deferred at the top of this transaction (#4596 W2 names only the
    // time_entries/ticket_parts ones) — so it is checked the instant this
    // UPDATE finishes.
    // A contact-linked ticket moved to another org would 23503 here, and
    // permanently: contacts are org-pinned and the requester does NOT move with
    // the ticket. Detaching is the same ruling as `deviceId: null` beside it —
    // the person stays with their organization, and the ticket keeps the
    // submitter name/email SNAPSHOT, so "who filed this" survives the move even
    // though the link to the live contact row does not.
    // #8973 W4 (spec §4.3 "Move-org"): re-resolve the business calendar for
    // the TARGET org and recompute the unfrozen deadlines on it, in this same
    // statement. A source-org calendar is never left referenced.
    const calendarPatch = await calendarPatchForOrgMove(tx, ticket, { orgId: targetOrgId, partnerId: targetMeta.partnerId });
    const [row] = await tx
      .update(tickets)
      .set({ orgId: targetOrgId, deviceId: null, requesterContactId: null, ...calendarPatch, updatedAt: new Date() })
      .where(and(
        eq(tickets.id, ticketId),
        eq(tickets.orgId, ticket.orgId),
        // Same expression as the snapshot token above (see the note there).
        sql`md5((to_jsonb(${tickets}) - 'partner_feed_xid')::text) = ${rowVersion}`,
      ))
      .returning();
    if (!row) {
      throw new TicketServiceError('Ticket changed while the organization move was in progress', 409);
    }
    assertTicketNotMerged(row);
    updated = await revalidateTicketAssignee(ticketId, actor, tx, row);
    // #8972 W1 (spec §3.9): every tombstone merged into this ticket moves with
    // it — the full per-ticket routine — so tickets_merged_into_org_fk (deferred
    // above) holds at commit.
    await carryMergedTombstonesInTx(tx, [ticketId], targetOrgId);
    // #4524, reverse direction: ticket_comments has no org_id (child-via-parent
    // tenancy — see the TICKET_ORG_DENORMALIZED_TABLES comment above), so every
    // comment on this ticket travels into the target org while the run that
    // authored it stays behind. A retained agent_run_id would then name a
    // source-org run from a target-org row — the same reverse-pointer class
    // #3828 fixed for metric_anomaly_incidents.agent_run_id on the device axis,
    // just the other end of this ticket's link.
    //
    // Placement: after the ticket UPDATE, where ticket_comments' UPDATE policy
    // (breeze_ticket_parent_update) EXISTS-joins the parent ticket's now-TARGET
    // org_id. Running it earlier would also work — every caller holds access to
    // both orgs for the whole transaction, so the source-org join would pass
    // too — so this is placement for readability, not a constraint. There is no
    // lock-order concern either way: the device axis never touches
    // ticket_comments.
    //
    // Only the cross-org link is dropped: origin_principal_kind is untouched.
    // The helpdesk loop guard counts a comment as agent activity when its
    // origin is neither 'user' nor 'system', OR when agent_run_id is set
    // (#13952). An ai_agent row therefore keeps counting after this nulls its
    // run id, so severing here cannot open a feedback loop for agent notes. A
    // 'system' row counts ONLY through agent_run_id, so one that lost its run
    // id here would stop counting; no writer pairs 'system' with a run id
    // today (every system-origin insert is run-less), so none is affected.
    // Nulling also drops the row out of the partial unique index
    // ticket_comments_one_ai_note_per_run_purpose_uq, whose predicate requires
    // agent_run_id IS NOT NULL, so it can never collide.
    //
    // Scope note: the DEVICE axis has this same reverse-pointer gap — a device
    // org-move re-stamps its tickets (tickets is in
    // breeze_device_child_orgid_tables()) and their comments travel along while
    // the runs stay put — and it is NOT closed here, because closing it means a
    // new migration replacing breeze_cascade_device_org_id(). Neither axis leaks
    // today: nothing writes agent_run_id yet (the autonomous-note lane is
    // deferred; see the column comment in db/schema/portal.ts). Tracked in #4644
    // so the contract is in place before that lane ships.
    // #4211 (W01): proposedByRunId is the same class of reverse pointer as
    // agentRunId above (a link back to a source-org ai_agent_runs row), so it
    // is cleared in the SAME statement rather than a second UPDATE.
    await tx
      .update(ticketComments)
      .set({ agentRunId: null, proposedByRunId: null })
      .where(and(
        eq(ticketComments.ticketId, ticketId),
        or(isNotNull(ticketComments.agentRunId), isNotNull(ticketComments.proposedByRunId)),
      ));
    // #4617: a pending customer approval request (approvers frozen from this
    // org) blocks the move (409 APPROVAL_REQUEST_PENDING). No lock: the ticket
    // row lock held here already excludes every request writer.
    await assertNoPendingApprovalRequest(tx, { ticketIds: [ticketId] });
    // #8181: block-drawn time stays in its org (409 HOUR_BLOCK_DRAWN_TIME). Same
    // lock order as the currency guard, which re-locks a subset of these rows.
    await assertNoHourBlockDrawnTime(tx, { ticketIds: [ticketId] });
    guard = await assertTicketMoveCurrencyCompatible(tx, {
      ticketIds: [ticketId],
      sourceCurrency: sourceOrg.currencyCode,
      targetCurrency: targetOrg.currencyCode,
      targetOrgName: targetOrg.name,
      acceptCurrencyMismatch: opts.acceptCurrencyMismatch === true
    });
    // SET org_id only — currency_code snapshots are never touched by a move.
    // One exception (#8356): time_entries.site_id is a plain FK to sites, and
    // tickets carry no site, so a moved entry's site link would otherwise keep
    // naming a SOURCE-org site. It is nulled in the SAME statement (still one
    // UPDATE per table, in array order, so the shared lock order holds) — the
    // ruling timeEntryService already applies when an entry relinks across
    // orgs. The device axis re-points it to the device's target site instead.
    for (const table of TICKET_ORG_DENORMALIZED_TABLES) {
      await tx.execute(
        table === 'time_entries'
          ? sql`UPDATE ${sql.identifier(table)} SET org_id = ${targetOrgId}::uuid, site_id = NULL WHERE ticket_id = ${ticketId}::uuid`
          : sql`UPDATE ${sql.identifier(table)} SET org_id = ${targetOrgId}::uuid WHERE ticket_id = ${ticketId}::uuid`
      );
    }
    // #7900 W02 — TICKET_ORG_MOVE_DELETE_TABLES, the tail of the shared lock
    // order (ticketOrgMoveLockOrder.ts). A link cannot follow its ticket: its
    // counterpart stays in the source org, and both composite FKs share one
    // org_id. So every link touching this ticket is deleted (approved decision
    // 10), under the FK deferral at the top of this transaction. The surviving
    // counterparts are noted AFTER commit (below), never here: a comment
    // insert takes the counterpart's ticket row lock (feed re-stamp trigger),
    // and two concurrent moves of the two ends of one link would then wait on
    // each other. Inside the move the only extra lock is the link row itself.
    // "After commit" means the outermost transaction (a request path runs this
    // as a savepoint), hence runAfterDbContextCommit in the scheduler.
    const removedLinkRows = await tx.execute(sql`
      DELETE FROM ticket_links WHERE source_ticket_id = ${ticketId}::uuid OR target_ticket_id = ${ticketId}::uuid
      RETURNING org_id, source_ticket_id, target_ticket_id, link_type,
                (source_ticket_id = ${ticketId}::uuid) AS source_moved,
                (target_ticket_id = ${ticketId}::uuid) AS target_moved`);
    removedLinks = removedTicketLinksFromRows(removedLinkRows);
    const strandedCount = guard?.accepted ? guard.unbilledTimeEntries + guard.unbilledParts : 0;
    // System feed entry on the moved ticket.
    await tx.insert(ticketComments).values({
      channel: 'console', authorRole: 'system',
      ticketId,
      ...actorAuthorFields(actor),
      // Runs remain in the source org; never link this destination comment
      // back to a source-org run after the detach above.
      agentRunId: null,
      proposedByRunId: null,
      commentType: 'system',
      content: `Moved to ${targetOrg.name}` + (strandedCount > 0
        ? ` — ${strandedCount} unbilled items stay in ${sourceOrg.currencyCode}`
        : ''),
      isPublic: false
    });
  });
  if (!updated) throw new TicketServiceError('Ticket not found', 404);
  // After the OUTERMOST transaction commits, best-effort: see the DELETE above.
  scheduleTicketLinkRemovalNotes(removedLinks);

  await emitTicketEvent({
    type: 'ticket.updated',
    ticketId,
    orgId: targetOrgId,
    partnerId: ticket.partnerId ?? null,
    actorUserId: userId,
    payload: { changed: ['orgId'] }
  });
  // Audit on BOTH orgs so the move shows in source and target feeds (device precedent).
  // (Cast: TS narrows the closure-assigned `let` to its initial null.)
  const accepted = guard as MoveCurrencyGuardDetails | null;
  const details = {
    fromOrgId: ticket.orgId,
    toOrgId: targetOrgId,
    detachedDeviceId: ticket.deviceId ?? null,
    ...(accepted?.accepted ? { currencyMismatchAccepted: accepted } : {})
  };
  await createAuditLogAsync({ orgId: ticket.orgId, ...auditActor, action: 'ticket.move_org.source', resourceType: 'ticket', resourceId: ticketId, details, result: 'success' });
  await createAuditLogAsync({ orgId: targetOrgId, ...auditActor, action: 'ticket.move_org.target', resourceType: 'ticket', resourceId: ticketId, details, result: 'success' });
  return updated;
}

/**
 * Checks whether a portal customer may still edit or delete their own comment.
 * Portal and Assist replies keep the requester edit window open. A later staff action closes it.
 */
export async function portalCommentMutable(
  commentId: string,
  portalUserId: string
): Promise<{ ok: boolean; reason?: 'not_found' | 'not_author' | 'staff_replied' }> {
  const rows = await db
    .select()
    .from(ticketComments)
    .where(eq(ticketComments.id, commentId))
    .limit(1);
  const comment = rows[0];
  if (!comment || comment.deletedAt) return { ok: false, reason: 'not_found' };
  if (comment.portalUserId !== portalUserId) return { ok: false, reason: 'not_author' };

  if (await hasLaterNonCustomerComment(db, comment.ticketId, comment.createdAt)) {
    return { ok: false, reason: 'staff_replied' };
  }
  return { ok: true };
}

/**
 * Whether any comment written after `after` on the ticket came from someone
 * other than the customer (a portal or Assist reply). One existence query, so
 * the answer does not depend on how many customer replies came in between.
 * Deleted later comments still count: staff acted, then withdrew. A comment
 * with no author type counts as not the customer's.
 */
async function hasLaterNonCustomerComment(
  executor: Pick<typeof db, 'select'>,
  ticketId: string,
  after: Date,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(and(
      eq(ticketComments.ticketId, ticketId),
      gt(ticketComments.createdAt, after),
      or(isNull(ticketComments.authorType), notInArray(ticketComments.authorType, ['portal', 'assist'])),
    ))
    .limit(1);
  return row !== undefined;
}
