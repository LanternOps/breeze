import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  order: [] as string[],
  selects: [] as unknown[][],
  updates: [] as unknown[],
  decide: vi.fn(),
  offer: vi.fn(),
  cancel: vi.fn(),
  audit: vi.fn(),
  policySet: [] as unknown[],
  lockTicketForWrite: vi.fn(),
  /** The text each intent pins (its digest's source), by intent id. */
  pinned: {} as Record<string, string>,
  pins: vi.fn(),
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
    update: () => ({ set: (v: unknown) => { h.updates.push(v); h.order.push('edit'); return { where: async () => [] }; } }),
  },
  runOutsideDbContext: <T>(fn: () => T) => fn(),
  withSystemDbAccessContext: <T>(fn: () => T) => fn(),
  withDbAccessContext: <T>(_ctx: unknown, fn: () => T) => fn(),
}));
vi.mock('../../middleware/auth', () => ({ dbAccessContextFromAuth: () => ({ scope: 'organization' }) }));
vi.mock('../../config/env', () => ({ approverAssuranceDefaultEnforceFrom: () => new Date('2026-11-05T00:00:00Z') }));
vi.mock('../approvalAssurancePolicy', async (orig) => ({
  ...(await orig<typeof import('../approvalAssurancePolicy')>()),
  loadApprovalPolicySet: vi.fn(async () => h.policySet),
}));
vi.mock('../approvals/decideApprovalRequest', () => ({ decideApprovalRequest: h.decide }));
vi.mock('../auditService', () => ({ createAuditLog: h.audit }));
vi.mock('../ticketRowLock', () => ({ lockTicketForWrite: h.lockTicketForWrite }));
vi.mock('./cancelOfferedReply', () => ({ cancelOfferedReplyIntent: h.cancel }));
vi.mock('./offerReviewReply', () => ({ offerReviewReply: h.offer }));
vi.mock('./approvalDetail', () => ({ pendingReplyIntentPinsBody: h.pins }));
vi.mock('./disclosure', () => ({ loadAiReplyDisclosure: vi.fn(async () => ({ disclosureLine: 'AI assistant · x', disclosureVersion: '1' })) }));
vi.mock('../aiAgents/ticketReplyMode', () => ({ resolveTicketReplyMode: vi.fn(async () => ({ mode: 'review', agentId: 'a-1', reason: 'ok' })) }));

import { explicitPolicyEnforces, loadTicketReplyStates, SendAsAiError, sendDraftAsAi } from './sendAsAi';

const ORG = '11111111-1111-4111-8111-111111111111';
const T = { id: '33333333-3333-4333-8333-333333333333', orgId: ORG };
const D = '55555555-5555-4555-8555-555555555555';
const OFFERED = '44444444-4444-4444-8444-444444444444';
const NEW_INTENT = '88888888-8888-4888-8888-888888888888';
const VIEWER_ROW = '99999999-9999-4999-8999-999999999999';
const NEW_VIEWER_ROW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const techAuth = { user: { id: 'tech-1', email: 'tech@example.com' }, partnerId: 'p-1', scope: 'partner' } as never;
/** The draft's original text, as the card shows it when nothing was edited. */
const SHOWN = 'Which printer?';
const L3_PROOF = { type: 'mobile_hw_key', deviceId: 'dev-1', signature: 'sig', nonce: 'n' } as never;

/** A stored, explicit partner policy that enforces `high` from the past. */
const EXPLICIT_ENFORCING = { partnerId: 'p-1', requireEnrollment: true, enforceFrom: new Date('2020-01-01T00:00:00Z'), floorOverrides: {}, enforcedTiers: ['high', 'critical'] };
/** An explicit policy in report-only mode (enforceFrom in the future). */
const EXPLICIT_NOT_ENFORCING = { ...EXPLICIT_ENFORCING, enforceFrom: new Date('2099-01-01T00:00:00Z') };

function arrangeDraft(over: { intentId?: string | null; intentStatus?: string; editedBody?: string | null } = {}) {
  const intentId = 'intentId' in over ? over.intentId : OFFERED;
  h.selects.push([{ id: D, kind: 'reply', state: 'active', intentId, content: SHOWN, editedBody: over.editedBody ?? null }]);
  if (intentId) h.selects.push([{ status: over.intentStatus ?? 'pending_approval' }]);
}
function arrangeRow(id = VIEWER_ROW) {
  h.selects.push([{ id, riskTier: 'high', toolName: 'ticket_ai_reply', approvalScope: 'supervised' }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.order = [];
  h.selects = [];
  h.updates = [];
  h.policySet = [null];
  h.decide.mockResolvedValue({ httpStatus: 200, body: { status: 'approved' } });
  h.cancel.mockImplementation(async (id: string) => { h.order.push(`cancel:${id}`); return true; });
  h.lockTicketForWrite.mockResolvedValue({ id: T.id, orgId: ORG, mergedIntoTicketId: null });
  // OFFERED pins the draft's original text; a mint pins the draft's text at mint time.
  h.pinned = { [OFFERED]: SHOWN };
  h.pins.mockImplementation(async (id: string, _org: string, body: string) => h.pinned[id] === body);
  h.offer.mockImplementation(async () => {
    h.order.push('mint');
    const saved = [...h.updates].reverse().find((u) => (u as { editedBody?: string }).editedBody !== undefined) as { editedBody: string } | undefined;
    h.pinned[NEW_INTENT] = saved?.editedBody ?? SHOWN;
    return { offered: true, intentId: NEW_INTENT, recipient: 'r@example.com', disclosureLine: 'x' };
  });
});

describe('sendDraftAsAi (W07 #4176, W00 C8)', () => {
  it('not enforcing: unedited send decides the viewer\'s row with one click, session_tap L1 through preverifiedAssurance', async () => {
    h.policySet = [EXPLICIT_NOT_ENFORCING];
    arrangeDraft(); arrangeRow();
    expect(await sendDraftAsAi(techAuth, T, D, SHOWN)).toEqual({ sent: false, pending: true, intentId: OFFERED });
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({
      auth: techAuth, id: VIEWER_ROW, status: 'approved',
      preverifiedAssurance: expect.objectContaining({ decidedVia: 'session_tap', decidedAssuranceLevel: 1, requiredLevel: 3, graceDowngrade: true }),
    }));
    expect(h.offer).not.toHaveBeenCalled();
  });

  it('a partner on the platform default keeps one click', async () => {
    h.policySet = [null];
    arrangeDraft(); arrangeRow();
    await sendDraftAsAi(techAuth, T, D, SHOWN);
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ preverifiedAssurance: expect.anything() }));
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'ticket.ai_reply.send_as_ai', details: expect.objectContaining({ ceremony: 'one_click', intentId: OFFERED }) }));
  });

  it('enforcing, no proof: step_up_required with the row to sign, and nothing sent', async () => {
    h.policySet = [EXPLICIT_ENFORCING];
    arrangeDraft(); arrangeRow();
    h.decide.mockResolvedValue({ httpStatus: 403, body: { error: 'step_up_required', requiredLevel: 3 } });
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN)).resolves.toEqual({ sent: false, stepUpRequired: true, requiredLevel: 3, approvalRequestId: VIEWER_ROW });
    expect(h.decide.mock.calls[0]![0]).not.toHaveProperty('preverifiedAssurance');
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('enforcing, with proof: decided at the proven level with the technician as decider', async () => {
    h.policySet = [EXPLICIT_ENFORCING];
    arrangeDraft(); arrangeRow();
    await sendDraftAsAi(techAuth, T, D, SHOWN, { proof: L3_PROOF });
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ auth: techAuth, id: VIEWER_ROW, proof: L3_PROOF }));
    expect(h.decide.mock.calls[0]![0]).not.toHaveProperty('preverifiedAssurance');
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ ceremony: 'step_up' }) }));
  });

  it('a four_eyes row never takes the one-click path', async () => {
    arrangeDraft();
    h.selects.push([{ id: VIEWER_ROW, riskTier: 'high', toolName: 'ticket_ai_reply', approvalScope: 'four_eyes' }]);
    h.decide.mockResolvedValue({ httpStatus: 403, body: { error: 'step_up_required', requiredLevel: 3 } });
    expect(await sendDraftAsAi(techAuth, T, D, SHOWN)).toMatchObject({ stepUpRequired: true });
    expect(h.decide.mock.calls[0]![0]).not.toHaveProperty('preverifiedAssurance');
  });

  it('a presented proof always takes the real ladder, even when not enforcing', async () => {
    arrangeDraft(); arrangeRow();
    await sendDraftAsAi(techAuth, T, D, SHOWN, { proof: L3_PROOF });
    expect(h.decide.mock.calls[0]![0]).not.toHaveProperty('preverifiedAssurance');
  });

  it('edited send cancels the offered intent before minting a new digest', async () => {
    arrangeDraft();
    h.selects.push([{ id: D, state: 'active', intentId: OFFERED, ticketId: T.id }]); // the edit's locked re-read
    arrangeRow(NEW_VIEWER_ROW);
    await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.');
    expect(h.updates).toEqual([{ editedBody: 'Edited text for the requester.', intentId: null }]);
    expect(h.order).toEqual(['edit', `cancel:${OFFERED}`, 'mint']);
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ id: NEW_VIEWER_ROW }));
  });

  it('edited send under an enforcing partner: the proof retry decides the new row without a second cancel or mint', async () => {
    h.policySet = [EXPLICIT_ENFORCING];
    arrangeDraft();
    h.selects.push([{ id: D, state: 'active', intentId: OFFERED, ticketId: T.id }]);
    arrangeRow(NEW_VIEWER_ROW);
    h.decide.mockResolvedValueOnce({ httpStatus: 403, body: { error: 'step_up_required', requiredLevel: 3 } });
    expect(await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.')).toMatchObject({ stepUpRequired: true, approvalRequestId: NEW_VIEWER_ROW });

    // The retry: the draft now carries the edit and is linked to the new intent.
    arrangeDraft({ intentId: NEW_INTENT, editedBody: 'Edited text for the requester.' });
    arrangeRow(NEW_VIEWER_ROW);
    await sendDraftAsAi(techAuth, T, D, 'Edited text for the requester.', { proof: L3_PROOF });
    expect(h.order).toEqual(['edit', `cancel:${OFFERED}`, 'mint']);
    expect(h.decide.mock.calls.map((c) => c[0].id)).toEqual([NEW_VIEWER_ROW, NEW_VIEWER_ROW]);
  });

  it('a request decides the standing offer only when that offer pins the text the request carried', async () => {
    arrangeDraft(); arrangeRow();
    await sendDraftAsAi(techAuth, T, D, SHOWN);
    expect(h.pins).toHaveBeenCalledWith(OFFERED, ORG, SHOWN);
    expect(h.offer).not.toHaveBeenCalled();
    expect(h.updates).toEqual([]);
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ id: VIEWER_ROW }));
  });

  it('a standing offer that pins an edit the card did not show is not decided: the shown text is saved and re-offered, and only that is decided', async () => {
    // Another technician saved an edit; its offer is pending and pins the edit.
    const theirEdit = 'Edited by another technician and never shown on this card.';
    h.pinned[OFFERED] = theirEdit;
    arrangeDraft({ editedBody: theirEdit });
    h.selects.push([{ id: D, state: 'active', intentId: OFFERED, ticketId: T.id }]); // the edit's locked re-read
    arrangeRow(NEW_VIEWER_ROW);
    expect(await sendDraftAsAi(techAuth, T, D, SHOWN)).toEqual({ sent: false, pending: true, intentId: NEW_INTENT });
    expect(h.updates).toEqual([{ editedBody: SHOWN, intentId: null }]);
    expect(h.order).toEqual(['edit', `cancel:${OFFERED}`, 'mint']);
    expect(h.decide).toHaveBeenCalledTimes(1);
    expect(h.decide).toHaveBeenCalledWith(expect.objectContaining({ id: NEW_VIEWER_ROW }));
    expect(h.pins).toHaveBeenLastCalledWith(NEW_INTENT, ORG, SHOWN);
  });

  it('an offer that does not pin the request\'s text (the draft changed meanwhile) is refused, and nothing is decided', async () => {
    arrangeDraft({ intentId: null });
    h.offer.mockImplementation(async () => {
      h.pinned[NEW_INTENT] = 'Text saved by someone else between the read and the mint.';
      return { offered: true, intentId: NEW_INTENT, recipient: 'r@example.com', disclosureLine: 'x' };
    });
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN)).rejects.toMatchObject({ status: 409, body: { error: 'reply_text_changed' } });
    expect(h.decide).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('a non-approver cannot send as AI', async () => {
    arrangeDraft();
    h.selects.push([]); // no pending row for this viewer
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN)).rejects.toMatchObject({ status: 403, body: { error: 'not_an_approver' } });
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('an offer-time hold returns the hold and decides nothing', async () => {
    arrangeDraft({ intentId: null });
    h.offer.mockResolvedValue({ offered: false, reason: 'reply_sensitive_topic' });
    expect(await sendDraftAsAi(techAuth, T, D, SHOWN)).toEqual({ sent: false, hold: 'reply_sensitive_topic' });
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('a mode switched back to draft is reply_mode_inactive', async () => {
    arrangeDraft({ intentId: null });
    h.offer.mockResolvedValue({ offered: false, reason: 'mode_draft' });
    expect(await sendDraftAsAi(techAuth, T, D, SHOWN)).toEqual({ sent: false, hold: 'reply_mode_inactive' });
  });

  it('refuses preverifiedAssurance for a row whose intent is not ticket_ai_reply', async () => {
    arrangeDraft();
    h.selects.push([{ id: VIEWER_ROW, riskTier: 'high', toolName: 'manage_tickets' }]);
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN)).rejects.toBeInstanceOf(SendAsAiError);
    expect(h.decide).not.toHaveBeenCalled();
  });

  it('a consumed draft is 409', async () => {
    h.selects.push([{ id: D, kind: 'reply', state: 'consumed', intentId: null, content: 'x', editedBody: null }]);
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN)).rejects.toMatchObject({ status: 409 });
  });

  it('other decide refusals pass through (a bad proof is 401 assertion_failed)', async () => {
    h.policySet = [EXPLICIT_ENFORCING];
    arrangeDraft(); arrangeRow();
    h.decide.mockResolvedValue({ httpStatus: 401, body: { error: 'assertion_failed' } });
    await expect(sendDraftAsAi(techAuth, T, D, SHOWN, { proof: L3_PROOF })).rejects.toMatchObject({ status: 401, body: { error: 'assertion_failed' } });
  });
});

describe('explicitPolicyEnforces (W00 C8 (d))', () => {
  it('counts only an explicit, enforcing partner policy', () => {
    const now = new Date('2026-12-01T00:00:00Z');
    expect(explicitPolicyEnforces([null], now, 'high')).toBe(false);
    expect(explicitPolicyEnforces([EXPLICIT_NOT_ENFORCING as never], now, 'high')).toBe(false);
    expect(explicitPolicyEnforces([EXPLICIT_ENFORCING as never], now, 'high')).toBe(true);
    expect(explicitPolicyEnforces([null, EXPLICIT_ENFORCING as never], now, 'high')).toBe(true);
  });
});

describe('loadTicketReplyStates (W07 #4176)', () => {
  it('a draft held at release shows its hold and cannot be sent as AI until edited', async () => {
    h.selects = [
      [{ submitterEmail: 'Requester@Example.com' }],
      [{ intentId: OFFERED }],
      [{ status: 'failed', errorCode: 'reply_daily_cap' }],
    ];
    const states = await loadTicketReplyStates(techAuth, T, [D]);
    expect(states[D]).toMatchObject({ mode: 'review', offeredIntentId: null, lastHold: 'reply_daily_cap', canSendAsAi: false, recipient: 'requester@example.com' });
  });

  it('a pending offer the viewer can decide is sendable; one they cannot decide is not', async () => {
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status: 'pending_approval', errorCode: null }], [{ id: VIEWER_ROW }]];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ offeredIntentId: OFFERED, viewerApprovalRequestId: VIEWER_ROW, canSendAsAi: true });
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status: 'pending_approval', errorCode: null }], []];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ viewerApprovalRequestId: null, canSendAsAi: false });
  });

  it('a draft with no offer yet is sendable (the click offers it)', async () => {
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: null }], []];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ offeredIntentId: null, canSendAsAi: true, lastHold: null });
  });

  // #13580: after a reload the card must tell "approved, waiting to send" (and
  // "sent") apart from "this viewer may not approve"; both have canSendAsAi false.
  it('approvalStatus: awaiting_decision for a standing offer, whether or not the viewer can decide it', async () => {
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status: 'pending_approval', errorCode: null }], [{ id: VIEWER_ROW }]];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: 'awaiting_decision', canSendAsAi: true });
    // A viewer who truly cannot approve: still awaiting a decision, not approved.
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status: 'pending_approval', errorCode: null }], []];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: 'awaiting_decision', viewerApprovalRequestId: null, canSendAsAi: false });
  });

  it.each(['approved', 'executing'] as const)('approvalStatus: approved_pending_send once the offer is %s, with no stale hold', async (status) => {
    h.selects = [
      [{ submitterEmail: 'r@example.com' }],
      [{ intentId: OFFERED }],
      [{ status, errorCode: null }],
      // An older not-offered hold for this draft must not show beside an approval.
      [{ details: { draftId: D, hold: 'reply_daily_cap' } }],
    ];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: 'approved_pending_send', canSendAsAi: false, lastHold: null, offeredIntentId: null });
  });

  it('approvalStatus: sent once the offer completed', async () => {
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status: 'completed', errorCode: null }]];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: 'sent', canSendAsAi: false });
  });

  it.each(['failed', 'rejected', 'expired', 'cancelled'] as const)('approvalStatus: null when the offer was %s, or never made', async (status) => {
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: OFFERED }], [{ status, errorCode: status === 'failed' ? 'reply_daily_cap' : null }]];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: null, canSendAsAi: false, lastHold: status === 'failed' ? 'reply_daily_cap' : null });
    h.selects = [[{ submitterEmail: 'r@example.com' }], [{ intentId: null }], []];
    expect((await loadTicketReplyStates(techAuth, T, [D]))[D]).toMatchObject({ approvalStatus: null, canSendAsAi: true });
  });
});
