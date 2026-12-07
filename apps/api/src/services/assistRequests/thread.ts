import { createHash } from 'node:crypto';
import type { AssistRequestThread, AssistThreadMessage } from '@breeze/shared';
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { ownedRequestConditions, type RequestDevice, type RequestPrincipal } from './access';
import { getOwnedRequestDetail } from './list';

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

export async function getAssistRequestThread(
  device: RequestDevice, principal: RequestPrincipal, id: string, since?: string,
): Promise<AssistRequestThread | null> {
  // Capture the sequence before fetching the display. A later staff commit can remain unread.
  const request = await getOwnedRequestDetail(device, principal, id);
  if (!request) return null;
  const owner = ownedRequestConditions(device, principal);
  const rows = await db.execute<AssistThreadMessage & Record<string, unknown>>(sql`
    WITH RECURSIVE family AS (
      SELECT id, ticket_id FROM assist_requests WHERE id = ${id} AND ${owner}
      UNION
      SELECT assist_requests.id, assist_requests.ticket_id FROM assist_requests
        JOIN family ON family.id = assist_requests.folded_into_request_id WHERE ${owner}
    ), visible AS (
      SELECT t.id, f.id AS request_id, t.description, t.created_at, t.submitter_name, t.merged_into_ticket_id
      FROM tickets t JOIN family f ON f.ticket_id = t.id
      WHERE t.org_id = ${device.orgId} AND t.deleted_at IS NULL
    ), messages AS (
      SELECT t.request_id AS id, 'you' AS sender, t.submitter_name AS author, coalesce(t.description, '') AS body,
        t.created_at, '[]'::jsonb AS attachments, 0 AS position
      FROM visible t WHERE t.merged_into_ticket_id IS NULL
      UNION ALL
      SELECT c.id, CASE WHEN c.author_type='assist' THEN 'you' ELSE 'staff' END,
        coalesce(c.author_name, u.name), c.content, c.created_at,
        coalesce((
          SELECT jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.original_filename,
            'contentType', a.content_type, 'byteSize', a.byte_size) ORDER BY a.id)
          FROM ticket_attachments a
          WHERE a.ticket_id = c.ticket_id AND a.comment_id = c.id AND a.org_id = ${device.orgId}
        ), '[]'::jsonb), 1
      FROM ticket_comments c JOIN visible t ON t.id = c.ticket_id LEFT JOIN users u ON u.id = c.user_id
      WHERE c.is_public AND c.deleted_at IS NULL AND c.comment_type = 'comment'
    )
    SELECT id, sender AS "from", author AS "authorName", body, attachments,
      to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM messages ORDER BY CASE WHEN position = 0 AND id = (
      SELECT id FROM messages WHERE position = 0 ORDER BY created_at, id LIMIT 1
    ) THEN 0 ELSE 1 END, created_at, position, id
  `);
  return { request, live: null, ...messageDelta([...rows], since) };
}
