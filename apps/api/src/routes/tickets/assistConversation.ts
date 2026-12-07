import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { db } from '../../db';
import { aiMessages, aiSessions, assistRequests } from '../../db/schema';
import { requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { userRateLimit } from '../../middleware/userRateLimit';
import { writeAuditEventStrict } from '../../services/auditEvents';
import { PERMISSIONS } from '../../services/permissions';
import { captureException } from '../../services/sentry';
import { deviceInSiteScope } from './siteScope';
import { getScopedTicketOr404 } from './tickets';

/**
 * The technician opens the assistant conversation behind an Assist request
 * (#13240 W07, plan Task 32).
 *
 * The conversation is the session named in `assist_requests.ai_session_id` for
 * the ticket the caller can open, and nothing else: no request field names a
 * session. Access is the ticket's own (TICKETS_READ + getScopedTicketOr404),
 * plus the caller's site and device axes over the device the conversation
 * happened on (the origin device may differ from the ticket's), every query runs in the request's DB context so RLS is the floor, and each
 * read is audited with the ticket id only, before the response is sent. The
 * conversation shown is the one the person handed off: messages written at or
 * before the request was created, nothing later.
 */

export const ASSIST_CONVERSATION_LIMITS = { messages: 500, textChars: 20_000 } as const;

export interface AssistConversationMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

export interface AssistConversation {
  messages: AssistConversationMessage[];
  /** Older messages were left out (more than `messages` matched). */
  truncated: boolean;
  /** At least one long message was cut; its text ends with an ellipsis. */
  shortened: boolean;
}

/** The roles whose text a person wrote or read on the device. */
const CONVERSATION_ROLES = ['user', 'assistant'] as const;
type ConversationRole = (typeof CONVERSATION_ROLES)[number];

interface MessageRow {
  role: string;
  content: string | null;
  contentBlocks: unknown;
  toolName: string | null;
  toolUseId: string | null;
  createdAt: Date;
}

function isConversationRole(role: string): role is ConversationRole {
  return (CONVERSATION_ROLES as readonly string[]).includes(role);
}

function isTextBlock(block: unknown): block is { type: 'text'; text: string } {
  return typeof block === 'object' && block !== null
    && (block as { type?: unknown }).type === 'text'
    && typeof (block as { text?: unknown }).text === 'string'
    && (block as { text: string }).text.length > 0;
}

/**
 * The text of one message, or null when it carries none a person wrote or was
 * shown as an answer. An ALLOWLIST: a user or assistant row with no tool
 * columns, whose text is its `text` content blocks when it has blocks, and its
 * plain `content` only when it has none. Every other block type (tool calls,
 * tool results, reasoning, attachments, cards) and every other role is left
 * out without being named here.
 */
export function conversationText(row: MessageRow): string | null {
  if (!isConversationRole(row.role)) return null;
  if (row.toolName !== null || row.toolUseId !== null) return null;
  if (row.contentBlocks === null || row.contentBlocks === undefined) {
    return typeof row.content === 'string' && row.content.length > 0 ? row.content : null;
  }
  if (!Array.isArray(row.contentBlocks)) return null;
  const text = row.contentBlocks.filter(isTextBlock).map((b) => b.text).join('\n\n');
  return text.length > 0 ? text : null;
}

const ELLIPSIS = '\u2026';

/**
 * At most `max` UTF-16 units: a longer text keeps its start and ends with an
 * ellipsis, never leaving half a surrogate pair before it.
 */
function cutText(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = max - ELLIPSIS.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end) + ELLIPSIS, cut: true };
}

/**
 * The same predicate as `conversationText`, in SQL, so the 500-message bound
 * counts only rows that will be shown. `strict` jsonpath: lax mode would
 * unwrap a nested array or an array-valued `type` that the JS allowlist drops.
 * A JSON `null` in content_blocks reads as no blocks, as it does in JS.
 * Built per call: a module-level `sql` would read the schema at import time.
 */
const hasConversationText = () => sql`(CASE
  WHEN jsonb_typeof(${aiMessages.contentBlocks}) = 'array'
    THEN jsonb_path_exists(${aiMessages.contentBlocks}, 'strict $[*] ? (@.type == "text" && @.text.type() == "string" && @.text != "")')
  ELSE (${aiMessages.contentBlocks} IS NULL OR jsonb_typeof(${aiMessages.contentBlocks}) = 'null')
    AND ${aiMessages.content} IS NOT NULL AND ${aiMessages.content} <> ''
END)`;

interface TicketKey { id: string; orgId: string }

/**
 * ai_messages.created_at is a timestamp without time zone holding UTC wall
 * clock; assist_requests.created_at is timestamptz. The send time is taken as
 * UTC wall-clock text with microseconds, so the bound is exact and does not
 * depend on the connection's time zone.
 */
export const requestSentAtUtc = () =>
  sql<string>`to_char(${assistRequests.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

/** Messages written at or before the request was sent. */
export const writtenAtOrBefore = (sentAtUtc: string) => sql`${aiMessages.createdAt} <= ${sentAtUtc}::timestamp`;

type DeviceAxes = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>;

/**
 * null when the ticket has no request, no linked session, an origin device
 * outside the caller's site or device axes, or a session that is not the
 * origin device's in the ticket's org (the binding the create route checked).
 */
export async function loadAssistConversation(ticket: TicketKey, axes: DeviceAxes): Promise<AssistConversation | null> {
  const [request] = await db
    .select({
      aiSessionId: assistRequests.aiSessionId,
      originDeviceId: assistRequests.originDeviceId,
      sentAt: requestSentAtUtc(),
    })
    .from(assistRequests)
    .where(and(eq(assistRequests.ticketId, ticket.id), eq(assistRequests.orgId, ticket.orgId)))
    .limit(1);
  if (!request?.aiSessionId || !request.originDeviceId) return null;
  if (!(await deviceInSiteScope(axes, request.originDeviceId))) return null;

  const [session] = await db
    .select({ id: aiSessions.id })
    .from(aiSessions)
    .where(and(
      eq(aiSessions.id, request.aiSessionId),
      eq(aiSessions.orgId, ticket.orgId),
      eq(aiSessions.deviceId, request.originDeviceId),
    ))
    .limit(1);
  if (!session) return null;

  const rows = await db
    .select({
      id: aiMessages.id,
      role: aiMessages.role,
      content: aiMessages.content,
      contentBlocks: aiMessages.contentBlocks,
      toolName: aiMessages.toolName,
      toolUseId: aiMessages.toolUseId,
      createdAt: aiMessages.createdAt,
    })
    .from(aiMessages)
    .where(and(
      eq(aiMessages.sessionId, session.id),
      inArray(aiMessages.role, [...CONVERSATION_ROLES]),
      isNull(aiMessages.toolName),
      isNull(aiMessages.toolUseId),
      hasConversationText(),
      writtenAtOrBefore(request.sentAt),
    ))
    .orderBy(desc(aiMessages.createdAt), desc(aiMessages.id))
    .limit(ASSIST_CONVERSATION_LIMITS.messages + 1);

  const truncated = rows.length > ASSIST_CONVERSATION_LIMITS.messages;
  let shortened = false;
  const messages: AssistConversationMessage[] = [];
  for (const row of rows.slice(0, ASSIST_CONVERSATION_LIMITS.messages).reverse()) {
    const text = conversationText(row);
    if (text === null || !isConversationRole(row.role)) continue;
    const bounded = cutText(text, ASSIST_CONVERSATION_LIMITS.textChars);
    if (bounded.cut) shortened = true;
    messages.push({ role: row.role, text: bounded.text, createdAt: row.createdAt.toISOString() });
  }
  return { messages, truncated, shortened };
}

const idParam = z.object({ id: z.string().guid() });

const notFound = (c: Context) => c.json({ error: 'Conversation not found', code: ERROR_CODES.NOT_FOUND }, 404);

export const ticketAssistConversationRoutes = new Hono();

// GET /tickets/:id/assist-conversation: read-only; any query parameter is ignored.
ticketAssistConversationRoutes.get(
  '/:id/assist-conversation',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.TICKETS_READ.resource, PERMISSIONS.TICKETS_READ.action),
  zValidator('param', idParam),
  userRateLimit('ticket-assist-conversation', 60, 60),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    if (auth.scope === 'organization' && !auth.orgId) {
      return c.json({ error: 'Organization context required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }

    const ticket = await getScopedTicketOr404(auth, id);
    if (!ticket) return notFound(c);

    const conversation = await loadAssistConversation(ticket, auth);
    if (!conversation) return notFound(c);

    // Every read is recorded before any text leaves the API. The audit row is
    // written on its own connection outside the request transaction
    // (services/auditService.ts), so a failed write cannot poison the request
    // transaction; it answers 503 and returns no messages.
    try {
      await writeAuditEventStrict(c, {
        orgId: ticket.orgId,
        action: 'ticket.assist_conversation.view',
        resourceType: 'ticket',
        resourceId: ticket.id,
        details: { ticketId: ticket.id },
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
    } catch (err) {
      console.error('[tickets] assist conversation audit failed:', err);
      captureException(err instanceof Error ? err : new Error(String(err)), c, { area: 'ticket_assist_conversation_audit' });
      return c.json({ error: 'Service temporarily unavailable' }, 503);
    }

    c.header('Cache-Control', 'private, no-store');
    return c.json(conversation);
  },
);
