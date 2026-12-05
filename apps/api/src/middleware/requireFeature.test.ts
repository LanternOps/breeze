import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';
import { FEATURE_GATE, featureGateKey, requireFeature } from './requireFeature';

afterEach(() => {
  vi.unstubAllEnvs();
});

function appWith(...chain: MiddlewareHandler[]) {
  const handler = vi.fn((c) => c.json({ ok: true }, 200));
  const app = new Hono();
  for (const middleware of chain) app.use('/x', middleware);
  app.get('/x', handler);
  return { app, handler };
}

describe('requireFeature', () => {
  it('answers the Flows-shaped 404 for a hidden feature and never reaches the handler', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const { app, handler } = appWith(requireFeature('asset_circuits'));
    const res = await app.request('/x');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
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
