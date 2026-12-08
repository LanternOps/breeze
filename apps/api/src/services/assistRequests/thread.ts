import { createHash } from 'node:crypto';
import type { AssistRequestThread, AssistThreadMessage } from '@breeze/shared';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { ownedRequestFamily, resolveOwnedRequestHead, type RequestDevice, type RequestPrincipal } from './access';
import { getOwnedRequestDetail } from './list';
import { readAssistPresence } from './presence';
import { assistStaffName } from './staffName';

const MAX_MESSAGES = 500;

/** A prefix digest also detects edits, deletions, and older messages folded into the conversation. */
function messageDelta(messages: AssistThreadMessage[], since?: string) {
  const hash = createHash('sha256');
  let cursor = hash.copy().digest('base64url');
  let start = 0;
  for (const [index, message] of messages.entries()) {
    hash.update(JSON.stringify(message)).update('\n');
    cursor = hash.copy().digest('base64url');
    if (cursor === since) start = index + 1;
  }
  return { messages: messages.slice(start), cursor };
}

async function readThreadRows(
  device: RequestDevice, principal: RequestPrincipal, id: string,
) {
  // Capture the sequence before fetching the display. A later staff commit can remain unread.
  const head = await resolveOwnedRequestHead(device, principal, id);
  if (!head) return null;
  const detail = await getOwnedRequestDetail(device, principal, head);
  if (!detail) return null;
  const { ticketId, ...request } = detail;
  const rows = await db.execute<AssistThreadMessage & Record<string, unknown>>(sql`
    WITH RECURSIVE family AS (${ownedRequestFamily(device, principal, head)}), visible AS (
      SELECT t.id, f.id AS request_id, t.description, t.created_at, t.submitter_name, t.merged_into_ticket_id
      FROM tickets t JOIN family f ON f.ticket_id = t.id
      WHERE t.org_id = ${device.orgId} AND t.deleted_at IS NULL
    ), opening AS (
      SELECT request_id AS id, id AS ticket_id, created_at, 0 AS position
      FROM visible WHERE merged_into_ticket_id IS NULL ORDER BY created_at, request_id LIMIT 1
    ), recent AS (
      SELECT request_id AS id, id AS ticket_id, created_at, 0 AS position
      FROM visible WHERE merged_into_ticket_id IS NULL AND request_id <> (SELECT id FROM opening)
      UNION ALL
      SELECT c.id, c.ticket_id, c.created_at, 1 FROM ticket_comments c JOIN visible t ON t.id = c.ticket_id
      WHERE c.is_public AND c.deleted_at IS NULL AND c.comment_type = 'comment'
      ORDER BY created_at DESC, position DESC, id DESC LIMIT ${MAX_MESSAGES}
    ), page AS (
      SELECT *, true AS first FROM opening UNION ALL SELECT *, false AS first FROM recent
    )
    SELECT p.id,
      CASE WHEN p.position = 0 OR c.author_type = 'assist' THEN 'you' ELSE 'staff' END AS "from",
      CASE WHEN p.position = 0 THEN t.submitter_name ELSE coalesce(c.author_name, u.name) END AS "authorName",
      CASE WHEN p.position = 0 THEN coalesce(t.description, '') ELSE c.content END AS body,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.original_filename,
          'contentType', a.content_type, 'byteSize', a.byte_size) ORDER BY a.id)
        FROM ticket_attachments a
        WHERE a.ticket_id = p.ticket_id AND a.comment_id = c.id AND a.org_id = ${device.orgId}
      ), '[]'::jsonb) AS attachments,
      to_char(p.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM page p JOIN visible t ON t.id = p.ticket_id
    LEFT JOIN ticket_comments c ON p.position = 1 AND c.id = p.id
    LEFT JOIN users u ON u.id = c.user_id
    ORDER BY p.first DESC, p.created_at, p.position, p.id
  `);
  const truncated = rows.length > MAX_MESSAGES;
  // One extra chronological row identifies a full window while keeping the opening in slot zero.
  const messages = truncated ? [rows[0]!, ...rows.slice(2)] : [...rows];
  return { request, ticketId, truncated, messages };
}

export async function getAssistRequestThread(
  device: RequestDevice, principal: RequestPrincipal, id: string, since: string | undefined,
  inHelper: <T>(read: () => Promise<T>) => Promise<T>,
): Promise<AssistRequestThread | null> {
  const data = await inHelper(() => readThreadRows(device, principal, id));
  if (!data) return null;
  const messages = data.messages.map(message => message.from === 'staff' && message.authorName !== null
    ? { ...message, authorName: assistStaffName(message.authorName) } : message);
  const live = await readAssistPresence(data.ticketId);
  return { request: data.request, live, truncated: data.truncated, ...messageDelta(messages, since) };
}
