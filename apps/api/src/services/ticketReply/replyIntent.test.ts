/**
 * AI-run helpdesk loop W06 (#4176, W00 C8) — minting the `ticket_ai_reply`
 * carrier. `createActionIntent` and the DB are mocked; the agent AuthContext
 * builder is real, so the principal under test is the production one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tables: {} as Record<string, unknown[][]>,
  reads: 0,
  createActionIntent: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => {
        h.reads += 1;
        const name = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
        const b: Record<string, unknown> = { where: () => b, limit: async () => h.tables[name]?.shift() ?? [] };
        return b;
      },
    }),
  },
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../actionIntents/intentService', () => ({ createActionIntent: h.createActionIntent }));

import { AI_REPLY_DIGEST_VECTORS } from './replyContent';
import {
  createTicketReplyIntent,
  TICKET_REPLY_INTENT_ACTION,
  TicketReplyIntentError,
  ticketReplyIdempotencyKey,
  type CreateTicketReplyIntentInput,
} from './replyIntent';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a9';
const PARTNER = '00000000-0000-4000-8000-0000000000a2';
const RUN = '00000000-0000-4000-8000-0000000000a5';
const AGENT = '00000000-0000-4000-8000-0000000000a6';
const OTHER_AGENT = '00000000-0000-4000-8000-0000000000a7';
const TICKET = '00000000-0000-4000-8000-0000000000c1';
const OTHER_TICKET = '00000000-0000-4000-8000-0000000000c2';
const V = AI_REPLY_DIGEST_VECTORS[0]!;

const base: CreateTicketReplyIntentInput = {
  orgId: ORG, ticketId: TICKET, runId: RUN, agentId: AGENT,
  replyClass: 'info_request', recipientEmail: 'req@example.test', content: V.content,
  disclosureVersion: '1', promptVersion: 'p-1',
};

function seed(o: { orgId?: string; ticketId?: string | null; triggerKind?: string; agentId?: string; agentKind?: string } = {}): void {
  h.tables = {
    ai_agent_runs: [[{ id: RUN, agentId: o.agentId ?? AGENT, orgId: o.orgId ?? ORG, sessionId: null, ticketId: o.ticketId === undefined ? TICKET : o.ticketId, triggerKind: o.triggerKind ?? 'ticket' }]],
    ai_agents: [[{ id: o.agentId ?? AGENT, orgId: ORG, partnerId: null, name: 'Helpdesk', kind: o.agentKind ?? 'helpdesk' }]],
    organizations: [[{ partnerId: PARTNER }]],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.reads = 0;
  seed();
  h.createActionIntent.mockResolvedValue({ id: 'intent-1', status: 'pending_approval' });
});

describe('createTicketReplyIntent', () => {
  it('mints one supervised carrier with the content digest, ticket scope and no autonomy', async () => {
    const out = await createTicketReplyIntent({ ...base, recipientEmail: ' Req@Example.TEST ' });
    expect(out).toEqual({ intentId: 'intent-1', contentDigest: V.digest });
    expect(h.createActionIntent).toHaveBeenCalledTimes(1);
    const [auth, call] = h.createActionIntent.mock.calls[0]!;
    expect(auth.principal).toEqual({ kind: 'ai_agent', agentId: AGENT, runId: RUN });
    expect(auth.orgId).toBe(ORG);
    expect(call).toMatchObject({
      toolName: TICKET_REPLY_INTENT_ACTION,
      source: 'ai_agent',
      orgId: ORG,
      scope: { ticketId: TICKET },
      coordinatorCarrier: true,
      idempotencyKey: `ticket-reply:${RUN}:${V.digest}`,
      actionLabel: 'AI reply to req@example.test',
    });
    expect(call.autonomy).toBeUndefined();
    expect(call.task).toBeUndefined();
    expect(call.input).toEqual({
      ticketId: TICKET, replyClass: 'info_request', recipientEmail: 'req@example.test',
      contentDigest: V.digest, disclosureVersion: '1', promptVersion: 'p-1',
    });
  });

  it('lowercases the ticket id in the arguments and the scope (the guard compares it as text)', async () => {
    const upper = TICKET.toUpperCase();
    await createTicketReplyIntent({ ...base, ticketId: upper });
    const [, call] = h.createActionIntent.mock.calls[0]!;
    expect(call.input.ticketId).toBe(TICKET);
    expect(call.scope).toEqual({ ticketId: TICKET });
  });

  it('carries templateVersion only when given, and caps the reason at 500 characters', async () => {
    await createTicketReplyIntent({ ...base, templateVersion: 't-3', reason: 'x'.repeat(600) });
    const [, call] = h.createActionIntent.mock.calls[0]!;
    expect(call.input.templateVersion).toBe('t-3');
    expect(call.reason).toHaveLength(500);
  });

  it('the idempotency key is per run and digest', () => {
    expect(ticketReplyIdempotencyKey(RUN, V.digest)).toBe(`ticket-reply:${RUN}:${V.digest}`);
  });

  it.each<[string, Parameters<typeof seed>[0]]>([
    ['another org', { orgId: OTHER }],
    ['another ticket', { ticketId: OTHER_TICKET }],
    ['no ticket', { ticketId: null }],
    ['another agent', { agentId: OTHER_AGENT }],
    ['an alert run', { triggerKind: 'alert' }],
    ['a triage-kind agent', { agentKind: 'triage' }],
  ])('refuses a run bound to %s with reply_intent_invalid and mints nothing', async (_n, o) => {
    seed(o);
    await expect(createTicketReplyIntent(base)).rejects.toMatchObject({ code: 'reply_intent_invalid' });
    await expect(createTicketReplyIntent(base)).rejects.toBeInstanceOf(TicketReplyIntentError);
    expect(h.createActionIntent).not.toHaveBeenCalled();
  });

  it('refuses a run that no longer resolves', async () => {
    h.tables = { ai_agent_runs: [[]], ai_agents: [[]], organizations: [[]] };
    await expect(createTicketReplyIntent(base)).rejects.toMatchObject({ code: 'reply_intent_invalid' });
    expect(h.createActionIntent).not.toHaveBeenCalled();
  });

  it.each([
    ['NFD', 'Cafe\u0301\n\nDisclosure.'],
    ['CRLF', 'Hello.\r\n\r\nDisclosure.'],
    ['no disclosure paragraph', 'Hello.'],
  ])('refuses non-canonical content (%s) with reply_intent_invalid before any DB read', async (_n, content) => {
    await expect(createTicketReplyIntent({ ...base, content })).rejects.toMatchObject({ code: 'reply_intent_invalid' });
    expect(h.reads).toBe(0);
    expect(h.createActionIntent).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<CreateTicketReplyIntentInput>]>([
    ['a bad recipient', { recipientEmail: 'nope' }],
    ['an unknown reply class', { replyClass: 'apology' as never }],
    ['an empty prompt version', { promptVersion: '' }],
    ['a 65-char disclosure version', { disclosureVersion: 'd'.repeat(65) }],
    ['a non-uuid ticket', { ticketId: 'ticket-1' }],
  ])('refuses %s with reply_intent_invalid before any DB read', async (_n, patch) => {
    await expect(createTicketReplyIntent({ ...base, ...patch })).rejects.toMatchObject({ code: 'reply_intent_invalid' });
    expect(h.reads).toBe(0);
    expect(h.createActionIntent).not.toHaveBeenCalled();
  });
});
