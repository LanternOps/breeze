import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  aiReplyLoopReason,
  INBOUND_LOOP_FACT_MAX_CHARS,
  latestCustomerCommentWhere,
  latestCustomerInboundWhere,
  loopFactsOf,
  type InboundLoopFacts,
} from './loopFacts';
import type { NormalizedInboundEmail } from './types';

function msg(over: Partial<NormalizedInboundEmail> = {}): NormalizedInboundEmail {
  return {
    provider: 'mailgun',
    providerMessageId: 'pm-1',
    to: 'support@example.com',
    from: 'requester@example.com',
    subject: 'Printer jam',
    text: 'It jams again.',
    messageId: '<m1@example.com>',
    attachments: [],
    raw: {},
    ...over,
  };
}

const clean: InboundLoopFacts = {
  v: 1,
  autoSubmitted: null,
  precedence: null,
  xLoop: null,
  returnPath: null,
  outboundMarker: null,
  messageId: '<m1@example.com>',
  from: 'requester@example.com',
  truncated: false,
};

describe('loopFactsOf (W07 #4176)', () => {
  it('keeps the normalized loop signals, versioned', () => {
    expect(loopFactsOf(msg({ autoSubmitted: 'auto-generated', xLoop: 'gw', precedence: 'bulk', returnPath: '<>', outboundMarker: '1' })))
      .toEqual({ v: 1, autoSubmitted: 'auto-generated', precedence: 'bulk', xLoop: 'gw', returnPath: '<>', outboundMarker: '1', messageId: '<m1@example.com>', from: 'requester@example.com', truncated: false });
  });

  it('records absent signals as null', () => {
    expect(loopFactsOf(msg())).toEqual(clean);
  });

  it('caps stored header text at 256 chars', () => {
    expect(INBOUND_LOOP_FACT_MAX_CHARS).toBe(256);
    const facts = loopFactsOf(msg({ xLoop: 'x'.repeat(5000), from: `${'a'.repeat(400)}@example.com` }));
    expect(facts.xLoop).toHaveLength(256);
    expect(facts.from).toHaveLength(256);
    expect(facts.truncated).toBe(true);
  });

  it('a cut header fails closed: a keyword past the cap is never read as clean', () => {
    const facts = loopFactsOf(msg({ autoSubmitted: `(${'c'.repeat(300)}) auto-replied` }));
    expect(facts.truncated).toBe(true);
    expect(aiReplyLoopReason(facts, 'tickets.example.com')).toBe('facts_truncated');
  });
});

describe('aiReplyLoopReason (W07 #4176)', () => {
  it('a clean message is not a loop', () => {
    expect(aiReplyLoopReason(clean, 'tickets.example.com')).toBeNull();
  });

  it.each([
    [{ autoSubmitted: 'auto-generated' }, 'auto-submitted'],
    [{ autoSubmitted: 'auto-replied' }, 'auto-replied'],
    [{ precedence: 'list' }, 'precedence'],
    [{ precedence: 'bulk' }, 'precedence'],
    [{ xLoop: 'gw' }, 'x-loop'],
    [{ outboundMarker: '1' }, 'outbound-marker'],
    [{ messageId: '<ticket-abc-def@tickets.example.com>' }, 'own-message-id'],
    [{ from: 'no-reply@example.com' }, 'system-sender'],
    [{ from: 'someone@tickets.example.com' }, 'self-domain'],
    [{ returnPath: '<>' }, 'null-return-path'],
  ] as const)('%o -> %s', (over, reason) => {
    expect(aiReplyLoopReason({ ...clean, ...over }, 'tickets.example.com')).toBe(reason);
  });

  it('missing facts are a loop reason, never a pass', () => {
    expect(aiReplyLoopReason(null, undefined)).toBe('facts_missing');
  });

  it('an unknown facts version is treated as missing', () => {
    expect(aiReplyLoopReason({ ...clean, v: 2 } as unknown as InboundLoopFacts, undefined)).toBe('facts_missing');
  });
});

describe('latest customer inbound predicates (W07 #4176)', () => {
  const dialect = new PgDialect();
  const TICKET = '33333333-3333-4333-8333-333333333333';

  it('reads only the ticket\'s created/matched inbound rows', () => {
    const q = dialect.sqlToQuery(latestCustomerInboundWhere(TICKET));
    expect(q.sql).toContain('"ticket_email_inbound"."ticket_id" = $1');
    expect(q.sql).toContain('"ticket_email_inbound"."parse_status" in ($2, $3)');
    expect(q.params).toEqual([TICKET, 'created', 'matched']);
  });

  it('reads the newest live public customer comment', () => {
    const q = dialect.sqlToQuery(latestCustomerCommentWhere(TICKET));
    expect(q.sql).toContain('"ticket_comments"."ticket_id" = $1');
    expect(q.sql).toContain('"ticket_comments"."deleted_at" is null');
    expect(q.sql).toContain('"ticket_comments"."is_public" = $2');
    expect(q.sql).toContain('"ticket_comments"."author_type" in ($3, $4)');
    expect(q.params).toEqual([TICKET, true, 'email', 'portal']);
  });
});
