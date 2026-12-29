import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import type { HiddenFeatureKey } from '@breeze/shared';

const h = vi.hoisted(() => ({
  grants: new Map<string, string[]>(),
  quietPartnerId: null as string | null,
  quietPreviewPartnerId: vi.fn(),
  previewKeysForPartner: vi.fn(),
}));

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  // These tests need asset_circuits partner-previewable whatever the real list holds.
  return { ...actual, PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['asset_circuits']) };
});

// The resolver: server-wide keys plus the partner's grants (a stand-in for the cached read).
// previewPartnerIdForAuth stays the real one; only the cached read is replaced.
vi.mock('../services/partnerFeaturePreviews', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/partnerFeaturePreviews')>();
  const { previewedFeatureKeys } = await import('../services/featureMaturity');
  const { effectivePreviewKeys } = await import('@breeze/shared');
  h.previewKeysForPartner.mockImplementation(async (partnerId: string | null) =>
    effectivePreviewKeys(previewedFeatureKeys(), partnerId === null ? [] : h.grants.get(partnerId) ?? [], ['asset_circuits']));
  return { ...actual, previewKeysForPartner: h.previewKeysForPartner };
});
// The resolver module imports the database module; nothing here may reach it.
vi.mock('../db', () => ({
  db: {},
  runAfterDbContextCommit: vi.fn(),
  runOutsideDbContext: vi.fn(() => { throw new Error('unexpected database access'); }),
  withSystemDbAccessContext: vi.fn(() => { throw new Error('unexpected database access'); }),
}));

vi.mock('./quietPreviewIdentity', () => {
  h.quietPreviewPartnerId.mockImplementation(async () => h.quietPartnerId);
  return { quietPreviewPartnerId: h.quietPreviewPartnerId };
});

import { FEATURE_GATE, featureGateKey, requireFeature } from './requireFeature';
import { notFoundResponse } from './notFoundResponse';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  h.grants.clear();
  h.quietPartnerId = null;
});

const PARTNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARTNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** Sets an auth context the way authMiddleware does on a shared router, before the check runs. */
function signedIn(scope: 'system' | 'partner' | 'organization', partnerId: string | null): MiddlewareHandler {
  return async (c, next) => {
    c.set('auth', { scope, partnerId } as never);
    await next();
  };
}

function grant(partnerId: string, ...keys: HiddenFeatureKey[]) {
  h.grants.set(partnerId, keys);
}

function appWith(...chain: MiddlewareHandler[]) {
  const handler = vi.fn((c) => c.json({ ok: true }, 200));
  const app = new Hono();
  // The same not-found handler index.ts registers, so a hidden route can be compared with a missing one.
  app.notFound(notFoundResponse);
  for (const middleware of chain) app.use('/x', middleware);
  app.get('/x', handler);
  return { app, handler };
}

describe('requireFeature', () => {
  it('answers a hidden feature exactly like a path no route matches, and never reaches the handler', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const { app, handler } = appWith(requireFeature('asset_circuits'));
    const hidden = await app.request('/x');
    const missing = await app.request('/no-such-route');
    const hiddenBody = await hidden.json();
    expect(hidden.status).toBe(404);
    expect(hidden.status).toBe(missing.status);
    // Same body shape; only the echoed path differs, and it is the request's own path.
    expect(hiddenBody).toEqual({ ...(await missing.json()), path: '/x' });
    expect(hidden.headers.get('content-type')).toBe(missing.headers.get('content-type'));
    expect(handler).not.toHaveBeenCalled();
  });

  it('passes through when the hidden feature is previewed', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const { app, handler } = appWith(requireFeature('asset_circuits'));
    const res = await app.request('/x');
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('never blocks a beta feature', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const { app } = appWith(requireFeature('dr_plans'));
    expect((await app.request('/x')).status).toBe(200);
  });

  it('is tagged with the key it guards', () => {
    expect(featureGateKey(requireFeature('asset_circuits'))).toBe('asset_circuits');
    const gate = requireFeature('c2c_backup') as unknown as Record<symbol, unknown>;
    expect(gate[FEATURE_GATE]).toBe('c2c_backup');
    expect(featureGateKey(() => undefined)).toBeUndefined();
    expect(featureGateKey('asset_circuits')).toBeUndefined();
  });

  it('lifts only the maturity restriction: an operational flag that is off still answers 404', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const flagOn = false;
    const denyFlag: MiddlewareHandler = async (c, next) => {
      if (!flagOn) return c.json({ error: 'Not found' }, 404);
      await next();
    };
    const { app, handler } = appWith(requireFeature('asset_circuits'), denyFlag);
    expect((await app.request('/x')).status).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });

  it('lifts only the maturity restriction: a permission denial still answers 403', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const requirePermission: MiddlewareHandler = async (c) => c.json({ error: 'Permission denied' }, 403);
    const { app, handler } = appWith(requireFeature('asset_circuits'), requirePermission);
    expect((await app.request('/x')).status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('requireFeature: preview features per partner', () => {
  it('a shared-router check uses the auth context\'s partner and never reads the Authorization header', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    h.quietPartnerId = PARTNER_B; // would refuse if it were consulted
    const { app, handler } = appWith(signedIn('partner', PARTNER_A), requireFeature('asset_circuits'));
    const res = await app.request('/x', { headers: { authorization: 'Bearer some-other-token' } });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(h.previewKeysForPartner).toHaveBeenCalledWith(PARTNER_A);
    expect(h.quietPreviewPartnerId).not.toHaveBeenCalled();
  });

  it('a partner-scope caller whose partner has no grant answers like a missing route', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_B, 'asset_circuits');
    const { app, handler } = appWith(signedIn('partner', PARTNER_A), requireFeature('asset_circuits'));
    const res = await app.request('/x');
    const missing = await app.request('/no-such-route');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ...(await missing.json()), path: '/x' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('an organization-scope caller is checked against auth.partnerId', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    const granted = appWith(signedIn('organization', PARTNER_A), requireFeature('asset_circuits'));
    expect((await granted.app.request('/x')).status).toBe(200);
    expect(h.previewKeysForPartner).toHaveBeenLastCalledWith(PARTNER_A);

    const other = appWith(signedIn('organization', PARTNER_B), requireFeature('asset_circuits'));
    expect((await other.app.request('/x')).status).toBe(404);
    expect(other.handler).not.toHaveBeenCalled();
    expect(h.quietPreviewPartnerId).not.toHaveBeenCalled();
  });

  it('a system-scope caller gets the server-wide answer', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    // A partner id on a system-scope context is not a partner caller.
    const hidden = appWith(signedIn('system', PARTNER_A), requireFeature('asset_circuits'));
    expect((await hidden.app.request('/x')).status).toBe(404);
    expect(hidden.handler).not.toHaveBeenCalled();
    expect(h.previewKeysForPartner).not.toHaveBeenCalledWith(PARTNER_A);
    expect(h.quietPreviewPartnerId).not.toHaveBeenCalled();

    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const previewed = appWith(signedIn('system', null), requireFeature('asset_circuits'));
    expect((await previewed.app.request('/x')).status).toBe(200);
  });

  it('a non-previewable hidden key is answered from the server list only and never calls the resolver', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'c2c_backup');
    h.quietPartnerId = PARTNER_A;
    const shared = appWith(signedIn('partner', PARTNER_A), requireFeature('c2c_backup'));
    expect((await shared.app.request('/x')).status).toBe(404);
    const exclusive = appWith(requireFeature('c2c_backup'));
    expect((await exclusive.app.request('/x', { headers: { authorization: 'Bearer t' } })).status).toBe(404);
    expect(h.previewKeysForPartner).not.toHaveBeenCalled();
    expect(h.quietPreviewPartnerId).not.toHaveBeenCalled();

    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'c2c_backup');
    expect((await exclusive.app.request('/x')).status).toBe(200);
  });

  it('a server-wide key never calls the quiet identity or the resolver', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'asset_circuits');
    const { app, handler } = appWith(requireFeature('asset_circuits'));
    expect((await app.request('/x')).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(h.quietPreviewPartnerId).not.toHaveBeenCalled();
    expect(h.previewKeysForPartner).not.toHaveBeenCalled();
  });

  it('a feature-only router (no auth context yet) asks the quiet identity, and continues only for a granted partner', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    h.quietPartnerId = PARTNER_A;
    const granted = appWith(requireFeature('asset_circuits'));
    expect((await granted.app.request('/x', { headers: { authorization: 'Bearer t' } })).status).toBe(200);
    expect(h.quietPreviewPartnerId).toHaveBeenCalledTimes(1);
    expect(h.previewKeysForPartner).toHaveBeenCalledWith(PARTNER_A);

    h.quietPartnerId = PARTNER_B;
    const other = appWith(requireFeature('asset_circuits'));
    expect((await other.app.request('/x', { headers: { authorization: 'Bearer t' } })).status).toBe(404);
    expect(other.handler).not.toHaveBeenCalled();
  });

  it('an unidentified caller on a feature-only router answers like a missing route and never calls the resolver', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    h.quietPartnerId = null;
    const { app, handler } = appWith(requireFeature('asset_circuits'));
    const res = await app.request('/x');
    const missing = await app.request('/no-such-route');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ...(await missing.json()), path: '/x' });
    expect([...res.headers.keys()].sort()).toEqual([...missing.headers.keys()].sort());
    expect(handler).not.toHaveBeenCalled();
    expect(h.quietPreviewPartnerId).toHaveBeenCalledTimes(1);
    expect(h.previewKeysForPartner).not.toHaveBeenCalled();
  });

  it('a granted partner on a feature-only router reaches authentication with no auth context set', async () => {
    // authMiddleware skips every check when an auth context already exists (auth.ts), so the
    // quiet read must never leave one behind.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    grant(PARTNER_A, 'asset_circuits');
    h.quietPartnerId = PARTNER_A;
    const seen: unknown[] = [];
    const recordAuth: MiddlewareHandler = async (c, next) => {
      seen.push(c.get('auth'));
      await next();
    };
    const { app, handler } = appWith(requireFeature('asset_circuits'), recordAuth);
    expect((await app.request('/x', { headers: { authorization: 'Bearer t' } })).status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([undefined]);
  });
});
