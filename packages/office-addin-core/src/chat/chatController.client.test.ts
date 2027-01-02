/** The chat on the REAL client: only fetch is a double. What the client drops, doubles of it cannot show. */
import { afterEach, expect, it, vi } from 'vitest';
import type { HostAdapter } from '../host/types';
import { ChatController } from './chatController';

vi.mock('../auth/session', async () => ({
  ...(await vi.importActual<typeof import('../auth/session')>('../auth/session')),
  getSessionToken: vi.fn(() => 'breeze-token'),
}));

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** Breeze, which answers a question with `accepted`. Gives back the body of the stop request. */
async function stopAfterQuestion(accepted: Record<string, unknown>): Promise<unknown> {
  const stops: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/events'))
      return new Response(new ReadableStream({
        start: (stream) => stream.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n')),
      }), { status: 200 });
    if (url.endsWith('/messages')) return json(202, accepted);
    if (url.endsWith('/stop')) {
      stops.push(String(init.body));
      return json(200, { stopped: true });
    }
    return json(201, { sessionId: 'sess-1', writeMode: 'readwrite', writeApproval: 'ask' });
  }));
  const host: HostAdapter = {
    captureContext: async () => undefined,
    captureName: async () => undefined,
    captureSelectionAddress: async () => undefined,
    subscribeSelectionChanged: () => () => {},
    toolExecutors: {},
    mutatingTools: new Set(),
    buildPreview: async (toolName) => ({ kind: 'summary', toolName, target: '', description: '' }),
  };
  const controller = new ChatController({ host });
  await controller.send('q1');
  await controller.stop();
  controller.dispose();
  expect(stops).toHaveLength(1);
  return JSON.parse(stops[0]!);
}

it('Stop names the answer that Breeze named when it took the question', async () => {
  expect(await stopAfterQuestion({ accepted: true, writeApproval: 'ask', turnId: 'turn-1' })).toEqual({ turnId: 'turn-1' });
});

it.each([[{ accepted: true }], [{ accepted: true, turnId: 7 }]])('without a name (%j) Stop names none', async (accepted) => {
  expect(await stopAfterQuestion(accepted)).toEqual({});
});
