import { describe, expect, it } from 'vitest';
import { agentRoutes } from './index';

// A first path segment that skips agent-token auth (`enroll`, `org`, ...) is
// meant for the public routes that answer it. Any agent route it reaches
// instead must refuse before reading the body: the request is answered 401
// (no agent) and its body stream is never pulled.

const MALFORMED = '{"not json';

/**
 * A request whose body records whether anything read it. highWaterMark 0
 * keeps the stream from pulling ahead on its own, so `pulled()` turns true
 * only when a reader asks for the body.
 */
function trackedRequest(method: string, path: string) {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled = true;
      controller.enqueue(new TextEncoder().encode(MALFORMED));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body,
    duplex: 'half',
  } as RequestInit);
  return { request, pulled: () => pulled };
}

describe('agent routes reached through a reserved first segment', () => {
  it.each([
    ['POST', '/enroll/heartbeat'],
    ['POST', '/org/heartbeat'],
    ['POST', '/enroll/commands/0b5cc9d4-61a1-4f6a-9a52-0f8b8f9f7a11/result'],
    ['PUT', '/download/monitoring-results'],
    ['PUT', '/quarantined/registry-state'],
  ])('%s %s answers 401 and never reads the body', async (method, path) => {
    const { request, pulled } = trackedRequest(method, path);
    const res = await agentRoutes.request(request);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Agent context not found' });
    expect(pulled()).toBe(false);
    expect(request.bodyUsed).toBe(false);
  });

  it('control: the public enroll route reads and validates its own body', async () => {
    const { request, pulled } = trackedRequest('POST', '/enroll');
    const res = await agentRoutes.request(request);
    expect(res.status).toBe(400);
    expect(pulled()).toBe(true);
  });
});
