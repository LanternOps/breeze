/**
 * Cloud Backup is a hidden feature (feature maturity registry, key `c2c_backup`): every /c2c
 * route answers like a missing path unless BREEZE_PREVIEW_FEATURES lists it, signed in or not.
 * The gate is attached once on `c2cRoutes` (index.ts), before authentication, so the sub-routers
 * here are stubs whose handlers record whether they ran.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const reached = vi.hoisted(() => ({
  listConnections: vi.fn(),
  runSync: vi.fn(),
  consentUrl: vi.fn(),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn(async (c: { req: { header: (n: string) => string | undefined }; json: (b: unknown, s: number) => Response; set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    if (!c.req.header('authorization')) return c.json({ error: 'Unauthorized' }, 401);
    c.set('auth', { user: { id: 'user-1' }, scope: 'organization', orgId: 'org-1', partnerId: null });
    await next();
  }),
}));

vi.mock('./connections', async () => {
  const { Hono: H } = await import('hono');
  const connectionsRoutes = new H();
  connectionsRoutes.get('/connections', (c) => {
    reached.listConnections();
    return c.json({ data: [] });
  });
  return { connectionsRoutes };
});

vi.mock('./jobs', async () => {
  const { Hono: H } = await import('hono');
  const c2cJobsRoutes = new H();
  c2cJobsRoutes.post('/configs/:id/run', (c) => {
    reached.runSync();
    return c.json({ data: { id: 'job-1' } }, 201);
  });
  return { c2cJobsRoutes };
});

vi.mock('./configs', async () => ({ c2cConfigsRoutes: new (await import('hono')).Hono() }));
vi.mock('./items', async () => ({ c2cItemsRoutes: new (await import('hono')).Hono() }));
vi.mock('./m365Auth', async () => {
  const { Hono: H } = await import('hono');
  const m365AuthRoutes = new H();
  m365AuthRoutes.get('/m365/consent-url', (c) => {
    reached.consentUrl();
    return c.json({ url: 'https://example.invalid' });
  });
  return { m365AuthRoutes, m365CallbackRoute: new H() };
});

import { c2cRoutes } from './index';
import { notFoundResponse } from '../../middleware/notFoundResponse';

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/c2c', c2cRoutes);
  app.notFound(notFoundResponse);
  return app;
}

const AUTH = { authorization: 'Bearer test' };
const CONFIG_ID = '11111111-1111-4111-8111-111111111111';

describe('c2c routes behind the c2c_backup feature', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = buildApp();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('hidden (BREEZE_PREVIEW_FEATURES unset)', () => {
    beforeEach(() => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    });

    it('GET /c2c/connections answers like a missing path and never reaches the handler', async () => {
      const res = await app.request('/api/v1/c2c/connections', { headers: AUTH });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: '/api/v1/c2c/connections' });
      expect(reached.listConnections).not.toHaveBeenCalled();
    });

    it('POST /c2c/configs/:id/run answers like a missing path and never reaches the handler', async () => {
      const res = await app.request(`/api/v1/c2c/configs/${CONFIG_ID}/run`, { method: 'POST', headers: AUTH });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: `/api/v1/c2c/configs/${CONFIG_ID}/run` });
      expect(reached.runSync).not.toHaveBeenCalled();
    });

    it('GET /c2c/m365/consent-url answers like a missing path', async () => {
      const res = await app.request('/api/v1/c2c/m365/consent-url', { headers: AUTH });
      expect(res.status).toBe(404);
      expect(reached.consentUrl).not.toHaveBeenCalled();
    });

    it('answers exactly like a path no route matches', async () => {
      const hidden = await app.request('/api/v1/c2c/connections', { headers: AUTH });
      const missing = await app.request('/api/v1/c2c/__no_such_route__', { headers: AUTH });
      expect(hidden.status).toBe(missing.status);
      const hiddenBody = (await hidden.json()) as Record<string, unknown>;
      const missingBody = (await missing.json()) as Record<string, unknown>;
      expect({ ...hiddenBody, path: '<path>' }).toEqual({ ...missingBody, path: '<path>' });
    });

    it('an unauthenticated request answers like a path no route matches (the gate runs before authentication)', async () => {
      const res = await app.request('/api/v1/c2c/connections');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: '/api/v1/c2c/connections' });
      expect(reached.listConnections).not.toHaveBeenCalled();
    });
  });

  describe('previewed (BREEZE_PREVIEW_FEATURES=c2c_backup)', () => {
    beforeEach(() => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    });

    it('GET /c2c/connections reaches the handler', async () => {
      const res = await app.request('/api/v1/c2c/connections', { headers: AUTH });
      expect(res.status).toBe(200);
      expect(reached.listConnections).toHaveBeenCalledTimes(1);
    });

    it('POST /c2c/configs/:id/run reaches the handler', async () => {
      const res = await app.request(`/api/v1/c2c/configs/${CONFIG_ID}/run`, { method: 'POST', headers: AUTH });
      expect(res.status).toBe(201);
      expect(reached.runSync).toHaveBeenCalledTimes(1);
    });

    it('an unauthenticated request still gets 401', async () => {
      const res = await app.request('/api/v1/c2c/connections');
      expect(res.status).toBe(401);
    });
  });
});
