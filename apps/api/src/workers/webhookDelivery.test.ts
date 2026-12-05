import { beforeEach, describe, expect, it, vi } from 'vitest';

const { safeFetchMock, validateWebhookUrlSafetyWithDnsMock } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  validateWebhookUrlSafetyWithDnsMock: vi.fn(),
}));

vi.mock('../services/eventBus', () => ({
  getEventBus: vi.fn(() => ({ subscribe: vi.fn() })),
}));

vi.mock('../services/notificationSenders/webhookSender', () => ({
  validateWebhookUrlSafetyWithDns: (...args: unknown[]) => validateWebhookUrlSafetyWithDnsMock(...(args as [])),
}));

vi.mock('../services/urlSafety', async () => {
  const actual = await vi.importActual<typeof import('../services/urlSafety')>('../services/urlSafety');
  return {
    ...actual,
    safeFetch: (...args: unknown[]) => safeFetchMock(...(args as [])),
  };
});

const { dbSelectMock, toWebhookConfigMock } = vi.hoisted(() => ({
  dbSelectMock: vi.fn(),
  toWebhookConfigMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: dbSelectMock },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../services/webhookConfig', () => ({
  toWebhookConfig: toWebhookConfigMock,
}));

import { SsrfBlockedError } from '../services/urlSafety';
import { deliverWebhook, type WebhookDeliveryJob } from './webhookDelivery';
import { MAX_OPERATOR_ERROR_LENGTH } from '../services/httpFailureMessage';

const webhookConfig = {
  id: 'webhook-1', orgId: 'org-1', partnerId: null, name: 'Webhook', status: 'active', approvalGeneration: 3,
  url: 'https://hooks.example.test/events', secret: 'signing-secret', events: ['device.created'],
  headers: { Authorization: 'Bearer token' },
};
function makeJob(overrides: Partial<WebhookDeliveryJob> = {}): WebhookDeliveryJob {
  return { orgId: 'org-1', id: 'delivery-1', webhookId: 'webhook-1', generation: 3, payloadVersion: 1, attempts: 0,
    event: { id: 'event-1', type: 'device.created', payload: { deviceId: 'device-1' }, timestamp: '2026-05-02T00:00:00.000Z' }, ...overrides };
}

describe('webhook delivery worker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateWebhookUrlSafetyWithDnsMock.mockResolvedValue([]);
    dbSelectMock.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [webhookConfig] }) }) });
    toWebhookConfigMock.mockImplementation((row: unknown) => row);
  });

  it('delivers with safeFetch so DNS resolution is pinned at connection time', async () => {
    safeFetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));

    toWebhookConfigMock.mockReturnValueOnce({ ...webhookConfig, headers: {
      Authorization: 'Bearer token', Host: '169.254.169.254', 'X-Breeze-Event-Type': 'forged', 'X-Custom': 'ok'
    } });
    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(true);
    expect(safeFetchMock).toHaveBeenCalledWith(
      'https://hooks.example.test/events',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
      })
    );
    const init = safeFetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer token');
    expect((init.headers as Record<string, string>)['X-Custom']).toBe('ok');
    expect((init.headers as Record<string, string>).Host).toBeUndefined();
    expect((init.headers as Record<string, string>)['X-Breeze-Event-Type']).toBe('device.created');
    expect((init.headers as Record<string, string>)['X-Breeze-Signature']).toMatch(/^sha256=/);
  });

  it('returns an unsafe-url failure when safeFetch blocks rebinding to private networks', async () => {
    safeFetchMock.mockRejectedValueOnce(new SsrfBlockedError('all resolved IPs are private/loopback/link-local'));

    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('Unsafe webhook URL');
    // The failure now comes from safeFetch's own pinned resolution rather than
    // a pre-flight re-validation, and reports through the same message.
    expect(validateWebhookUrlSafetyWithDnsMock).not.toHaveBeenCalled();
  });

  it('stores a transport error as fixed text with no URL or credentials', async () => {
    safeFetchMock.mockRejectedValueOnce(Object.assign(new Error(
      'request to https://ops:hunter2@hooks.example.test/services/T1/B1/abc123?token=xyz789 failed, reason: ECONNRESET',
    ), { code: 'ECONNRESET' }));

    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(false);
    expect(result.errorMessage).toBe('the connection was closed before the request completed');
  });

  it('stores a refused connection by kind only, without the address or port', async () => {
    safeFetchMock.mockRejectedValueOnce(
      Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' }),
    );

    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('the connection was refused');
    expect(result.errorMessage).not.toContain('203.0.113.9');
  });

  // #12853: like the other outbound callers, the log line names the
  // configured host — the resolved address alone does not say which receiver
  // failed. Only the host: a webhook URL can carry credentials.
  it('logs a transport failure with the configured host, not only the resolved address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const err = Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' });
      safeFetchMock.mockRejectedValueOnce(err);

      await deliverWebhook(makeJob());

      const call = warn.mock.calls.find(([msg]) => typeof msg === 'string' && msg.includes('transport failure'));
      expect(call).toBeDefined();
      expect(call![1]).toMatchObject({ host: 'hooks.example.test', error: err });
      expect(JSON.stringify(call![1])).not.toContain('signing-secret');
    } finally {
      warn.mockRestore();
    }
  });

  it('does not re-resolve the URL before delivering — one pinned lookup only', async () => {
    // Regression pin for the TOCTOU split: a second DNS resolution here could
    // disagree with the record safeFetch pins and connects to.
    safeFetchMock.mockResolvedValueOnce(
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    );

    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(true);
    expect(validateWebhookUrlSafetyWithDnsMock).not.toHaveBeenCalled();
    expect(safeFetchMock).toHaveBeenCalledTimes(1);
  });

  // #3992: the worker composes its own failure string, separately from the
  // three senders. Before the fix it spliced the destination's raw body into
  // `HTTP <status>: <500 chars>`, so a delivery to a URL that answers with an
  // HTML error page filled the delivery record's errorMessage with markup.
  it('reduces a non-2xx HTML error page to a short readable errorMessage', async () => {
    const htmlBody =
      '<!doctype html><html><head><title>Example Domain</title>' +
      '<style>body{background:#eee;font-family:system-ui}</style></head>' +
      '<body><h1>Example Domain</h1><p>The method is not allowed for the requested URL.</p></body></html>';
    safeFetchMock.mockResolvedValueOnce(new Response(htmlBody, { status: 405 }));

    const result = await deliverWebhook(makeJob());

    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('HTTP 405');
    expect(result.errorMessage).toContain('The method is not allowed');
    expect(result.errorMessage!.length).toBeLessThanOrEqual(MAX_OPERATOR_ERROR_LENGTH);
    expect(result.errorMessage).not.toContain('<');
    expect(result.errorMessage).not.toContain('background:#eee');

    // The raw body is NOT lost — the delivery record keeps its own copy, which
    // is what makes shortening the operator-facing string safe here.
    expect(result.responseBody).toContain('<!doctype html>');
    expect(result.responseStatus).toBe(405);
  });

  it('carries the private-network and cleartext flags into the delivery call', async () => {
    safeFetchMock.mockResolvedValueOnce(
      new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    );

    await deliverWebhook(makeJob());

    const init = safeFetchMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(init.requirePrivateForCleartext).toBe(true);
    expect(init).toHaveProperty('allowPrivateNetwork');
  });

  // #12788: the receiver is tenant-chosen. Its abort timer bounds time, not
  // bytes: a fast peer can send gigabytes inside 30 s. The worker reads only
  // the start of the reply and drops the rest; the status still decides.
  describe('reply size', () => {
    const CAP = 64 * 1024;

    /** A 4 MiB reply in 16 KiB pieces that records how far it was read. */
    function largeReply(prefix: string) {
      const piece = new TextEncoder().encode('x'.repeat(16 * 1024));
      const state = { pulls: 0, cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(prefix)); },
        pull(controller) {
          state.pulls++;
          if (state.pulls > 256) controller.close();
          else controller.enqueue(piece);
        },
        cancel() { state.cancelled = true; }
      });
      return { body, state };
    }

    it('asks safeFetch for a live body', async () => {
      safeFetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));
      await deliverWebhook(makeJob());
      expect(safeFetchMock.mock.calls[0]?.[1]).toMatchObject({ streamResponse: true });
    });

    it('a 2xx with a large reply is delivered, read only to the cap', async () => {
      const { body, state } = largeReply('accepted ');
      safeFetchMock.mockResolvedValueOnce(new Response(body, { status: 200 }));

      const result = await deliverWebhook(makeJob());

      expect(result.success).toBe(true);
      expect(result.responseStatus).toBe(200);
      expect(result.responseBody?.startsWith('accepted ')).toBe(true);
      expect(state.cancelled).toBe(true);
      expect(state.pulls * 16 * 1024).toBeLessThan(2 * CAP);
    });

    it('a 5xx with a large reply keeps its status and its summary', async () => {
      const { body, state } = largeReply('Upstream is overloaded. ');
      safeFetchMock.mockResolvedValueOnce(new Response(body, { status: 503 }));

      const result = await deliverWebhook(makeJob());

      expect(result.success).toBe(false);
      expect(result.responseStatus).toBe(503);
      expect(result.errorMessage).toMatch(/^HTTP 503: Upstream is overloaded\./);
      expect(state.cancelled).toBe(true);
    });

    it('the abort timer still ends a reply that stops part-way', async () => {
      vi.useFakeTimers();
      try {
        safeFetchMock.mockImplementationOnce(async (_url: string, init: { signal: AbortSignal }) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('partial'));
              init.signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
            }
          });
          return new Response(body, { status: 200 });
        });

        const pending = deliverWebhook(makeJob());
        await vi.advanceTimersByTimeAsync(30_000);
        const result = await pending;

        expect(result.success).toBe(false);
        expect(result.errorMessage).toBe('aborted');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('deliverWebhook — new job shape (webhookId + generation, site-ceiling gate contract §7E)', () => {
  function newShapeJob(overrides: Partial<WebhookDeliveryJob> = {}): WebhookDeliveryJob {
    return {
      orgId: 'org-1',
      id: 'delivery-1',
      webhookId: 'webhook-1',
      generation: 3,
      payloadVersion: 1,
      event: {
        id: 'event-1',
        type: 'device.created',
        payload: { deviceId: 'device-1' },
        timestamp: '2026-05-02T00:00:00.000Z',
      } as any,
      attempts: 0,
      ...overrides,
    };
  }

  function mockRow(row: Record<string, unknown> | undefined) {
    dbSelectMock.mockReturnValueOnce({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(row ? [row] : []) }) }),
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    validateWebhookUrlSafetyWithDnsMock.mockResolvedValue([]);
    dbSelectMock.mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [webhookConfig] }) }) });
    toWebhookConfigMock.mockImplementation((row: unknown) => row);
    toWebhookConfigMock.mockImplementation((row: any) => ({
      id: row.id,
      orgId: row.orgId,
      partnerId: row.partnerId,
      name: row.name,
      url: row.url,
      secret: row.secret,
      events: row.events ?? [],
      headers: row.headers ?? {},
      retryPolicy: row.retryPolicy,
    }));
  });

  it('never touches the network and reports superseded when the generation does not match', async () => {
    mockRow({ id: 'webhook-1', status: 'active', approvalGeneration: 5, url: 'https://hooks.example.test' });

    const result = await deliverWebhook(newShapeJob({ generation: 3 }));

    expect(result.success).toBe(false);
    expect(result.superseded).toBe(true);
    expect(result.errorMessage).toMatch(/superseded_by_edit/);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('never touches the network and reports superseded when the webhook is disabled', async () => {
    mockRow({ id: 'webhook-1', status: 'disabled', approvalGeneration: 3, url: 'https://hooks.example.test' });

    const result = await deliverWebhook(newShapeJob({ generation: 3 }));

    expect(result.success).toBe(false);
    expect(result.superseded).toBe(true);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('never touches the network and reports superseded when the webhook row no longer exists', async () => {
    mockRow(undefined);

    const result = await deliverWebhook(newShapeJob());

    expect(result.success).toBe(false);
    expect(result.superseded).toBe(true);
    expect(result.errorMessage).toContain('not found');
    expect(result).toHaveProperty('supersededReason', 'not_found');
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('reports decrypt_failed as superseded, never as a network attempt', async () => {
    mockRow({ id: 'webhook-1', status: 'active', approvalGeneration: 3, url: 'enc:v3:corrupt' });
    toWebhookConfigMock.mockImplementationOnce(() => {
      throw new Error('AAD mismatch');
    });

    const result = await deliverWebhook(newShapeJob({ generation: 3 }));

    expect(result.success).toBe(false);
    expect(result.superseded).toBe(true);
    expect(result.errorMessage).toMatch(/could not be decrypted/);
    expect(result).toHaveProperty('supersededReason', 'decrypt_failed');
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it('reloads, decrypts, and delivers when the generation matches (real network attempt)', async () => {
    mockRow({
      id: 'webhook-1', orgId: 'org-1', partnerId: null, name: 'Hook', status: 'active', approvalGeneration: 3,
      url: 'https://hooks.example.test/events', secret: 'shh', events: ['device.created'], headers: {}, retryPolicy: null,
    });
    safeFetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const result = await deliverWebhook(newShapeJob({ generation: 3 }));

    expect(result.success).toBe(true);
    expect(result.superseded).toBeUndefined();
    expect(safeFetchMock).toHaveBeenCalledWith('https://hooks.example.test/events', expect.any(Object));
  });

  it('delivers when a legacy row is re-driven with the current generation', async () => {
    mockRow({
      id: 'webhook-1', orgId: 'org-1', partnerId: null, name: 'Hook', status: 'active', approvalGeneration: 99,
      url: 'https://hooks.example.test/events', secret: 'shh', events: ['device.created'], headers: {}, retryPolicy: null,
    });
    safeFetchMock.mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const result = await deliverWebhook(newShapeJob({ generation: 99 }));

    expect(result.success).toBe(true);
  });
});
