/**
 * AI sessions on one process (#13656 W4d; contract item 8 of
 * services/apiSlots.ts), against two real API processes. The AI slot is the
 * stack's first, `api-1` (BREEZE_AI_SLOT unset). The proxy pool would spread
 * these requests over both processes; the pin sends every one to api-1, and
 * api-2 refuses any that reaches it directly.
 *
 * Which process served a request is read from each process's own
 * `http_requests_total`, by route. A live AI turn comes from the stack's model
 * stub (llmStub.mjs), which starts an answer and never finishes it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, metric, PROXY, servedRequests, stackSettled } from './stack';

const AI = API_1;
const OTHER = API_2;
/** More than enough for the pool to have picked api-2 several times without the pin. */
const REPEAT = 6;
const ELSEWHERE = 'AI_PROCESS_ELSEWHERE';

const served = servedRequests;
const refusals = (base: string) => metric(base, 'breeze_ai_pin_refusals_total');

interface Spec { method: 'GET' | 'POST'; route: string; body?: unknown; headers?: Record<string, string> }

describe('AI sessions on one API process', () => {
  let admin: Admin;
  let sessionId: string;
  const open: AbortController[] = [];

  /** One request as its client sends it: the admin's token, or none for a client that brings its own. */
  function send(base: string, spec: Spec, auth: boolean): Promise<Response> {
    if (auth) return admin.request(base, spec.method, spec.route, spec.body);
    return fetch(`${base}/api/v1${spec.route}`, {
      method: spec.method,
      headers: { ...(spec.body ? { 'content-type': 'application/json' } : {}), ...spec.headers },
      ...(spec.body ? { body: JSON.stringify(spec.body) } : {}),
    });
  }

  /** Read a streamed answer until `seen` holds, while the stream is still open. */
  async function readUntil(res: Response, seen: (text: string) => boolean, timeoutMs: number): Promise<string> {
    const reader = res.body!.getReader();
    try {
      return await readWith(reader, seen, timeoutMs);
    } finally {
      reader.releaseLock();
    }
  }

  async function readWith(
    reader: ReadableStreamDefaultReader<Uint8Array>, seen: (text: string) => boolean, timeoutMs: number,
  ): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + timeoutMs;
    while (!seen(text)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`not seen within ${timeoutMs} ms; got: ${text.slice(0, 400)}`);
      const next = await Promise.race([
        reader.read(),
        new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), left); }),
      ]);
      if (next === 'timeout') continue;
      if (next.done) throw new Error(`the stream ended before it was seen: ${text.slice(0, 400)}`);
      text += decoder.decode(next.value, { stream: true });
    }
    return text;
  }

  /** Whether the stream ends within `timeoutMs`; what still arrives before the end is ignored. */
  async function ends(res: Response, timeoutMs: number): Promise<boolean> {
    const reader = res.body!.getReader();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return false;
      const next = await Promise.race([
        reader.read(),
        new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), left); }),
      ]);
      if (next !== 'timeout' && next.done) return true;
    }
  }

  /** A turn running on the AI process: the answer stream stays open, the stub never finishes it. */
  async function liveTurn(id: string): Promise<{ res: Response; text: string }> {
    const controller = new AbortController();
    open.push(controller);
    const res = await fetch(`${PROXY}/api/v1/ai/sessions/${id}/messages`, {
      method: 'POST',
      headers: { ...admin.headers(), 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'Check the printers.' }),
      signal: controller.signal,
    });
    expect(res.status, 'the turn starts').toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const text = await readUntil(res, (t) => t.includes('Working on it'), 30_000);
    return { res, text };
  }

  /** A chat row, made on the AI process itself so each case below stands on its own. */
  async function newSession(): Promise<string> {
    const { id } = await admin.call<{ id: string }>(AI, 'POST', '/ai/sessions', {}, [200, 201]);
    return id;
  }

  beforeAll(async () => {
    await stackSettled();
    admin = await Admin.login(PROXY);
    sessionId = await newSession();
  });

  afterAll(async () => {
    for (const controller of open) controller.abort();
    if (admin && sessionId) await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/interrupt`).catch(() => undefined);
  });

  describe('a request entering through the proxy is served by the AI process, whichever process the pool would pick', () => {
    const families: Array<[string, string, boolean, (id: string) => Spec[]]> = [
      ['console chat and attach stream', '/api/v1/ai', true, (id) => [
        { method: 'GET', route: `/ai/sessions/${id}` },
        // An empty message is refused by the route, on the AI process.
        { method: 'POST', route: `/ai/sessions/${id}/messages`, body: { content: '' } },
        { method: 'GET', route: `/ai/sessions/${id}/stream` },
      ]],
      ['script builder', '/api/v1/ai/script-builder', true, () => [
        { method: 'GET', route: '/ai/script-builder/sessions/00000000-0000-4000-8000-000000000000' },
        { method: 'POST', route: '/ai/script-builder/sessions/00000000-0000-4000-8000-000000000000/messages', body: { content: '' } },
      ]],
      // The helper and the add-ins authenticate with their own credentials,
      // which this stack does not mint; their refusal is answered by the AI
      // process all the same (the pin is by path, at the proxy).
      ['helper chat and tool result', '/api/v1/helper', false, () => [
        { method: 'POST', route: '/helper/chat/sessions/00000000-0000-4000-8000-000000000000/messages', body: { content: 'hi' } },
        { method: 'POST', route: '/helper/chat/sessions/00000000-0000-4000-8000-000000000000/tool-results', body: {} },
      ]],
      ['add-in events and message', '/api/v1/client-ai', false, () => [
        { method: 'GET', route: '/client-ai/sessions/00000000-0000-4000-8000-000000000000/events' },
        { method: 'POST', route: '/client-ai/sessions/00000000-0000-4000-8000-000000000000/messages', body: { content: 'hi' } },
      ]],
      // The mobile app calls the console's routes (apps/mobile/src/services/aiChat.ts).
      ['mobile chat', '/api/v1/ai', true, (id) => [
        { method: 'POST', route: `/ai/sessions/${id}/messages`, body: { content: '' }, headers: { 'user-agent': 'BreezeMobile' } },
      ]],
    ];

    it.each(families)('%s', async (_name, prefix, auth, specs) => {
      const before = { ai: await served(AI, prefix), other: await served(OTHER, prefix), refused: await refusals(OTHER) };
      let sent = 0;
      for (const spec of specs(sessionId)) {
        for (let i = 0; i < REPEAT; i++) {
          const res = await send(PROXY, spec, auth);
          const body = await res.text();
          expect(body, `${spec.method} ${spec.route}`).not.toContain(ELSEWHERE);
          sent += 1;
        }
      }
      const after = { ai: await served(AI, prefix), other: await served(OTHER, prefix), refused: await refusals(OTHER) };
      expect({ ai: after.ai - before.ai, other: after.other - before.other, refused: after.refused - before.refused })
        .toEqual({ ai: sent, other: 0, refused: 0 });
    });
  });

  describe('a pinned request reaching the non-AI process directly is refused with the typed answer', () => {
    it.each<[string, Spec]>([
      ['create a chat', { method: 'POST', route: '/ai/sessions', body: {} }],
      ['list chats', { method: 'GET', route: '/ai/sessions' }],
      ['send a message', { method: 'POST', route: '/ai/sessions/00000000-0000-4000-8000-000000000000/messages', body: { content: 'hi' } }],
      ['attach', { method: 'GET', route: '/ai/sessions/00000000-0000-4000-8000-000000000000/stream' }],
      ['interrupt', { method: 'POST', route: '/ai/sessions/00000000-0000-4000-8000-000000000000/interrupt' }],
      ['script builder', { method: 'POST', route: '/ai/script-builder/sessions', body: {} }],
    ])('%s', async (_name, spec) => {
      const before = await refusals(OTHER);
      const res = await send(OTHER, spec, true);
      expect({ status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() }).toEqual({
        status: 503, retryAfter: '5',
        body: { error: 'AI sessions are served by another API process. Please try again.', code: ELSEWHERE, retryable: true },
      });
      expect(await refusals(OTHER)).toBe(before + 1);
      const onAi = await send(AI, spec, true);
      expect(await onAi.text(), 'the AI process serves it').not.toContain(ELSEWHERE);
    });

    it.each<[string, Spec]>([
      ['chat', { method: 'POST', route: '/ai/sessions/00000000-0000-4000-8000-000000000000/interrupt' }],
      ['helper chat', { method: 'POST', route: '/helper/chat/sessions/00000000-0000-4000-8000-000000000000/messages', body: { content: 'hi' } }],
      ['add-in events', { method: 'GET', route: '/client-ai/sessions/00000000-0000-4000-8000-000000000000/events' }],
      ['script builder', { method: 'POST', route: '/ai/script-builder/sessions', body: {} }],
    ])('an unauthenticated caller gets the same answer from both processes: %s', async (_name, spec) => {
      const [onAi, onOther] = await Promise.all([send(AI, spec, false), send(OTHER, spec, false)]);
      const read = async (res: Response) => ({ status: res.status, body: await res.text(), retryAfter: res.headers.get('retry-after') });
      const [a, b] = await Promise.all([read(onAi), read(onOther)]);
      expect(b).toEqual(a);
      expect(a.status).toBe(401);
    });

    it.each<[string, Spec]>([
      ['usage', { method: 'GET', route: '/ai/usage' }],
      ['model list', { method: 'GET', route: '/ai/models' }],
      ['AI agents', { method: 'GET', route: '/ai/agents' }],
    ])('a route outside the pinned families is served by either process: %s', async (_name, spec) => {
      for (const base of [AI, OTHER]) {
        const res = await send(base, spec, true);
        expect({ base, status: res.status }).toEqual({ base, status: 200 });
      }
    });
  });

  describe('a live turn', () => {
    let turn: { res: Response; text: string };

    /** The `turn` of the attach_state frame in a stream read so far, if one arrived. */
    const attachTurn = (text: string): string | undefined => {
      const m = /event: attach_state\ndata: (\{[^\n]*\})/.exec(text);
      return m ? (JSON.parse(m[1]!) as { turn?: string }).turn : undefined;
    };

    beforeAll(async () => {
      turn = await liveTurn(sessionId);
    });

    it('the SSE stream through the pin is not buffered: the start of the answer arrives while the turn runs', () => {
      expect(turn.text).toContain('event: message_start');
      expect(turn.text).toContain('Working on it');
    });

    it('attach through the pin streams the running turn at once', async () => {
      const controller = new AbortController();
      open.push(controller);
      const res = await fetch(`${PROXY}/api/v1/ai/sessions/${sessionId}/stream`, { headers: admin.headers(), signal: controller.signal });
      expect(res.status).toBe(200);
      const text = await readUntil(res, (t) => attachTurn(t) !== undefined, 15_000);
      expect(attachTurn(text)).toBe('running');
      controller.abort();
    });

    it('pause, approve-plan and abort-plan from any entry act on the session', async () => {
      for (let i = 0; i < REPEAT; i++) {
        const paused = await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/pause`, { paused: i % 2 === 0 });
        expect({ status: paused.status, body: await paused.json() }).toMatchObject({ status: 200, body: { success: true, paused: i % 2 === 0 } });
        // The session is found in memory; it has no plan waiting.
        const approve = await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/approve-plan`, { approved: true });
        expect({ status: approve.status, body: await approve.json() }).toEqual({ status: 400, body: { error: 'No pending plan approval' } });
        const abort = await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/abort-plan`);
        expect({ status: abort.status, body: await abort.json() }).toEqual({ status: 400, body: { error: 'No active plan to abort' } });
      }
      // The same controls sent straight to the other process: refused, not "not in memory".
      const direct = await admin.request(OTHER, 'POST', `/ai/sessions/${sessionId}/pause`, { paused: false });
      expect({ status: direct.status, code: ((await direct.json()) as { code?: string }).code }).toEqual({ status: 503, code: ELSEWHERE });
    });

    it('interrupt from any entry acts on the session, and the turn ends', async () => {
      const res = await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/interrupt`);
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { success: true, interrupted: true } });
      // The answer stream of the turn closes.
      expect(await ends(turn.res, 15_000)).toBe(true);
      // The same session, now idle, is still found in memory.
      const again = await admin.request(PROXY, 'POST', `/ai/sessions/${sessionId}/interrupt`);
      expect({ status: again.status, body: await again.json() })
        .toEqual({ status: 409, body: { success: false, interrupted: false, reason: 'Session is not currently processing' } });
    });
  });
});
