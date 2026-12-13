import type { TicketAuthorRole, TicketCommentChannel } from '@breeze/shared';
import { sql, type SQL } from 'drizzle-orm';
import type { ticketComments, tickets } from '../db/schema';

// SQL counterpart of isSystemAuthoredComment in ticketService, including ordinary
// internal notes written by the system.
function systemAuthored(c: typeof ticketComments) {
  return sql`(${c.commentType} in ('status_change', 'assignment', 'time_entry', 'system')
    or ${c.authorType} = 'system' or ${c.originPrincipalKind} = 'system')`;
}

function aiAuthored(c: typeof ticketComments) {
  return sql`(${c.originPrincipalKind} = 'ai_agent' or ${c.authorType} = 'ai_agent')`;
}

export function commentChannelSql(c: typeof ticketComments): SQL<TicketCommentChannel> {
  return sql<TicketCommentChannel>`coalesce(${c.channel}, case
    when ${systemAuthored(c)} or ${aiAuthored(c)} then 'console'
    when ${c.authorType} in ('assist', 'portal', 'email') then ${c.authorType}
    else 'console'
  end)`;
}

/** Join the parent ticket so both portal and contact identities can match its requester. */
export function commentAuthorRoleSql(c: typeof ticketComments, t: typeof tickets): SQL<TicketAuthorRole> {
  return sql<TicketAuthorRole>`coalesce(${c.authorRole}, case
    when ${systemAuthored(c)} then 'system'
    when ${aiAuthored(c)} then 'ai_assistant'
    when ${c.originalAuthorKind} = 'requester' or ${c.authorType} = 'assist' then 'requester'
    when ${c.authorType} = 'email' and ${c.portalUserId} is null and ${c.senderContactId} is null then 'technician'
    when ${c.authorType} in ('portal', 'email') then case
      when (${c.portalUserId} is not null and ${c.portalUserId} = ${t.submittedBy})
        or (${c.senderContactId} is not null and ${c.senderContactId} = ${t.requesterContactId}) then 'requester'
      else 'participant'
    end
    else 'technician'
  end)`;
}
