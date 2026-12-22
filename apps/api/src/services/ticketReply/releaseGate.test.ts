import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  buildApprover: vi.fn(),
  checkToolPermission: vi.fn(),
  deviceInSiteScope: vi.fn(),
  resolveTicketReplyMode: vi.fn(),
  loadLatestCustomerMessage: vi.fn(),
  loadReplyMergeSet: vi.fn(),
  screenReplyAlwaysHuman: vi.fn(),
  customerReplyRecipient: vi.fn(),
  aiReplyChannelHold: vi.fn(),
  countConsecutiveAiReplies: vi.fn(),
  countDailyAiReplies: vi.fn(),
}));

vi.mock('../../config/validate', () => ({ getConfig: () => ({ TICKETS_INBOUND_DOMAIN: 'tickets.example.com' }) }));
vi.mock('../../routes/tickets/siteScope', () => ({ deviceInSiteScope: h.deviceInSiteScope }));
vi.mock('../actionIntents/actorContext', () => ({ buildFlowToolApproverAuthContext: h.buildApprover }));
vi.mock('../aiAgents/ticketReplyMode', () => ({ resolveTicketReplyMode: h.resolveTicketReplyMode }));
vi.mock('../aiGuardrails', () => ({ checkToolPermission: h.checkToolPermission }));
vi.mock('../portalUrl', () => ({ portalBase: () => 'https://portal.example.com' }));
vi.mock('../inboundEmail/loopFacts', async (orig) => ({
  ...(await orig<typeof import('../inboundEmail/loopFacts')>()),
  loadLatestCustomerMessage: h.loadLatestCustomerMessage,
}));
vi.mock('../ticketMailbox/customerReplyRecipient', () => ({
  customerReplyRecipient: h.customerReplyRecipient,
  aiReplyChannelHold: h.aiReplyChannelHold,
}));
vi.mock('./sensitiveTopicScreen', () => ({ screenReplyAlwaysHuman: h.screenReplyAlwaysHuman }));
vi.mock('./replyLimits', async (orig) => ({
  ...(await orig<typeof import('./replyLimits')>()),
  countConsecutiveAiReplies: h.countConsecutiveAiReplies,
  countDailyAiReplies: h.countDailyAiReplies,
  loadReplyMergeSet: h.loadReplyMergeSet,
}));

import { disallowedReplyLink, evaluateAiReplyRelease, type ReleaseGateInput } from './releaseGate';
import { composeAiReplyContent, computeReplyContentDigest } from './replyContent';

const ORG = '11111111-1111-4111-8111-111111111111';
const TICKET = '33333333-3333-4333-8333-333333333333';
const INTENT = '44444444-4444-4444-8444-444444444444';
const DRAFT = '55555555-5555-4555-8555-555555555555';
const AGENT = '22222222-2222-4222-8222-222222222222';
const TECH = '66666666-6666-4666-8666-666666666666';
const DISCLOSURE = 'AI assistant · Acme IT uses an AI assistant to answer routine requests. Reply to this message to reach our team.';
const BODY = 'Which printer is jamming: the one by reception?';
const CONTENT = composeAiReplyContent(BODY, DISCLOSURE);
const clean = { v: 1, autoSubmitted: null, precedence: null, xLoop: null, returnPath: null, outboundMarker: null, messageId: '<m1@example.com>', from: 'requester@example.com', truncated: false };
const tx = {} as never;

function input(over: {
  decidedVia?: string | null;
  decidedByUserId?: string | null;
  status?: string;
  replyClass?: string | null;
  content?: string;
  body?: string;
  recipientEmail?: string;
  intentOrg?: string;
  argsTicket?: string;
  draftState?: string;
  draftIntent?: string | null;
  deletedAt?: Date | null;
} = {}): ReleaseGateInput {
  const content = over.content ?? CONTENT;
  return {
    intent: {
      id: INTENT,
      orgId: over.intentOrg ?? ORG,
      actionName: 'ticket_ai_reply',
      status: over.status ?? 'executing',
      decidedByUserId: 'decidedByUserId' in over ? over.decidedByUserId : TECH,
      decidedVia: 'decidedVia' in over ? over.decidedVia : 'session_tap',
      arguments: {
        ticketId: over.argsTicket ?? TICKET,
        replyClass: 'info_request',
        recipientEmail: over.recipientEmail ?? 'requester@example.com',
        contentDigest: computeReplyContentDigest(CONTENT),
        disclosureVersion: '1',
        promptVersion: 'triage-1',
      },
    } as never,
    ticket: {
      id: TICKET,
      orgId: ORG,
      partnerId: 'p-1',
      subject: 'Printer jam',
      description: 'The printer jams.',
      submitterEmail: 'Requester@Example.com',
      requesterVerification: 'matched_contact',
      deviceId: null,
      deletedAt: over.deletedAt ?? null,
      mergedIntoTicketId: null,
    },
    draft: {
      id: DRAFT,
      state: over.draftState ?? 'active',
      intentId: 'draftIntent' in over ? over.draftIntent! : INTENT,
      replyClass: ('replyClass' in over ? over.replyClass : 'info_request') as never,
    },
    runAgentId: AGENT,
    body: over.body ?? BODY,
    content,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.buildApprover.mockResolvedValue({ canAccessOrg: (o: string) => o === ORG });
  h.checkToolPermission.mockResolvedValue(null);
  h.deviceInSiteScope.mockResolvedValue(true);
  h.resolveTicketReplyMode.mockResolvedValue({ mode: 'review', agentId: AGENT, reason: 'ok' });
  h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'requester@example.com', senderVerified: true, facts: clean }, text: 'It jams again.' });
  h.loadReplyMergeSet.mockResolvedValue({ requesterPartyCount: 2, deviceNames: ['PRN-01', 'prn-01.example.local'] });
  h.screenReplyAlwaysHuman.mockReturnValue(null);
  h.customerReplyRecipient.mockResolvedValue('requester@example.com');
  h.aiReplyChannelHold.mockResolvedValue(null);
  h.countConsecutiveAiReplies.mockResolvedValue(0);
  h.countDailyAiReplies.mockResolvedValue({ org: 0, requester: 0 });
});

const HOLD_CASES: Array<[string, () => Partial<Parameters<typeof input>[0]> | void]> = [
  ['reply_intent_invalid', () => ({ draftIntent: 'other' })],
  ['reply_intent_invalid', () => ({ draftState: 'consumed' })],
  ['reply_intent_invalid', () => ({ content: composeAiReplyContent('Something else entirely.', DISCLOSURE) })],
  ['reply_intent_invalid', () => ({ intentOrg: '99999999-9999-4999-8999-999999999999' })],
  ['reply_intent_invalid', () => ({ argsTicket: '88888888-8888-4888-8888-888888888888' })],
  ['reply_intent_invalid', () => ({ status: 'pending_approval' })],
  ['reply_intent_invalid', () => ({ deletedAt: new Date() })],
  ['reply_intent_invalid', () => { h.buildApprover.mockResolvedValue(null); }],
  ['reply_intent_invalid', () => { h.checkToolPermission.mockResolvedValue('Missing tickets:write'); }],
  ['reply_mode_inactive', () => { h.resolveTicketReplyMode.mockResolvedValue({ mode: 'draft', agentId: AGENT, reason: 'circuit_open' }); }],
  ['reply_mode_inactive', () => { h.resolveTicketReplyMode.mockResolvedValue({ mode: 'review', agentId: 'other-agent', reason: 'ok' }); }],
  ['reply_class_not_allowed', () => ({ replyClass: null })],
  ['reply_sensitive_topic', () => { h.screenReplyAlwaysHuman.mockReturnValue('reply_sensitive_topic'); }],
  ['reply_requester_unverified', () => { h.screenReplyAlwaysHuman.mockReturnValue('reply_requester_unverified'); }],
  ['reply_multi_requester_ticket', () => { h.screenReplyAlwaysHuman.mockReturnValue('reply_multi_requester_ticket'); }],
  ['reply_recipient_mismatch', () => ({ recipientEmail: 'someone-else@example.com' })],
  ['reply_recipient_mismatch', () => { h.customerReplyRecipient.mockResolvedValue(null); }],
  ['reply_channel_unpinned', () => { h.aiReplyChannelHold.mockResolvedValue('reply_channel_unpinned'); }],
  ['reply_loop_suspected', () => { h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'requester@example.com', senderVerified: true, facts: { ...clean, autoSubmitted: 'auto-generated' } }, text: 'x' }); }],
  ['reply_consecutive_limit', () => { h.countConsecutiveAiReplies.mockResolvedValue(2); }],
  ['reply_daily_cap', () => { h.countDailyAiReplies.mockResolvedValue({ org: 200, requester: 0 }); }],
  ['reply_daily_cap', () => { h.countDailyAiReplies.mockResolvedValue({ org: 10, requester: 6 }); }],
];

describe('evaluateAiReplyRelease (W07 #4176, W00 C9/C10)', () => {
  it('passes and returns the pinned recipient', async () => {
    expect(await evaluateAiReplyRelease(tx, input())).toEqual({ ok: true, recipient: 'requester@example.com' });
  });

  it.each(HOLD_CASES)('%s holds', async (code, arrange) => {
    const over = arrange() ?? {};
    const result = await evaluateAiReplyRelease(tx, input(over as never));
    expect(result).toMatchObject({ ok: false, hold: code });
  });

  it('a content hold digests the edited text: an edit with a link holds as content, not as a digest mismatch', async () => {
    const body = 'See www.example.org for steps.';
    const content = composeAiReplyContent(body, DISCLOSURE);
    const i = input({ body, content });
    (i.intent.arguments as Record<string, unknown>).contentDigest = computeReplyContentDigest(content);
    expect(await evaluateAiReplyRelease(tx, i)).toMatchObject({ ok: false, hold: 'reply_content_disallowed' });
  });

  it.each([
    ['one AI reply since the last human message', () => h.countConsecutiveAiReplies.mockResolvedValue(1)],
    ['199 org replies today', () => h.countDailyAiReplies.mockResolvedValue({ org: 199, requester: 0 })],
    ['5 replies to this requester today', () => h.countDailyAiReplies.mockResolvedValue({ org: 10, requester: 5 })],
  ])('passes just under each limit: %s', async (_label, arrange) => {
    arrange();
    expect(await evaluateAiReplyRelease(tx, input())).toEqual({ ok: true, recipient: 'requester@example.com' });
  });

  it('reply-to mismatch holds', async () => {
    h.customerReplyRecipient.mockResolvedValue('webform-relay@example.com');
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ hold: 'reply_recipient_mismatch' });
  });

  it('a Cc participant as the newest inbound sender holds as unverified', async () => {
    h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'colleague@example.com', senderVerified: true, facts: clean }, text: 'any update?' });
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ hold: 'reply_requester_unverified' });
  });

  // Strix r4810246399: the newest inbound row is evidence only when its sender
  // authenticated. A row written for an unauthenticated message (the
  // Message-ID fast path runs before the sender gate; a technician can convert
  // a quarantined message) and a row with no recorded verdict both hold.
  it.each([
    ['not authenticated', false],
    ['no recorded verdict (ingested before the verdict was kept)', null],
  ])('a newest inbound whose sender is %s holds as unverified, even from the requester\'s address', async (_label, senderVerified) => {
    h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'requester@example.com', senderVerified, facts: clean }, text: 'x' });
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({
      hold: 'reply_requester_unverified',
      detail: 'newest inbound sender was not authenticated',
    });
  });

  it('missing loop facts on the newest inbound hold; a portal ticket with no inbound mail does not need them', async () => {
    h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'requester@example.com', senderVerified: true, facts: null }, text: 'x' });
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ hold: 'reply_loop_suspected', detail: 'facts_missing' });
    h.loadLatestCustomerMessage.mockResolvedValue({ inbound: null, text: 'from the portal' });
    expect(await evaluateAiReplyRelease(tx, input())).toEqual({ ok: true, recipient: 'requester@example.com' });
  });

  it.each([
    [{ autoSubmitted: 'auto-generated' }, 'auto-submitted'],
    [{ precedence: 'bulk' }, 'precedence'],
    [{ xLoop: 'gw' }, 'x-loop'],
    [{ outboundMarker: '1' }, 'outbound-marker'],
  ])('each loop signal holds (%o)', async (over, detail) => {
    h.loadLatestCustomerMessage.mockResolvedValue({ inbound: { fromAddress: 'requester@example.com', senderVerified: true, facts: { ...clean, ...over } }, text: 'x' });
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ hold: 'reply_loop_suspected', detail });
  });

  it('a machine decider is reply_intent_invalid', async () => {
    expect(await evaluateAiReplyRelease(tx, input({ decidedVia: 'policy', decidedByUserId: null }))).toMatchObject({ hold: 'reply_intent_invalid' });
    expect(await evaluateAiReplyRelease(tx, input({ decidedVia: 'policy' }))).toMatchObject({ hold: 'reply_intent_invalid' });
    expect(h.buildApprover).not.toHaveBeenCalled();
  });

  it('class other is never a review send', async () => {
    expect(await evaluateAiReplyRelease(tx, input({ replyClass: 'other' }))).toMatchObject({ hold: 'reply_class_not_allowed' });
  });

  it('passes the merge set and the latest customer text to the W06 screen', async () => {
    await evaluateAiReplyRelease(tx, input());
    expect(h.screenReplyAlwaysHuman).toHaveBeenCalledWith(expect.objectContaining({
      requesterPartyCount: 2,
      deviceNames: ['PRN-01', 'prn-01.example.local'],
      latestCustomerMessage: 'It jams again.',
      draft: BODY,
      requesterVerification: 'matched_contact',
    }));
  });

  it('earlier refusals win over counted limits', async () => {
    h.screenReplyAlwaysHuman.mockReturnValue('reply_sensitive_topic');
    h.countConsecutiveAiReplies.mockResolvedValue(5);
    h.countDailyAiReplies.mockResolvedValue({ org: 500, requester: 50 });
    expect(await evaluateAiReplyRelease(tx, input())).toMatchObject({ hold: 'reply_sensitive_topic' });
  });

  it('the approver must still reach the ticket device site', async () => {
    const i = input();
    i.ticket.deviceId = '77777777-7777-4777-8777-777777777777';
    h.deviceInSiteScope.mockResolvedValue(false);
    expect(await evaluateAiReplyRelease(tx, i)).toMatchObject({ hold: 'reply_intent_invalid' });
  });
});

describe('disallowedReplyLink (W07 #4176)', () => {
  const HREF = `https://portal.example.com/tickets/${TICKET}`;
  it('allows only the ticket portal link', () => {
    expect(disallowedReplyLink(`See ${HREF}.`, HREF)).toBeNull();
    expect(disallowedReplyLink('No links here.', HREF)).toBeNull();
    expect(disallowedReplyLink(`See ${HREF}/../other`, HREF)).toBe('foreign_link');
    expect(disallowedReplyLink('http://example.com', HREF)).toBe('foreign_link');
    expect(disallowedReplyLink('visit WWW.example.com today', HREF)).toBe('foreign_link');
    expect(disallowedReplyLink('img data:image/png;base64,AAAA', HREF)).toBe('data_uri');
  });

  it('fails closed on spans a mail client could link (security review)', () => {
    for (const text of [
      'see_https://evil.example.com now',
      'ftp://files.example.com/x',
      'mailto:someone@example.com',
      'javascript:alert(1)',
      'go to evil.com to reset',
      'go to login.evil.io/reset',
      'portal at intranet.corp/reset',
      `${HREF}.evil.com`,
    ]) {
      expect(disallowedReplyLink(text, HREF), text).not.toBeNull();
    }
  });

  it('does not flag ordinary prose', () => {
    for (const text of [
      'Please restart Outlook and try again, e.g. after lunch.',
      'Version 1.2 fixed it. Thanks!',
      'Is it the printer by reception?',
    ]) {
      expect(disallowedReplyLink(text, HREF), text).toBeNull();
    }
  });
});
