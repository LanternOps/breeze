import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const { verifyMock, parseMock, acceptMock, rateLimiterMock, getRedisStub } = vi.hoisted(() => ({
  verifyMock: vi.fn(),
  parseMock: vi.fn(),
  acceptMock: vi.fn().mockResolvedValue(undefined),
  rateLimiterMock: vi.fn(),
  getRedisStub: vi.fn(() => ({}))
}));

vi.mock('../../services/inboundEmail/mailgun', () => ({
  MailgunInboundProvider: class {
    name = 'mailgun';
    verify(...args: unknown[]) { return verifyMock(...args); }
    parse(...args: unknown[]) { return parseMock(...args); }
  }
}));
vi.mock('../../services/inboundEmail/intake', () => ({
  acceptInboundEmail: acceptMock
}));
const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn() }));
vi.mock('../../services/sentry', () => ({ captureException: captureMock }));
vi.mock('../../services/rate-limit', () => ({
  rateLimiter: rateLimiterMock
}));
vi.mock('../../services/redis', () => ({
  getRedis: getRedisStub
}));
// Partial mock: only the IP SOURCE is stubbed. rateLimitIpKey (the IPv6 /64
// bucket folding used to build limiter keys) is kept REAL so the test exercises
// the same key the production path produces.
vi.mock('../../services/clientIp', async (importOriginal) => ({
  rateLimitIpKey: (await importOriginal<typeof import('../../services/clientIp')>()).rateLimitIpKey,
  getTrustedClientIp: vi.fn(() => '1.2.3.4')
}));

import { emailWebhookRoutes } from './emailWebhook';

const normalizedEmail = {
  provider: 'mailgun',
  providerMessageId: 'mg-abc',
  to: 'support@tickets.example.com',
  from: 'user@acme.example',
  fromName: 'A User',
  subject: 'Printer broken',
  text: 'Help please',
  attachments: [],
  raw: {}
};

function buildApp() {
  const app = new Hono();
  app.route('/webhooks/tickets', emailWebhookRoutes);
  return app;
}

async function post(app: Hono, body: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(body)) {
    form.append(k, v);
  }
  return app.request('/webhooks/tickets/email-inbound', {
    method: 'POST',
    body: form
  });
}

describe('POST /webhooks/tickets/email-inbound', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: rate limit allowed
    rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 59, resetAt: new Date() });
    // Default: verify passes
    verifyMock.mockResolvedValue(true);
    // Default: parse returns normalized email
    parseMock.mockResolvedValue(normalizedEmail);
    // Default: the message is stored
    acceptMock.mockResolvedValue(undefined);
  });

  it('returns 202 on a valid verified request', async () => {
    const app = buildApp();
    const res = await post(app, { timestamp: 't', token: 'k', signature: 'sig' });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body).toEqual({ accepted: true });
    expect(acceptMock).toHaveBeenCalledWith(normalizedEmail);
  });

  it('returns 401 when HMAC verify fails', async () => {
    verifyMock.mockResolvedValue(false);
    const app = buildApp();
    const res = await post(app, { timestamp: 't', token: 'k', signature: 'bad' });
    expect(res.status).toBe(401);
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('returns 400 when parse throws', async () => {
    parseMock.mockRejectedValue(new Error('malformed multipart'));
    const app = buildApp();
    const res = await post(app, { timestamp: 't', token: 'k', signature: 'sig' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string; detail: string };
    expect(body.detail).toContain('malformed multipart');
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('returns 503 when the message cannot be stored, so the provider delivers it again', async () => {
    acceptMock.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const app = buildApp();
    const res = await post(app, { timestamp: 't', token: 'k', signature: 'sig' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Service Unavailable' });
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('does not answer before the message is stored', async () => {
    let stored = false;
    acceptMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      stored = true;
    });
    const res = await post(buildApp(), { timestamp: 't', token: 'k', signature: 'sig' });
    expect(res.status).toBe(202);
    expect(stored).toBe(true);
  });

  it('returns 429 when rate limit is exceeded', async () => {
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date() });
    const app = buildApp();
    const res = await post(app);
    expect(res.status).toBe(429);
    expect(verifyMock).not.toHaveBeenCalled();
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('calls provider.verify before provider.parse', async () => {
    const callOrder: string[] = [];
    verifyMock.mockImplementation(async () => { callOrder.push('verify'); return true; });
    parseMock.mockImplementation(async () => { callOrder.push('parse'); return normalizedEmail; });

    const app = buildApp();
    await post(app, { timestamp: 't', token: 'k', signature: 'sig' });
    expect(callOrder).toEqual(['verify', 'parse']);
  });

  it('does not call parse when verify returns false', async () => {
    verifyMock.mockResolvedValue(false);
    const app = buildApp();
    await post(app, { timestamp: 't', token: 'k', signature: 'bad' });
    expect(parseMock).not.toHaveBeenCalled();
  });
});
