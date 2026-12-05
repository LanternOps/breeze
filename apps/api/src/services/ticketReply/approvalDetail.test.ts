import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  loadAiReplyDisclosure: vi.fn(),
}));

function chain() {
  const c: Record<string, unknown> = {};
  for (const m of ['from', 'where', 'innerJoin', 'orderBy']) c[m] = () => c;
  c.limit = () => Promise.resolve().then(() => h.selects.shift() ?? []);
  return c;
}

vi.mock('../../db', () => ({
  db: { select: () => chain() },
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
}));
vi.mock('./disclosure', () => ({ loadAiReplyDisclosure: h.loadAiReplyDisclosure }));

import { ticketReplyApprovalDetail } from './approvalDetail';
import { composeAiReplyContent, computeReplyContentDigest } from './replyContent';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const INTENT = '44444444-4444-4444-8444-444444444444';
const TICKET = '33333333-3333-4333-8333-333333333333';
const LINE = 'AI assistant · Acme IT uses an AI assistant. Reply to reach our team.';
const BODY = 'Which printer is it?';

function intentRow(over: Record<string, unknown> = {}, args: Record<string, unknown> = {}) {
  return {
    id: INTENT,
    orgId: ORG,
    actionName: 'ticket_ai_reply',
    arguments: {
      ticketId: TICKET,
      replyClass: 'info_request',
      recipientEmail: 'requester@example.com',
      contentDigest: computeReplyContentDigest(composeAiReplyContent(BODY, LINE)),
      disclosureVersion: '1',
      promptVersion: 'triage-1',
      ...args,
    },
    ...over,
  };
}

function arrange(opts: { intent?: Record<string, unknown>; draft?: Record<string, unknown> } = {}) {
  h.selects = [
    [opts.intent ?? intentRow()],
    [{ content: BODY, editedBody: null, replyClass: 'info_request', orgId: ORG, ...opts.draft }],
    [{ ticketNumber: 'TKT-42' }],
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: LINE, disclosureVersion: '1' });
  arrange();
});

describe('ticketReplyApprovalDetail', () => {
  it('detail is readable when the draft matches the digest', async () => {
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({
      readable: true,
      content: composeAiReplyContent(BODY, LINE),
      recipient: 'requester@example.com',
      ticketNumber: 'TKT-42',
      replyClass: 'info_request',
    });
  });

  it('detail is unreadable when the draft no longer matches the digest', async () => {
    arrange({ draft: { editedBody: 'Something else entirely' } });
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({ readable: false });
  });

  it('is unreadable when the disclosure version changed', async () => {
    h.loadAiReplyDisclosure.mockResolvedValue({ disclosureLine: LINE, disclosureVersion: '2' });
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({ readable: false });
  });

  it('an intent from another org is not read', async () => {
    arrange({ intent: intentRow({ orgId: OTHER_ORG }) });
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({ readable: false });
    expect(h.loadAiReplyDisclosure).not.toHaveBeenCalled();
  });

  it('is unreadable for a non-reply intent or a missing draft', async () => {
    arrange({ intent: intentRow({ actionName: 'run_script' }) });
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({ readable: false });
    h.selects = [[intentRow()], []];
    expect(await ticketReplyApprovalDetail(INTENT, ORG)).toEqual({ readable: false });
  });
});
