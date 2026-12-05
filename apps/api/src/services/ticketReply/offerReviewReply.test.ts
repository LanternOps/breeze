import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  updates: [] as unknown[],
  resolveTicketReplyMode: vi.fn(),
  loadAiReplyDisclosure: vi.fn(),
  checks: vi.fn(),
  createTicketReplyIntent: vi.fn(),
  cancel: vi.fn(),
  audit: vi.fn(),
  lockTicketForWrite: vi.fn(),
}));

function chain() {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'innerJoin', 'orderBy']) c[m] = () => c;
  c.limit = () => {
    const p = Promise.resolve().then(() => h.selects.shift() ?? []);
    return Object.assign(p, { for: () => p });
  };
  return c;
}

vi.mock('../../db', () => ({
  db: {
    select: () => chain(),
    update: () => ({ set: (v: unknown) => { h.updates.push(v); return { where: async () => [] }; } }),
  },
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../aiAgents/ticketReplyMode', () => ({ resolveTicketReplyMode: h.resolveTicketReplyMode }));
vi.mock('../auditService', () => ({ createAuditLog: h.audit }));
vi.mock('../ticketRowLock', () => ({ lockTicketForWrite: h.lockTicketForWrite }));
vi.mock('./cancelOfferedReply', () => ({ cancelOfferedReplyIntent: h.cancel }));
vi.mock('./disclosure', () => ({ loadAiReplyDisclosure: h.loadAiReplyDisclosure }));
vi.mock('./releaseGate', () => ({ evaluateAiReplyContentChecks: h.checks }));
vi.mock('./replyIntent', () => ({ createTicketReplyIntent: h.createTicketReplyIntent }));

import { offerReviewReply } from './offerReviewReply';
import { composeAiReplyContent } from './replyContent';

const ORG = '11111111-1111-4111-8111-111111111111';
const TICKET = '33333333-3333-4333-8333-333333333333';
const D = '55555555-5555-4555-8555-555555555555';
const RUN = '66666666-6666-4666-8666-666666666666';
const AGENT = '22222222-2222-4222-8222-222222222222';
const INTENT = '44444444-4444-4444-8444-444444444444';
const DISCLOSURE = 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.';

function draftRow(over: Record<string, unknown> = {}) {
  return { id: D, orgId: ORG, ticketId: TICKET, runId: RUN, kind: 'reply', state: 'active', intentId: null, content: 'Which printer?', editedBody: null, replyClass: 'info_request', ...over };
}
function arrange(over: { draft?: Record<string, unknown>; promptVersion?: string | null; link?: Record<string, unknown> | null } = {}) {
  h.selects = [
    [draftRow(over.draft)],
    [{ id: RUN, agentId: AGENT, promptVersion: 'promptVersion' in over ? over.promptVersion : 'triage-1' }],
    [{ id: TICKET, orgId: ORG, partnerId: 'p-1', subject: 'Printer', description: null, submitterEmail: 'requester@example.com', requesterVerification: 'matched_contact', deviceId: null, deletedAt: null, mergedIntoTicketId: null }],
  ];
  // The link step's draft re-read.
  h.selects.push(over.link === null ? [] : [{ id: D, state: 'active', intentId: null, ticketId: TICKET, ...(over.link ?? {}) }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.updates = [];
  arrange();
  h.resolveTicketReplyMode.mockResolvedValue({ mode: 'review', agentId: AGENT, reason: 'ok' });
  h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: DISCLOSURE, disclosureVersion: '1' });
  h.checks.mockResolvedValue({ ok: true, recipient: 'requester@example.com' });
  h.createTicketReplyIntent.mockResolvedValue({ intentId: INTENT, contentDigest: 'd' });
  h.lockTicketForWrite.mockResolvedValue({ id: TICKET, orgId: ORG, mergedIntoTicketId: null });
});

describe('offerReviewReply (W07 #4176)', () => {
  it('offers an intent in review mode and links the draft', async () => {
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: true, intentId: INTENT, recipient: 'requester@example.com', disclosureLine: DISCLOSURE });
    expect(h.createTicketReplyIntent).toHaveBeenCalledWith({
      orgId: ORG, ticketId: TICKET, runId: RUN, agentId: AGENT, replyClass: 'info_request',
      recipientEmail: 'requester@example.com', content: composeAiReplyContent('Which printer?', DISCLOSURE),
      disclosureVersion: '1', promptVersion: 'triage-1', reason: 'AI reply ready for review',
    });
    expect(h.updates).toEqual([{ intentId: INTENT }]);
  });

  it('offers the technician\'s edited text when one is stored', async () => {
    arrange({ draft: { editedBody: 'Which printer: reception or upstairs?' } });
    await offerReviewReply({ draftId: D });
    expect(h.createTicketReplyIntent.mock.calls[0]![0].content).toBe(composeAiReplyContent('Which printer: reception or upstairs?', DISCLOSURE));
  });

  it('draft mode offers nothing', async () => {
    h.resolveTicketReplyMode.mockResolvedValue({ mode: 'draft', agentId: AGENT, reason: 'mode_draft' });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'mode_draft' });
    expect(h.createTicketReplyIntent).not.toHaveBeenCalled();
  });

  it('another agent than the run\'s is draft mode', async () => {
    h.resolveTicketReplyMode.mockResolvedValue({ mode: 'review', agentId: 'other', reason: 'ok' });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'mode_draft' });
  });

  it('a run without prompt_version is not offered', async () => {
    arrange({ promptVersion: null });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'no_prompt_version' });
    expect(h.createTicketReplyIntent).not.toHaveBeenCalled();
  });

  it('a sensitive draft is not offered and audits why', async () => {
    h.checks.mockResolvedValue({ ok: false, hold: 'reply_sensitive_topic', detail: 'screen' });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'reply_sensitive_topic' });
    expect(h.createTicketReplyIntent).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.not_offered', details: { draftId: D, hold: 'reply_sensitive_topic' } }));
  });

  it('a second call for the same draft returns the same pending intent', async () => {
    arrange({ draft: { intentId: INTENT } });
    h.selects.splice(3, 0, [{ id: INTENT, status: 'pending_approval' }]);
    expect(await offerReviewReply({ draftId: D })).toMatchObject({ offered: true, intentId: INTENT });
    expect(h.createTicketReplyIntent).not.toHaveBeenCalled();
  });

  it('a draft that changed before the link withdraws the new intent', async () => {
    arrange({ link: { state: 'superseded' } });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'draft_changed' });
    expect(h.cancel).toHaveBeenCalledWith(INTENT);
    expect(h.updates).toEqual([]);
  });

  it('a consumed or missing draft is not offerable', async () => {
    arrange({ draft: { state: 'consumed' } });
    expect(await offerReviewReply({ draftId: D })).toEqual({ offered: false, reason: 'not_offerable' });
  });
});
