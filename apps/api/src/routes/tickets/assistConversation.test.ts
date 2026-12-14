import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { QueryBuilder } from 'drizzle-orm/pg-core';
import type { AuthContext } from '../../middleware/auth';

import type { TicketFamilyScope } from '../../services/assistRequests/family';

type FamilyConversation = {
  rootTicketId: string;
  requestId: string;
  ticketId: string;
  ticketNumber: string | null;
  conversationSessionId: string | null;
  startedAt: string | null;
  sentAt: string;
  depth: number;
};

const {
  authRef, permsRef, captured, rowsQueue, getScopedTicketOr404Mock, writeAuditStrictMock, rateLimitBuckets, familyLookup,
} = vi.hoisted(() => ({
  authRef: { current: null as Record<string, unknown> | null },
  permsRef: { current: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }> },
  captured: [] as unknown[],
  rowsQueue: [] as unknown[][],
  getScopedTicketOr404Mock: vi.fn<(_auth: AuthContext, _id: string) => Promise<{ id: string; orgId: string; deviceId: string | null } | null>>(),
  writeAuditStrictMock: vi.fn(async (_c: unknown, _event: unknown): Promise<void> => undefined),
  rateLimitBuckets: [] as Array<{ bucket: string; limit: number; windowSeconds: number }>,
  familyLookup: vi.fn<(
    tickets: readonly { id: string; orgId: string }[], axes: TicketFamilyScope,
  ) => Promise<FamilyConversation[]>>(),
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
    },
  };
});

vi.mock('../../middleware/auth', () => ({
  requireScope: () => async (c: any, next: any) => {
    if (!c.get('auth')) return c.json({ error: 'Not authenticated' }, 401);
    await next();
  },
  requirePermission: (resource: string, action: string) => async (c: any, next: any) => {
    const ok = permsRef.current.some((p) => (p.resource === '*' || p.resource === resource) && (p.action === '*' || p.action === action));
    if (!ok) return c.json({ error: 'Permission denied' }, 403);
    await next();
  },
}));

vi.mock('../../middleware/userRateLimit', () => ({
  userRateLimit: (bucket: string, limit: number, windowSeconds: number) => {
    rateLimitBuckets.push({ bucket, limit, windowSeconds });
    return async (_c: any, next: any) => { await next(); };
  },
}));

vi.mock('./tickets', () => ({ getScopedTicketOr404: getScopedTicketOr404Mock }));
vi.mock('../../services/assistRequests/family', () => ({ loadTicketRequestFamilies: familyLookup }));
vi.mock('../../services/auditEvents', () => ({ writeAuditEventStrict: writeAuditStrictMock }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn() }));

import {
  ASSIST_CONVERSATION_LIMITS, conversationText, ticketAssistConversationRoutes,
} from './assistConversation';

const TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556666';
const ORG_ID = '9a8b7c6d-1111-4222-8333-444455556666';
const SESSION_ID = 'cccccccc-0000-4000-8000-000000000001';
const OTHER_SESSION_ID = 'cccccccc-0000-4000-8000-000000000999';
const OTHER_TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556667';
/** The request's creation time as UTC wall-clock text, as the route selects it. */
const SENT_AT = '2026-12-07T10:00:05.123456';

const compiled = (q: unknown) => (q as { toSQL: () => { sql: string; params: unknown[] } }).toSQL();

function session() {
  return {
    scope: 'partner',
    user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example' },
    partnerId: 'p-1',
    orgId: null,
    accessibleOrgIds: [ORG_ID],
  };
}

function app() {
  const a = new Hono();
  a.use('*', async (c, next) => {
    if (authRef.current) c.set('auth', authRef.current as never);
    await next();
  });
  a.route('/tickets', ticketAssistConversationRoutes);
  return a;
}

const get = (suffix = '') => app().request(`/tickets/${TICKET_ID}/assist-conversation${suffix}`);

let seq = 0;
/** One ai_messages row; newest-first order is the test's responsibility. */
function msg(over: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: `eeeeeeee-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    role: 'user', content: 'hello', contentBlocks: null, toolName: null, toolUseId: null,
    createdAt: new Date(Date.UTC(2026, 11, 7, 10, 0, seq)),
    ...over,
  };
}

function familyConversation(over: Partial<FamilyConversation> = {}): FamilyConversation {
  return {
    rootTicketId: TICKET_ID, requestId: 'a1000000-0000-4000-8000-000000000001',
    ticketId: TICKET_ID, ticketNumber: 'T-100', depth: 0, conversationSessionId: SESSION_ID,
    startedAt: '2026-12-07T09:58:12.000Z', sentAt: SENT_AT, ...over,
  };
}

/** Queue the readable family and the chosen session's messages in newest-first order. */
function linked(messages: unknown[], family = [familyConversation()]) {
  familyLookup.mockResolvedValueOnce(family);
  rowsQueue.push(messages);
}

beforeEach(() => {
  vi.clearAllMocks();
  captured.length = 0;
  rowsQueue.length = 0;
  permsRef.current = [{ resource: '*', action: '*' }];
  authRef.current = session();
  getScopedTicketOr404Mock.mockResolvedValue({ id: TICKET_ID, orgId: ORG_ID, deviceId: null });
  familyLookup.mockReset();
  familyLookup.mockResolvedValue([]);
  // clearAllMocks keeps implementations: reset the audit mock to success.
  writeAuditStrictMock.mockReset();
  writeAuditStrictMock.mockResolvedValue(undefined);
});

describe('conversationText: an allowlist of content kinds', () => {
  // Every kind ai_messages can hold: the role enum's five values, plain
  // content, tool columns, and the content_blocks types the writers store.
  const excluded: Array<[string, Record<string, unknown>]> = [
    ['a system prompt', { role: 'system', content: 'You are the assistant' }],
    ['a tool call row', { role: 'tool_use', content: 'run', toolName: 'run_script', toolUseId: 't1' }],
    ['a tool result row', { role: 'tool_result', content: 'output', toolName: 'run_script', toolUseId: 't1' }],
    ['a user row carrying a tool name', { role: 'user', content: 'x', toolName: 'run_script' }],
    ['an assistant row carrying a tool use id', { role: 'assistant', content: 'x', toolUseId: 't1' }],
    ['an assistant row of only a tool_use block', { role: 'assistant', content: null, contentBlocks: [{ type: 'tool_use', id: 't1', name: 'run', input: { secret: 'S' } }] }],
    ['a thinking block', { role: 'assistant', content: null, contentBlocks: [{ type: 'thinking', thinking: 'reasoning' }] }],
    ['a redacted thinking block', { role: 'assistant', content: null, contentBlocks: [{ type: 'redacted_thinking', data: 'abc' }] }],
    ['an image attachment', { role: 'user', content: null, contentBlocks: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }] }],
    ['a document attachment', { role: 'user', content: null, contentBlocks: [{ type: 'document', source: { type: 'base64', data: 'AAAA' } }] }],
    ['a tool_result block on a user row', { role: 'user', content: null, contentBlocks: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }] }],
    ['a topology explanation', { role: 'assistant', content: '{"summary":"x"}', contentBlocks: [{ type: 'topology_explanation', explanation: { summary: 'x' } }] }],
    ['a model refusal card', { role: 'assistant', content: 'Refused', contentBlocks: [{ type: 'model_refusal', category: 'x' }] }],
    ['a continuation summary', { role: 'assistant', content: 'Summary', contentBlocks: [{ type: 'continuation_summary', summary: 'Summary' }] }],
    ['a text block whose text is not a string', { role: 'assistant', content: null, contentBlocks: [{ type: 'text', text: { nested: 'x' } }] }],
    ['content_blocks that are not an array', { role: 'assistant', content: 'x', contentBlocks: { type: 'text', text: 'x' } }],
    ['an empty plain message', { role: 'user', content: '' }],
    ['a text block with empty text', { role: 'assistant', content: 'x', contentBlocks: [{ type: 'text', text: '' }] }],
    ['a nested array of text blocks', { role: 'assistant', content: 'x', contentBlocks: [[{ type: 'text', text: 'x' }]] }],
    ['a block whose type is an array', { role: 'assistant', content: 'x', contentBlocks: [{ type: ['text'], text: 'x' }] }],
    ['a row with no content at all', { role: 'assistant', content: null }],
  ];

  it.each(excluded)('leaves out %s', (_name, over) => {
    expect(conversationText(msg(over) as never)).toBeNull();
  });

  it('keeps plain user and assistant text', () => {
    expect(conversationText(msg({ role: 'user', content: 'My printer is offline' }) as never)).toBe('My printer is offline');
    expect(conversationText(msg({ role: 'assistant', content: 'Let us check the queue' }) as never)).toBe('Let us check the queue');
  });

  it('keeps only the text blocks of a mixed assistant turn, never the tool input or the reasoning', () => {
    const text = conversationText(msg({
      role: 'assistant',
      content: 'ignored when blocks exist',
      contentBlocks: [
        { type: 'thinking', thinking: 'REASONING' },
        { type: 'text', text: 'First' },
        { type: 'tool_use', id: 't1', name: 'run', input: { password: 'TOOLINPUT' } },
        { type: 'text', text: '' },
        { type: 'text', text: 'Second' },
      ],
    }) as never);
    expect(text).toBe('First\n\nSecond');
  });
});

describe('GET /tickets/:id/assist-conversation', () => {
  it('returns the linked session\'s user and assistant text only, oldest first', async () => {
    linked([
      msg({ role: 'assistant', content: 'Restart the spooler', createdAt: new Date('2026-12-07T10:00:03Z') }),
      msg({ role: 'tool_result', content: 'spooler: stopped', toolName: 'check_service', toolUseId: 't1', createdAt: new Date('2026-12-07T10:00:02Z') }),
      msg({ role: 'user', content: 'The printer is offline', createdAt: new Date('2026-12-07T10:00:01Z') }),
    ]);

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await res.json()).toEqual({
      messages: [
        { role: 'user', text: 'The printer is offline', createdAt: '2026-12-07T10:00:01.000Z' },
        { role: 'assistant', text: 'Restart the spooler', createdAt: '2026-12-07T10:00:03.000Z' },
      ],
      truncated: false,
      shortened: false,
      source: null,
      related: [],
    });
  });

  it('serves the ticket’s own conversation and lists related conversations newest first', async () => {
    const earlier = familyConversation({
      ticketId: OTHER_TICKET_ID, ticketNumber: 'T-097', requestId: 'a1000000-0000-4000-8000-000000000002',
      conversationSessionId: OTHER_SESSION_ID, depth: 1, startedAt: '2026-12-07T09:00:00.000Z',
    });
    const later = familyConversation({
      ticketId: '3f2f1d8e-1111-4222-8333-444455556668', ticketNumber: 'T-098',
      requestId: 'a1000000-0000-4000-8000-000000000003', depth: 2,
      conversationSessionId: 'cccccccc-0000-4000-8000-000000000003', startedAt: '2026-12-07T10:00:00.000Z',
    });
    linked([], [later, familyConversation(), earlier]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      messages: [], truncated: false, shortened: false, source: null,
      related: [
        { ticketId: later.ticketId, ticketNumber: 'T-098', requestId: later.requestId, startedAt: later.startedAt },
        { ticketId: earlier.ticketId, ticketNumber: 'T-097', requestId: earlier.requestId, startedAt: earlier.startedAt },
      ],
    });
    expect(compiled(captured[0]).params[0]).toBe(SESSION_ID);
  });

  it('serves the nearest conversation at its own hand-off cutoff', async () => {
    const nearest = familyConversation({
      requestId: 'a1000000-0000-4000-8000-000000000002', ticketId: OTHER_TICKET_ID,
      depth: 1, conversationSessionId: OTHER_SESSION_ID,
      startedAt: '2026-12-06T08:00:00.000Z', sentAt: '2026-12-06T08:03:27.456789',
    });
    const farther = familyConversation({
      depth: 2, requestId: 'a1000000-0000-4000-8000-000000000003',
      ticketId: '3f2f1d8e-1111-4222-8333-444455556668', ticketNumber: 'T-096',
    });
    linked([], [farther, familyConversation({ conversationSessionId: null, startedAt: null }), nearest]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(writeAuditStrictMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: { ticketId: TICKET_ID, requestId: nearest.requestId, sourceTicketId: nearest.ticketId },
    }));
    expect(await res.json()).toEqual({
      messages: [], truncated: false, shortened: false,
      source: { ticketId: nearest.ticketId, ticketNumber: nearest.ticketNumber },
      related: [{ ticketId: farther.ticketId, requestId: farther.requestId, ticketNumber: 'T-096', startedAt: farther.startedAt }],
    });
    const messages = compiled(captured[0]);
    expect(messages.params[0]).toBe(OTHER_SESSION_ID);
    expect(messages.params).toContain('2026-12-06T08:03:27.456789');
  });

  it('loads messages for the scoped family with the selected hand-off cutoff and text allowlist', async () => {
    linked([]);
    await get();

    expect(familyLookup).toHaveBeenCalledWith([expect.objectContaining({ id: TICKET_ID, orgId: ORG_ID })], authRef.current);
    expect(captured).toHaveLength(1);
    const [messages] = captured.map(compiled);
    expect(messages!.sql).toMatch(/"ai_messages"\."session_id" = \$1/);
    expect(messages!.sql).toMatch(/"ai_messages"\."role" in \(\$2, \$3\)/);
    expect(messages!.sql).toMatch(/"ai_messages"\."tool_name" is null/);
    expect(messages!.sql).toMatch(/"ai_messages"\."tool_use_id" is null/);
    expect(messages!.sql).toContain(`jsonb_path_exists("ai_messages"."content_blocks", 'strict $[*] ? (@.type == "text" && @.text.type() == "string" && @.text != "")')`);
    expect(messages!.sql).toMatch(/"ai_messages"\."created_at" <= \$\d+::timestamp/);
    expect(messages!.params).toContain(SENT_AT);
    expect(messages!.sql).toMatch(/order by "ai_messages"\."created_at" desc, "ai_messages"\."id" desc limit \$\d+/);
    expect(messages!.params.slice(0, 3)).toEqual([SESSION_ID, 'user', 'assistant']);
    expect(messages!.params.at(-1)).toBe(ASSIST_CONVERSATION_LIMITS.messages + 1);
  });

  it('applies the caller’s site and device axes to the family before reading messages', async () => {
    authRef.current = { ...session(), allowedSiteIds: ['site-a'], allowedDeviceIds: [] };
    linked([], [familyConversation({ conversationSessionId: null, startedAt: null })]);
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });
    expect(familyLookup).toHaveBeenCalledWith([expect.objectContaining({ id: TICKET_ID, orgId: ORG_ID })], authRef.current);
    expect(captured).toHaveLength(0);
    expect(writeAuditStrictMock).not.toHaveBeenCalled();
  });

  it('the session id cannot be chosen by the caller', async () => {
    linked([msg({ content: 'hi' })]);
    const res = await get(`?sessionId=${OTHER_SESSION_ID}&aiSessionId=${OTHER_SESSION_ID}`);
    expect(res.status).toBe(200);
    const all = captured.map(compiled);
    expect(all[0]!.params[0]).toBe(SESSION_ID);
    expect(JSON.stringify(all.map((q) => q.params))).not.toContain(OTHER_SESSION_ID);
  });

  it('a technician without access to the ticket gets 404 and nothing is read', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });
    expect(captured).toHaveLength(0);
    expect(familyLookup).not.toHaveBeenCalled();
    expect(writeAuditStrictMock).not.toHaveBeenCalled();
  });

  it('access is the ticket detail read: TICKETS_READ is required', async () => {
    permsRef.current = [{ resource: 'devices', action: 'read' }];
    expect((await get()).status).toBe(403);
    permsRef.current = [{ resource: 'tickets', action: 'read' }];
    linked([]);
    expect((await get()).status).toBe(200);
  });

  it('an organization caller with no org context gets 403', async () => {
    authRef.current = { ...session(), scope: 'organization', orgId: null };
    expect((await get()).status).toBe(403);
    expect(getScopedTicketOr404Mock).not.toHaveBeenCalled();
  });

  it('passes the caller to the ticket lookup, so its org, partner and site axes apply', async () => {
    linked([]);
    await get();
    expect(getScopedTicketOr404Mock).toHaveBeenCalledWith(authRef.current, TICKET_ID);
  });

  it('uses the common 404 for an empty family', async () => {
    const res = await get();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Conversation not found', code: 'NOT_FOUND' });
    expect(captured).toHaveLength(0);
  });

  it('audits the selected request and its own ticket before returning the conversation', async () => {
    linked([msg({ content: 'SECRET-TEXT' })]);
    writeAuditStrictMock.mockImplementation(async () => {
      expect(captured).toHaveLength(1);
    });
    const res = await get();
    expect(res.status).toBe(200);
    expect(writeAuditStrictMock).toHaveBeenCalledTimes(1);
    const [, event] = writeAuditStrictMock.mock.calls[0]!;
    expect(event).toEqual({
      orgId: ORG_ID,
      action: 'ticket.assist_conversation.view',
      resourceType: 'ticket',
      resourceId: TICKET_ID,
      details: { ticketId: TICKET_ID, requestId: familyConversation().requestId, sourceTicketId: TICKET_ID },
      actorId: 'u-1',
      actorEmail: 'tess@msp.example',
    });
    expect(JSON.stringify(event)).not.toContain('SECRET-TEXT');
  });

  it('answers 503 with no messages when the audit entry cannot be written', async () => {
    linked([msg({ content: 'SECRET-TEXT' })]);
    writeAuditStrictMock.mockRejectedValue(new Error('audit down'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await get();
    expect(res.status).toBe(503);
    const raw = await res.text();
    expect(JSON.parse(raw)).toEqual({ error: 'Service temporarily unavailable' });
    expect(raw).not.toContain('SECRET-TEXT');
    errSpy.mockRestore();
  });

  it('is rate limited per user in the ticket attachment family', () => {
    expect(rateLimitBuckets).toContainEqual({ bucket: 'ticket-assist-conversation', limit: 60, windowSeconds: 60 });
  });

  it('serves the newest 500 messages in chronological order and says older ones were left out', async () => {
    const rows = Array.from({ length: ASSIST_CONVERSATION_LIMITS.messages + 1 }, (_, i) =>
      msg({ content: `m${ASSIST_CONVERSATION_LIMITS.messages - i}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, 0) + (ASSIST_CONVERSATION_LIMITS.messages - i) * 1000) }));
    linked(rows);
    const body = await (await get()).json() as { messages: Array<{ text: string }>; truncated: boolean; shortened: boolean };
    expect(body.truncated).toBe(true);
    expect(body.shortened).toBe(false);
    expect(body.messages).toHaveLength(ASSIST_CONVERSATION_LIMITS.messages);
    expect(body.messages[0]!.text).toBe('m1');
    expect(body.messages.at(-1)!.text).toBe(`m${ASSIST_CONVERSATION_LIMITS.messages}`);
  });

  it('cuts a long text at 20,000 characters ending with an ellipsis and says it shortened, not truncated', async () => {
    const long = 'a'.repeat(ASSIST_CONVERSATION_LIMITS.textChars + 5);
    linked([msg({ content: long }), msg({ content: 'short' })]);
    const cut = await (await get()).json() as { messages: Array<{ text: string }>; truncated: boolean; shortened: boolean };
    expect(cut.truncated).toBe(false);
    expect(cut.shortened).toBe(true);
    expect(cut.messages[1]!.text).toHaveLength(ASSIST_CONVERSATION_LIMITS.textChars);
    expect(cut.messages[1]!.text.endsWith('a…')).toBe(true);
    expect(cut.messages[0]!.text).toBe('short');

    const exactLength = 'b'.repeat(ASSIST_CONVERSATION_LIMITS.textChars);
    linked([msg({ content: exactLength })]);
    const whole = await (await get()).json() as { messages: Array<{ text: string }>; shortened: boolean };
    expect(whole.shortened).toBe(false);
    expect(whole.messages[0]!.text).toBe(exactLength);
  });

  it('exactly 500 messages is neither truncated nor shortened', async () => {
    const exact = Array.from({ length: ASSIST_CONVERSATION_LIMITS.messages }, () => msg({ content: 'x' }));
    linked(exact);
    const full = await (await get()).json() as { messages: unknown[]; truncated: boolean; shortened: boolean };
    expect(full.messages).toHaveLength(ASSIST_CONVERSATION_LIMITS.messages);
    expect(full.truncated).toBe(false);
    expect(full.shortened).toBe(false);
  });

  it('never splits a surrogate pair at the cut', async () => {
    const text = 'a'.repeat(ASSIST_CONVERSATION_LIMITS.textChars - 2) + '😀tail';
    linked([msg({ content: text })]);
    const body = await (await get()).json() as { messages: Array<{ text: string }> };
    expect(body.messages[0]!.text).toBe('a'.repeat(ASSIST_CONVERSATION_LIMITS.textChars - 2) + '…');
  });
});
