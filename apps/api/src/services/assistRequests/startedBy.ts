import { sql, type SQL } from 'drizzle-orm';
import { requestFamilyFrom } from './foldChain';
import { assistStaffName } from './staffName';

/** Match the thread's oldest unmerged ticket. Reuse the console's scoped family
 * when available, otherwise walk from the outer, already authorized ticket. */
export function starterNameSql(visibility: SQL, existingRoot?: SQL) {
  const family = existingRoot ? sql`` : sql`WITH RECURSIVE family AS (
    ${requestFamilyFrom(sql`t.id = tickets.id AND t.org_id = tickets.org_id`)}
  )`;
  return sql<string | null>`(
    ${family}
    SELECT CASE WHEN r.entry_point = 'technician' THEN coalesce(c.author_name, u.name, '') END
    FROM family member
    JOIN tickets ON tickets.id = member.ticket_id AND tickets.org_id = member.org_id
    JOIN assist_requests r ON r.id = member.id
    LEFT JOIN ticket_comments c ON c.ticket_id = r.ticket_id AND c.client_nonce = r.client_nonce
      AND c.is_public AND c.deleted_at IS NULL AND c.comment_type = 'comment'
    LEFT JOIN users u ON u.id = c.user_id
    WHERE tickets.deleted_at IS NULL AND tickets.merged_into_ticket_id IS NULL AND ${visibility}
      ${existingRoot ? sql`AND member.root_ticket_id = ${existingRoot}` : sql``}
    ORDER BY tickets.created_at, member.id LIMIT 1
  )`;
}

/** An unnamed technician still started the request. Never substitute an unsafe display name. */
export function startedBy(raw: string | null) {
  return raw == null ? null : { name: assistStaffName(raw) ?? '' };
}
