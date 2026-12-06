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
import { BREAKING_CHANGES_MANIFEST } from '../upgrade/breakingChangesManifest';

const SUNSET = 'Tue, 22 Dec 2026 00:00:00 GMT';
const sunsetOf = (id: string) =>
  new Date(`${BREAKING_CHANGES_MANIFEST.entries.find((e) => e.id === id)!.earliestRemovalDate}T00:00:00Z`).toUTCString();
const LINK = '<https://docs.breezermm.com/deploy/upgrades/#check-what-an-upgrade-retires>; rel="deprecation"';

function expectDeprecated(res: Response, sunset = SUNSET) {
  // RFC 9745 Date: 2026-12-05T00:00:00Z.
  expect(res.headers.get('Deprecation')).toBe('@1796428800');
  expect(res.headers.get('Sunset')).toBe(sunset);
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

  it('refuses an entry that is already removed or is not an endpoint', () => {
    expect(() => deprecatedRoute('sso-provider-saml-type')).toThrow(/sso-provider-saml-type/);
    expect(() => deprecatedRoute('ticket-labour-pricing-fields')).toThrow(/ticket-labour-pricing-fields/);
  });

  it('refuses an endpoint entry that carries no deprecation date', async () => {
    vi.resetModules();
    vi.doMock('../upgrade/breakingChangesManifest', () => ({
      BREAKING_CHANGES_MANIFEST: {
        schemaVersion: 1,
        entries: [{ id: 'undated', kind: 'api-endpoint', removedIn: null, earliestRemovalDate: '2026-12-22' }],
      },
      BREAKING_CHANGES_MANIFEST_ERROR: null,
    }));
    try {
      const { deprecatedRoute: fresh } = await import('./deprecatedRoute');
      expect(() => fresh('undated')).toThrow(/deprecatedOn/);
    } finally {
      vi.doUnmock('../upgrade/breakingChangesManifest');
      vi.resetModules();
    }
  });

  it('passes requests through, without throwing, when the bundled manifest failed validation', async () => {
    vi.resetModules();
    vi.doMock('../upgrade/breakingChangesManifest', () => ({
      BREAKING_CHANGES_MANIFEST: { schemaVersion: 1, entries: [] },
      BREAKING_CHANGES_MANIFEST_ERROR: 'breaking-changes.json failed validation',
    }));
    try {
      const { deprecatedRoute: fresh } = await import('./deprecatedRoute');
      const app = new Hono();
      app.use('*', fresh('plugins-endpoints'));
      app.get('/x', (c) => c.json({ ok: true }));
      const res = await app.request('/x');
      expect(res.status).toBe(200);
      expect(res.headers.get('Deprecation')).toBeNull();
    } finally {
      vi.doUnmock('../upgrade/breakingChangesManifest');
      vi.resetModules();
    }
  });
});

describe('announced routers answer with deprecation headers', () => {
  // Each router's Sunset must come from its OWN entry, not just any entry.
  it.each([
    ['/integrations', integrationRoutes, '/communication', 'integrations-settings-endpoints'],
    ['/script-library', scriptLibraryRoutes, '/categories', 'script-library-endpoints'],
    ['/patch-policies', patchPolicyRoutes, '', 'patch-policies-endpoints'],
    ['/plugins', pluginRoutes, '/catalog', 'plugins-endpoints'],
    ['/browser-security', browserSecurityRoutes, '/extensions', 'browser-security-endpoints'],
  ] as const)('%s', async (mount, router, path, entryId) => {
    const app = new Hono().route(mount, router);
    const res = await app.request(`${mount}${path}`);
    expect(res.status).toBe(403);
    expectDeprecated(res, sunsetOf(entryId));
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
