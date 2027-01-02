/**
 * Ticket Notification Fan-out Worker
 *
 * Consumes the `ticket-events` BullMQ queue and fans out in-app and email
 * notifications according to Phase 1 rules (spec §3):
 *   - ticket.assigned / ticket.created (with assignee) → in-app + email to assignee
 *   - ticket.requester_replied → in-app + eligible mobile devices, no email
 *   - ticket.commented (isPublic) → email to requester
 *   - ticket.status_changed → resolved → email to requester
 *   - ticket.sla_breached → in-app + email to assignee
 *   - ticket.approval_requested / ticket.approval_decided → customer approver /
 *     notify emails + staff in-app (ticketApprovalNotify.ts, #4617)
 *
 * Pre-commit emission contract: ticketService emits events while the request
 * transaction is still open (see emitTicketEvent usage in ticketService.ts).
 * A fast worker may dequeue an event before the ticket row is visible — when
 * the ticket lookup returns no row, we THROW so BullMQ retries the job
 * (retries per the job options set in emitTicketEvent (ticketEvents.ts)).
 * The retry window gives the committing transaction time to become visible.
 *
 * EXCEPTION: a missing ASSIGNEE user row is terminal (the user was deleted),
 * not retryable — silently return for that case only. The assignee lookup
 * is performed BEFORE the userNotifications insert so we never attempt the
 * FK-constrained insert for a non-existent user.
 *
 * Email sends happen OUTSIDE the system DB context (see pool-poison issue #1105):
 * DB reads + in-app inserts are collected inside the context, emails are sent
 * after the context exits.
 */

import { createHash } from 'node:crypto';
import { DelayedError, Worker, type Job } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { customerTicketNumber } from '@breeze/shared';
import * as dbModule from '../db';
import { getTicket, getOrgName, resolveCurrentTicketPartner } from './ticketNotificationLookups';
import { partners, tickets, ticketComments, devices, ticketStatuses } from '../db/schema';
import { getEmailService } from '../services/email';
import { escapeHtml, renderButton, renderLayout, renderParagraph } from '../services/emailLayout';
import { renderPartnerEmail, type PartnerEmailCustom } from '../services/emailTemplates/renderPartnerEmail';
import { resolveCommentNotificationPortalHref } from '../services/inboundEmail/commentNotificationPortalHref';
import { buildThreadingHeaders, partnerInboundAddress, ticketThreadAnchor } from '../services/inboundEmail/outboundThreading';
import { customerReplyRecipient, GRAPH_REPLY_RECIPIENTS_PINNED } from '../services/ticketMailbox/customerReplyRecipient';
import { collectAiReplyEmail } from './ticketAiReplyMail';
import { resolveOutboundMailbox } from '../services/ticketMailbox/resolveOutboundMailbox';
import { sendThreadedReply, sendNewMail } from '../services/ticketMailbox/graphReplySender';
import { collectRequesterReplyNotifications } from './ticketRequesterReplyNotify';
import { readAssistPresenceHolder } from '../services/assistRequests/presence';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { TICKET_EVENTS_QUEUE, type TicketEvent } from '../services/ticketEvents';
import { attachWorkerObservability } from './workerObservability';
import { createNotification } from '../services/userNotifications';
import {
  admitApprovalMail,
  releaseApprovalMail,
  collectApprovalDecided,
  collectApprovalRequested,
  type ApprovalCollected,
  type ApprovalMail,
} from './ticketApprovalNotify';
import { buildTicketPush, dispatchPushToTokens } from '../services/expoPush';
import { sendPushoverNotification, validatePushoverConfig, type PushoverConfig, type PushoverNotificationPayload } from '../services/notificationSenders';
import { applyPartnerPushoverDefaults, readPartnerPushoverDefaults } from '../services/partnerPushoverDefaults';
import { loadUserPushoverKey } from '../services/ticketPushover';
import type { AlertSeverity, EmailSendHeldError, SendTrigger } from '../services/email';
import { heldSendDecision, isEmailSendHeldError, logHeldSendDropped } from '../services/emailDomains/heldSend';
import {
  admitPush,
  assertSamePartner,
  isEligibleTicketRecipient,
  listAnySlaSubscribers,
  loadTicketPushPrefs,
  loadUserCandidate,
  resolvePushJobs,
  type PendingPush,
} from '../services/ticketPush';

const { db } = dbModule;

// Ticket subjects are untrusted free text (portal/inbound-email origin), only
// length-validated. Every subject-header composition site must strip embedded
// line breaks before the value can reach a mail header — the same treatment
// already applied on the customer-facing path (renderPartnerEmail.ts).
const stripHeaderBreaks = (value: string): string => value.replace(/[\r\n]+/g, ' ');

// Mirror the alertWorker pattern: wrap in withSystemDbAccessContext if available.
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    console.error('[TicketNotify] withSystemDbAccessContext unavailable — running without system DB context');
    return fn();
  }
  return withSystem(fn);
};

interface EmailPayloadBase {
  to: string;
  subject: string;
  html: string;
  bestEffort?: boolean; // if true, swallow send errors
  replyTo?: string;
  headers?: Record<string, string>;
  // Customer-facing only: when the partner has a connected M365 mailbox, the reply
  // is sent FROM that mailbox via Graph (native threading) instead of EmailService.
  // Tech/assignee payloads never set this, so they always use EmailService.
  graphMailbox?: { tenantId: string; mailbox: string; originalMessageId: string | null };
  // Graph threaded replies keep Graph's default `RE: <original subject>` unless this
  // is set, in which case `subject` is PATCHed onto the draft too. Only the
  // autoresponse sets it: its template subject carries the ticket token (#12200).
  // Technician replies deliberately keep `RE:`.
  threadedReplyUsesSubject?: boolean;
  /** W07 (#4176): a published AI reply; it may never use an unpinned Graph lane. */
  aiReply?: boolean;
}

/**
 * Who this ticket email is FOR, in the sender contract's terms (spec §8.2).
 * Both audiences leave through the same send loop below, so the classification
 * has to travel with each payload rather than being decided at the transport.
 * Precedence for customer mail is unchanged: connected Graph mailbox first,
 * then the partner lane (W04), then the platform sender.
 */
type EmailPayloadSender =
  | { purpose: 'ticket.staff_notification' }
  | {
      purpose: 'ticket.customer_notification';
      /** Who caused this mail (#12249). Only the inbound autoresponse is external. */
      trigger: SendTrigger;
      partnerId: string | null;
      partnerName: string | null;
    };

type EmailPayload = EmailPayloadBase & EmailPayloadSender;

function dashboardBaseUrl(): string {
  return (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/+$/, '');
}

// Both lookups run in system scope, so they bind the row to the ticket's own
// tenant explicitly: a stale or foreign id yields no name rather than another
// tenant's data.
export async function getDeviceName(deviceId: string | null | undefined, orgId: string): Promise<string | null> {
  if (!deviceId) return null;
  const rows = await db.select({ displayName: devices.displayName, hostname: devices.hostname })
    .from(devices).where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId))).limit(1);
  const d = rows[0];
  if (!d) return null;
  // Same normalization as the device pickers: a blank display name falls back to the hostname.
  return d.displayName?.trim() || d.hostname || null;
}

/** The partner's configured status name (custom statuses), else null. */
export async function getStatusName(statusId: string | null | undefined, partnerId: string): Promise<string | null> {
  if (!statusId) return null;
  const rows = await db.select({ name: ticketStatuses.name }).from(ticketStatuses)
    .where(and(eq(ticketStatuses.id, statusId), eq(ticketStatuses.partnerId, partnerId))).limit(1);
  return rows[0]?.name ?? null;
}

function priorityChip(p: string | null | undefined): string {
  const v = (p ?? 'normal').toLowerCase();
  const color = v === 'urgent' || v === 'high' ? '#b42318' : v === 'low' ? '#6b7280' : '#1a7f37';
  return `<span style="display:inline-block;padding:2px 8px;border-radius:4px;background:${color};color:#ffffff;font-size:12px;font-weight:600;text-transform:uppercase;">${escapeHtml(v)}</span>`;
}

/** Assignee notification email: facts table, the ticket body (escaped, capped)
 *  and an open-in-dashboard button, inside the shared transactional layout
 *  (services/emailLayout.ts). Staff-only; the content is the ticket the
 *  assignee can already open. renderLayout escapes title, preheader and
 *  heading itself, so those are passed raw. */
export function buildAssigneeEmailHtml(
  t: { id: string; subject: string; description?: string | null; priority?: string | null; status?: string | null; statusName?: string | null; submitterName?: string | null; submitterEmail?: string | null },
  label: string,
  orgName: string,
  deviceName: string | null,
): string {
  const url = `${dashboardBaseUrl()}/tickets/${t.id}`;
  // The first 1,200 code points, so an emoji at the boundary is kept whole.
  // Pre-cutting at 2,400 code units bounds the work; 2,400 units always hold at
  // least 1,200 complete code points, so that pre-cut can never reach the result.
  const excerpt = Array.from((t.description ?? '').slice(0, 2400)).slice(0, 1200).join('');
  const bodyHtml = escapeHtml(excerpt).replace(/\n/g, '<br>');
  const requester = [t.submitterName, t.submitterEmail].filter(Boolean).map(String).join(' ').trim();
  const row = (k: string, v: string) =>
    v ? `<tr><td style="padding:4px 12px 4px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top;">${k}</td><td style="padding:4px 0;color:#111111;font-size:13px;">${v}</td></tr>` : '';
  const body = [
    `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 14px;">`,
    row('Ticket', escapeHtml(label)),
    row('Client', escapeHtml(orgName)),
    row('Priority', priorityChip(t.priority)),
    row('Status', escapeHtml(String(t.statusName ?? t.status ?? ''))),
    row('From', escapeHtml(requester)),
    deviceName ? row('Device', escapeHtml(deviceName)) : '',
    `</table>`,
    bodyHtml
      ? `<div style="border-left:3px solid #d1d5db;padding:8px 12px;margin:0 0 16px;color:#374151;font-size:14px;line-height:1.5;background:#f9fafb;">${bodyHtml}</div>`
      : '',
    renderButton('Open ticket', url),
    renderParagraph(escapeHtml(url), { muted: true, marginTop: 12 }),
  ].join('');
  const heading = `Assigned to you: ${t.subject}`;
  return renderLayout({
    title: `[${label}] ${heading}`,
    preheader: `Ticket ${label} has been assigned to you.`,
    heading,
    body,
  });
}

const EMAIL_ONLY_HINT = 'If you do not have a portal account, reply to this email instead.';
// The {{reply_hint}} of each mail that has one. Filled only where replyRoute says an answer arrives.
const COMMENT_REPLY_HINT = 'You can also reply to this email.';
const AUTORESPONSE_REPLY_HINT = 'Reply to this email to add more detail; our team will follow up.';
const mergedReplyHint = (survivorNumber: string): string => `Reply to this email to add more detail; it goes to ${survivorNumber}.`;

type TicketRow = NonNullable<Awaited<ReturnType<typeof getTicket>>>;

type PartnerSettings = {
  ticketing?: {
    inbound?: {
      /** Absent = on, as loadPartnerInboundPolicy reads it. Off drops every reply. */
      enabled?: boolean;
      address?: string;
      autoresponseSubject?: string | null;
      autoresponseBody?: string | null;
      // When true, a public tech reply emails the customer the actual comment
      // text (for MSPs that do not run the client portal). Default/absent keeps
      // the portal-notification email and the leak guard. See the shared
      // ticketingInboundSettingsSchema (@breeze/shared).
      fullMessageReply?: boolean;
    };
  };
  emailTemplates?: {
    ticket_comment_notification?: unknown;
    ticket_autoresponse?: unknown;
    ticket_resolved?: unknown;
    ticket_merged?: unknown;
  };
};

interface PartnerMailBits {
  name: string;
  replyTo: string | undefined;
  emailTemplates: PartnerSettings['emailTemplates'];
  inbound: NonNullable<PartnerSettings['ticketing']>['inbound'];
}

async function loadPartnerMailBits(partnerId: string | null | undefined): Promise<PartnerMailBits> {
  const empty: PartnerMailBits = { name: '', replyTo: undefined, emailTemplates: undefined, inbound: undefined };
  if (!partnerId) return empty;
  const partnerRows = await db
    .select({
      slug: partners.slug,
      name: partners.name,
      inboundLocalPart: partners.inboundLocalPart,
      settings: partners.settings,
    })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);
  const row = partnerRows?.[0];
  if (!row) return empty;
  const settings = row.settings as PartnerSettings | undefined;
  const inbound = settings?.ticketing?.inbound;
  const replyTo = row.slug
    ? partnerInboundAddress(row.inboundLocalPart ?? row.slug, inbound?.address) ?? undefined
    : undefined;
  return {
    name: row.name ?? '',
    replyTo,
    emailTemplates: settings?.emailTemplates,
    inbound,
  };
}

/**
 * Whether an answer to a mail to the requester reaches Breeze, and the address it
 * is led to. The one place that decides it: a mail asks for an answer only when
 * `arrives`. While email-to-ticket is off everything that comes in is dropped.
 * `fromMailbox`: the mail leaves from a connected Microsoft 365 mailbox, which
 * takes the answer itself. A Google mailbox sends nothing, so it never counts.
 */
function replyRoute(partner: PartnerMailBits, fromMailbox: boolean): { arrives: boolean; replyTo: string | undefined } {
  if (partner.inbound?.enabled === false) return { arrives: false, replyTo: undefined };
  return { arrives: fromMailbox || partner.replyTo !== undefined, replyTo: partner.replyTo };
}

function asPartnerEmailCustom(raw: unknown): PartnerEmailCustom | null {
  if (raw == null || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  return {
    subject: typeof o.subject === 'string' ? o.subject : null,
    heading: typeof o.heading === 'string' ? o.heading : null,
    buttonLabel: typeof o.buttonLabel === 'string' ? o.buttonLabel : null,
    html: typeof o.html === 'string' ? o.html : null,
  };
}

async function composeLaidOutRequesterMail(
  ticket: TicketRow,
  id: 'ticket_comment_notification' | 'ticket_resolved',
  opts: {
    bodyBeforeCta?: string;
    /** See replyRoute. */
    fromMailbox?: boolean;
  } = {},
): Promise<{ html: string; subject: string; replyTo: string | undefined; fullMessageReply: boolean; partnerName: string | null }> {
  let href = '';
  let hasPortalUser = false;
  try {
    const resolved = await resolveCommentNotificationPortalHref({
      ticketId: ticket.id,
      orgId: ticket.orgId,
      submitterEmail: ticket.submitterEmail ?? '',
    });
    href = resolved.href;
    hasPortalUser = resolved.hasPortalUser;
  } catch (err) {
    console.error('[TicketNotify] portal href unavailable; sending without CTA', err);
  }
  const partner = await loadPartnerMailBits(ticket.partnerId);
  const orgName = ticket.orgId ? await getOrgName(ticket.orgId) : '';
  const route = replyRoute(partner, opts.fromMailbox === true);
  const rendered = renderPartnerEmail({
    id,
    custom: asPartnerEmailCustom(partner.emailTemplates?.[id]),
    vars: {
      ticket_number: customerTicketNumber(ticket),
      ticket_subject: ticket.subject ?? '',
      requester_name: ticket.submitterName ?? '',
      requester_email: ticket.submitterEmail ?? '',
      org_name: orgName,
      partner_name: partner.name,
      portal_url: href,
      email_only_hint: route.arrives && !hasPortalUser ? EMAIL_ONLY_HINT : '',
      ...(id === 'ticket_resolved'
        ? { resolution_note: ticket.resolutionNote ?? '' }
        : { reply_hint: route.arrives ? COMMENT_REPLY_HINT : '' }),
    },
    ctaUrl: href || undefined,
    brandName: partner.name,
    ticketNumber: customerTicketNumber(ticket),
    ticketSubject: ticket.subject,
    // W07 (#4176): the locked AI reply disclosure block.
    ...(opts.bodyBeforeCta ? { bodyBeforeCta: opts.bodyBeforeCta } : {}),
  });
  return {
    html: rendered.html,
    subject: rendered.subject,
    replyTo: route.replyTo,
    fullMessageReply: partner.inbound?.fullMessageReply === true,
    partnerName: partner.name.trim() || null,
  };
}

/** Resolved once per event; collected results are sent after the context exits. */
interface Collected {
  emails: EmailPayload[];
  /**
   * Recipients that SHOULD be pushed. Deliberately not resolved jobs: the
   * transport gates (Redis throttle) and the device read happen after the
   * collection context closes — see handleTicketEvent (#1105).
   */
  pushes: PendingPush[];
  /** Ticket-assignment Pushover to the assignee's own key (see collectAssignmentPushover). */
  /** Ticket-assignment Pushover still to be resolved; its DB reads happen only
   *  after the email has been sent (see handleTicketEvent). */
  pushover?: PendingAssignmentPushover;
}

/**
 * Returns collected email payloads AND push jobs (sends neither). The assignee
 * lookup is done BEFORE the notification row so an FK violation can never occur
 * for a deleted user.
 *
 * W07 (#3901): the row is written through createNotification with a dedupeKey —
 * that is the idempotency anchor. A null return means "already written by a
 * previous attempt", so a BullMQ retry re-pushes nothing and re-emails nobody.
 */
async function collectAssigneeNotification(
  event: TicketEvent,
  assigneeId: string,
  eventId: string
): Promise<Collected> {
  const none: Collected = { emails: [], pushes: [] };
  // Self-assign: skip notification entirely.
  if (!assigneeId || assigneeId === event.actorUserId) return none;

  // Pre-commit emission contract: ticket may not be visible yet — throw to trigger retry.
  const ticket = await getTicket(event.ticketId);
  if (!ticket) {
    throw new Error(`Ticket not found (likely uncommitted): ${event.ticketId}`);
  }
  if (ticket.deletedAt || (ticket.assignedTo !== undefined && ticket.assignedTo !== assigneeId)) return none;

  const label = ticket.internalNumber ?? ticket.ticketNumber ?? ticket.id;

  // Assignee lookup FIRST — if no user row, terminal condition (deleted user).
  // Then the D5 partner assertion: this worker runs with RLS bypassed, so the
  // tenant boundary is entirely app-layer from here on.
  const assignee = await loadUserCandidate(assigneeId);
  if (!assignee) return none;
  const partnerId = await resolveCurrentTicketPartner(ticket, event.partnerId);
  // assertSamePartner stays for its telemetry only — a mismatch here is a
  // forged/moved user and must be reported, not merely refused. The AUTHORITY
  // decision is isEligibleTicketRecipient, the one predicate ticket assignment
  // uses, so the two surfaces cannot drift.
  if (!partnerId || !assertSamePartner(assignee, partnerId, { ticketId: ticket.id })) return none;
  if (!(await isEligibleTicketRecipient(assignee, partnerId, ticket.orgId, ticket.deviceId))) return none;

  // The email's name lookups run BEFORE the dedupe anchor: if one throws, no
  // row has been written yet, so the BullMQ retry can still send.
  const orgName = await getOrgName(ticket.orgId);
  const deviceName = await getDeviceName(ticket.deviceId, ticket.orgId);
  const statusName = await getStatusName(ticket.statusId, partnerId);

  // Idempotency anchor (D2): null = replay -> nothing else happens.
  const id = await createNotification({
    userId: assigneeId,
    orgId: ticket.orgId,
    type: 'ticket',
    priority: 'normal',
    title: `Ticket assigned: ${label}`,
    message: ticket.subject,
    link: `/tickets#${ticket.internalNumber ?? ticket.id}`,
    dedupeKey: `ticket:${ticket.id}:assigned:${assigneeId}:${eventId}`,
  });
  if (id === null) return none;

  const emails: EmailPayload[] = assignee.email
    ? [{
        to: assignee.email,
        subject: stripHeaderBreaks(`[${label}] Assigned to you: ${ticket.subject}`),
        html: buildAssigneeEmailHtml({ ...ticket, statusName }, String(label), orgName, deviceName),
        bestEffort: true,
        purpose: 'ticket.staff_notification',
      }]
    : [];

  const pushes: PendingPush[] = [];
  const prefs = await loadTicketPushPrefs(assigneeId);
  if (prefs.assignedEnabled) {
    pushes.push({
      userId: assigneeId,
      spec: buildTicketPush({
        ticketId: ticket.id,
        reason: 'assigned',
        internalNumber: ticket.internalNumber ?? null,
        orgName,
      }),
    });
  }
  // Pushover is resolved later, after the email is sent: nothing it reads can
  // delay or fail the email.
  const pushover: PendingAssignmentPushover = { partnerId, assigneeId, ticket, label: String(label), orgName, deviceName };
  return { emails, pushes, pushover };
}

function ticketPriorityToSeverity(priority: string | null | undefined): AlertSeverity {
  switch ((priority ?? '').toLowerCase()) {
    case 'urgent':
    case 'high':
      return 'high';
    case 'low':
      return 'low';
    default:
      return 'medium';
  }
}

/**
 * Ticket-assignment Pushover. The application token comes from the partner's
 * existing Pushover defaults (Settings > Notifications). The recipient is the
 * ASSIGNEE's own Pushover user key (Profile, sealed per user). Only when the
 * assignee has none AND the partner turned on `pushoverTicketAssignmentFallback`
 * does the push go to the partner's default user or group key. A value that
 * cannot be opened, or an incomplete config, sends nothing.
 *
 * The partner's default sound applies, but its default priority does not: the
 * Pushover priority always comes from the ticket priority (via the severity
 * below), so an alert-channel default such as 2 (emergency) never turns an
 * assignment into a repeating emergency push.
 */
interface PendingAssignmentPushover {
  partnerId: string;
  assigneeId: string;
  ticket: TicketRow;
  label: string;
  orgName: string;
  deviceName: string | null;
}

async function collectAssignmentPushover(
  { partnerId, assigneeId, ticket, label, orgName, deviceName }: PendingAssignmentPushover,
): Promise<{ config: PushoverConfig; payload: PushoverNotificationPayload } | undefined> {
  const rows = await db.select({ settings: partners.settings }).from(partners).where(eq(partners.id, partnerId)).limit(1);
  const settings = rows?.[0]?.settings as { notifications?: { pushoverTicketAssignmentFallback?: unknown } } | undefined;
  const fallback = settings?.notifications?.pushoverTicketAssignmentFallback === true;
  let config: PushoverConfig;
  try {
    const defaults = readPartnerPushoverDefaults(settings);
    if (!defaults.appToken) return undefined;
    const personalKey = await loadUserPushoverKey(assigneeId);
    if (personalKey) {
      config = applyPartnerPushoverDefaults({ user: personalKey }, defaults);
    } else if (fallback) {
      config = applyPartnerPushoverDefaults({}, defaults);
    } else {
      return undefined;
    }
  } catch (err) {
    console.warn('[TicketNotify] Pushover credentials could not be opened', { partnerId, err: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
  delete config.priority;
  if (!validatePushoverConfig(config).valid) return undefined;
  return {
    config,
    payload: {
      alertId: ticket.id,
      alertName: `${orgName || 'Ticket'}: ticket assigned`,
      severity: ticketPriorityToSeverity(ticket.priority),
      summary: `${ticket.subject}\n${label}`,
      deviceId: ticket.deviceId ?? undefined,
      deviceName: deviceName ?? undefined,
      orgId: ticket.orgId,
      orgName: orgName || undefined,
      triggeredAt: new Date().toISOString(),
      dashboardUrl: `${dashboardBaseUrl()}/tickets/${ticket.id}`,
    },
  };
}

/**
 * Returns collected email payloads (does not send).
 *
 * Threading is OPT-IN per call (Phase 4 §5): pass a `commentId` to thread the
 * email (technician public-comment reply). When `commentId` is absent (the
 * `ticket.status_changed` 'Resolved' email) there are no headers and no anchor
 * stamp — that keeps Resolved from emitting a bare-anchor Message-ID that would
 * collide with the autoresponse. Its Reply-To is the ticket address all the
 * same. Without thread headers only the number in the subject can match the
 * reply to the ticket, and for a sender without a portal login only if their
 * domain is mapped to the organization too (threadMatcher).
 *
 * `beforeSend` is only for side effects (resolved freshness guard).
 * Customer html/subject come from renderPartnerEmail. `subjectOverride` replaces
 * the renderer subject when a caller needs to; comment/resolved pass the
 * renderer subject by default. Assignee mail never enters here.
 */
async function collectRequesterEmail(
  event: TicketEvent,
  commentId?: string,
  beforeSend?: (ticket: TicketRow) => void,
  subjectOverride?: string,
): Promise<EmailPayload[]> {
  // Pre-commit emission contract: ticket may not be visible yet — throw to trigger retry.
  const ticket = await getTicket(event.ticketId);
  if (!ticket) {
    throw new Error(`Ticket not found (likely uncommitted): ${event.ticketId}`);
  }
  // Run the guard first so the resolved freshness check retries even when we
  // later skip send (missing submitterEmail).
  beforeSend?.(ticket);
  // W07 (#4176, W00 C10): the one recipient seam the AI reply gate also reads.
  const to = await customerReplyRecipient(ticket);
  if (!to) return [];

  // Customer-facing reply routing: if this partner has a connected M365 mailbox, send
  // FROM that mailbox via Graph (native threading). Tech/assignee notifications never
  // call collectRequesterEmail, so they never carry graphMailbox.
  const graphMailbox = (await resolveOutboundMailbox(ticket.id, ticket.partnerId)) ?? undefined;

  if (!commentId) {
    const composed = await composeLaidOutRequesterMail(ticket, 'ticket_resolved', { fromMailbox: graphMailbox !== undefined });
    return [{
      to,
      subject: subjectOverride ?? composed.subject,
      html: composed.html,
      replyTo: composed.replyTo,
      graphMailbox,
      purpose: 'ticket.customer_notification',
      trigger: 'internal',
      partnerId: ticket.partnerId ?? null,
      partnerName: composed.partnerName,
    }];
  }

  const composed = await composeLaidOutRequesterMail(ticket, 'ticket_comment_notification', { fromMailbox: graphMailbox !== undefined });

  // Reply-content mode (per-partner). By DEFAULT the customer gets the portal
  // "you have a new reply, sign in" notification and the comment text never
  // leaves the platform (leak guard). A partner that does NOT run the client
  // portal can opt in to `fullMessageReply`, which appends the actual public
  // comment text to the email so email becomes a real back-and-forth. Only the
  // just-posted PUBLIC comment is included; internal notes never reach this path
  // (the worker gates on event.payload.isPublic before calling here).
  let html = composed.html;
  // Full message text is appended ONLY on the platform EmailService path (which
  // sends to the resolved requester address, `ticket.submitterEmail`). On the
  // connected-M365 path the reply is a Graph createReply against the latest
  // inbound message, whose recipients can include an external Reply-To/CC we did
  // not validate; putting the actual comment text there would widen a possible
  // mis-routed reply from a bare portal notice to real content. Until that
  // recipient set is validated, M365-mailbox partners keep the notification.
  // (composed.fullMessageReply comes from the partner bits compose already loaded
  // — no second partner read here.)
  if (composed.fullMessageReply && !graphMailbox) {
    // Bound to THIS ticket (never another ticket's comment). deletedAt is SELECTED
    // (not filtered) so we can tell a soft-deleted comment (row present, deletedAt
    // set — terminal, skip the body) apart from a not-yet-committed one (no row —
    // transient, retry).
    const rows = await db
      .select({
        content: ticketComments.content,
        isPublic: ticketComments.isPublic,
        deletedAt: ticketComments.deletedAt,
      })
      .from(ticketComments)
      .where(and(eq(ticketComments.id, commentId), eq(ticketComments.ticketId, ticket.id)))
      .limit(1);
    const comment = rows[0];
    if (!comment) {
      // Pre-commit emission: the comment row may not be visible yet (the event is
      // emitted inside the posting transaction). Throw to retry — same contract as
      // the missing-ticket guard above — so the real reply eventually sends rather
      // than silently degrading to a portal-only notice for a no-portal partner.
      throw new Error(`Comment not found (likely uncommitted): ${commentId}`);
    }
    // Append the body only for a live, public comment on a LIVE ticket. A
    // soft-deleted comment (comment.deletedAt) or a soft-deleted ticket
    // (ticket.deletedAt) must NOT have its text emailed — it is no longer visible
    // in the product (the portal 404s a deleted ticket, routes/portal/tickets.ts
    // requires isNull(tickets.deletedAt)), so emailing the comment would disclose
    // content the customer can no longer see. Fall through to the portal
    // notification without the body. The staff (collectAssigneeNotification) and
    // SLA paths already skip deleted tickets; this mirrors that boundary at the one
    // point comment TEXT would leave the platform. Defense in depth on isPublic:
    // the emitter's gate is the authority; this is a second check.
    if (!ticket.deletedAt && !comment.deletedAt && comment.isPublic && comment.content.trim()) {
      html = appendFullReplyBody(html, comment.content);
    }
  }

  const built = buildThreadingHeaders({ ticketId: ticket.id, commentId });
  const headers = Object.keys(built).length > 0 ? built : undefined;

  // Stamp the thread anchor onto the ticket the FIRST time so inbound replies match
  // PR1's email_thread_key resolver (round-trips with the In-Reply-To/References above).
  const anchor = ticketThreadAnchor(ticket.id);
  if (anchor && !ticket.emailThreadKey) {
    await db.update(tickets).set({ emailThreadKey: anchor }).where(eq(tickets.id, ticket.id));
  }

  return [{
    to,
    subject: subjectOverride ?? composed.subject,
    html,
    replyTo: composed.replyTo,
    headers,
    graphMailbox,
    purpose: 'ticket.customer_notification',
    trigger: 'internal',
    partnerId: ticket.partnerId ?? null,
    partnerName: composed.partnerName,
  }];
}

/**
 * Ticket merge (#8972, spec §3.7). The event's ticket is the SURVIVOR.
 *  - The survivor's assignee gets an in-app notice, unless they did the merge
 *    (same eligibility predicate as assignment; dedupe per source + assignee).
 *  - When `notifyRequester` (D6), the SOURCE's requester gets ONE email from
 *    the partner-editable `ticket_merged` template (Gate B8), threaded to the
 *    survivor (In-Reply-To = the survivor's anchor) so a reply lands there.
 *    Always the platform/partner lane, never the connected M365 mailbox: that
 *    path replies to the survivor's latest inbound message, whose recipients
 *    are the survivor's requester, not this one.
 * Throws (BullMQ retry) while the source does not yet read as merged: the
 * event can be dequeued before the merge transaction is visible.
 */
async function collectMergeNotifications(
  event: Extract<TicketEvent, { type: 'ticket.merged' }>,
  eventId: string,
): Promise<EmailPayload[]> {
  void eventId; // dedupe is per (source, assignee): a retried merge event never re-notifies
  const survivor = await getTicket(event.payload.targetTicketId);
  const source = await getTicket(event.payload.sourceTicketId);
  if (!survivor || !source?.mergedIntoTicketId) {
    throw new Error(`Merge not yet visible (likely uncommitted): ${event.payload.sourceTicketId}`);
  }
  if (survivor.deletedAt) return [];
  const label = survivor.internalNumber ?? survivor.ticketNumber ?? survivor.id;
  const sourceLabel = source.internalNumber ?? source.ticketNumber ?? source.id;
  const partnerId = await resolveCurrentTicketPartner(survivor, event.partnerId);

  const assigneeId = survivor.assignedTo;
  if (assigneeId && assigneeId !== event.actorUserId && partnerId) {
    const assignee = await loadUserCandidate(assigneeId);
    if (assignee && assertSamePartner(assignee, partnerId, { ticketId: survivor.id })
      && await isEligibleTicketRecipient(assignee, partnerId, survivor.orgId, survivor.deviceId)) {
      await createNotification({
        userId: assigneeId,
        orgId: survivor.orgId,
        type: 'ticket',
        priority: 'normal',
        title: `Ticket ${sourceLabel} merged into ${label}`,
        message: survivor.subject,
        link: `/tickets#${survivor.internalNumber ?? survivor.id}`,
        dedupeKey: `ticket:${survivor.id}:merged:${source.id}:${assigneeId}`,
      });
    }
  }

  if (!event.payload.notifyRequester) return [];
  if (!source.submitterEmail) {
    // notifyRequester defaults from the requester identity (contact / portal
    // login), which can exist without an email address on the ticket.
    console.warn(`[TicketNotify] merge notice skipped: ticket ${source.id} has no requester email`);
    return [];
  }
  let href = '';
  let hasPortalUser = false;
  try {
    const resolved = await resolveCommentNotificationPortalHref({
      ticketId: survivor.id,
      orgId: survivor.orgId,
      submitterEmail: source.submitterEmail,
    });
    href = resolved.href;
    hasPortalUser = resolved.hasPortalUser;
  } catch (err) {
    console.error('[TicketNotify] portal href unavailable; sending merge notice without CTA', err);
  }
  const partner = await loadPartnerMailBits(partnerId);
  const route = replyRoute(partner, false); // never sent from the connected mailbox, see above
  const orgName = survivor.orgId ? await getOrgName(survivor.orgId) : '';
  const rendered = renderPartnerEmail({
    id: 'ticket_merged',
    custom: asPartnerEmailCustom(partner.emailTemplates?.ticket_merged),
    vars: {
      ticket_number: customerTicketNumber(source),
      ticket_subject: source.subject ?? '',
      requester_name: source.submitterName ?? '',
      requester_email: source.submitterEmail,
      org_name: orgName,
      partner_name: partner.name,
      portal_url: href,
      email_only_hint: route.arrives && !hasPortalUser ? EMAIL_ONLY_HINT : '',
      merged_into_number: customerTicketNumber(survivor),
      reply_hint: route.arrives ? mergedReplyHint(customerTicketNumber(survivor)) : '',
    },
    ctaUrl: href || undefined,
    brandName: partner.name,
    // The SOURCE's number and subject: the requester knows that ticket, and a
    // reply's subject token resolves through the merge to the survivor (§3.8).
    ticketNumber: customerTicketNumber(source),
    ticketSubject: source.subject,
  });
  // A unique Message-ID under the survivor; In-Reply-To/References = the
  // survivor's anchor, stamped onto it the first time (as a comment reply does).
  const built = buildThreadingHeaders({ ticketId: survivor.id, commentId: `merged-${source.id}` });
  const anchor = ticketThreadAnchor(survivor.id);
  if (anchor && !survivor.emailThreadKey) {
    await db.update(tickets).set({ emailThreadKey: anchor }).where(eq(tickets.id, survivor.id));
  }
  return [{
    to: source.submitterEmail,
    subject: rendered.subject,
    html: rendered.html,
    replyTo: route.replyTo,
    headers: Object.keys(built).length > 0 ? built : undefined,
    purpose: 'ticket.customer_notification',
    trigger: 'internal',
    partnerId: partnerId ?? null,
    partnerName: partner.name.trim() || null,
  }];
}

/**
 * Append the actual reply text to a comment-notification email (fullMessageReply
 * partners only). The body is HTML-escaped and newline-preserved, wrapped in a
 * quoted block below the rendered notification. Kept deliberately simple — the
 * comment `content` is plain text authored by a technician.
 */
function appendFullReplyBody(html: string, body: string): string {
  const safe = escapeHtml(body).replace(/\r?\n/g, '<br>');
  const block =
    '<div style="margin-top:16px;padding:12px 16px;border-left:3px solid #d1d5db;'
    + 'color:#374151;font-size:14px;line-height:1.5;white-space:normal;">'
    + `${safe}</div>`;
  // Splice the block INSIDE the rendered document, immediately before the closing
  // </body>, so the reply text sits within the email body. Concatenating after
  // </html> would place it outside the document, where some mail clients strip or
  // hide trailing content. Fall back to a plain append only if no </body> exists.
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return `${html}${block}`;
  return `${html.slice(0, idx)}${block}${html.slice(idx)}`;
}

/**
 * One-time autoresponse acknowledgement (spec §5). The autoresponder gate
 * (inboundEmail/autoresponder.ts) already applied loop-prevention before
 * emitting; here we just compose + send. Custom html comes from
 * settings.emailTemplates.ticket_autoresponse when set; otherwise inbound
 * autoresponseSubject/Body (plain text); otherwise the hardcoded ack. Loop
 * hygiene: stamp Auto-Submitted: auto-replied and set the ticket thread anchor
 * as Message-ID so the requester's reply threads. Reply-To is the partner
 * inbound address (self-hosted override honored).
 */
async function collectAutoresponse(
  event: Extract<TicketEvent, { type: 'ticket.autoresponse' }>
): Promise<EmailPayload[]> {
  const ticket = await getTicket(event.ticketId);
  if (!ticket) {
    throw new Error(`Ticket not found (likely uncommitted): ${event.ticketId}`);
  }
  // Customer-facing: route the autoresponse through the partner's M365 mailbox when
  // connected (Graph manages threading; the SMTP Auto-Submitted/Message-ID headers
  // are only used on the EmailService fallback path).
  const graphMailbox = (await resolveOutboundMailbox(ticket.id, ticket.partnerId)) ?? undefined;
  const partner = await loadPartnerMailBits(ticket.partnerId);
  const route = replyRoute(partner, graphMailbox !== undefined);
  const orgName = ticket.orgId ? await getOrgName(ticket.orgId) : '';

  const tpl = renderPartnerEmail({
    id: 'ticket_autoresponse',
    custom: asPartnerEmailCustom(partner.emailTemplates?.ticket_autoresponse),
    inboundAutoresponseFallback: {
      subject: partner.inbound?.autoresponseSubject ?? null,
      body: partner.inbound?.autoresponseBody ?? null,
    },
    vars: {
      ticket_number: customerTicketNumber(ticket),
      ticket_subject: ticket.subject ?? event.payload.subject,
      requester_name: ticket.submitterName ?? '',
      requester_email: event.payload.to,
      org_name: orgName,
      partner_name: partner.name,
      reply_hint: route.arrives ? AUTORESPONSE_REPLY_HINT : '',
    },
    brandName: partner.name,
    ticketNumber: customerTicketNumber(ticket),
    ticketSubject: event.payload.subject,
  });

  const headers: Record<string, string> = { 'Auto-Submitted': 'auto-replied' };
  const anchor = ticketThreadAnchor(ticket.id);
  if (anchor) headers['Message-ID'] = anchor;

  return [{
    to: event.payload.to,
    subject: tpl.subject,
    html: tpl.html,
    replyTo: route.replyTo,
    headers,
    bestEffort: true,
    graphMailbox,
    threadedReplyUsesSubject: true,
    purpose: 'ticket.customer_notification',
    // External (#12249): an inbound email from anyone caused this acknowledgement.
    trigger: 'external',
    partnerId: ticket.partnerId ?? null,
    partnerName: partner.name.trim() || null,
  }];
}

async function collectSlaBreachNotification(
  event: Extract<TicketEvent, { type: 'ticket.sla_breached' }>
): Promise<Collected> {
  const ticket = await getTicket(event.ticketId);
  if (!ticket) {
    throw new Error(`Ticket not found (likely uncommitted): ${event.ticketId}`);
  }
  if (ticket.deletedAt) return { emails: [], pushes: [] };
  const partnerId = await resolveCurrentTicketPartner(ticket, event.partnerId);
  if (!partnerId) return { emails: [], pushes: [] };

  const label = ticket.internalNumber ?? ticket.ticketNumber ?? ticket.id;
  const target = event.payload.target;
  const emails: EmailPayload[] = [];
  const pushes: PendingPush[] = [];
  const notified = new Set<string>();
  let orgName: string | null = null;
  const spec = async () =>
    buildTicketPush({
      ticketId: ticket.id,
      reason: 'sla_breached',
      target,
      internalNumber: event.payload.internalNumber,
      orgName: orgName ?? (orgName = await getOrgName(ticket.orgId)),
    });

  /** Once a recipient passes live eligibility, channel preference governs the phone only. */
  const notify = async (userId: string, opts: { push: boolean }): Promise<boolean> => {
    if (notified.has(userId)) return false;
    notified.add(userId);
    const id = await createNotification({
      userId,
      orgId: ticket.orgId,
      type: 'ticket',
      priority: 'normal',
      title: `SLA breached: ${label}`,
      message: `${target} SLA breached for ${ticket.subject}`,
      link: `/tickets#${event.payload.internalNumber ?? event.ticketId}`,
      dedupeKey: `ticket:${ticket.id}:sla:${target}:${userId}`,
    });
    if (id === null) return false; // replay — nothing further, INCLUDING the email
    if (opts.push) pushes.push({ userId, spec: await spec() });
    return true;
  };

  // Owner: live eligibility governs every channel. After that, slaScope still
  // controls only the phone — 'off' keeps the authorized inbox row and email.
  const assigneeId = event.payload.assigneeId;
  if (assigneeId) {
    const assignee = await loadUserCandidate(assigneeId);
    // Same split as the assigned branch: assertSamePartner reports a forged
    // recipient, isEligibleTicketRecipient decides.
    const partnerOk = assignee && assertSamePartner(assignee, partnerId, { ticketId: ticket.id });
    const currentOwner = ticket.assignedTo === undefined || ticket.assignedTo === assigneeId;
    const eligible = assignee && partnerOk && currentOwner &&
      await isEligibleTicketRecipient(assignee, partnerId, ticket.orgId, ticket.deviceId);
    if (assignee && eligible) {
      const prefs = await loadTicketPushPrefs(assigneeId);
      // Short-circuit deliberately: skip the permission round-trip when the
      // preference (or a non-active account) already rules the push out.
      const pushOwner = prefs.slaScope !== 'off';
      // The email is queued only AFTER the dedupe anchor confirms this is not a
      // replay. Queuing it first (as this branch originally did) meant a
      // redelivered BullMQ job re-emailed the owner while the row and the push
      // both deduped — breaking the wave's "a retry re-emails nobody" contract
      // that the assigned branch already honours.
      const wrote = await notify(assigneeId, { push: pushOwner });
      if (wrote && assignee.email) {
        emails.push({
          to: assignee.email,
          subject: stripHeaderBreaks(`SLA breached: ${label} — ${ticket.subject}`),
          html: `<p>The ${escapeHtml(target)} SLA breached for ticket <strong>${escapeHtml(label)}</strong>: ${escapeHtml(ticket.subject)}</p>`,
          bestEffort: true,
          purpose: 'ticket.staff_notification',
        });
      }
    }
  }

  // 'any' subscribers (D5): partner-filtered in SQL, re-authorised per user.
  // Push only — no email.
  //
  // Every subscriber is re-authorized against the current ticket before a row.
  if (partnerId) {
    const { users: subs } = await listAnySlaSubscribers(partnerId);
    for (const sub of subs) {
      if (notified.has(sub.userId)) continue;
      if (!assertSamePartner(sub, partnerId, { ticketId: ticket.id })) continue;
      if (!(await isEligibleTicketRecipient(sub, partnerId, ticket.orgId, ticket.deviceId))) continue;
      await notify(sub.userId, { push: true });
    }
  }

  return { emails, pushes };
}

/**
 * Core handler: runs DB work inside the system context, collects email payloads,
 * then sends emails after the context exits.
 */
/**
 * A customer mail in this event was HELD (#12249). Carries the keys of the
 * payloads that did go out, so the rescheduled re-run sends only the rest.
 */
export class TicketMailHeldError extends Error {
  constructor(readonly held: EmailSendHeldError, readonly deliveredKeys: string[]) {
    super('ticket mail held');
    this.name = 'TicketMailHeldError';
  }
}

export interface HandleTicketEventOptions {
  /** Payload keys delivered by an earlier run of this job before a hold (#12249). */
  alreadyDelivered?: ReadonlySet<string>;
}

export async function handleTicketEvent(event: TicketEvent, jobId?: string, opts: HandleTicketEventOptions = {}): Promise<void> {
  // W07 (#3901): the dedupe anchor. Jobs queued before eventId shipped lack it,
  // so fall back to the BullMQ job id (stable across that job's retries).
  const eventId = event.eventId ?? jobId ?? `legacy:${event.ticketId}:${event.type}`;
  let emailPayloads: EmailPayload[] = [];
  let pending: PendingPush[] = [];
  let pushover: Collected['pushover'];
  let approvalThrottle: ApprovalCollected['throttle'] = null;

  // Snapshot Redis presence before acquiring the collection transaction.
  const holder = event.type === 'ticket.requester_replied' ? await readAssistPresenceHolder(event.ticketId) : null;
  await runWithSystemDbAccess(async () => {
    switch (event.type) {
      case 'ticket.requester_replied': {
        const collected = await collectRequesterReplyNotifications(event, eventId, { presenceHolderUserId: holder?.userId });
        pending = collected.pushes;
        return;
      }
      case 'ticket.created':
      case 'ticket.assigned': {
        const assigneeId = event.payload.assigneeId;
        if (assigneeId) {
          const collected = await collectAssigneeNotification(event, assigneeId, eventId);
          emailPayloads = collected.emails;
          pending = collected.pushes;
          pushover = collected.pushover;
        }
        return;
      }
      case 'ticket.sla_breached': {
        // NOT gated on assigneeId any more: an UNASSIGNED breach still fans out
        // to partner-wide ('any') SLA subscribers.
        const collected = await collectSlaBreachNotification(event);
        emailPayloads = collected.emails;
        pending = collected.pushes;
        return;
      }
      case 'ticket.commented': {
        // Payload-trust contract: the worker TRUSTS event.payload.isPublic — the
        // EMITTER is the sole authority on visibility. inboundEmailService always
        // emits isPublic:true for an inbound customer comment; an internal note never
        // emits a public ticket.commented event. The DEFAULT notification is
        // template-only (no comment content). The one path that loads ticket_comments
        // is the explicit per-partner fullMessageReply opt-in (see collectRequesterEmail),
        // gated on isPublic + not-deleted + non-graph and HTML-escaped; every other
        // outbound body/subject stays content-free (see ticketNotifyWorker.leak.test.ts).
        // Skip requester email for inbound comments — the comment originated FROM the
        // requester's email, so echoing it back would create a mail loop.
        // W07 (#4176): a published AI reply goes to the intent's pinned
        // recipient with the disclosure, never through the lane default.
        if (event.payload.aiReplyIntentId) {
          if (event.payload.isPublic && !event.payload.inbound) {
            emailPayloads = await collectAiReplyEmail(event, {
              getTicket,
              compose: (ticket, opts) => composeLaidOutRequesterMail(ticket, 'ticket_comment_notification', opts),
              appendFullReplyBody,
              threadingHeaders: (ticketId, commentId) => {
                const built = buildThreadingHeaders({ ticketId, commentId });
                return Object.keys(built).length > 0 ? built : undefined;
              },
            });
          }
          return;
        }
        if (event.payload.isPublic && !event.payload.inbound) {
          emailPayloads = await collectRequesterEmail(event, event.payload.commentId);
        }
        return;
      }
      case 'ticket.updated':
      case 'ticket.link_added':
      case 'ticket.link_removed': {
        // Plain field edits (subject, priority, …) and ticket-to-ticket link
        // changes (#7900 W02) notify no one in Phase 1 — explicit no-op case
        // so the exhaustiveness default stays meaningful.
        return;
      }
      case 'ticket.autoresponse': {
        emailPayloads = await collectAutoresponse(event);
        return;
      }
      case 'ticket.merged': {
        emailPayloads = await collectMergeNotifications(event, eventId);
        return;
      }
      case 'ticket.status_changed': {
        // #3828 wave-6-3 task 2: resolutionNote no longer rides the event
        // payload (it is free-text ticket content) — read it off the ticket
        // row that collectRequesterEmail fetches instead.
        if (event.payload.to === 'resolved') {
          emailPayloads = await collectRequesterEmail(
            event,
            undefined,
            (ticket) => {
              // Freshness guard (read-your-own-write race): the ticket row fetched
              // here can be STALE relative to the status_changed event that queued
              // this job — emitTicketEvent fires while the request transaction is
              // still open (ticketService.ts), and this queue's jobs carry no
              // delay. Retry ONLY while the row still reads the event's PRE-
              // transition status (`event.payload.from`) — that is the one case
              // that actually means "not yet committed" (`resolutionNote` here
              // can be null, or a previous resolution's stale text). The moment
              // the row reads anything else — including a status the ticket has
              // moved on to SINCE this resolve (e.g. resolve->closed, or a fast
              // reopen) — the transition described by THIS event committed, and
              // conflating that with "not yet visible" was the bug: with the
              // queue's `attempts: 3` / exponential backoff (~6s window), any
              // resolve->closed or resolve->reopen inside that window failed
              // every attempt and the requester never got the resolved email.
              // Once committed, compose from the row's current `resolutionNote`
              // — reopen does not clear it (changeTicketStatus's reopen branch),
              // so it still reflects the resolution this event is reporting.
              if (ticket.status === event.payload.from) {
                throw new Error(
                  `Ticket transition not yet visible (likely uncommitted): ${ticket.id}`
                );
              }
            },
          );
        }
        return;
      }
      case 'ticket.approval_requested':
      case 'ticket.approval_decided': {
        // #4617 W04: customer approver / notify emails + staff in-app rows.
        // Re-validated against the committed request row (ticketApprovalNotify.ts).
        const collected = event.type === 'ticket.approval_requested'
          ? await collectApprovalRequested(event)
          : await collectApprovalDecided(event);
        emailPayloads = collected.emails.map(approvalMailPayload);
        approvalThrottle = collected.throttle;
        return;
      }
      default: {
        const _exhaustive: never = event;
        console.warn('[TicketNotify] Unhandled event type:', (_exhaustive as TicketEvent).type);
      }
    }
  });

  // Push materialisation and delivery — all OUTSIDE the collection context
  // (#1105). The collection transaction above is now bounded to permission
  // reads and notification inserts; the Redis throttle runs with no DB context
  // open at all, and the device read gets its own SHORT, batched system context
  // (the alertWorker pattern: one short context per DB read, never a blanket
  // wrap around a fan-out loop). Deliberately BEFORE the email early-return
  // below: a push-only recipient ('any' SLA subscriber) produces zero emails.
  const admitted = await admitPush(pending);
  const pushJobs = admitted.length > 0
    ? await runWithSystemDbAccess(() => resolvePushJobs(admitted))
    : [];

  for (const job of pushJobs) {
    const r = await dispatchPushToTokens(job.tokens, job.spec, 'ticket');
    if (r.errors > 0) {
      console.warn(`[TicketNotify] ticket push partial failure ticket=${event.ticketId} dispatched=${r.dispatched} errors=${r.errors}`);
    }
  }

  // Approval re-notification throttle: claimed in Redis with no DB context
  // open, only when there is mail to send (in-app rows were already written).
  if (approvalThrottle && emailPayloads.length > 0 && !(await admitApprovalMail(approvalThrottle, eventId))) {
    emailPayloads = [];
  }

  // Send emails OUTSIDE the DB context to avoid idle-in-transaction pool poison (#1105).
  const delivery = await sendEmailPayloads(emailPayloads, opts.alreadyDelivered);

  // #12249: a held mail is rescheduled by processTicketEventJob, not retried
  // here. Release an approval claim first: the re-run must be able to claim it
  // again, and the delivered keys stop it re-sending what already went out.
  if (delivery.held) {
    if (approvalThrottle) await releaseApprovalMail(approvalThrottle, eventId);
    throw new TicketMailHeldError(delivery.held, delivery.deliveredKeys);
  }

  // Approval mail is best-effort per recipient, so a failure would otherwise
  // be swallowed while the throttle claim stays held — and the approver would
  // never hear of the request (or, for a decision, the 7-day dedupe key would
  // suppress it for good). When NOTHING was delivered, release this event's
  // claim and throw so BullMQ retries; no recipient got a copy, so a retry
  // duplicates nothing. A partial failure keeps the claim and is reported.
  if (approvalThrottle && delivery.attempted > 0) {
    if (delivery.delivered === 0) {
      await releaseApprovalMail(approvalThrottle, eventId);
      throw new Error(`[TicketNotify] every approval email failed (${event.type}, requestId=${event.type === 'ticket.approval_requested' || event.type === 'ticket.approval_decided' ? event.payload.requestId : ''})`);
    }
    if (delivery.delivered < delivery.attempted) {
      captureException(new Error(`[TicketNotify] ${delivery.attempted - delivery.delivered} of ${delivery.attempted} approval emails failed (${event.type})`));
    }
  }

  // Pushover after email, best-effort: a slow or failing Pushover call never
  // delays or suppresses the email, and never fails the job.
  if (pushover) {
    try {
      const pending = pushover;
      const resolved = await runWithSystemDbAccess(() => collectAssignmentPushover(pending));
      if (!resolved) return;
      const result = await sendPushoverNotification(resolved.config, resolved.payload);
      if (!result.success) console.warn('[TicketNotify] ticket-assignment Pushover failed', result.error);
    } catch (err) {
      console.warn('[TicketNotify] ticket-assignment Pushover failed', err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Customer approval mail: partner lane, one recipient per message, best effort
 * — a BullMQ retry would re-send to every recipient, so one bad address must
 * not fail the job.
 */
function approvalMailPayload(m: ApprovalMail): EmailPayload {
  return {
    to: m.to,
    subject: stripHeaderBreaks(m.subject),
    html: m.html,
    bestEffort: true,
    purpose: 'ticket.customer_notification',
    trigger: 'internal',
    partnerId: m.partnerId,
    partnerName: m.partnerName,
  };
}

/**
 * Identifies a payload across a rescheduled re-run of the same job (#12249).
 * Hashed: the key is stored in the job's Redis data, which outlives the job,
 * and must not carry the recipient address or the ticket subject.
 */
export function ticketPayloadKey(p: { purpose: string; to: string; subject: string }): string {
  return createHash('sha256').update([p.purpose, p.to, p.subject].join('\n')).digest('hex');
}

interface EmailDelivery {
  attempted: number;
  delivered: number;
  deliveredKeys: string[];
  /** The first held send (#12249). A held payload never throws out of the loop. */
  held: EmailSendHeldError | null;
}

/** `delivered` counts payloads handed to a transport; a missing transport or a swallowed best-effort error is not delivered. */
async function sendEmailPayloads(
  emailPayloads: EmailPayload[],
  alreadyDelivered: ReadonlySet<string> = new Set(),
): Promise<EmailDelivery> {
  const deliveredKeys: string[] = [];
  let held: EmailSendHeldError | null = null;
  if (emailPayloads.length === 0) return { attempted: 0, delivered: 0, deliveredKeys, held };
  let delivered = 0;
  // getEmailService() may be null (no platform transport configured). Graph payloads
  // must still send in that case, so the null-guard moved inside the loop's EmailService
  // branch rather than short-circuiting the whole send phase.
  const email = getEmailService();

  for (const payload of emailPayloads) {
    const send = async (): Promise<boolean> => {
      // W07 (#4176): last line of defence. collectAiReplyEmail withholds an AI
      // reply on an unpinned Graph lane, so this never fires in practice.
      if (payload.aiReply && payload.graphMailbox && !GRAPH_REPLY_RECIPIENTS_PINNED) {
        throw new Error('AI reply refused on a Graph lane whose recipients are not pinned');
      }
      // Customer-facing reply via the partner's connected M365 mailbox (Graph).
      if (payload.graphMailbox) {
        const { tenantId, mailbox, originalMessageId } = payload.graphMailbox;
        if (originalMessageId) {
          if (payload.threadedReplyUsesSubject) {
            await sendThreadedReply({ tenantId, mailbox }, originalMessageId, payload.html, { subject: payload.subject });
          } else {
            await sendThreadedReply({ tenantId, mailbox }, originalMessageId, payload.html);
          }
        } else {
          await sendNewMail({ tenantId, mailbox }, payload.to, payload.subject, payload.html);
        }
        return true;
      }
      // Platform EmailService path (tech/assignee notifications + customers on partners
      // with no connected mailbox). Skip silently if no transport is configured.
      if (!email) return false;
      // Branch rather than spread: `purpose` is the discriminant of
      // SendEmailParams, so a union-typed value would not narrow.
      if (payload.purpose === 'ticket.customer_notification') {
        await email.sendEmail({
          to: payload.to,
          subject: payload.subject,
          html: payload.html,
          replyTo: payload.replyTo,
          headers: payload.headers,
          purpose: 'ticket.customer_notification',
          trigger: payload.trigger,
          partnerId: payload.partnerId,
          partnerName: payload.partnerName,
        });
        return true;
      }
      await email.sendEmail({
        to: payload.to,
        subject: payload.subject,
        html: payload.html,
        replyTo: payload.replyTo,
        headers: payload.headers,
        purpose: 'ticket.staff_notification'
      });
      return true;
    };

    const key = ticketPayloadKey(payload);
    if (alreadyDelivered.has(key)) {
      // Sent by an earlier run of this job, before a hold rescheduled it.
      delivered += 1;
      deliveredKeys.push(key);
      continue;
    }
    try {
      if (payload.bestEffort) {
        try {
          if (await send()) { delivered += 1; deliveredKeys.push(key); }
        } catch (err) {
          if (isEmailSendHeldError(err)) throw err;
          console.error('[TicketNotify] email send failed', err instanceof Error ? err.message : err);
        }
      } else {
        // Non-best-effort: let throw bubble up so BullMQ can retry.
        if (await send()) { delivered += 1; deliveredKeys.push(key); }
      }
    } catch (err) {
      // A held send is not a failure to retry in seconds: note it, carry on
      // with the other payloads, and let the job reschedule (#12249).
      if (!isEmailSendHeldError(err)) throw err;
      held ??= err;
    }
  }
  return { attempted: emailPayloads.length, delivered, deliveredKeys, held };
}

/**
 * The longest a held customer mail waits (#12249): one full UTC day plus the
 * retry spread, so a mail held just after midnight still gets the next window.
 * Past it the mail is dropped with a logged reason; ticket mail older than
 * that would be noise, not news.
 */
export const TICKET_HELD_MAX_AGE_MS = 26 * 60 * 60 * 1000;

type TicketEventJobData = TicketEvent & { heldDeliveredKeys?: string[] };

/**
 * The worker's processor. A held mail moves the job to the held error's
 * retryAt (moveToDelayed + DelayedError: no attempt is spent) while the job is
 * younger than TICKET_HELD_MAX_AGE_MS, recording what already went out; past
 * that it completes with a logged drop. Every other error keeps BullMQ's
 * normal retry.
 */
export async function processTicketEventJob(job: Job<TicketEventJobData>, token: string | undefined): Promise<void> {
  const alreadyDelivered = new Set(job.data.heldDeliveredKeys ?? []);
  try {
    await handleTicketEvent(job.data, job.id, { alreadyDelivered });
  } catch (err) {
    if (!(err instanceof TicketMailHeldError)) throw err;
    const decision = heldSendDecision(err.held, { firstAttemptAt: job.timestamp, maxAgeMs: TICKET_HELD_MAX_AGE_MS });
    if (decision.action === 'drop') {
      logHeldSendDropped('ticketNotifyWorker', err.held, {
        jobId: job.id, ticketId: job.data.ticketId, eventType: job.data.type, dropReason: decision.reason,
      });
      return;
    }
    // Without the lock token the job cannot be moved; the normal retry applies.
    if (!token) throw err.held;
    await job.updateData({ ...job.data, heldDeliveredKeys: [...new Set([...alreadyDelivered, ...err.deliveredKeys])] });
    await job.moveToDelayed(decision.at.getTime(), token);
    console.warn('[TicketNotify] held customer mail rescheduled', {
      jobId: job.id, ticketId: job.data.ticketId, reason: err.held.reason, at: decision.at.toISOString(),
    });
    throw new DelayedError();
  }
}

let worker: Worker<TicketEventJobData> | null = null;

export function initializeTicketNotifyWorker(): Promise<void> {
  if (worker) return Promise.resolve();

  worker = new Worker<TicketEventJobData>(
    TICKET_EVENTS_QUEUE,
    (job: Job<TicketEventJobData>, token?: string) => processTicketEventJob(job, token),
    { connection: getBullMQConnection(), concurrency: 5 }
  );
  attachWorkerObservability(worker, 'ticketNotifyWorker');

  worker.on('error', (error) => {
    console.error('[TicketNotify] Worker error:', error);
  });

  worker.on('failed', (job, error) => {
    const type = job?.data?.type;
    const ticketId = job?.data?.ticketId;
    const attempts = job?.attemptsMade;
    console.error(`[TicketNotify] Job ${job?.id} failed (type=${type}, ticketId=${ticketId}, attempts=${attempts}):`, error);
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  });

  return Promise.resolve();
}

export async function shutdownTicketNotifyWorker(): Promise<void> {
  if (worker) {
    await worker.close();
    worker = null;
  }
}
