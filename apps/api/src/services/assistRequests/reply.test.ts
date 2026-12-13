import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import { pendingReplyAttachments } from './reply';

it('claims only the named pending uploads of the originating request, ticket and organization', () => {
  const ids = ['d6afd77f-1df1-4b5f-aba1-6bcde4acefe2', 'c24f4562-bc7f-433b-892c-4f8325862537'];
  const source = { id: 'request', ticketId: 'ticket', orgId: 'org' };
  const query = new PgDialect().sqlToQuery(pendingReplyAttachments(ids, source));
  expect(query.sql).toBe('("ticket_attachments"."id" = ANY(ARRAY[$1::uuid, $2::uuid])'
    + ' and "ticket_attachments"."assist_request_id" = $3 and "ticket_attachments"."ticket_id" = $4'
    + ' and "ticket_attachments"."org_id" = $5 and "ticket_attachments"."comment_id" is null)');
  expect(query.params).toEqual([...ids, source.id, source.ticketId, source.orgId]);
});
