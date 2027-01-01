/**
 * Customer work approval notifications (#4617 spec §6.4, W04 T3). Called by
 * ticketNotifyWorker's `ticket.approval_requested` / `ticket.approval_decided`
 * arms, inside the worker's system DB context; returns customer mail for the
 * worker to send after that context closes (#1105).
 *
 * COMMITTED-STATE CONTRACT. Some emitters queue these events while their
 * transaction is still open (the time-entry writers, the staff approval
 * routes); the portal decide route queues strictly after commit. So every
 * event is re-validated against the committed request row:
 * - requested: row missing, or row revision < event revision → THROW (not yet
 *   visible; BullMQ retries). Row revision > event revision → drop (a newer
 *   event owns it). Not pending any more → drop.
 * - decided: row missing → drop (erased with its ticket). Row still pending →
 *   THROW (uncommitted, or the decision rolled back — either way nothing is
 *   sent). Row status ≠ event status → drop.
 *
 * CUSTOMER EMAIL CONTENT is the approval summary only: ticket number and
 * subject, the ask, the snapshot figures, the deadline and a link to the
 * authenticated portal Approvals page (`/approvals#<request id>`; the id is
 * not a credential). Never ticket comments, the description, time-entry
 * detail, staff names, or the staff message (that is shown in the portal).
 * One message per recipient; nobody sees another recipient's address.
 *
 * APPROVER WITHOUT A PORTAL LOGIN: approvers are billing contacts, and many
 * never got a login. They get no button and no request to sign in, but whom to
 * call or write to; staff record the decision on their behalf. Who can sign in
 * follows the organization's portal access policy; where we cannot know, the
 * mail offers both ways ({@link approverAccess}). The mail does
 * not offer a reply: this sender sets no ticket Reply-To, and inbound mail only adds a reply
 * to a ticket for its requester or an earlier participant (threadMatcher.ts).
 *
 * THROTTLE. Approver/notify emails for a request are claimed with Redis
 * `SET NX EX` per request id for APPROVAL_NOTIFY_COOLDOWN_SECONDS, so a burst
 * of held entries (each bumps the revision) sends one email. A staff re-ask
 * creates a NEW request id, so it is never throttled by the old one; a re-ask
 * that joins an already-pending request is a revision bump and is throttled.
 * Redis unavailable → fail open (send). In-app staff rows are never throttled;
 * they dedupe per request through `user_notifications.dedupe_key`.
 *
 * PORTAL TICKETING OFF (`portal_branding.enable_tickets = false`): the
 * Approvals page 403-bounces, so no request email (and no portal link) is
 * sent; staff get an in-app notice to record the decision on the customer's
 * behalf. A missing branding row is fail-open, like the portal gate (#2345).
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { customerTicketNumber, formatMoney, type EmailTemplateId } from '@breeze/shared';
import { db, withDbTransaction } from '../db';
import { organizations, partners, portalBranding, portalUserIdentities, portalUsers, ticketApprovalRequests, tickets, type TicketApprovalRequest } from '../db/schema';
import { escapeHtml, renderParagraph } from '../services/emailLayout';
import { partnerEmailCustomFromSettings, renderPartnerEmail, type PartnerEmailCustom } from '../services/emailTemplates/renderPartnerEmail';
import { resolvePartnerSupportContact } from '../services/partnerSupportContact';
import { isSignInMethodAllowed, resolvePortalAccessPolicy, type ResolvedPortalAccessPolicy } from '../services/portalAccessPolicy';
import { isPasswordEligible } from '../services/portalAccountState';
import { portalBase } from '../services/portalUrl';
import { resolveOrgTimezone } from '../services/portal/timezone';
import { getRedis } from '../services/redis';
import { captureException } from '../services/sentry';
import { assertSamePartner, isEligibleTicketRecipient, loadUserCandidate } from '../services/ticketPush';
import { createNotification } from '../services/userNotifications';
import type { TicketEvent } from '../services/ticketEvents';

export const APPROVAL_NOTIFY_COOLDOWN_SECONDS = 15 * 60;
/** A decision confirmation is sent once per request and status; the key outlives any retry. */
export const APPROVAL_DECIDED_DEDUPE_SECONDS = 7 * 24 * 3600;

const FORMAT_LOCALE = 'en-US';

type RequestedEvent = Extract<TicketEvent, { type: 'ticket.approval_requested' }>;
type DecidedEvent = Extract<TicketEvent, { type: 'ticket.approval_decided' }>;

export interface ApprovalMail {
  to: string;
  subject: string;
  html: string;
  partnerId: string | null;
  partnerName: string | null;
}

export interface ApprovalCollected {
  emails: ApprovalMail[];
  /** Claimed in Redis right before sending; a failed claim drops `emails`. */
  throttle: { key: string; ttlSeconds: number } | null;
}

const NONE: ApprovalCollected = { emails: [], throttle: null };

// ── Text ────────────────────────────────────────────────────────────────

export function formatApprovalMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return `${h} h ${m} m`;
  if (h) return `${h} h`;
  return `${m} m`;
}

type AskFields = Pick<TicketApprovalRequest,
  'trigger' | 'requestedExtensionMinutes' | 'requestedExtensionAmount' | 'currencyCode' | 'coverageStartsAt' | 'coverageEndsAt'>;

function formatWhen(d: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(FORMAT_LOCALE, { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(d);
  } catch {
    return d.toISOString();
  }
}

/** "Up to 2 h 30 m ($375.00) more", or the after-hours window in words. */
export function approvalAskText(req: AskFields, timeZone = 'UTC'): string {
  if (req.trigger === 'after_hours') {
    if (req.coverageStartsAt && req.coverageEndsAt) {
      return `After-hours work from ${formatWhen(req.coverageStartsAt, timeZone)} to ${formatWhen(req.coverageEndsAt, timeZone)}`;
    }
    return 'After-hours work on this ticket';
  }
  const minutes = req.requestedExtensionMinutes ? formatApprovalMinutes(req.requestedExtensionMinutes) : null;
  const amount = req.requestedExtensionAmount && req.currencyCode && Number(req.requestedExtensionAmount) > 0
    ? formatMoney(req.requestedExtensionAmount, req.currencyCode, FORMAT_LOCALE) : null;
  if (minutes && amount) return `Up to ${minutes} (${amount}) more`;
  if (minutes || amount) return `Up to ${minutes ?? amount} more`;
  return 'Additional work on this ticket';
}

type SnapshotFields = Pick<TicketApprovalRequest,
  'budgetMinutesAtRequest' | 'consumedMinutesAtRequest' | 'budgetAmountAtRequest' | 'consumedAmountAtRequest' | 'currencyCode'>;

/** "Budget 10 h, used 9 h 45 m; Budget $1,500.00, used $1,462.50" — only axes the ticket budgets. */
export function approvalSnapshotText(req: SnapshotFields): string {
  const parts: string[] = [];
  if (req.budgetMinutesAtRequest != null) {
    parts.push(`Budget ${formatApprovalMinutes(req.budgetMinutesAtRequest)}, used ${formatApprovalMinutes(req.consumedMinutesAtRequest ?? 0)}`);
  }
  if (req.budgetAmountAtRequest != null && req.currencyCode) {
    parts.push(`Budget ${formatMoney(req.budgetAmountAtRequest, req.currencyCode, FORMAT_LOCALE)}, used ${formatMoney(req.consumedAmountAtRequest ?? '0', req.currencyCode, FORMAT_LOCALE)}`);
  }
  return parts.join('; ');
}

// ── Loading ─────────────────────────────────────────────────────────────

interface LoadedContext {
  req: TicketApprovalRequest;
  ticket: { id: string; orgId: string; internalNumber: string | null; ticketNumber: string | null; subject: string; assignedTo: string | null; deviceId: string | null; partnerId: string };
  /** Staff-facing label (internal number first). */
  label: string;
  /** Customer-facing label: `customerTicketNumber`, the number the portal shows (#12865). */
  customerLabel: string;
  orgName: string;
}

async function loadRequest(requestId: string): Promise<TicketApprovalRequest | null> {
  const [req] = await db.select().from(ticketApprovalRequests).where(eq(ticketApprovalRequests.id, requestId)).limit(1);
  return req ?? null;
}

/** The request's live ticket and its partner, or null when the ticket is gone. */
async function loadTicketContext(req: TicketApprovalRequest): Promise<LoadedContext | null> {
  const [t] = await db.select({
    id: tickets.id, orgId: tickets.orgId, partnerId: tickets.partnerId, internalNumber: tickets.internalNumber,
    ticketNumber: tickets.ticketNumber, subject: tickets.subject, assignedTo: tickets.assignedTo,
    deviceId: tickets.deviceId, deletedAt: tickets.deletedAt,
  }).from(tickets).where(and(eq(tickets.id, req.ticketId), eq(tickets.orgId, req.orgId))).limit(1);
  if (!t || t.deletedAt) return null;
  const [org] = await db.select({ name: organizations.name, partnerId: organizations.partnerId })
    .from(organizations).where(eq(organizations.id, req.orgId)).limit(1);
  const partnerId = t.partnerId ?? org?.partnerId ?? null;
  if (!partnerId) {
    console.warn('[TicketApprovalNotify] no resolvable partner; nothing sent', `requestId=${req.id}`);
    return null;
  }
  return {
    req,
    ticket: { ...t, partnerId },
    label: t.internalNumber ?? t.ticketNumber ?? t.id,
    customerLabel: customerTicketNumber(t) ?? t.id,
    orgName: org?.name ?? '',
  };
}

interface PortalSettings { ticketing: boolean; supportEmail: string | null; supportPhone: string | null }

async function loadPortalSettings(orgId: string): Promise<PortalSettings> {
  const [row] = await db.select({
    enableTickets: portalBranding.enableTickets, supportEmail: portalBranding.supportEmail, supportPhone: portalBranding.supportPhone,
  }).from(portalBranding).where(eq(portalBranding.orgId, orgId)).limit(1);
  return {
    ticketing: row?.enableTickets !== false,
    supportEmail: row?.supportEmail?.trim() || null,
    supportPhone: row?.supportPhone?.trim() || null,
  };
}

/** The organization's sign-in settings, or null when they cannot be read: the mail must go out either way. */
async function loadAccessPolicy(orgId: string): Promise<ResolvedPortalAccessPolicy | null> {
  try {
    // In a savepoint: a failed read must not spoil the job's transaction.
    return await withDbTransaction(() => resolvePortalAccessPolicy(orgId));
  } catch (err) {
    console.error('[TicketApprovalNotify] portal access policy unavailable; offering both ways to answer', err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return null;
  }
}

const SSO_BUTTONS = { entra: 'Sign in with Microsoft', google: 'Sign in with Google' } as const;
const allowedProviders = (policy: ResolvedPortalAccessPolicy) =>
  (['entra', 'google'] as const).filter((p) => isSignInMethodAllowed(policy, p));

/** `login`: can sign in. `none`: cannot. `unknown`: perhaps, so the mail offers both ways to answer. */
type ApproverAccess = 'login' | 'none' | 'unknown';

/**
 * How each of `emails` (normalized) can answer, by the sign-in rules of this
 * org's portal (routes/portal/auth.ts, services/portalOidc/accountResolution.ts):
 * - An active account with browser access signs in with a password where the
 *   policy allows passwords, or with a linked identity that is not disabled
 *   where it allows that provider.
 * - In `instant` mode an add-in account (no browser access yet) is granted it
 *   at its first sign-in with such an identity.
 * - In `instant` mode a person without an account gets one at the first sign-in,
 *   if their address belongs to the provider, which we cannot know. An account
 *   that already holds the address is refused there, so it stays `none`.
 */
async function approverAccess(orgId: string, emails: string[], policy: ResolvedPortalAccessPolicy | null): Promise<Map<string, ApproverAccess>> {
  if (!policy || emails.length === 0) return new Map(emails.map((e) => [e, 'unknown']));
  const providers: readonly string[] = allowedProviders(policy);
  const instant = policy.effective.ssoNewPersonMode.value === 'instant' && providers.length > 0;
  const email = sql<string>`lower(trim(${portalUsers.email}))`;
  // One row per account and usable identity.
  const rows = await db.select({
    email, status: portalUsers.status, browserAccess: portalUsers.browserAccess, authMethod: portalUsers.authMethod,
    hasPassword: sql<boolean>`${portalUsers.passwordHash} is not null`, provider: portalUserIdentities.provider,
  }).from(portalUsers).leftJoin(portalUserIdentities, and(
    eq(portalUserIdentities.portalUserId, portalUsers.id), isNull(portalUserIdentities.disabledAt),
  )).where(and(eq(portalUsers.orgId, orgId), inArray(email, emails)));

  const access = new Map<string, ApproverAccess>(emails.map((e) => [e, instant ? 'unknown' : 'none']));
  for (const row of rows) if (access.get(row.email) !== 'login') {
    const byPassword = row.browserAccess === 'granted' && row.hasPassword && isPasswordEligible(row) && isSignInMethodAllowed(policy, 'password');
    const byIdentity = row.provider !== null && providers.includes(row.provider)
      && (row.browserAccess === 'granted' || (row.browserAccess === 'none' && instant));
    access.set(row.email, row.status === 'active' && (byPassword || byIdentity) ? 'login' : 'none');
  }
  return access;
}

async function loadPartner(partnerId: string): Promise<{ name: string; settings: unknown }> {
  const [p] = await db.select({ name: partners.name, settings: partners.settings })
    .from(partners).where(eq(partners.id, partnerId)).limit(1);
  return { name: p?.name ?? '', settings: p?.settings ?? null };
}

// ── Staff in-app ────────────────────────────────────────────────────────

/** Ticket assignee and the requesting staff user, each re-authorised for this ticket, minus `exclude`. */
async function notifyStaff(ctx: LoadedContext, n: { kind: string; title: string; message: string; exclude?: string | null }): Promise<void> {
  const ids = [...new Set([ctx.ticket.assignedTo, ctx.req.requestedByUserId].filter((v): v is string => !!v))]
    .filter((id) => id !== n.exclude);
  for (const userId of ids) {
    const candidate = await loadUserCandidate(userId);
    if (!candidate || !assertSamePartner(candidate, ctx.ticket.partnerId, { ticketId: ctx.ticket.id })) continue;
    if (!(await isEligibleTicketRecipient(candidate, ctx.ticket.partnerId, ctx.ticket.orgId, ctx.ticket.deviceId))) continue;
    await createNotification({
      userId,
      orgId: ctx.ticket.orgId,
      type: 'ticket',
      priority: 'normal',
      title: n.title,
      message: n.message,
      link: `/tickets#${ctx.ticket.internalNumber ?? ctx.ticket.id}`,
      dedupeKey: `ticket-approval:${ctx.req.id}:${n.kind}:${userId}`,
    });
  }
}

// ── Customer mail ───────────────────────────────────────────────────────

function approvalsLink(requestId: string): string | undefined {
  try {
    return `${portalBase()}/approvals#${requestId}`;
  } catch (err) {
    // portalBase throws rather than emit a dead link; send without the button.
    console.error('[TicketApprovalNotify] portal URL unavailable; sending without a link', err instanceof Error ? err.message : err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return undefined;
  }
}

/** Whom to give the answer to: the support contact the portal shows (routes/portal/branding.ts). */
function answerByContact(ctx: LoadedContext, portal: PortalSettings, partner: { name: string; settings: unknown }): string {
  const fallback = resolvePartnerSupportContact(partner.settings, 'portal');
  const phone = portal.supportPhone ?? fallback.phone;
  const email = portal.supportEmail ?? fallback.email;
  const ways = [phone && `call ${phone}`, email && `write to ${email}`].filter(Boolean).join(' or ')
    || `contact ${partner.name.trim() || 'your service provider'}`;
  return `${ways} with your answer and the ticket number ${ctx.customerLabel}, and someone will record your decision.`;
}

/** For an approver who cannot sign in. */
const noLoginHint = (contact: string) => `You don't need a portal account to answer. ${contact[0]!.toUpperCase()}${contact.slice(1)}`;

/** For an approver who perhaps can: the button, in the words of the sign-in page (LoginForm.tsx), and whom to contact. */
function bothWaysHint(contact: string, policy: ResolvedPortalAccessPolicy | null): string {
  const buttons = policy ? allowedProviders(policy).map((p) => `"${SSO_BUTTONS[p]}"`).join(' or ') : '';
  const signIn = buttons ? `Sign in with your work account: choose ${buttons} in the portal.` : 'Sign in to the portal to answer.';
  return `${signIn} If you can't sign in, ${contact}`;
}

/** A saved text is usually an edited copy of the default: drop the default's sign-in sentence (also its older "deny" wording) from it. */
function withoutSignIn(settings: unknown): PartnerEmailCustom | null {
  const custom = partnerEmailCustomFromSettings(settings, 'ticket_approval_requested_approver');
  return custom && { ...custom, html: custom.html?.replace(/Sign in to the portal to approve or (?:decline|deny)\.\s*/g, '') ?? null };
}

function composeMail(
  id: EmailTemplateId, ctx: LoadedContext, partner: { name: string; settings: unknown },
  extraVars: Record<string, string>, ctaUrl?: string, layout: { variant?: string; bodyBeforeCta?: string; custom?: PartnerEmailCustom | null } = {},
): Omit<ApprovalMail, 'to'> {
  const rendered = renderPartnerEmail({
    id,
    custom: partnerEmailCustomFromSettings(partner.settings, id),
    vars: {
      ticket_number: ctx.customerLabel,
      ticket_subject: ctx.ticket.subject,
      org_name: ctx.orgName,
      partner_name: partner.name,
      portal_url: ctaUrl ?? '',
      ...extraVars,
    },
    ctaUrl,
    brandName: partner.name,
    ticketNumber: ctx.customerLabel,
    ticketSubject: ctx.ticket.subject,
    ...layout,
  });
  return { subject: rendered.subject, html: rendered.html, partnerId: ctx.ticket.partnerId, partnerName: partner.name.trim() || null };
}

const mailTo = (to: string[], m: Omit<ApprovalMail, 'to'>): ApprovalMail[] => to.map((address) => ({ ...m, to: address }));

// ── Arms ────────────────────────────────────────────────────────────────

export async function collectApprovalRequested(event: RequestedEvent): Promise<ApprovalCollected> {
  const req = await loadRequest(event.payload.requestId);
  if (!req || req.revision < event.payload.revision) {
    throw new Error(`Approval request not visible at revision ${event.payload.revision} (likely uncommitted): ${event.payload.requestId}`);
  }
  if (req.revision > event.payload.revision || req.status !== 'pending') return NONE;
  const ctx = await loadTicketContext(req);
  if (!ctx) return NONE;

  const portal = await loadPortalSettings(req.orgId);
  if (!portal.ticketing) {
    await notifyStaff(ctx, {
      kind: 'portal-off',
      title: `Portal approvals are off: ${ctx.label}`,
      message: 'Customer portal ticketing is off for this organization, so no approval email was sent. '
        + "Contact the customer and record the decision on the customer's behalf.",
    });
    return NONE;
  }
  if (req.approverEmails.length === 0) {
    await notifyStaff(ctx, {
      kind: 'no-approver',
      title: `No approver on file: ${ctx.label}`,
      message: "Add a billing contact for this customer, or record the decision on the customer's behalf.",
    });
  }

  const partner = await loadPartner(ctx.ticket.partnerId);
  const timeZone = await resolveOrgTimezone(req.orgId);
  const link = approvalsLink(req.id);
  const summary = { approval_ask: approvalAskText(req, timeZone), approval_snapshot: approvalSnapshotText(req) };
  const approverVars = { ...summary, approval_expires: formatWhen(req.expiresAt, timeZone) };
  // Without a link nobody has a button to press, login or not.
  const policy = link && req.approverEmails.length > 0 ? await loadAccessPolicy(req.orgId) : null;
  const access = link ? await approverAccess(req.orgId, req.approverEmails, policy) : new Map<string, ApproverAccess>();
  const approvers = (a: ApproverAccess) => req.approverEmails.filter((e) => (access.get(e) ?? 'none') === a);
  const contact = answerByContact(ctx, portal, partner);
  const withHint = (hint: string) => ({
    variant: 'no_login', custom: withoutSignIn(partner.settings), bodyBeforeCta: renderParagraph(escapeHtml(hint)),
  });
  const emails = [
    ...mailTo(approvers('login'), composeMail('ticket_approval_requested_approver', ctx, partner, approverVars, link)),
    ...mailTo(approvers('unknown'),
      composeMail('ticket_approval_requested_approver', ctx, partner, approverVars, link, withHint(bothWaysHint(contact, policy)))),
    // No button, but a saved text that prints {{portal_url}} keeps its address.
    ...mailTo(approvers('none'),
      composeMail('ticket_approval_requested_approver', ctx, partner, { ...approverVars, portal_url: link ?? '' }, undefined,
        withHint(noLoginHint(contact)))),
    ...mailTo(req.notifyEmails.filter((e) => !req.approverEmails.includes(e)),
      composeMail('ticket_approval_requested_notify', ctx, partner, summary, link)),
  ];
  return { emails, throttle: { key: `ticket-approval-notify:${req.id}`, ttlSeconds: APPROVAL_NOTIFY_COOLDOWN_SECONDS } };
}

const DECIDED_TITLE: Record<DecidedEvent['payload']['status'], string> = {
  approved: 'Customer approved more work',
  denied: 'Customer denied more work',
  expired: 'Customer approval expired',
  cancelled: 'Customer approval withdrawn',
};

export async function collectApprovalDecided(event: DecidedEvent): Promise<ApprovalCollected> {
  const req = await loadRequest(event.payload.requestId);
  if (!req) return NONE;
  if (req.status === 'pending') {
    throw new Error(`Approval decision not visible (likely uncommitted or rolled back): ${event.payload.requestId}`);
  }
  if (req.status !== event.payload.status) return NONE;
  const ctx = await loadTicketContext(req);
  if (!ctx) return NONE;

  const status = event.payload.status;
  await notifyStaff(ctx, {
    kind: `decided:${status}`,
    title: `${DECIDED_TITLE[status]}: ${ctx.label}`,
    message: ctx.ticket.subject,
    exclude: event.actorUserId,
  });

  // Only a customer-visible decision is confirmed to the customer; an expiry
  // or a staff withdrawal leaves the portal page as the record.
  if (status !== 'approved' && status !== 'denied') return NONE;
  const partner = await loadPartner(ctx.ticket.partnerId);
  const timeZone = await resolveOrgTimezone(req.orgId);
  const recipients = [...new Set([...req.approverEmails, ...req.notifyEmails])];
  const mail = composeMail('ticket_approval_decided', ctx, partner, {
    approval_ask: approvalAskText(req, timeZone), approval_snapshot: approvalSnapshotText(req),
    // The portal pages say "declined"; the stored status stays 'denied'.
    approval_status: status === 'denied' ? 'declined' : status,
  });
  return {
    emails: mailTo(recipients, mail),
    throttle: { key: `ticket-approval-notify:${req.id}:decided:${status}`, ttlSeconds: APPROVAL_DECIDED_DEDUPE_SECONDS },
  };
}

const RELEASE_IF_OWNER = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/** Release THIS event's claim (compare-and-delete), so a retry can send. Best effort. */
export async function releaseApprovalMail(throttle: { key: string }, eventId: string): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.eval(RELEASE_IF_OWNER, 1, throttle.key, eventId);
  } catch (err) {
    console.warn('[TicketApprovalNotify] throttle release failed', err instanceof Error ? err.message : err);
  }
}

/** Claim the throttle key. Run OUTSIDE any DB context. Fails open when Redis is unavailable. */
export async function admitApprovalMail(throttle: { key: string; ttlSeconds: number }, eventId: string): Promise<boolean> {
  const redis = getRedis();
  if (!redis) {
    console.warn('[TicketApprovalNotify] Redis unavailable; sending without the re-notification throttle');
    return true;
  }
  try {
    return (await redis.set(throttle.key, eventId, 'EX', throttle.ttlSeconds, 'NX')) === 'OK';
  } catch (err) {
    console.warn('[TicketApprovalNotify] throttle claim failed; sending', err instanceof Error ? err.message : err);
    return true;
  }
}
