import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect, QueryBuilder } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { captured, rowsQueue, executeMock } = vi.hoisted(() => ({
  captured: [] as unknown[],
  rowsQueue: [] as unknown[][],
  executeMock: vi.fn(),
}));

// The real query builder, so each test reads the SQL the route would send.
vi.mock('../../db', () => {
  const qb = new QueryBuilder();
  return {
    db: {
      select: (cols: never) => {
        const builder = qb.select(cols);
        const from = builder.from.bind(builder);
        (builder as { from: unknown }).from = (table: never) => {
          const query = from(table) as unknown as Record<string, unknown>;
          captured.push(query);
          query.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve(rowsQueue.shift() ?? []).then(resolve, reject);
          return query;
        };
        return builder;
      },
      execute: executeMock,
    },
  };
});

import { loadAssistBlocks, loadContinuedAs, wantsPersonCondition } from './assistProjection';

const dialect = new PgDialect();
const compiled = (q: unknown) => (q as { toSQL: () => { sql: string; params: unknown[] } }).toSQL();

const T1 = { id: 'aaaaaaaa-0000-4000-8000-000000000001', orgId: 'bbbbbbbb-0000-4000-8000-000000000001' };
const T2 = { id: 'aaaaaaaa-0000-4000-8000-000000000002', orgId: 'bbbbbbbb-0000-4000-8000-000000000002' };

const row = (over: Record<string, unknown> = {}) => ({
  ticketId: T1.id, orgId: T1.orgId, entryPoint: 'form', wantsPerson: true, blocking: false,
  ownerDisplayName: 'dlopez', contactHint: 'Teams, after 2pm', aiSessionId: null,
  foldedIntoRequestId: null, deviceHostname: 'DANA-LT-042', originVisible: 'dev-origin',
  conversationSessionId: null, ...over,
});

beforeEach(() => {
  captured.length = 0;
  rowsQueue.length = 0;
  executeMock.mockReset();
});

describe('loadAssistBlocks', () => {
  it('reads a whole page with one query that matches ticket_id and org_id and never selects owner_key', async () => {
    rowsQueue.push([row()]);
    await loadAssistBlocks([T1, T2], {});

    expect(captured).toHaveLength(1);
    const { sql, params } = compiled(captured[0]);
    expect(sql).toMatch(/from "assist_requests" left join "devices" on \("devices"\."id" = "assist_requests"\."origin_device_id" and "devices"\."org_id" = "assist_requests"\."org_id"\)/);
    expect(sql).toMatch(/"assist_requests"\."ticket_id" in \(\$\d+, \$\d+\)/);
    expect(sql).toMatch(/"assist_requests"\."org_id" in \(\$\d+, \$\d+\)/);
    expect(sql).not.toContain('owner_key');
    // The conversation link needs the linked session in the request's org and
    // on its origin computer (the binding the conversation route serves).
    expect(sql).toMatch(/left join "ai_sessions" on \("ai_sessions"\."id" = "assist_requests"\."ai_session_id" and "ai_sessions"\."org_id" = "assist_requests"\."org_id" and "ai_sessions"\."device_id" = "assist_requests"\."origin_device_id"\)/);
    expect(sql).toMatch(/select .*"devices"\."id".*"ai_sessions"\."id"/);
    expect(sql).not.toContain('client_nonce');
    expect(params).toEqual(expect.arrayContaining([T1.id, T2.id, T1.orgId, T2.orgId]));
  });

  it('a site- or device-restricted caller sees the origin hostname only for a device it may see', async () => {
    rowsQueue.push([], [], []);
    await loadAssistBlocks([T1], { allowedSiteIds: ['site-a'] });
    await loadAssistBlocks([T1], { allowedSiteIds: [], allowedDeviceIds: ['dev-1'] });
    await loadAssistBlocks([T1], {});
    const [sited, empty, open] = captured.map((q) => compiled(q));
    expect(sited!.sql).toMatch(/left join "devices" on \(.* and "devices"\."site_id" in \(\$\d+\)\)/);
    expect(sited!.params).toContain('site-a');
    expect(empty!.sql).toMatch(/left join "devices" on \(.* and "devices"\."id" in \(\$\d+\) and false\)/);
    expect(open!.sql).not.toMatch(/site_id/);
  });

  it('sends no query for an empty page', async () => {
    const blocks = await loadAssistBlocks([], {});
    expect(blocks.size).toBe(0);
    expect(captured).toHaveLength(0);
  });

  it('projects the public block and keeps the fold marker internal', async () => {
    rowsQueue.push([row({ entryPoint: 'chat', aiSessionId: 'cccccccc-0000-4000-8000-000000000001', conversationSessionId: 'cccccccc-0000-4000-8000-000000000001', foldedIntoRequestId: 'dddddddd-0000-4000-8000-000000000001' })]);
    const blocks = await loadAssistBlocks([T1, T2], {});

    expect(blocks.get(T1.id)).toEqual({
      block: {
        // A folded row's request lives on another ticket, so this ticket wants no person.
        entryPoint: 'chat', wantsPerson: false, blocking: false, ownerDisplayName: 'dlopez',
        deviceHostname: 'DANA-LT-042', contactHint: 'Teams, after 2pm', hasConversation: true,
      },
      folded: true,
    });
    expect(blocks.has(T2.id)).toBe(false);
  });

  it('wantsPerson is true only for a live request row that asked for a person (the rule the list filter uses)', async () => {
    rowsQueue.push([
      row({ ticketId: T1.id, orgId: T1.orgId, wantsPerson: true, foldedIntoRequestId: null }),
      row({ ticketId: T2.id, orgId: T2.orgId, wantsPerson: true, foldedIntoRequestId: 'dddddddd-0000-4000-8000-000000000001' }),
    ]);
    const blocks = await loadAssistBlocks([T1, T2], {});
    expect(blocks.get(T1.id)?.block.wantsPerson).toBe(true);
    expect(blocks.get(T2.id)?.block.wantsPerson).toBe(false);
    expect(blocks.get(T2.id)?.folded).toBe(true);

    rowsQueue.push([row({ wantsPerson: false, foldedIntoRequestId: null })]);
    expect((await loadAssistBlocks([T1], {})).get(T1.id)?.block.wantsPerson).toBe(false);
  });

  it.each([
    ['the caller cannot see the origin computer', { originVisible: null, deviceHostname: null }],
    ['the origin computer is gone', { originVisible: null, deviceHostname: null }],
    ['the linked session is not the origin computer\'s in this org', { conversationSessionId: null }],
  ])('hasConversation is false when %s', async (_name, over) => {
    rowsQueue.push([row({ entryPoint: 'chat', aiSessionId: 'cccccccc-0000-4000-8000-000000000001', conversationSessionId: 'cccccccc-0000-4000-8000-000000000001', ...over })]);
    const blocks = await loadAssistBlocks([T1], {});
    expect(blocks.get(T1.id)!.block.hasConversation).toBe(false);
  });

  it('ignores a row whose org differs from its ticket', async () => {
    rowsQueue.push([row({ orgId: T2.orgId })]);
    const blocks = await loadAssistBlocks([T1, T2], {});
    expect(blocks.has(T1.id)).toBe(false);
  });
});

describe('loadContinuedAs', () => {
  const head = { id: T2.id, internalNumber: 'T-2026-0042', ticketNumber: 'ABCDEFGHJK' };

  it('follows the fold chain from this ticket and org with a bounded depth', async () => {
    executeMock.mockResolvedValue([{ ticket_id: T2.id }]);
    const canSee = vi.fn(async () => head);

    await expect(loadContinuedAs(T1, canSee)).resolves.toEqual({ ticketId: T2.id, ticketNumber: 'T-2026-0042' });

    const { sql, params } = dialect.sqlToQuery(executeMock.mock.calls[0]![0] as SQL);
    expect(sql).toMatch(/WITH RECURSIVE/);
    expect(sql).toMatch(/WHERE ticket_id = \$1 AND org_id = \$2/);
    expect(sql).toMatch(/chain\.depth < \$3/);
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
