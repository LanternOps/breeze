import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTicketAiAssist } from './useTicketAiAssist';
import { runAction } from '../../lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { getApprovalAssertion } from '../../stores/authenticator';
import type { TicketAiDraft } from './ticketWorkbenchTypes';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../../stores/authenticator', () => ({
  getApprovalAssertion: vi.fn(),
  getBatchApprovalAssertion: vi.fn(),
  AssertionChallengeError: class extends Error {},
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const assertionMock = vi.mocked(getApprovalAssertion);

const draft: TicketAiDraft = {
  id: 'draft-1', kind: 'reply', content: 'Hello', createdAt: '2026-12-04T00:00:00Z', runId: null,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const t = ((k: string) => k) as never;
const afterMutation = vi.fn();

function setup() {
  return renderHook(() => useTicketAiAssist({
    ticket: null, ticketId: 'tk-1', afterMutation, setResolveDraftId: vi.fn(), runAction, messageText: () => (m: string) => m, t,
  }));
}

function posts() {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');
}

describe('useTicketAiAssist sendAiDraftAsAi', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    assertionMock.mockReset();
    showToast.mockReset();
    afterMutation.mockReset();
  });

  it('step_up_required runs the approval ceremony on the returned row and posts once more with the proof', async () => {
    const proof = { id: 'cred', response: {} };
    assertionMock.mockResolvedValue(proof as never);
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'step_up_required', requiredLevel: 'L3', approvalRequestId: 'apr-1' }))
      .mockResolvedValueOnce(json(200, { data: { sent: false, pending: true, intentId: 'int-1' } }))
      .mockResolvedValue(json(200, { data: [] }));
    const { result } = setup();

    let outcome: unknown;
    await act(async () => { outcome = await result.current.sendAiDraftAsAi(draft, 'Edited'); });

    expect(assertionMock).toHaveBeenCalledWith('/mobile/approvals', 'apr-1');
    const sent = posts();
    expect(sent).toHaveLength(2);
    expect(sent[0][0]).toBe('/tickets/tk-1/ai-drafts/draft-1/send-as-ai');
    expect(JSON.parse((sent[0][1] as RequestInit).body as string)).toEqual({ body: 'Edited' });
    expect(JSON.parse((sent[1][1] as RequestInit).body as string)).toEqual({ body: 'Edited', proof });
    expect(outcome).toEqual({ kind: 'pending' });
    expect(afterMutation).toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('no approver device: no second POST, the needs-device hint shows and Send as me stays', async () => {
    assertionMock.mockRejectedValue(Object.assign(new Error('none'), { name: 'NoApproverDeviceError' }));
    fetchMock.mockResolvedValueOnce(json(403, { error: 'step_up_required', approvalRequestId: 'apr-1' }));
    const { result } = setup();

    await act(async () => { await result.current.sendAiDraftAsAi(draft, 'Hello'); });

    expect(posts()).toHaveLength(1);
    expect(result.current.aiSendOutcome[draft.id]).toEqual({ kind: 'needs_device' });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a cancelled ceremony sends nothing more', async () => {
    assertionMock.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
    fetchMock.mockResolvedValueOnce(json(403, { error: 'step_up_required', approvalRequestId: 'apr-1' }));
    const { result } = setup();

    await act(async () => { await result.current.sendAiDraftAsAi(draft, 'Hello'); });

    expect(posts()).toHaveLength(1);
    expect(result.current.aiSendOutcome[draft.id]).toBeUndefined();
    // Review: a cancelled or failed verification is reported, never silent.
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('an unexpected failure after the first POST is reported, not an unhandled rejection', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { data: { sent: false, pending: true, intentId: 'i-1' } }))
      .mockResolvedValue(json(200, { data: [] }));
    vi.mocked(afterMutation).mockImplementationOnce(() => { throw new TypeError('unexpected'); });
    const { result } = setup();

    let outcome: unknown;
    await act(async () => { outcome = await result.current.sendAiDraftAsAi(draft, 'Hello'); });

    expect(outcome).toEqual({ kind: 'failed' });
    expect(result.current.aiSendOutcome[draft.id]).toEqual({ kind: 'failed' });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('a hold is returned, not toasted as an error', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { data: { sent: false, hold: 'reply_daily_cap' } }))
      .mockResolvedValue(json(200, { data: [] }));
    const { result } = setup();

    let outcome: unknown;
    await act(async () => { outcome = await result.current.sendAiDraftAsAi(draft, 'Hello'); });

    expect(outcome).toEqual({ kind: 'hold', code: 'reply_daily_cap' });
    expect(result.current.aiSendOutcome[draft.id]).toEqual({ kind: 'hold', code: 'reply_daily_cap' });
    expect(showToast).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(1);
  });

  it('a non-step-up failure on the first POST is toasted, never swallowed', async () => {
    fetchMock
      .mockResolvedValueOnce(json(403, { error: 'not_an_approver' }))
      .mockResolvedValue(json(200, { data: [] }));
    const { result } = setup();

    await act(async () => { await result.current.sendAiDraftAsAi(draft, 'Hello'); });

    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(assertionMock).not.toHaveBeenCalled();
  });
});

describe('useTicketAiAssist draft list (W07 #4176)', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it('seeds a card from the saved edit when there is one, else the original', async () => {
    fetchMock.mockResolvedValue(json(200, { data: [
      { ...draft, id: 'draft-1', content: 'Original', editedBody: 'Saved edit' },
      { ...draft, id: 'draft-2', kind: 'resolution_note', content: 'Note', editedBody: null },
    ] }));
    const { result } = setup();
    await act(async () => { await result.current.refetchAiDrafts('tk-1'); });
    expect(result.current.draftContent).toEqual({ 'draft-1': 'Saved edit', 'draft-2': 'Note' });
  });
});

describe('useTicketAiAssist: an answer changes only the ticket it is for', () => {
  const ticketOf = (id: string) => ({ id, mergedIntoTicketId: null }) as never;
  let answer: ((r: Response) => void) | undefined;
  const open = async (setResolveDraftId = vi.fn()) => {
    answer = undefined;
    fetchMock.mockReset();
    showToast.mockReset();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const id = url.split('/')[2]!;
      if (init?.method === 'POST') return new Promise<Response>((r) => { answer = r; });
      if (url.endsWith('/triage-suggestion')) return json(200, { enabled: true, suggestion: { categoryId: null, priority: 'high', reason: id } });
      if (url.endsWith('/ai-proposal')) return json(200, { data: { runId: `run-${id}`, proposal: { summary: id } } });
      return json(200, { data: [{ ...draft, id: `draft-${id}` }] });
    });
    const hook = renderHook(({ id }) => useTicketAiAssist({
      ticket: tickets[id as 'tk-a' | 'tk-b'], ticketId: id, afterMutation, setResolveDraftId, runAction, messageText: () => (m: string) => m, t,
    }), { initialProps: { id: 'tk-a' } });
    await waitFor(() => expect(hook.result.current.aiProposal?.runId).toBe('run-tk-a'));
    await waitFor(() => expect(hook.result.current.triageSuggestion).toMatchObject({ reason: 'tk-a' }));
    await waitFor(() => expect(hook.result.current.aiDrafts).toHaveLength(1));
    const next = async () => {
      hook.rerender({ id: 'tk-b' });
      await waitFor(() => expect(hook.result.current.aiProposal?.runId).toBe('run-tk-b'));
      await waitFor(() => expect(hook.result.current.triageSuggestion).toMatchObject({ reason: 'tk-b' }));
    };
    return { ...hook, next, setResolveDraftId };
  };
  const tickets = { 'tk-a': ticketOf('tk-a'), 'tk-b': ticketOf('tk-b') };
  const land = () => act(async () => { answer!(json(200, { success: true })); });

  it.each(['applyTriageSuggestion', 'rejectTriageSuggestion'] as const)('%s of A leaves the suggestion of B, and its buttons', async (name) => {
    const { result, next } = await open();
    act(() => { void result.current[name](); });
    await next();
    expect(result.current.applyingTriage || result.current.rejectingTriage).toBe(false);
    await land();
    expect(result.current.triageSuggestion).toMatchObject({ reason: 'tk-b' });
  });

  it('a note posted for A leaves the proposal of B', async () => {
    const { result, next } = await open();
    act(() => { void result.current.postAiProposalNote('Note'); });
    await next();
    expect(result.current.postingProposal).toBe(false);
    await land();
    expect(result.current.aiProposal?.runId).toBe('run-tk-b');
  });

  it('on its own ticket the card goes', async () => {
    const { result } = await open();
    act(() => { void result.current.applyTriageSuggestion(); });
    expect(result.current.applyingTriage).toBe(true);
    await land();
    expect(result.current.triageSuggestion).toBeNull();
    expect(result.current.applyingTriage).toBe(false);
  });

  it('a draft of A discarded late does not take the draft from the resolve form of B', async () => {
    const setResolveDraftId = vi.fn();
    const { result, next } = await open(setResolveDraftId);
    act(() => { void result.current.discardAiDraft({ ...draft, id: 'draft-tk-a' }); });
    await next();
    await land();
    let held: string | null = 'draft-tk-b';
    for (const [change] of setResolveDraftId.mock.calls) held = typeof change === 'function' ? change(held) : change;
    expect(held).toBe('draft-tk-b');
  });
});
