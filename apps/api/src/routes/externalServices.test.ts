import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const authGates = vi.hoisted(() => ({
  permissionDenied: false,
  mfaDenied: false,
}));

const authState: { value: any } = {
  value: {
    user: { id: 'user-1', email: 'u@example.com', name: 'U' },
    partnerId: 'partner-1',
  },
};

const authContext = vi.hoisted(() => ({ depth: 0, readDepths: [] as number[] }));

vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', authState.value);
    await next();
  },
  withAuthDbAccessContext: async (_auth: unknown, fn: () => Promise<unknown>) => {
    authContext.depth += 1;
    try { return await fn(); } finally { authContext.depth -= 1; }
  },
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    if (authGates.permissionDenied) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    await next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    if (!scopes.includes(c.get('auth')?.scope)) {
      return c.json({ error: 'Insufficient scope' }, 403);
    }
    await next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (authGates.mfaDenied) {
      return c.json({ error: 'MFA required' }, 403);
    }
    await next();
  }),
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    BILLING_MANAGE: { resource: 'billing', action: 'manage' },
  },
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    select: () => (authContext.readDepths.push(authContext.depth), {
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve([{ email: 'u@example.com', name: 'U' }]),
        }),
      }),
    }),
  },
}));

vi.mock('../db/schema', () => ({
  users: {},
}));

const rateLimiterMock = vi.fn();
vi.mock('../services/rate-limit', () => ({
  rateLimiter: (...args: any[]) => rateLimiterMock(...args),
}));

vi.mock('../services/redis', () => ({
  getRedis: () => ({ _fake: true }),
}));

import { externalServicesRoutes } from './externalServices';
import { writeRouteAudit } from '../services/auditEvents';

const fetchMock = vi.fn();
const originalFetch = global.fetch;

const defaultAllowed = () => ({
  allowed: true,
  remaining: 10,
  resetAt: new Date(Date.now() + 3600_000),
});

describe('externalServicesRoutes', () => {
  const originalEnv = {
    BREEZE_BILLING_URL: process.env.BREEZE_BILLING_URL,
    BREEZE_BILLING_API_KEY: process.env.BREEZE_BILLING_API_KEY,
    DASHBOARD_URL: process.env.DASHBOARD_URL,
    PUBLIC_APP_URL: process.env.PUBLIC_APP_URL,
    CORS_ALLOWED_ORIGINS: process.env.CORS_ALLOWED_ORIGINS,
  };

  beforeEach(() => {
    fetchMock.mockReset();
    rateLimiterMock.mockReset();
    rateLimiterMock.mockImplementation(async () => defaultAllowed());
    global.fetch = fetchMock as any;
    process.env.DASHBOARD_URL = 'https://app.example.com';
    delete process.env.PUBLIC_APP_URL;
    delete process.env.CORS_ALLOWED_ORIGINS;
    delete process.env.BREEZE_BILLING_API_KEY;
    authGates.permissionDenied = false;
    authGates.mfaDenied = false;
    authState.value = {
      user: { id: 'user-1', email: 'u@example.com', name: 'U' },
      partnerId: 'partner-1',
      scope: 'partner',
      orgId: null,
    };
    vi.mocked(writeRouteAudit).mockClear();
  });

  // An organization-scope session can carry its organization's partner id.
  const orgSession = () => ({
    user: { id: 'user-2', email: 'o@example.com', name: 'O' },
    partnerId: 'partner-1',
    scope: 'organization',
    orgId: 'org-1',
  });

  afterEach(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  const app = () => new Hono().route('/', externalServicesRoutes);
  const parseFetchJsonBody = (callIndex = 0) => {
    const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
    expect(init).toBeDefined();
    expect(typeof init?.body).toBe('string');
    return JSON.parse(init!.body as string);
  };
  const fetchHeaders = (callIndex = 0): Record<string, string> => {
    const init = fetchMock.mock.calls[callIndex]?.[1] as RequestInit | undefined;
    expect(init).toBeDefined();
    return (init?.headers ?? {}) as Record<string, string>;
  };

  describe('POST /billing/portal', () => {
    it('503 when BREEZE_BILLING_URL unset', async () => {
      delete process.env.BREEZE_BILLING_URL;
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'not_configured' });
    });

    it('forwards to upstream and returns url', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://stripe/x' }), { status: 200 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ url: 'https://stripe/x' });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://billing/portal-sessions',
        expect.objectContaining({ method: 'POST' })
      );
      const body = parseFetchJsonBody();
      expect(body).toEqual({ partner_id: 'partner-1', return_url: 'https://app.example.com/back' });
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'billing.portal_session.create',
          resourceType: 'partner',
          resourceId: 'partner-1',
          result: 'success',
          details: {
            upstreamStatus: 200,
            returnUrlOrigin: 'https://app.example.com',
          },
        }),
      );
      // Rate limit key is scoped to user id
      expect(rateLimiterMock).toHaveBeenCalledWith(
        expect.anything(),
        'billing-portal:user:user-1',
        10,
        3600
      );
    });

    it('403 when caller lacks billing admin permission', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authGates.permissionDenied = true;
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('403 when caller has not satisfied MFA', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authGates.mfaDenied = true;
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('400 on invalid body', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'not-a-url' }),
      });
      expect(res.status).toBe(400);
    });

    it('400 when return URL origin is not allowed', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://evil.example/back' }),
      });
      expect(res.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('allows return URL origins configured via CORS_ALLOWED_ORIGINS', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      process.env.CORS_ALLOWED_ORIGINS = 'https://tenant.example, https://other.example';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://stripe/x' }), { status: 200 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://tenant.example/billing/return' }),
      });
      expect(res.status).toBe(200);
      const body = parseFetchJsonBody();
      expect(body).toEqual({
        partner_id: 'partner-1',
        return_url: 'https://tenant.example/billing/return',
      });
    });

    it('passes through 404 from upstream', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'no_billing_record' }), { status: 404 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'no_billing_record' });
    });

    it('502 upstream_unavailable when fetch throws', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'upstream_unavailable' });
    });

    it('502 upstream_invalid_response on non-JSON body', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(
        new Response('<html>gateway timeout</html>', { status: 502 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'upstream_invalid_response' });
    });

    it('403 when auth.partnerId missing', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authState.value = {
        user: { id: 'user-1', email: 'u@example.com', name: 'U' },
        // no partnerId
      };
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(403);
    });

    it('403 for an organization-scope session that carries a partner id, before calling upstream', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authState.value = orgSession();
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('429 when rate limit exceeded', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      rateLimiterMock.mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 42_000),
      });
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(429);
      const body = (await res.json()) as { error: string; retryAfter: number };
      expect(body.error).toBe('rate_limited');
      expect(body.retryAfter).toBeGreaterThan(0);
      expect(body.retryAfter).toBeLessThanOrEqual(42);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('the billing service is called with no transaction held, and not waited on forever', () => {
    it('/support reads the user in a short context and bounds the upstream call', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authContext.readDepths.length = 0;
      let depthAtFetch = -1;
      fetchMock.mockImplementationOnce(async () => {
        depthAtFetch = authContext.depth;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      });
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(200);
      expect(authContext.readDepths).toEqual([1]);
      expect(depthAtFetch).toBe(0);
      expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });

    it('/billing/portal bounds the upstream call', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url: 'https://x' }), { status: 200 }));
      await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/settings' }),
      });
      expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    });
  });

  describe('POST /support', () => {
    it('503 when BREEZE_BILLING_URL unset', async () => {
      delete process.env.BREEZE_BILLING_URL;
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(503);
    });

    it('forwards with user email and name', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(200);
      const body = parseFetchJsonBody();
      expect(body).toEqual({
        partner_id: 'partner-1',
        from_email: 'u@example.com',
        from_name: 'U',
        subject: 'hi',
        message: 'help',
      });
      expect(rateLimiterMock).toHaveBeenCalledWith(
        expect.anything(),
        'support:user:user-1',
        5,
        3600
      );
    });

    it('records the organization of an organization-scope caller in the request and the audit log', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      authState.value = orgSession();
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(200);
      expect(parseFetchJsonBody()).toMatchObject({ partner_id: 'partner-1', org_id: 'org-1' });
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: 'org-1', action: 'support.request.create',
      }));
    });

    it('records a partner-scope request against the partner, with no organization', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(parseFetchJsonBody()).not.toHaveProperty('org_id');
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: null, action: 'support.request.create', resourceType: 'partner', resourceId: 'partner-1',
      }));
    });

    it('400 on missing fields', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: '' }),
      });
      expect(res.status).toBe(400);
    });

    it('429 when support rate limit exceeded', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      rateLimiterMock.mockResolvedValueOnce({
        allowed: false,
        remaining: 0,
        resetAt: new Date(Date.now() + 10_000),
      });
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(429);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('breeze-billing S2S auth header (F4)', () => {
    it('attaches Authorization: Bearer <BREEZE_BILLING_API_KEY> on /portal-sessions', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      process.env.BREEZE_BILLING_API_KEY = 's2s-secret-token';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://stripe/x' }), { status: 200 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(200);
      const headers = fetchHeaders();
      expect(headers['Authorization']).toBe('Bearer s2s-secret-token');
    });

    it('attaches Authorization: Bearer <BREEZE_BILLING_API_KEY> on /support', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      process.env.BREEZE_BILLING_API_KEY = 's2s-secret-token';
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      );
      const res = await app().request('/support', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'hi', message: 'help' }),
      });
      expect(res.status).toBe(200);
      const headers = fetchHeaders();
      expect(headers['Authorization']).toBe('Bearer s2s-secret-token');
    });

    it('does NOT attach an Authorization header when BREEZE_BILLING_API_KEY is unset', async () => {
      process.env.BREEZE_BILLING_URL = 'http://billing';
      delete process.env.BREEZE_BILLING_API_KEY;
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ url: 'https://stripe/x' }), { status: 200 })
      );
      const res = await app().request('/billing/portal', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ returnUrl: 'https://app.example.com/back' }),
      });
      expect(res.status).toBe(200);
      const headers = fetchHeaders();
      expect(headers['Authorization']).toBeUndefined();
      // Guard against the `Bearer undefined` footgun.
      expect(JSON.stringify(headers)).not.toContain('Bearer undefined');
    });
  });
});
