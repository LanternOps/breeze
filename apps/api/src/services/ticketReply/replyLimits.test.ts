import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AI_REPLIES_PER_ORG_PER_DAY,
  AI_REPLIES_PER_REQUESTER_PER_DAY,
  aiReplyCapLockStatement,
  consecutiveAiRepliesQuery,
  countDailyAiReplies,
  dailyAiRepliesQuery,
  loadReplyMergeSet,
  MAX_CONSECUTIVE_AI_REPLIES,
  replyMergeSetQuery,
} from './replyLimits';

const dialect = new PgDialect();
const flat = (q: { sql: string }) => q.sql.replace(/\s+/g, ' ');
const ORG = '11111111-1111-4111-8111-111111111111';
const TICKET = '33333333-3333-4333-8333-333333333333';

describe('AI reply limits (W07 #4176, W00 C10)', () => {
  it('pins the C10 numbers', () => {
    expect(MAX_CONSECUTIVE_AI_REPLIES).toBe(2);
    expect(AI_REPLIES_PER_REQUESTER_PER_DAY).toBe(6);
    expect(AI_REPLIES_PER_ORG_PER_DAY).toBe(200);
  });

  it('the cap lock is a transaction-scoped advisory lock keyed by the org', () => {
    const q = dialect.sqlToQuery(aiReplyCapLockStatement(ORG));
    expect(flat(q)).toBe('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))');
    expect(q.params).toEqual(['ticket_ai_reply_cap', ORG]);
  });

  it('the consecutive count is reset by the newest public human comment on this ticket', () => {
    const q = dialect.sqlToQuery(consecutiveAiRepliesQuery(TICKET));
    const s = flat(q);
    expect(s).toContain('c.ticket_id = $1::uuid AND c.reply_intent_id IS NOT NULL');
    expect(s).toContain("h.deleted_at IS NULL AND h.is_public = true AND h.origin_principal_kind = 'user'");
    expect(s).toContain("'-infinity'::timestamp");
    expect(q.params).toEqual([TICKET, TICKET]);
  });

  it('the daily counts go through tickets.org_id, over the last 24 hours, and count every published reply', () => {
    const q = dialect.sqlToQuery(dailyAiRepliesQuery(ORG, 'requester@example.com'));
    const s = flat(q);
    expect(s).toContain('JOIN tickets t ON t.id = c.ticket_id WHERE t.org_id = $2::uuid');
    expect(s).toContain("c.created_at > now() - interval '24 hours'");
    expect(s).toContain('lower(t.submitter_email) = $1');
    expect(s).not.toContain('deleted_at');
    expect(q.params).toEqual(['requester@example.com', ORG]);
  });

  it('the merge set is pinned to the org and covers tickets merged into this one', () => {
    const q = dialect.sqlToQuery(replyMergeSetQuery(TICKET, ORG));
    const s = flat(q);
    expect(s).toContain('t.org_id = $1::uuid AND (t.id = $2::uuid OR t.merged_into_ticket_id = $3::uuid)');
    expect(s).toContain('JOIN devices d ON d.id = m.device_id AND d.org_id = $4::uuid');
    expect(q.params).toEqual([ORG, TICKET, TICKET, ORG]);
  });

  it('reads rows from either execute result shape', async () => {
    const tx = { execute: vi.fn().mockResolvedValueOnce([{ org_count: 3, requester_count: 1 }]) };
    expect(await countDailyAiReplies(tx as never, ORG, 'r@example.com')).toEqual({ org: 3, requester: 1 });
    tx.execute.mockResolvedValueOnce({ rows: [{ requester_count: 2, device_names: ['PRN-01'] }] });
    expect(await loadReplyMergeSet(tx as never, TICKET, ORG)).toEqual({ requesterPartyCount: 2, deviceNames: ['PRN-01'] });
  });
});
