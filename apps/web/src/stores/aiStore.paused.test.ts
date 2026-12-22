/**
 * #11990 W01: Pause is stored on the server, so a chat that was paused before
 * a reload, on another tab or by a restart has to open as paused. Otherwise
 * the person sees no Resume control and cannot get out of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('./orgStore', () => ({ useOrgStore: { getState: () => ({ currentOrgId: 'org-a' }) } }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from './auth';
import { useAiStore } from './aiStore';
import { abortAllAttaches } from './aiSessionAttach';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload), body: null }) as unknown as Response;
const idleStream = (): Response => ({
  ok: true, status: 200,
  body: new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
        type: 'attach_state', turn: 'idle', turnId: null, lastSeq: 0, turnUserMessageId: null,
        partial: false, replay: [], pendingCards: [], activePlan: null, turnModel: null,
      })}\n\n`));
      c.close();
    },
  }),
}) as unknown as Response;
const S = '0f8fad5b-d9cb-469f-a165-70867728950e';

let pausedAt: string | null;
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockImplementation(async (url: string | URL | Request) => {
    if (String(url) === `/ai/sessions/${S}`) {
      return json({ session: { id: S, type: 'general', status: 'active', orgId: 'org-a', pausedAt }, messages: [] });
    }
    // An idle attach: a 404 here would unbind the chat again.
    if (String(url) === `/ai/sessions/${S}/stream`) return idleStream();
    return json({ data: [] });
  });
  useAiStore.setState({
    isOpen: false, sessionId: null, sessionOrgId: null, hydratedSessionId: null, messages: [], isPaused: false,
    isLoading: false, isStreaming: false, error: null, errorCode: null, composerDraft: '', wisp: null,
  });
});
afterEach(() => abortAllAttaches());

const opens = {
  loadSession: () => useAiStore.getState().loadSession(S),
  switchSession: () => useAiStore.getState().switchSession(S),
  adoptSession: () => useAiStore.getState().adoptSession(S),
};

describe('opening a chat shows its stored pause', () => {
  it.each(Object.keys(opens) as (keyof typeof opens)[])('%s: paused stays paused, and a running chat clears an old pause', async (how) => {
    pausedAt = '2026-12-21T10:00:00.000Z';
    await opens[how]();
    expect(useAiStore.getState()).toMatchObject({ sessionId: S, isPaused: true });

    pausedAt = null;
    await opens[how]();
    expect(useAiStore.getState().isPaused).toBe(false);
  });
});
