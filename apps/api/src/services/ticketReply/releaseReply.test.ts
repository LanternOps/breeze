import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  order: [] as string[],
  selects: [] as unknown[][],
  updateSet: vi.fn(),
  updateReturning: vi.fn(),
  gate: vi.fn(),
  addTicketComment: vi.fn(),
  audit: vi.fn(),
  lockTicketForWrite: vi.fn(),
  loadAiReplyDisclosure: vi.fn(),
}));

function chain(label: string) {
  const rows = () => h.selects.shift() ?? [];
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'innerJoin', 'orderBy']) c[m] = () => c;
  c.limit = () => {
    const p = Promise.resolve().then(rows);
    return Object.assign(p, {
      for: (mode: string) => {
        h.order.push(`${label}:${mode}`);
        return p;
      },
    });
  };
  return c;
}

vi.mock('../../db', () => ({
  db: {
    select: () => chain('draft'),
    execute: vi.fn(async () => { h.order.push('cap'); return []; }),
    update: () => ({
      set: (v: unknown) => {
        h.updateSet(v);
        return { where: () => ({ returning: h.updateReturning }) };
      },
    }),
  },
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../auditService', () => ({ createAuditLog: h.audit }));
vi.mock('../ticketRowLock', () => ({ lockTicketForWrite: h.lockTicketForWrite }));
vi.mock('../ticketService', () => ({ addTicketComment: h.addTicketComment }));
vi.mock('./disclosure', () => ({ loadAiReplyDisclosure: h.loadAiReplyDisclosure }));
vi.mock('./releaseGate', () => ({ evaluateAiReplyRelease: h.gate }));

import { isConcurrentReplyLoss, releaseTicketReply } from './releaseReply';
import { composeAiReplyContent } from './replyContent';

const ORG = '11111111-1111-4111-8111-111111111111';
const TICKET = '33333333-3333-4333-8333-333333333333';
const I = '44444444-4444-4444-8444-444444444444';
const D = '55555555-5555-4555-8555-555555555555';
const RUN = '66666666-6666-4666-8666-666666666666';
const AGENT = '22222222-2222-4222-8222-222222222222';
const TECH = '77777777-7777-4777-8777-777777777777';
const DISCLOSURE = 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.';
const ORIGINAL = 'Which printer is jamming?';

function arrange(over: { editedBody?: string | null; disclosureVersion?: string } = {}) {
  h.selects = [
    [{ id: I, orgId: ORG, actionName: 'ticket_ai_reply', status: 'executing', decidedByUserId: TECH, decidedVia: 'session_tap',
      arguments: { ticketId: TICKET, replyClass: 'info_request', recipientEmail: 'requester@example.com', contentDigest: 'x', disclosureVersion: over.disclosureVersion ?? '1', promptVersion: 'triage-1' } }],
    [{ id: D, orgId: ORG, ticketId: TICKET, runId: RUN, intentId: I, state: 'active', content: ORIGINAL, editedBody: over.editedBody ?? null, replyClass: 'info_request' }],
    [{ id: TICKET, orgId: ORG, partnerId: 'p-1', subject: 'Printer', description: null, submitterEmail: 'requester@example.com', requesterVerification: 'matched_contact', deviceId: null, deletedAt: null, mergedIntoTicketId: null }],
    [{ id: RUN, agentId: AGENT, agentName: 'Helpdesk' }],
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  h.order = [];
  arrange();
  h.lockTicketForWrite.mockImplementation(async () => { h.order.push('ticket'); return { id: TICKET, orgId: ORG }; });
  h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: DISCLOSURE, disclosureVersion: '1' });
  h.gate.mockResolvedValue({ ok: true, recipient: 'requester@example.com' });
  h.addTicketComment.mockResolvedValue({ comment: { id: 'c-1' }, firstResponseStamped: false });
  h.updateReturning.mockResolvedValue([{ id: D }]);
});

describe('releaseTicketReply (W07 #4176)', () => {
  it('takes draft, then ticket, then the cap lock, in that order', async () => {
    await releaseTicketReply(I);
    expect(h.order).toEqual(['draft:update', 'ticket', 'cap']);
  });

  it('publishes through addTicketComment with the intent, source draft and reply purpose', async () => {
    expect(JSON.parse(await releaseTicketReply(I))).toEqual({ sent: true, commentId: 'c-1' });
    expect(h.addTicketComment).toHaveBeenCalledWith(
      TICKET,
      { content: composeAiReplyContent(ORIGINAL, DISCLOSURE), isPublic: true, replyIntentId: I, sourceDraftId: D, aiNotePurpose: 'reply' },
      { kind: 'ai_agent', agentId: AGENT, runId: RUN, name: 'Helpdesk' },
    );
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ticket.ai_reply.sent',
      actorType: 'ai_agent',
      initiatedBy: 'ai',
      details: expect.objectContaining({ intentId: I, commentId: 'c-1', runId: RUN, approvedBy: TECH, mode: 'review', disclosureVersion: '1', promptVersion: 'triage-1', templateVersion: null }),
    }));
  });

  it('records sent_unedited with the approver as outcome_by', async () => {
    await releaseTicketReply(I);
    expect(h.updateSet).toHaveBeenCalledWith(expect.objectContaining({ state: 'consumed', consumedBy: TECH, outcome: 'sent_unedited', outcomeBy: TECH, editSimilarity: null }));
  });

  it('records sent_edited for an edited body, and publishes the edited text', async () => {
    arrange({ editedBody: 'Which printer is jamming, the one by reception or upstairs?' });
    await releaseTicketReply(I);
    expect(h.updateSet).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'sent_edited', outcomeBy: TECH, editSimilarity: expect.any(Number) }));
    expect(h.addTicketComment.mock.calls[0]![1].content).toBe(composeAiReplyContent('Which printer is jamming, the one by reception or upstairs?', DISCLOSURE));
  });

  it('a hold returns the code, writes no comment and leaves the draft active', async () => {
    h.gate.mockResolvedValue({ ok: false, hold: 'reply_loop_suspected', detail: 'x-loop' });
    expect(JSON.parse(await releaseTicketReply(I)).error).toBe('reply_loop_suspected: x-loop');
    expect(h.addTicketComment).not.toHaveBeenCalled();
    expect(h.updateSet).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.held', details: { intentId: I, hold: 'reply_loop_suspected', replyClass: 'info_request' } }));
  });

  it('a changed partner disclosure invalidates an approved but unreleased intent', async () => {
    h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: 'AI assistant · Our new wording for every customer reply.', disclosureVersion: '1004' });
    expect(JSON.parse(await releaseTicketReply(I)).error).toBe('reply_intent_invalid: disclosure_changed');
    expect(h.gate).not.toHaveBeenCalled();
    expect(h.addTicketComment).not.toHaveBeenCalled();
  });

  it('no linked draft is reply_intent_invalid', async () => {
    h.selects.splice(1, 1, []);
    expect(JSON.parse(await releaseTicketReply(I)).error).toMatch(/^reply_intent_invalid:/);
    expect(h.addTicketComment).not.toHaveBeenCalled();
  });

  it('the loser of a concurrent send maps a raw 23505 and the guard intent_used to the same outcome', async () => {
    h.addTicketComment.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));
    const raw = JSON.parse(await releaseTicketReply(I));
    arrange();
    h.addTicketComment.mockRejectedValueOnce(new Error('x', { cause: { message: 'ticket_comments_ai_reply_guard: intent_used' } }));
    const guard = JSON.parse(await releaseTicketReply(I));
    expect(raw).toEqual({ error: 'reply_intent_invalid: intent_used' });
    expect(guard).toEqual(raw);
  });

  it('any other failure propagates (the release worker fails the intent)', async () => {
    h.addTicketComment.mockRejectedValueOnce(new Error('connection reset'));
    await expect(releaseTicketReply(I)).rejects.toThrow('connection reset');
  });

  it('isConcurrentReplyLoss reads nested causes', () => {
    expect(isConcurrentReplyLoss({ cause: { cause: { code: '23505' } } })).toBe(true);
    expect(isConcurrentReplyLoss(new Error('nope'))).toBe(false);
  });
});
