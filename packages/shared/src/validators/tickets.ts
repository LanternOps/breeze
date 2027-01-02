import { z } from 'zod';
import { TICKET_ATTACHMENT_LIMITS } from '../constants/ticketAttachments';
import { TIME_ENTRY_MAX_MINUTES, TIME_ENTRY_TOO_LONG_MESSAGE } from '../constants/timeEntryLimits';
import { retiredLabourPricingFields } from './retiredLabourPricing';
import { positiveMoneyAmountSchema } from './ticketApproval';

export const ticketStatusSchema = z.enum(['new', 'open', 'pending', 'on_hold', 'resolved', 'closed']);
export const ticketPrioritySchema = z.enum(['low', 'normal', 'high', 'urgent']);
export const ticketSourceSchema = z.enum(['portal', 'email', 'alert', 'manual', 'api', 'ai', 'assist']);
export const TICKET_COMMENT_CHANNELS = ['assist', 'email', 'portal', 'console'] as const;
export const TICKET_AUTHOR_ROLES = ['requester', 'participant', 'technician', 'ai_assistant', 'system'] as const;
export const ticketCommentChannelSchema = z.enum(TICKET_COMMENT_CHANNELS);
export const ticketAuthorRoleSchema = z.enum(TICKET_AUTHOR_ROLES);
export type TicketCommentChannel = z.infer<typeof ticketCommentChannelSchema>;
export type TicketAuthorRole = z.infer<typeof ticketAuthorRoleSchema>;

// #7900: the fixed ITIL core set (tickets.ticket_type). Separate axis from
// work_kind; display labels come from i18n, never from these keys.
export const TICKET_TYPES = ['incident', 'service_request', 'problem', 'change'] as const;
export const ticketTypeSchema = z.enum(TICKET_TYPES);
export type TicketType = z.infer<typeof ticketTypeSchema>;
export type TicketStatus = z.infer<typeof ticketStatusSchema>;

// Lifecycle per spec §2 (docs/superpowers/specs/ticketing/2026-06-09-native-ticketing-design.md). Closed/resolved reopen only to 'open'; any active status can short-circuit to resolved/closed. The API enforces this table (409 INVALID_TRANSITION) and the web status select offers only these targets.
export const TICKET_STATUS_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  new: ['open', 'pending', 'on_hold', 'resolved', 'closed'],
  open: ['pending', 'on_hold', 'resolved', 'closed'],
  pending: ['open', 'on_hold', 'resolved', 'closed'],
  on_hold: ['open', 'pending', 'resolved', 'closed'],
  resolved: ['open', 'closed'],
  closed: ['open']
};
export type TicketPriority = z.infer<typeof ticketPrioritySchema>;

// #7900 W02: ticket-to-ticket links (ticket_links). A stored row reads
// "source <type> target"; the label seen from the TARGET is the inverse,
// derived here so the API, web and AI surfaces never disagree on it. The set
// is fixed (extending it is a migration, not a config change).
export const TICKET_LINK_TYPES = ['caused_by', 'resolves', 'related', 'duplicate_of'] as const;
export const ticketLinkTypeSchema = z.enum(TICKET_LINK_TYPES);
export type TicketLinkType = z.infer<typeof ticketLinkTypeSchema>;
export type TicketLinkDirection = 'outgoing' | 'incoming';
export type TicketLinkLabel = TicketLinkType | 'causes' | 'resolved_by' | 'duplicates';
const TICKET_LINK_INVERSE: Record<TicketLinkType, TicketLinkLabel> = {
  caused_by: 'causes',
  resolves: 'resolved_by',
  duplicate_of: 'duplicates',
  related: 'related',
};
/** The label of a link as seen from one of its two tickets. */
export function ticketLinkLabel(linkType: TicketLinkType, direction: TicketLinkDirection): TicketLinkLabel {
  return direction === 'outgoing' ? linkType : TICKET_LINK_INVERSE[linkType];
}

// POST /tickets/:id/links. Exactly one target key: an id, or a ticket number
// resolved inside the source ticket's organization.
export const createTicketLinkSchema = z
  .object({
    targetTicketId: z.string().guid().optional(),
    targetTicketNumber: z.string().trim().min(1).max(50).optional(),
    linkType: ticketLinkTypeSchema,
  })
  .refine((v) => (v.targetTicketId === undefined) !== (v.targetTicketNumber === undefined), {
    message: 'Provide exactly one of targetTicketId or targetTicketNumber',
    path: ['targetTicketId'],
  });
export type CreateTicketLinkInput = z.infer<typeof createTicketLinkSchema>;

// Partner API correlation key (Partner API tickets surface): the ticket's
// id/url in the external PSA/ITSM, namespaced by the service principal that
// owns the integration (ticket_external_refs). Exported for the Partner API
// write schemas; the staff create/update schemas do NOT accept them.
export const externalTicketIdSchema = z.string().trim().min(1).max(255);
export const externalTicketUrlSchema = z.string().url().max(2048).regex(/^https?:\/\//i, 'externalTicketUrl must be an http(s) URL');

// The bare object, exported so machine surfaces can derive a narrower schema
// (`.omit(...)`) — a `.superRefine`d schema cannot be omitted from.
export const createTicketBaseSchema = z
  .object({
    orgId: z.string().guid(),
    // Optional when an intake form composes it server-side (formId present).
    subject: z.string().min(1).max(255).optional(),
    description: z.string().max(50_000).optional(),
    deviceId: z.string().guid().optional(),
    categoryId: z.string().guid().optional(),
    // No .default('normal') — the service already falls back to 'normal', and
    // a schema default would make explicit-vs-absent indistinguishable, which
    // breaks intake-form defaultPriority precedence.
    priority: ticketPrioritySchema.optional(),
    // #7900: omitted -> the service's per-source default (incident; planned
    // work -> service_request). No .default() here, for the same
    // explicit-vs-absent reason as priority: only an explicit value carries
    // field provenance.
    ticketType: ticketTypeSchema.optional(),
    dueDate: z.coerce.date().optional(),
    assigneeId: z.string().guid().optional(),
    // Intake form (spec 2026-07-10): responses are validated server-side
    // against the form's field schema in ticketService.
    formId: z.string().guid().optional(),
    formResponses: z.record(z.string(), z.unknown()).optional(),
    // Requester: pick an existing portal user (submittedBy) and/or supply a
    // free-text name/email. When all three are absent the service falls back to
    // the acting staff member's name (legacy behaviour). Picking a portal user
    // backfills name/email from that row when they aren't supplied here.
    submittedBy: z.string().guid().optional(),
    submitterName: z.string().min(1).max(255).optional(),
    submitterEmail: z.string().email().max(255).optional(),
    // #5367: the canonical requester PERSON (`tickets.requester_contact_id`,
    // #3258 W03). Independent of `submittedBy`, which names the optional portal
    // LOGIN — a contact may have no login at all. The service tenant-validates
    // it against the ticket's org before any write and backfills the
    // name/email snapshot from the contact when neither is supplied here.
    // Declared on the schema because a zod object STRIPS unknown keys: without
    // this line the route silently drops the field on its way to createTicket.
    requesterContactId: z.string().guid().optional()
  });

export const createTicketSchema = createTicketBaseSchema
  .superRefine((v, ctx) => {
    if (!v.formId && (!v.subject || v.subject.trim().length === 0)) {
      ctx.addIssue({ code: 'custom', path: ['subject'], message: 'subject is required unless a formId is provided' });
    }
    // formResponses only makes sense against a form's field schema; without a
    // formId there is nothing to validate them against, so reject the combo.
    if (v.formResponses && !v.formId) {
      ctx.addIssue({ code: 'custom', path: ['formResponses'], message: 'formResponses requires formId' });
    }
  });

export const createTicketFromChatSchema = z
  .object({
    subject: z.string().min(1).max(255),
    description: z.string().max(50_000).optional(),
    status: z.enum(['open', 'resolved']),
    resolutionNote: z.string().max(50_000).optional(),
    timeMinutes: z.number().int().min(0).max(TIME_ENTRY_MAX_MINUTES, TIME_ENTRY_TOO_LONG_MESSAGE),
    billable: z.boolean().optional(),
    priority: ticketPrioritySchema.optional(),
  })
  .refine((v) => v.status !== 'resolved' || (v.resolutionNote?.trim().length ?? 0) > 0, {
    message: 'A resolution note is required to resolve a ticket',
    path: ['resolutionNote'],
  });

export type CreateTicketFromChatInput = z.infer<typeof createTicketFromChatSchema>;

export const updateTicketSchema = z.object({
  subject: z.string().min(1).max(255).optional(),
  description: z.string().max(50_000).optional(),
  categoryId: z.string().guid().nullable().optional(),
  priority: ticketPrioritySchema.optional(),
  // #7900: reclassify. Not nullable (the column is NOT NULL). Does not restamp
  // SLA targets or re-run category rules.
  ticketType: ticketTypeSchema.optional(),
  dueDate: z.coerce.date().nullable().optional(),
  responseSlaMinutes: z.number().int().positive().nullable().optional(),
  resolutionSlaMinutes: z.number().int().positive().nullable().optional(),
  deviceId: z.string().guid().nullable().optional(),
  tags: z.array(z.string().max(50)).max(20).optional(),
  // Requester edit. submittedBy=null clears the portal link (free-text requester);
  // a uuid links a portal user and backfills name/email when those are omitted.
  // submitterName mirrors create's min(1) (use null to clear, not an empty string).
  submittedBy: z.string().guid().nullable().optional(),
  submitterName: z.string().min(1).max(255).nullable().optional(),
  submitterEmail: z.string().email().max(255).nullable().optional(),
  // #5367: re-point the requester CONTACT explicitly. An explicit value wins
  // over the link the service otherwise derives from the login/address (the
  // same precedence createTicket gives a named contact); null clears it.
  requesterContactId: z.string().guid().nullable().optional(),
  // #4617 spec §4.2: the ticket budget is a document value. `null` clears an
  // axis. The currency is never accepted from the client — the service stamps
  // `budgetCurrencyCode` from the org when `budgetAmount` is set.
  budgetMinutes: z.number().int().positive().max(1_000_000).nullable().optional(),
  budgetAmount: positiveMoneyAmountSchema.nullable().optional(),
});

/**
 * The status/statusId/resolutionNote coherence rules, shared by the staff
 * schema below and the Partner API status schema (which omits `aiDraftId`).
 */
export function refineChangeTicketStatus(
  v: { status?: string; statusId?: string; resolutionNote?: string; aiDraftId?: string },
  ctx: z.RefinementCtx
): void {
  const hasStatus = v.status !== undefined;
  const hasStatusId = v.statusId !== undefined;
  if (hasStatus && hasStatusId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide either status or statusId, not both', path: ['status'] });
  }
  if (!hasStatus && !hasStatusId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Either status or statusId is required', path: [] });
  }
  if (hasStatus && v.status === 'resolved' && !v.aiDraftId && (!v.resolutionNote || v.resolutionNote.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'resolutionNote is required when resolving', path: ['resolutionNote'] });
  }
}

// The bare object, exported so machine surfaces can `.omit({ aiDraftId })`
// and re-apply `refineChangeTicketStatus`.
export const changeTicketStatusBaseSchema = z.object({
  status: ticketStatusSchema.optional(),
  statusId: z.string().guid().optional(),
  resolutionNote: z.string().min(1).max(10_000).optional(),
  pendingReason: z.string().max(500).optional(),
  // P2-4 (#4191), Task A10: an active `resolution_note`-kind ticket_drafts row
  // to apply as the resolution note (the web resolve modal's AI-draft
  // prefill, PR B) — the service reads its content and consumes it in the
  // same transaction as the status change. Only meaningful alongside a
  // resolve; the service rejects it otherwise. Supplying this relaxes the
  // resolutionNote-required rule below since the draft supplies the text.
  aiDraftId: z.string().guid().optional()
});

export const changeTicketStatusSchema = changeTicketStatusBaseSchema.superRefine(refineChangeTicketStatus);

export const assignTicketSchema = z.object({
  assigneeId: z.string().guid().nullable()
});

// Bulk queue actions. Resolving is intentionally excluded: it requires a
// per-ticket resolution note, so it stays a per-ticket action. 'delete' is a
// soft-delete and carries no extra fields; the route gates it on tickets:manage
// (every other action only needs tickets:write). 'priority', 'category' and
// 'type' each take one field; a key of another action is ignored, not refused.
const bulkTicketIds = z.array(z.string().guid()).min(1).max(100);

export const bulkTicketActionSchema = z.discriminatedUnion('action', [
  z.object({
    ticketIds: bulkTicketIds,
    action: z.enum(['assign', 'status', 'delete']),
    assigneeId: z.string().guid().nullable().optional(),
    status: ticketStatusSchema.optional()
  }).refine(
    (v) => v.action !== 'assign' || v.assigneeId !== undefined,
    { message: 'assigneeId is required when action is assign (null to unassign)', path: ['assigneeId'] }
  ).refine(
    (v) => v.action !== 'status' || v.status !== undefined,
    { message: 'status is required when action is status', path: ['status'] }
  ).refine(
    (v) => v.action !== 'status' || v.status !== 'resolved',
    { message: 'Resolving requires a per-ticket resolution note; resolve tickets individually', path: ['status'] }
  ),
  z.object({ ticketIds: bulkTicketIds, action: z.literal('priority'), priority: ticketPrioritySchema }),
  // null takes the category away.
  z.object({ ticketIds: bulkTicketIds, action: z.literal('category'), categoryId: z.string().guid().nullable() }),
  z.object({ ticketIds: bulkTicketIds, action: z.literal('type'), ticketType: ticketTypeSchema })
]);

/**
 * Portal (customer) comment cap, enforced by the API on create and edit and
 * mirrored by the portal composer's maxLength. Technician comments keep the
 * wider 50,000 limit of addTicketCommentSchema.
 */
export const PORTAL_TICKET_COMMENT_MAX_CHARS = 5000;

export const addTicketCommentSchema = z.object({
  // W08 #3902: content may be blank when the comment carries attachments; the
  // refine below keeps the old "non-empty" rule for attachment-less comments.
  content: z.string().max(50_000).default(''),
  isPublic: z.boolean().default(true),
  attachmentIds: z.array(z.string().guid()).max(TICKET_ATTACHMENT_LIMITS.maxPerComment).default([])
}).refine((v) => v.content.trim().length > 0 || v.attachmentIds.length > 0, {
  message: 'Comment needs text or at least one attachment',
  path: ['content']
});

export const editCommentSchema = z.object({
  content: z.string().min(1).max(50_000)
});

/**
 * AI-run helpdesk loop W03 (#4176): POST /tickets/:id/device/confirm. The
 * device the technician saw; the confirm is a compare-and-set on it.
 */
export const confirmTicketDeviceSchema = z.object({ deviceId: z.string().guid() }).strict();

export const moveTicketOrgSchema = z.object({
  orgId: z.string().guid(),
  // Multi-currency (#3776): a cross-currency move with unbilled monetary rows
  // is blocked (409 TICKET_MOVE_CURRENCY_BLOCKED) unless the caller explicitly
  // accepts that those snapshots stay in the OLD currency. The API additionally
  // gates `true` on invoices:write. Client never supplies a currency itself.
  acceptCurrencyMismatch: z.boolean().optional()
});

// Ticket merge (#8972, spec §3.4). `notifyRequester` omitted → the API
// defaults it on when the two requesters differ (D6). Merge is irreversible (D4).
export const mergeTicketSchema = z.object({
  intoTicketId: z.string().guid(),
  notifyRequester: z.boolean().optional(),
});
export type MergeTicketInput = z.infer<typeof mergeTicketSchema>;

export const mergePreviewQuerySchema = z.object({
  into: z.string().guid(),
});

const ticketTypeListQuerySchema = z.preprocess(
  (raw) => {
    if (raw === undefined) return undefined;
    const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => (typeof v === 'string' ? v.split(',') : [v]));
    return [...new Set(parts.map((v) => (typeof v === 'string' ? v.trim() : v)))];
  },
  z.array(ticketTypeSchema).min(1).max(TICKET_TYPES.length)
);

export const listTicketsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  status: ticketStatusSchema.optional(),
  statusGroup: z.enum(['open', 'closed']).optional(),
  orgId: z.string().guid().optional(),
  deviceId: z.string().guid().optional(),
  // #14528: tickets whose device is currently at this site. Device-less
  // tickets are excluded under this filter only.
  siteId: z.string().guid().optional(),
  assignee: z.union([z.literal('me'), z.literal('unassigned'), z.string().guid()]).optional(),
  categoryId: z.string().guid().optional(),
  // #7900: `?ticketType=incident,change` (comma list; a repeated key works
  // too). Deduplicated; any unknown or empty item is a 400.
  ticketType: ticketTypeListQuerySchema.optional(),
  priority: ticketPrioritySchema.optional(),
  slaState: z.enum(['ok', 'at_risk', 'breached', 'breaching']).optional(),
  search: z.string().max(200).optional(),
  sort: z.enum(['triage', 'newest', 'oldest', 'updated', 'due']).default('triage'),
  // deleted=only returns the soft-deleted "Archived" queue (tickets:manage only).
  // Omitted/any other value returns live tickets (deleted rows excluded).
  deleted: z.enum(['only']).optional(),
  // #8972: merged tombstones are hidden unless `showMerged=true`.
  showMerged: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  // #8313: `imported=true` lists only tickets a migration window imported
  // (migration_window_id set, served by idx_tickets_migration_window).
  imported: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  unreadReplies: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  waitingForTechnician: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  // #13240 W07: `wantsPerson=true` lists only tickets whose Breeze Assist
  // request asked for a person; `false` lists the rest.
  wantsPerson: z.enum(['true', 'false']).transform((v) => v === 'true').optional()
});

export const ticketCategoryInputSchema = z.object({
  // #6472: retired pricing keys are declared and rejected with an actionable
  // message — never silently stripped.
  ...retiredLabourPricingFields('category'),
  name: z.string().min(1).max(100),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  parentId: z.string().guid().nullable().optional(),
  defaultPriority: ticketPrioritySchema.nullable().optional(),
  responseSlaMinutes: z.number().int().positive().nullable().optional(),
  resolutionSlaMinutes: z.number().int().positive().nullable().optional(),
  // #4615 / spec §3.1: applied server-side at stamp time when the entry has
  // no workTypeId. The work type selects a row in the resolved billing profile.
  defaultWorkTypeId: z.string().uuid().nullable().optional(),
  defaultTimeEntryMinutes: z.number().int().min(1).max(TIME_ENTRY_MAX_MINUTES).nullable().optional(),
  sortOrder: z.number().int().optional(),
  isActive: z.boolean().optional()
});
