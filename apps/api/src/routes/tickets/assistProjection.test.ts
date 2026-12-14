import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn<(query: SQL) => Promise<unknown[]>>() }));

vi.mock('../../db', () => {
  const qb = new QueryBuilder();
  return { db: { select: qb.select.bind(qb), execute: executeMock } };
});

import { loadTicketRequestFamilies } from '../../services/assistRequests/family';
vi.mock('../../services/assistRequests/presence', () => ({ readAssistPresenceHolder: vi.fn() }));
import { readAssistPresenceHolder } from '../../services/assistRequests/presence';
import { loadAssistBlocks, loadAssistLive, loadContinuedAs, wantsPersonCondition } from './assistProjection';

const dialect = new PgDialect();
const unrestricted = { scope: 'system' as const, partnerId: null };
const T1 = { id: 'aaaaaaaa-0000-4000-8000-000000000001', orgId: 'bbbbbbbb-0000-4000-8000-000000000001' };
const T2 = { id: 'aaaaaaaa-0000-4000-8000-000000000002', orgId: 'bbbbbbbb-0000-4000-8000-000000000002' };

const row = (over: Record<string, unknown> = {}) => ({
  rootTicketId: T1.id, depth: 0, ticketId: T1.id, orgId: T1.orgId, entryPoint: 'form', wantsPerson: true, blocking: false,
  ownerDisplayName: 'dlopez', contactHint: 'Teams, after 2pm',
  foldedIntoRequestId: null, deviceHostname: 'DANA-LT-042',
  conversationSessionId: null, ...over,
});

beforeEach(() => {
  executeMock.mockReset().mockResolvedValue([]);
});

describe('conversation family visibility', () => {
  it('requires a readable ticket match for every row available to related', async () => {
    await loadTicketRequestFamilies([T1], { scope: 'organization', partnerId: null, allowedSiteIds: ['site-a'] });
    const { sql } = dialect.sqlToQuery(executeMock.mock.calls[0]![0]);
    // An inner join drops a family member when the caller's readable tickets contain no match.
    expect(sql).toMatch(/FROM family\s+JOIN assist_requests ON assist_requests\.id = family\.id\s+(?:INNER )?JOIN readable_tickets ON readable_tickets\.id = family\.ticket_id AND readable_tickets\.org_id = family\.org_id/);
  });
});

describe('loadAssistBlocks', () => {
  it('matches each ticket and org together, preserving owner and origin at every hop', async () => {
    await loadAssistBlocks([T1, T2], unrestricted);
    expect(executeMock).toHaveBeenCalledTimes(1);
    const { sql, params } = dialect.sqlToQuery(executeMock.mock.calls[0]![0]);
    expect(sql).toContain('(t.id, t.org_id) IN (($1::uuid, $2::uuid), ($3::uuid, $4::uuid))');
    expect(params).toEqual([T1.id, T1.orgId, T2.id, T2.orgId, 64]);
    for (const column of ['org_id', 'owner_key', 'origin_device_id', 'origin_agent_id', 'origin_ownership_epoch']) {
      expect(sql).toContain(`assist_requests.${column} = family.${column}`);
    }
    expect(sql).toContain('"devices"."org_id" = "assist_requests"."org_id"');
    expect(sql).toContain('"ai_sessions"."id" = "assist_requests"."ai_session_id"');
    expect(sql).toContain('"ai_sessions"."org_id" = "assist_requests"."org_id"');
    expect(sql).toContain('"ai_sessions"."device_id" = "devices"."id"');
  });

  it('orders conversations by the full session timestamp before formatting their start times', async () => {
    await loadAssistBlocks([T1], unrestricted);
    const { sql } = dialect.sqlToQuery(executeMock.mock.calls[0]![0]);
    expect(sql).toContain('ORDER BY ai_sessions.created_at DESC NULLS LAST, family.id');
  });

  it('applies the ticket and origin scopes before returning family metadata', async () => {
    await loadAssistBlocks([T1], { allowedSiteIds: ['site-a'], allowedDeviceIds: ['dev-1'], scope: 'partner', partnerId: 'partner' });
    const { sql, params } = dialect.sqlToQuery(executeMock.mock.calls[0]![0]);
    expect(sql).toContain('FROM readable_tickets WHERE id = t.id');
    expect(sql).toContain('JOIN readable_tickets ON readable_tickets.id = family.ticket_id');
    expect(sql).toContain('"tickets"."device_id" in');
    expect(sql).toContain('"tickets"."partner_id" =');
    expect(sql).toContain('"devices"."id" in');
    expect(sql).toContain('"devices"."site_id" in');
    expect(params.filter(p => p === 'site-a')).toHaveLength(2);
    expect(params.filter(p => p === 'dev-1')).toHaveLength(2);
  });

  it('sends no query for an empty page', async () => {
    expect((await loadAssistBlocks([], unrestricted)).size).toBe(0);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('shows a conversation on the ticket carrying a folded request forward', async () => {
    const own = row({ rootTicketId: T1.id, depth: 0 });
    const folded = row({ rootTicketId: T1.id, depth: 1, ticketId: 'earlier-ticket', conversationSessionId: 'session' });
    executeMock.mockResolvedValue([own, folded]);
    const blocks = await loadAssistBlocks([T1], unrestricted);
    expect(blocks.get(T1.id)?.block.hasConversation).toBe(true);
    expect(blocks.size).toBe(1);
  });

  it('shows the sanitized family starter even on a continued form ticket', async () => {
    executeMock.mockResolvedValueOnce([row({ starterName: 'S\u202eam' })]);
    const blocks = await loadAssistBlocks([T1], unrestricted);
    expect(blocks.get(T1.id)?.block.startedBy).toEqual({ name: 'Sam' });
  });

  it('projects the public block and keeps the fold marker internal', async () => {
    executeMock.mockResolvedValueOnce([row({ entryPoint: 'chat', conversationSessionId: 'cccccccc-0000-4000-8000-000000000001', foldedIntoRequestId: 'dddddddd-0000-4000-8000-000000000001' })]);
    const blocks = await loadAssistBlocks([T1, T2], unrestricted);

    expect(blocks.get(T1.id)).toEqual({
      block: {
        // A folded row's request lives on another ticket, so this ticket wants no person.
        entryPoint: 'chat', startedBy: null, wantsPerson: false, blocking: false, ownerDisplayName: 'dlopez',
        deviceHostname: 'DANA-LT-042', contactHint: 'Teams, after 2pm', hasConversation: true,
      },
      folded: true,
    });
    expect(blocks.has(T2.id)).toBe(false);
  });

  it('wantsPerson is true only for a live request row that asked for a person (the rule the list filter uses)', async () => {
    executeMock.mockResolvedValueOnce([
      row({ ticketId: T1.id, orgId: T1.orgId, wantsPerson: true, foldedIntoRequestId: null }),
      row({ ticketId: T2.id, orgId: T2.orgId, wantsPerson: true, foldedIntoRequestId: 'dddddddd-0000-4000-8000-000000000001' }),
    ]);
    const blocks = await loadAssistBlocks([T1, T2], unrestricted);
    expect(blocks.get(T1.id)?.block.wantsPerson).toBe(true);
    expect(blocks.get(T2.id)?.block.wantsPerson).toBe(false);
    expect(blocks.get(T2.id)?.folded).toBe(true);

    executeMock.mockResolvedValueOnce([row({ wantsPerson: false, foldedIntoRequestId: null })]);
    expect((await loadAssistBlocks([T1], unrestricted)).get(T1.id)?.block.wantsPerson).toBe(false);
  });

  it('shows the link only for a visible conversation', async () => {
    executeMock.mockResolvedValueOnce([row({ entryPoint: 'chat', conversationSessionId: null })]);
    const blocks = await loadAssistBlocks([T1], unrestricted);
    expect(blocks.get(T1.id)!.block.hasConversation).toBe(false);
  });

  it('ignores a row whose org differs from its ticket', async () => {
    executeMock.mockResolvedValueOnce([row({ orgId: T2.orgId })]);
    const blocks = await loadAssistBlocks([T1, T2], unrestricted);
    expect(blocks.has(T1.id)).toBe(false);
  });
});

describe('loadContinuedAs', () => {
  const head = { id: T2.id, internalNumber: 'T-2026-0042', ticketNumber: 'ABCDEFGHJK' };

  it('follows the fold chain from this ticket and org with a bounded depth', async () => {
    executeMock.mockResolvedValue([{ ticket_id: T2.id }]);
    const canSee = vi.fn(async () => head);

    await expect(loadContinuedAs(T1, canSee)).resolves.toEqual({ ticketId: T2.id, ticketNumber: 'T-2026-0042' });

    const { sql, params } = dialect.sqlToQuery(executeMock.mock.calls[0]![0]);
    expect(sql).toMatch(/WITH RECURSIVE/);
    expect(sql).toMatch(/WHERE assist_requests.ticket_id = \$1 AND assist_requests.org_id = \$2/);
    expect(sql).toMatch(/family\.depth < \$3/);
    expect(params).toEqual([T1.id, T1.orgId, 64]);
    expect(canSee).toHaveBeenCalledWith(T2.id);
  });

  it('names no ticket the caller cannot see', async () => {
    executeMock.mockResolvedValue([{ ticket_id: T2.id }]);
    await expect(loadContinuedAs(T1, async () => null)).resolves.toBeNull();
  });

  it('is null when the chain ends on this ticket or finds no head', async () => {
    const canSee = vi.fn(async () => head);
    executeMock.mockResolvedValueOnce([{ ticket_id: T1.id }]).mockResolvedValueOnce([]);
    await expect(loadContinuedAs(T1, canSee)).resolves.toBeNull();
    await expect(loadContinuedAs(T1, canSee)).resolves.toBeNull();
    expect(canSee).not.toHaveBeenCalled();
  });

  it('falls back to the ticket code when the head has no internal number', async () => {
    executeMock.mockResolvedValue([{ ticket_id: T2.id }]);
    await expect(loadContinuedAs(T1, async () => ({ ...head, internalNumber: null })))
      .resolves.toEqual({ ticketId: T2.id, ticketNumber: 'ABCDEFGHJK' });
  });
});

describe('wantsPersonCondition (#13240 W07)', () => {
  const EXISTS = 'exists (select 1 from "assist_requests" where ("assist_requests"."ticket_id" = "tickets"."id" '
    + 'and "assist_requests"."org_id" = "tickets"."org_id" and "assist_requests"."folded_into_request_id" is null '
    + 'and "assist_requests"."wants_person"))';

  it('true: an EXISTS on the ticket\'s own live request row, matched on ticket and org', () => {
    const { sql, params } = dialect.sqlToQuery(wantsPersonCondition(true));
    expect(sql).toBe(EXISTS);
    expect(params).toEqual([]);
  });

  it('false: the same predicate negated, so tickets with no request row match', () => {
    expect(dialect.sqlToQuery(wantsPersonCondition(false)).sql).toBe(`not ${EXISTS}`);
  });
});

describe('loadAssistLive', () => {
  const readHolder = vi.mocked(readAssistPresenceHolder);
  const sam = { userId: 'u-sam', name: 'Sam' };

  it('returns only name and self for another holder', async () => {
    readHolder.mockResolvedValueOnce(sam);
    await expect(loadAssistLive(T1.id, 'u-alex')).resolves.toStrictEqual({ name: 'Sam', self: false });
  });

  it('recognizes the caller as the holder', async () => {
    readHolder.mockResolvedValueOnce(sam);
    await expect(loadAssistLive(T1.id, sam.userId)).resolves.toEqual({ name: 'Sam', self: true });
  });

  it('returns null without a holder', async () => {
    readHolder.mockResolvedValueOnce(null);
    await expect(loadAssistLive(T1.id, 'u-alex')).resolves.toBeNull();
  });

  it('warns once and returns null when the store fails', async () => {
    readHolder.mockImplementationOnce(async (_ticketId, onStoreError) => {
      onStoreError?.('offline');
      return null;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(loadAssistLive(T1.id, 'u-alex')).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[tickets] live presence read failed', { ticketId: T1.id, kind: 'string', error: 'offline' });
    } finally {
      warn.mockRestore();
    }
  });
});
