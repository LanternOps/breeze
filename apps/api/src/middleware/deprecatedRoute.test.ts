import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// Auth passes; the scope check refuses, so no handler (or database) is reached.
// The headers must already be set by then.
vi.mock('./auth', () => ({
  authMiddleware: vi.fn(async (_c: unknown, next: () => Promise<void>) => next()),
  requireScope: vi.fn(() => async (c: { json: (b: unknown, s: number) => Response }) => c.json({ error: 'forbidden' }, 403)),
  requirePermission: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  withAuthDbAccessContext: vi.fn(),
}));

import { browserSecurityRoutes } from '../routes/browserSecurity';
import { integrationRoutes } from '../routes/integrations';
import { patchPolicyRoutes } from '../routes/patchPolicies';
import { pluginRoutes } from '../routes/plugins';
import { psaRoutes } from '../routes/psa';
import { scriptLibraryRoutes } from '../routes/scriptLibrary';
import { deprecatedRoute } from './deprecatedRoute';

const SUNSET = 'Tue, 22 Dec 2026 00:00:00 GMT';
const LINK = '<https://docs.breezermm.com/deploy/upgrades/#check-what-an-upgrade-retires>; rel="deprecation"';

function expectDeprecated(res: Response) {
  expect(res.headers.get('Deprecation')).toBe('true');
  expect(res.headers.get('Sunset')).toBe(SUNSET);
  expect(res.headers.get('Link')).toBe(LINK);
}

describe('deprecatedRoute', () => {
  it('sets the headers from the manifest entry', async () => {
    const app = new Hono();
    app.use('*', deprecatedRoute('plugins-endpoints'));
    app.get('/x', (c) => c.json({ ok: true }));
    const res = await app.request('/x');
    expect(res.status).toBe(200);
    expectDeprecated(res);
  });

  it('refuses an id the manifest does not have, at registration time', () => {
    expect(() => deprecatedRoute('no-such-entry')).toThrow(/no-such-entry/);
  });
});

describe('announced routers answer with deprecation headers', () => {
  it.each([
    ['/integrations', integrationRoutes, '/communication'],
    ['/script-library', scriptLibraryRoutes, '/categories'],
    ['/patch-policies', patchPolicyRoutes, ''],
    ['/plugins', pluginRoutes, '/catalog'],
    ['/browser-security', browserSecurityRoutes, '/extensions'],
  ] as const)('%s', async (mount, router, path) => {
    const app = new Hono().route(mount, router);
    expectDeprecated(await app.request(`${mount}${path}`));
  });

  it('marks the PSA sync route only', async () => {
    const app = new Hono().route('/psa', psaRoutes);
    const id = '11111111-1111-4111-8111-111111111111';
    expectDeprecated(await app.request(`/psa/connections/${id}/sync`, { method: 'POST' }));

    const live = await app.request('/psa/connections');
    expect(live.status).toBe(403);
    expect(live.headers.get('Deprecation')).toBeNull();
    expect(live.headers.get('Sunset')).toBeNull();
  });
});
