import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  bodyLimitOnError,
  createGlobalBodyLimitMiddleware,
  resetBodyLimitTelemetry,
  safeContentLength,
} from './bodyLimitGate';
import { requestPathLogger } from './requestPathLogger';

const MB = 1024 * 1024;

interface Capture {
  message: string;
  tags: Record<string, string>;
}

function buildApp() {
  const warnings: string[] = [];
  const captures: Capture[] = [];
  const app = new Hono();
  app.use('*', requestPathLogger(() => undefined));
  app.use(
    '*',
    createGlobalBodyLimitMiddleware({
      warn: (message) => warnings.push(message),
      capture: (message, tags) => captures.push({ message, tags }),
    })
  );
  app.post('/api/v1/quotes/:token/images', (c) => c.json({ reached: true }));
  app.post('/api/v1/devices', (c) => c.json({ reached: true }));
  app.post('/api/v1/webhooks/flows/:flowId', (c) => c.json({ reached: true }));
  app.post('/api/v1/software-inventory/bulk', (c) => c.json({ reached: true }));
  app.post('/api/v1/software-inventory/query/targets', (c) => c.json({ reached: true }));
  app.post('/oauth/token', (c) => c.json({ reached: true }));
  return { app, warnings, captures };
}

const REQUEST_ID = '123e4567-e89b-42d3-a456-426614174000';

// The Sentry throttle is module state shared by the gate and the route-level
// limits, so it must not leak between cases.
beforeEach(() => resetBodyLimitTelemetry());

describe('incoming ticket mail (#15400)', () => {
  const PATH = '/api/v1/webhooks/tickets/email-inbound';
  const from = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });
  const send = (app: Hono, bytes: number, headers: Record<string, string> = { 'Content-Length': String(bytes) }, address = '192.0.2.1') =>
    app.request(PATH, { method: 'POST', headers, body: 'x'.repeat(bytes) }, from(address));
  beforeEach(() => vi.stubEnv('TRUST_PROXY_HEADERS', 'false'));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function mailApp() {
    const app = new Hono();
    app.use('*', createGlobalBodyLimitMiddleware({ warn: () => undefined, capture: () => undefined }));
    const waiting: Array<() => void> = [];
    app.post(PATH, async (c) => {
      const size = (await c.req.text()).length;
      if (c.req.header('X-Hold')) await new Promise<void>((resolve) => waiting.push(resolve));
      return c.json({ size });
    });
    return { app, waiting, releaseAll: () => waiting.splice(0).forEach((release) => release()) };
  }

  it('takes a mail as large as the mail service allows, and refuses a larger one', async () => {
    const { app } = mailApp();
    const mail = await send(app, 25 * MB);
    expect(mail.status).toBe(200);
    expect(await mail.json()).toEqual({ size: 25 * MB });
    expect((await send(app, 32 * MB + 1)).status).toBe(413);
  });

  it.each([
    ['declared', (bytes: number) => ({ 'Content-Length': String(bytes) })],
    ['not declared', () => ({})],
  ])('reads four large ones at a time (length %s); small mail is not held up', async (_name, lengthOf) => {
    const { app, waiting, releaseAll } = mailApp();
    const headers = lengthOf(2 * MB) as Record<string, string>;
    const held = [1, 1, 2, 2].map((host) => send(app, 2 * MB, { ...headers, 'X-Hold': '1' }, `192.0.2.${host}`));
    await expect.poll(() => waiting.length).toBe(4);

    const fifth = await send(app, 2 * MB, headers, '192.0.2.3');
    expect(fifth.status).toBe(503);
    expect(fifth.headers.get('Retry-After')).toBe('60');
    expect((await send(app, 1000)).status).toBe(200);

    releaseAll();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await send(app, 2 * MB, headers)).status).toBe(200);
  });

  it('one address gets two of the four places, and an IPv6 network counts as one address', async () => {
    const { app, waiting, releaseAll } = mailApp();
    const hold = { 'Content-Length': String(2 * MB), 'X-Hold': '1' };
    const held = ['2001:db8:0:1::1', '2001:db8:0:1::2'].map((address) => send(app, 2 * MB, hold, address));
    await expect.poll(() => waiting.length).toBe(2);
    expect((await send(app, 2 * MB, undefined, '2001:db8:0:1::3')).status).toBe(503);
    expect((await send(app, 2 * MB, undefined, '192.0.2.9')).status).toBe(200);
    releaseAll();
    await Promise.all(held);
  });

  it.each([
    ['declared', { 'Content-Length': String(2 * MB) }],
    ['not declared', {}],
  ])('a sender that stops sending loses its place after a minute (length %s)', async (_name, headers) => {
    vi.useFakeTimers();
    const { app } = mailApp();
    const cancelled = vi.fn();
    const stuck = () => app.request(PATH, {
      method: 'POST', headers, duplex: 'half',
      body: new ReadableStream({ start: (stream) => stream.enqueue(new Uint8Array(10)), cancel: cancelled }),
    } as RequestInit, from('192.0.2.1'));
    const held = [stuck(), stuck()];
    await vi.advanceTimersByTimeAsync(59_000);
    expect((await send(app, 2 * MB)).status).toBe(503);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await Promise.all(held)).map((r) => r.status)).toEqual([408, 408]);
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect((await send(app, 2 * MB)).status).toBe(200);
  });

  it('the minute is for the arrival only: slow work on a mail that is here is not cut off', async () => {
    vi.useFakeTimers();
    const { app, waiting, releaseAll } = mailApp();
    const held = send(app, 2 * MB, { 'Content-Length': String(2 * MB), 'X-Hold': '1' });
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(120_000);
    releaseAll();
    expect((await held).status).toBe(200);
  });

  it('gives the place back when the request is refused or fails', async () => {
    const app = new Hono();
    app.use('*', createGlobalBodyLimitMiddleware({ warn: () => undefined, capture: () => undefined }));
    app.onError((_err, c) => c.text('failed', 500));
    app.post(PATH, () => { throw new Error('boom'); });
    for (let i = 0; i < 6; i++) {
      expect((await send(app, 2 * MB)).status).toBe(500);
      expect((await send(app, 32 * MB + 1)).status).toBe(413);
    }
  });
});

describe('createGlobalBodyLimitMiddleware', () => {
  it('flow webhook body over 262144 bytes is 413 before the handler; at 262144 it passes', async () => {
    const { app } = buildApp();
    const path = '/api/v1/webhooks/flows/7d2b1c4e-0a3f-4b5c-9d6e-1f2a3b4c5d6e';
    const over = await app.request(path, {
      method: 'POST', headers: { 'Content-Length': '262145' }, body: 'x'.repeat(262145),
    });
    expect(over.status).toBe(413);
    const at = await app.request(path, {
      method: 'POST', headers: { 'Content-Length': '262144' }, body: 'x'.repeat(262144),
    });
    expect(at.status).toBe(200);
    expect(await at.json()).toEqual({ reached: true });
  });

  it('gives Assist a machine-readable size refusal at the global screenshot limit', async () => {
    const { app } = buildApp();
    const response = await app.request('/api/v1/helper/requests/a/attachments', {
      method: 'POST', headers: { 'Content-Length': String(10 * MB + 1) }, body: 'x',
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ code: 'too_large', error: 'Attachment too large (max 10 MiB)' });
  });

  it('logs a bounded rule/size/correlation record on 413 and never the raw path', async () => {
    const { app, warnings, captures } = buildApp();
    const contentLength = MB + 1;

    const response = await app.request('/api/v1/devices?token=secret-capability', {
      method: 'POST',
      headers: { 'Content-Length': String(contentLength), 'X-Request-Id': REQUEST_ID },
      body: 'x'.repeat(contentLength),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Request body too large' });
    expect(warnings).toEqual([
      `[body-limit] rejected method=POST rule=default max_size=${MB} ` +
        `content_length=${contentLength} request_id=${REQUEST_ID}`,
    ]);
    expect(captures).toEqual([
      {
        message: 'Request body limit rejected a request',
        tags: {
          method: 'POST',
          body_limit_rule: 'default',
          body_limit_max_size: String(MB),
        },
      },
    ]);
    const emitted = JSON.stringify({ warnings, captures });
    expect(emitted).not.toContain('/api/v1/devices');
    expect(emitted).not.toContain('secret-capability');
  });

  it('reports the carve-out rule that matched, not just the default', async () => {
    const { app, warnings, captures } = buildApp();
    const oversized = 5 * MB + 64 * 1024 + 1;

    const response = await app.request('/api/v1/quotes/tok-1/images', {
      method: 'POST',
      headers: { 'Content-Length': String(oversized) },
      body: 'x'.repeat(oversized),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Image too large (max 5 MB)' });
    expect(warnings[0]).toContain('rule=image-upload');
    expect(warnings[0]).toContain(`max_size=${5 * MB + 64 * 1024}`);
    expect(captures[0]?.tags.body_limit_rule).toBe('image-upload');
  });

  it('throttles Sentry per rule while console telemetry stays complete', async () => {
    const { app, warnings, captures } = buildApp();
    const contentLength = MB + 1;

    for (let i = 0; i < 3; i += 1) {
      const response = await app.request('/api/v1/devices', {
        method: 'POST',
        headers: { 'Content-Length': String(contentLength) },
        body: 'x'.repeat(contentLength),
      });
      expect(response.status).toBe(413);
    }

    // Self-hosted operators read the console, so every rejection is recorded
    // there; Sentry only needs to learn the condition exists.
    expect(warnings).toHaveLength(3);
    expect(captures).toHaveLength(1);
  });

  it('reports request_id=unknown rather than echoing a forged X-Request-Id', async () => {
    const warnings: string[] = [];
    const app = new Hono();
    // No requestPathLogger mounted, so nothing set the correlation ID. The gate
    // must not fall back to the caller-supplied header.
    app.use('*', createGlobalBodyLimitMiddleware({ warn: (m) => warnings.push(m) }));
    app.post('/api/v1/devices', (c) => c.json({ reached: true }));

    const contentLength = MB + 1;
    const response = await app.request('/api/v1/devices', {
      method: 'POST',
      headers: { 'Content-Length': String(contentLength), 'X-Request-Id': 'not-a-uuid' },
      body: 'x'.repeat(contentLength),
    });

    expect(response.status).toBe(413);
    expect(warnings).toEqual([
      `[body-limit] rejected method=POST rule=default max_size=${MB} ` +
        `content_length=${contentLength} request_id=unknown`,
    ]);
    expect(warnings[0]).not.toContain('not-a-uuid');
  });

  it('reports content_length=unknown for a streamed body with no Content-Length', async () => {
    const { app, warnings } = buildApp();
    const chunk = new Uint8Array(MB + 1);

    const response = await app.request('/api/v1/devices', {
      method: 'POST',
      headers: { 'X-Request-Id': REQUEST_ID },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      }),
      // Required by undici for a streaming request body.
      duplex: 'half',
    } as RequestInit);

    expect(response.status).toBe(413);
    expect(warnings).toEqual([
      `[body-limit] rejected method=POST rule=default max_size=${MB} ` +
        `content_length=unknown request_id=${REQUEST_ID}`,
    ]);
  });

  // `Content-Length` is the one caller-controlled value that reaches the log
  // line and (indirectly) an operator's eye, so it gets the same re-validation
  // treatment as `X-Request-Id`. Exercised directly: Hono's gate short-circuits
  // on an unparseable header, so these never reach `onError` over HTTP.
  it('only echoes a Content-Length that is a plain, round-tripping decimal', () => {
    expect(safeContentLength('1048577')).toBe('1048577');
    expect(safeContentLength('0')).toBe('0');

    for (const forged of [
      undefined,
      '',
      '1e9', // exponent notation — parseInt() would read this as 1
      ' 1048577',
      '1048577 ',
      '+1048577',
      '-1',
      '1048577, 5', // duplicate headers joined by the fetch layer
      '1048577\n injected=1',
      '0x100000',
      '1'.repeat(17), // over the 16-digit ceiling
      '9'.repeat(16), // 16 digits but past Number.MAX_SAFE_INTEGER
    ]) {
      expect({ forged, reported: safeContentLength(forged) }).toEqual({
        forged,
        reported: 'unknown',
      });
    }
  });

  it('throttles Sentry per rule, so a second rule is not muted by the first', async () => {
    const { app, warnings, captures } = buildApp();
    const overDefault = MB + 1;
    const overImage = 5 * MB + 64 * 1024 + 1;

    await app.request('/api/v1/devices', {
      method: 'POST',
      headers: { 'Content-Length': String(overDefault) },
      body: 'x'.repeat(overDefault),
    });
    // A different rule inside the same throttle window must still report — a
    // globally-keyed throttle would swallow this one.
    await app.request('/api/v1/quotes/tok-1/images', {
      method: 'POST',
      headers: { 'Content-Length': String(overImage) },
      body: 'x'.repeat(overImage),
    });

    expect(warnings).toHaveLength(2);
    expect(captures.map((c) => c.tags.body_limit_rule)).toEqual(['default', 'image-upload']);
  });

  it('still lets the oidc-provider paths through untouched', async () => {
    const { app, warnings, captures } = buildApp();

    const response = await app.request('/oauth/token', {
      method: 'POST',
      body: 'x'.repeat(MB + 1),
    });

    expect(response.status).toBe(200);
    expect(warnings).toEqual([]);
    expect(captures).toEqual([]);
  });

  it('does not log anything for a request under the limit', async () => {
    const { app, warnings, captures } = buildApp();

    const response = await app.request('/api/v1/devices', {
      method: 'POST',
      headers: { 'X-Request-Id': REQUEST_ID },
      body: 'small',
    });

    expect(response.status).toBe(200);
    expect(warnings).toEqual([]);
    expect(captures).toEqual([]);
  });
});

// #7947 (OD-4): a bulk request carries up to 1,000 software titles, each at
// the schema's longest name (500 UTF-16 units) and vendor (200). The worst
// case for bytes is not 4-byte characters (2 units each, so 4 bytes per 2
// units) but 3-byte ones (3 bytes per unit), and worse still a character
// JSON.stringify writes as a \u escape (6 bytes per unit).
describe('software inventory bulk body size (OD-4)', () => {
  const titles = (name: string, vendor: string) => Array.from({ length: 1000 }, () => ({ name, vendor }));
  const cases = [
    ['4-byte characters', '\u{1D49C}'.repeat(250), '\u{1D49C}'.repeat(100)],
    ['3-byte characters', '\u4E2D'.repeat(500), '\u4E2D'.repeat(200)],
    ['characters JSON escapes as \\u', '\u0001'.repeat(500), '\u0001'.repeat(200)],
  ] as const;

  for (const [label, name, vendor] of cases) {
    it(`a body of 1,000 titles at the longest name and vendor, in ${label}, is accepted`, async () => {
      expect(name.length).toBe(500);
      expect(vendor.length).toBe(200);
      const { app } = buildApp();
      const bulk = JSON.stringify({ action: 'approve', titles: titles(name, vendor) });
      expect(Buffer.byteLength(bulk)).toBeGreaterThan(MB);
      const res = await app.request('/api/v1/software-inventory/bulk', {
        method: 'POST', headers: { 'Content-Length': String(Buffer.byteLength(bulk)) }, body: bulk,
      });
      expect(res.status).toBe(200);
      // The "all matching" resolution carries as many unticked keys.
      const targets = JSON.stringify({
        query: { orgId: REQUEST_ID, search: name, vendor: vendor.slice(0, 200) }, excluded: titles(name, vendor), action: 'deny',
      });
      const resTargets = await app.request('/api/v1/software-inventory/query/targets', {
        method: 'POST', headers: { 'Content-Length': String(Buffer.byteLength(targets)) }, body: targets,
      });
      expect(resTargets.status).toBe(200);
    });
  }

  it('one byte over the software-inventory-bulk limit is 413', async () => {
    const { app } = buildApp();
    const limit = 4.5 * MB;
    const at = await app.request('/api/v1/software-inventory/bulk', {
      method: 'POST', headers: { 'Content-Length': String(limit) }, body: 'x'.repeat(limit),
    });
    expect(at.status).toBe(200);
    const over = await app.request('/api/v1/software-inventory/bulk', {
      method: 'POST', headers: { 'Content-Length': String(limit + 1) }, body: 'x'.repeat(limit + 1),
    });
    expect(over.status).toBe(413);
  });
});

describe('bodyLimitOnError (route-level limits tighter than the global gate)', () => {
  // #3517 regression: agent log shipping and process samples declare 256KB,
  // which is TIGHTER than the global 1MB default, so the instrumented global
  // gate never answers for them. Before this, their 413s were fully silent on
  // an agent-authenticated path where nobody is watching.
  it('reports the route rule and returns the route message', async () => {
    const warnings: string[] = [];
    const captures: Capture[] = [];
    const maxSize = 256 * 1024;
    const app = new Hono();
    app.use('*', requestPathLogger(() => undefined));
    // The global gate runs first in production and is a no-op here (256KB is
    // well under its 1MB default), exactly as it is for these routes.
    app.use('*', createGlobalBodyLimitMiddleware({ warn: () => {}, capture: () => {} }));
    app.post(
      '/api/v1/agents/:id/logs',
      bodyLimit({
        maxSize,
        onError: bodyLimitOnError('agent-logs', maxSize, 'Log batch too large (max 256KB gzipped)', {
          warn: (m) => warnings.push(m),
          capture: (message, tags) => captures.push({ message, tags }),
        }),
      }),
      (c) => c.json({ reached: true })
    );

    const contentLength = maxSize + 1;
    const response = await app.request('/api/v1/agents/agent-1/logs', {
      method: 'POST',
      headers: { 'Content-Length': String(contentLength), 'X-Request-Id': REQUEST_ID },
      body: 'x'.repeat(contentLength),
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Log batch too large (max 256KB gzipped)' });
    expect(warnings).toEqual([
      `[body-limit] rejected method=POST rule=agent-logs max_size=${maxSize} ` +
        `content_length=${contentLength} request_id=${REQUEST_ID}`,
    ]);
    expect(captures[0]?.tags.body_limit_rule).toBe('agent-logs');
    expect(JSON.stringify({ warnings, captures })).not.toContain('/api/v1/agents/agent-1/logs');
  });

  it('still answers 413 when the telemetry sinks throw', async () => {
    const maxSize = 256 * 1024;
    const app = new Hono();
    app.post(
      '/api/v1/agents/:id/logs',
      bodyLimit({
        maxSize,
        onError: bodyLimitOnError('agent-logs', maxSize, 'Log batch too large (max 256KB gzipped)', {
          warn: () => {
            throw new Error('log sink down');
          },
          capture: () => {
            throw new Error('sentry down');
          },
        }),
      }),
      (c) => c.json({ reached: true })
    );

    const contentLength = maxSize + 1;
    const response = await app.request('/api/v1/agents/agent-1/logs', {
      method: 'POST',
      headers: { 'Content-Length': String(contentLength) },
      body: 'x'.repeat(contentLength),
    });

    // A faulting telemetry sink must not escalate a precise 413 into a 500.
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Log batch too large (max 256KB gzipped)' });
  });
});

describe('global body limit on tunnel surfaces', () => {
  function tunnelApp() {
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('tunnelSurface', true); return next(); });
    app.use('*', createGlobalBodyLimitMiddleware({ warn: () => undefined, capture: () => undefined }));
    app.post('*', (c) => c.json({ reached: true }));
    return app;
  }
  const big = 'x'.repeat(2 * MB);
  it.each(['/oauth/x', '/api/v1/dev/push', '/api/v1/quotes/t/images'])('applies the path-mode tunnel policy regardless of path %s', async (p) => {
    const res = await tunnelApp().request(p, { method: 'POST', body: big, headers: { 'content-length': String(big.length) } });
    expect(res.status).toBe(413);
  });
  it('still lets small bodies through', async () => {
    const res = await tunnelApp().request('/anything', { method: 'POST', body: 'a=1', headers: { 'content-length': '3' } });
    expect(res.status).toBe(200);
  });
});
