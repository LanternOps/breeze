import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authRef, getScopedTicketOr404Mock, listActiveTicketDraftsMock, sendTicketDraftMock, discardTicketDraftMock, getLatestTicketProposalMock, postProposalNoteMock } = vi.hoisted(() => ({
  authRef: {
    current: {
      scope: 'partner' as string,
      user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
      partnerId: 'p-1' as string | null,
      orgId: null as string | null,
      accessibleOrgIds: ['org-1'] as string[] | null,
      orgCondition: () => undefined,
      canAccessOrg: (_id: string) => true as boolean,
    },
  },
  getScopedTicketOr404Mock: vi.fn(),
  listActiveTicketDraftsMock: vi.fn(),
  sendTicketDraftMock: vi.fn(),
  discardTicketDraftMock: vi.fn(),
  getLatestTicketProposalMock: vi.fn(),
  postProposalNoteMock: vi.fn(),
}));

vi.mock('../../middleware/auth', async () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    if (!authRef.current) return c.json({ error: 'Not authenticated' }, 401);
    c.set('auth', authRef.current);
    await next();
  }),
  requireScope: () => async (c: any, next: any) => {
    if (!c.get('auth')) return c.json({ error: 'Not authenticated' }, 401);
    await next();
  },
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  requireInteractiveSession: () => async (_c: any, next: any) => next(),
  siteAccessCheck: (await vi.importActual<typeof import('../../middleware/auth')>('../../middleware/auth')).siteAccessCheck,
}));

vi.mock('./tickets', async () => {
  const actual = await vi.importActual<typeof import('./tickets')>('./tickets');
  return {
    ...actual,
    getScopedTicketOr404: getScopedTicketOr404Mock,
  };
});

vi.mock('../../services/ticketService', async () => {
  const actual = await vi.importActual<typeof import('../../services/ticketService')>('../../services/ticketService');
  return {
    ...actual,
    listActiveTicketDrafts: listActiveTicketDraftsMock,
    sendTicketDraft: sendTicketDraftMock,
    discardTicketDraft: discardTicketDraftMock,
    postProposalNote: postProposalNoteMock,
  };
});

vi.mock('../../services/aiTicketProposal', () => ({
  getLatestTicketProposal: getLatestTicketProposalMock,
}));

// W07 (#4176): the send-as-AI service and the card withdrawal.
const w07 = vi.hoisted(() => ({
  loadTicketReplyStates: vi.fn(),
  sendDraftAsAi: vi.fn(),
  cancelOfferedReplyIntent: vi.fn(),
  runOutside: vi.fn(),
  draftIntentRows: [] as unknown[],
}));
vi.mock('../../services/ticketReply/sendAsAi', () => {
  // A local stand-in: importing the real module pulls in the approvals decide core.
  class SendAsAiError extends Error {
    constructor(readonly status: number, readonly body: Record<string, unknown>) { super(String(body.error)); }
  }
  return { SendAsAiError, loadTicketReplyStates: w07.loadTicketReplyStates, sendDraftAsAi: w07.sendDraftAsAi };
});
vi.mock('../../services/ticketReply/cancelOfferedReply', () => ({ cancelOfferedReplyIntent: w07.cancelOfferedReplyIntent }));

// getScopedTicketOr404 is mocked directly above, so the underlying db chain it
// would otherwise hit never runs in these tests — this stub only needs to
// satisfy module resolution for the other files pulled in transitively.
vi.mock('../../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => { w07.runOutside(); return fn(); },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve(w07.draftIntentRows)),
        })),
      })),
    })),
  },
}));

import { ticketsRoutes } from './index';
import { TicketServiceError } from '../../services/ticketService';

const TICKET_ID = '3f2f1d8e-1111-4222-8333-444455556666';
const DRAFT_ID = 'aaaaaaaa-1111-4222-8333-444455556666';
const RUN_ID = 'bbbbbbbb-1111-4222-8333-444455556666';
const COMMENT_ID = 'cccccccc-1111-4222-8333-444455556666';

const STUB_TICKET = { id: TICKET_ID, orgId: 'org-1', partnerId: 'p-1', deviceId: null, subject: 'Printer' };

function jsonHeaders() {
  return { 'Content-Type': 'application/json' };
}

function resetAuth() {
  vi.clearAllMocks();
  w07.draftIntentRows = [];
  w07.loadTicketReplyStates.mockResolvedValue({});
  authRef.current = {
    scope: 'partner',
    user: { id: 'u-1', name: 'Tess Tech', email: 'tess@msp.example', isPlatformAdmin: false },
    partnerId: 'p-1',
    orgId: null,
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: (_id: string) => true,
  };
}

describe('GET /tickets/:id/ai-drafts', () => {
  beforeEach(resetAuth);

  it('returns the active drafts for an in-scope ticket', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    const drafts = [{ id: DRAFT_ID, kind: 'reply', content: 'Hi there', createdAt: new Date(), runId: null }];
    listActiveTicketDraftsMock.mockResolvedValue(drafts);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(listActiveTicketDraftsMock).toHaveBeenCalledWith(TICKET_ID);
  });

  it('404s when the ticket is out of scope', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts`);

    expect(res.status).toBe(404);
    expect(listActiveTicketDraftsMock).not.toHaveBeenCalled();
  });

  it('403s when an organization-scoped caller carries no orgId', async () => {
    authRef.current = { ...authRef.current, scope: 'organization', orgId: null };

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts`);

    expect(res.status).toBe(403);
    expect(getScopedTicketOr404Mock).not.toHaveBeenCalled();
  });
});

describe('POST /tickets/:id/ai-drafts/:draftId/send', () => {
  beforeEach(resetAuth);

  it('sends the draft and returns the new comment', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockResolvedValue({ comment: { id: 'c-1' }, firstResponseStamped: true });

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ id: 'c-1' });
    expect(sendTicketDraftMock).toHaveBeenCalledWith(
      TICKET_ID,
      DRAFT_ID,
      undefined,
      expect.objectContaining({ userId: 'u-1' }),
    );
  });

  it('passes an edited content override through to the service', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockResolvedValue({ comment: { id: 'c-1' }, firstResponseStamped: false });

    await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ content: 'Edited reply body' }),
    });

    expect(sendTicketDraftMock).toHaveBeenCalledWith(TICKET_ID, DRAFT_ID, 'Edited reply body', expect.anything());
  });

  it('404s when the ticket is out of scope, without calling the service', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(404);
    expect(sendTicketDraftMock).not.toHaveBeenCalled();
  });

  it('409s when the service rejects a resolution_note-kind draft', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockRejectedValue(new TicketServiceError('Only reply drafts can be sent', 409));

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
  });

  it('409s on a concurrent double-send', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockRejectedValue(new TicketServiceError('Draft is no longer active', 409));

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
  });
});

describe('POST /tickets/:id/ai-drafts/:draftId/discard', () => {
  beforeEach(resetAuth);

  it('discards an active draft', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    discardTicketDraftMock.mockResolvedValue({ id: DRAFT_ID });

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/discard`, {
      method: 'POST',
      headers: jsonHeaders(),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ id: DRAFT_ID });
    // W01 (#12384): the session actor is passed so the outcome records who discarded it.
    expect(discardTicketDraftMock).toHaveBeenCalledWith(TICKET_ID, DRAFT_ID, expect.objectContaining({ kind: 'user' }));
  });

  it('404s when the draft does not exist', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    discardTicketDraftMock.mockRejectedValue(new TicketServiceError('Draft not found', 404));

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/discard`, {
      method: 'POST',
      headers: jsonHeaders(),
    });

    expect(res.status).toBe(404);
  });

  it('409s when the draft is no longer active', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    discardTicketDraftMock.mockRejectedValue(new TicketServiceError('Draft is no longer active', 409));

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/discard`, {
      method: 'POST',
      headers: jsonHeaders(),
    });

    expect(res.status).toBe(409);
  });

  it('404s when the ticket is out of scope, without calling the service', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/discard`, {
      method: 'POST',
      headers: jsonHeaders(),
    });

    expect(res.status).toBe(404);
    expect(discardTicketDraftMock).not.toHaveBeenCalled();
  });
});

describe('GET /tickets/:id/ai-proposal (#4211)', () => {
  beforeEach(resetAuth);

  it('404s when the ticket is out of scope', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal`);

    expect(res.status).toBe(404);
  });

  it('returns null data when no triage run produced a proposal', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    getLatestTicketProposalMock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: null });
  });

  it('returns the projected proposal', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    getLatestTicketProposalMock.mockResolvedValue({
      runId: RUN_ID, finishedAt: null, proposal: { version: 1, summary: 's' },
    });

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal`);

    expect((await res.json()).data.runId).toBe(RUN_ID);
  });
});

describe('POST /tickets/:id/ai-proposal/post-note (#4211)', () => {
  beforeEach(resetAuth);

  it('rejects a body with no runId', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal/post-note`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ content: 'x' }),
    });

    expect(res.status).toBe(400);
  });

  it('posts with the session actor and returns 201', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    postProposalNoteMock.mockResolvedValue({ comment: { id: COMMENT_ID } });

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal/post-note`, {
      method: 'POST', headers: jsonHeaders(),
      body: JSON.stringify({ runId: RUN_ID, content: 'Proposed summary' }),
    });

    expect(res.status).toBe(201);
    expect(postProposalNoteMock).toHaveBeenCalledWith(
      TICKET_ID, RUN_ID, 'Proposed summary', expect.objectContaining({ userId: 'u-1' }),
    );
  });

  it('never accepts an isPublic field', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal/post-note`, {
      method: 'POST', headers: jsonHeaders(),
      body: JSON.stringify({ runId: RUN_ID, content: 'x', isPublic: true }),
    });

    expect(res.status).toBe(400);
  });

  it('404s when the ticket is out of scope, without calling the service', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);

    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-proposal/post-note`, {
      method: 'POST', headers: jsonHeaders(),
      body: JSON.stringify({ runId: RUN_ID, content: 'x' }),
    });

    expect(res.status).toBe(404);
    expect(postProposalNoteMock).not.toHaveBeenCalled();
  });
});

// W07 (#4176, W00 C8): "Send as AI assistant".
describe('W07: the AI reply card on the drafts routes', () => {
  beforeEach(resetAuth);
  const INTENT = 'dddddddd-1111-4222-8333-444455556666';
  const ROW = 'eeeeeeee-1111-4222-8333-444455556666';
  const SHOWN_BODY = JSON.stringify({ body: 'Which printer?' });
  const state = { mode: 'review', offeredIntentId: INTENT, viewerApprovalRequestId: ROW, canSendAsAi: true, recipient: 'requester@example.com', disclosureLine: 'AI assistant · x', lastHold: null };

  it('the list carries replyState on reply drafts only', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    listActiveTicketDraftsMock.mockResolvedValue([
      { id: DRAFT_ID, kind: 'reply', content: 'Hi', createdAt: new Date(), runId: null },
      { id: RUN_ID, kind: 'resolution_note', content: 'Fixed', createdAt: new Date(), runId: null },
    ]);
    w07.loadTicketReplyStates.mockResolvedValue({ [DRAFT_ID]: state });
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].replyState).toEqual(state);
    expect(body.data[1]).not.toHaveProperty('replyState');
    expect(w07.loadTicketReplyStates).toHaveBeenCalledWith(authRef.current, { id: TICKET_ID, orgId: 'org-1' }, [DRAFT_ID]);
  });

  it('send-as-ai answers 200 pending, and mints and decides outside the request context', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    w07.sendDraftAsAi.mockResolvedValue({ sent: false, pending: true, intentId: INTENT });
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, {
      method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ body: 'Edited text.' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ sent: false, pending: true, intentId: INTENT });
    expect(w07.runOutside).toHaveBeenCalled();
    expect(w07.sendDraftAsAi).toHaveBeenCalledWith(authRef.current, { id: TICKET_ID, orgId: 'org-1' }, DRAFT_ID, 'Edited text.', {});
  });

  it('a hold is a 200 outcome, not an error', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    w07.sendDraftAsAi.mockResolvedValue({ sent: false, hold: 'reply_sensitive_topic' });
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: SHOWN_BODY });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ sent: false, hold: 'reply_sensitive_topic' });
  });

  it('the route answers 403 step_up_required with approvalRequestId', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    w07.sendDraftAsAi.mockResolvedValue({ sent: false, stepUpRequired: true, requiredLevel: 3, approvalRequestId: ROW });
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: SHOWN_BODY });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'step_up_required', requiredLevel: 3, approvalRequestId: ROW });
  });

  it('400 for a malformed proof or grant, before any work', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    for (const body of [{ body: 'x', proof: { nope: true } }, { body: 'x', stepUpGrantId: 'not-a-uuid' }, { body: 'x', revision: 1 }]) {
      const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    expect(w07.sendDraftAsAi).not.toHaveBeenCalled();
  });

  it('400 when the request carries no text: a send always names the text it publishes', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    for (const body of [{}, { body: '   ' }, { editedBody: 'Edited text.' }, { proof: { type: 'mobile_hw_key', deviceId: 'd', signature: 's', nonce: 'n' } }]) {
      const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    expect(w07.sendDraftAsAi).not.toHaveBeenCalled();
  });

  it('a non-approver gets the service\'s 403', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    const { SendAsAiError } = await import('../../services/ticketReply/sendAsAi');
    w07.sendDraftAsAi.mockRejectedValue(new SendAsAiError(403, { error: 'not_an_approver' }));
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: SHOWN_BODY });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not_an_approver' });
  });

  it('send-as-ai 404s out of scope', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(null);
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send-as-ai`, { method: 'POST', headers: jsonHeaders(), body: SHOWN_BODY });
    expect(res.status).toBe(404);
    expect(w07.sendDraftAsAi).not.toHaveBeenCalled();
  });

  it('"Send as me" withdraws the offered AI card; a draft without one withdraws nothing', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockResolvedValue({ comment: { id: COMMENT_ID }, firstResponseStamped: true });
    w07.draftIntentRows = [{ intentId: INTENT }];
    let res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, { method: 'POST', headers: jsonHeaders(), body: '{}' });
    expect(res.status).toBe(200);
    expect(w07.cancelOfferedReplyIntent).toHaveBeenCalledWith(INTENT);

    w07.cancelOfferedReplyIntent.mockClear();
    w07.draftIntentRows = [{ intentId: null }];
    res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, { method: 'POST', headers: jsonHeaders(), body: '{}' });
    expect(res.status).toBe(200);
    expect(w07.cancelOfferedReplyIntent).not.toHaveBeenCalled();
  });

  it('a failed "Send as me" leaves the offered card standing', async () => {
    getScopedTicketOr404Mock.mockResolvedValue(STUB_TICKET);
    sendTicketDraftMock.mockRejectedValue(new TicketServiceError('Draft is no longer active', 409));
    w07.draftIntentRows = [{ intentId: INTENT }];
    const res = await ticketsRoutes.request(`/${TICKET_ID}/ai-drafts/${DRAFT_ID}/send`, { method: 'POST', headers: jsonHeaders(), body: '{}' });
    expect(res.status).toBe(409);
    expect(w07.cancelOfferedReplyIntent).not.toHaveBeenCalled();
  });
});
