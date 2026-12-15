import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { parseTunnelOriginConfig } from './config/tunnelOrigin';
import { effectivePoolLane, getPoolLaneStore } from './db/poolLane';
import { publicAuthPoolLane } from './middleware/poolLane';
import { exceptTunnelSurface, tunnelHostClassifier, tunnelHostDispatch } from './middleware/tunnelHostDispatch';

// Static contract (like caddyWebBillingCarveouts.test.ts): importing index.ts
// boots the world, so pin the middleware ORDER from source instead.
const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.ts'), 'utf8');
const at = (needle: string) => {
  const i = src.indexOf(needle);
  expect(i, `${needle} not found in index.ts`).toBeGreaterThan(-1);
  return i;
};

describe('tunnel host middleware order (spec §3)', () => {
  it('classifies after metrics/logging and dispatches after body limit + rate limit, before CORS', () => {
    const metrics = at("app.use('*', metricsMiddleware)");
    const logger = at("app.use('*', requestPathLogger())");
    const classifier = at("app.use('*', tunnelHostClassifier())");
    const bodyLimit = at('createGlobalBodyLimitMiddleware(');
    const rateLimit = at("app.use('*', globalRateLimit())");
    const dispatch = at("app.use('*', tunnelHostDispatch(tunnelHostRoutes))");
    const cors = at('cors(CORS_MIDDLEWARE_OPTIONS)');
    expect(metrics).toBeLessThan(classifier);
    expect(logger).toBeLessThan(classifier);
    expect(classifier).toBeLessThan(bodyLimit);
    expect(bodyLimit).toBeLessThan(dispatch);
    expect(rateLimit).toBeLessThan(dispatch);
    expect(dispatch).toBeLessThan(cors);
  });

  it('dispatches before the first route registration', () => {
    const dispatch = at("app.use('*', tunnelHostDispatch(tunnelHostRoutes))");
    const firstRoute = src.search(/^app\.(get|post|put|patch|delete|all|route)\(/m);
    expect(firstRoute).toBeGreaterThan(-1);
    expect(dispatch).toBeLessThan(firstRoute);
  });

  it('exempts tunnel surfaces from the app security-header stack', () => {
    expect(src).toMatch(/exceptPathPrefix\(TUNNEL_HTTP_PATH_PREFIX, exceptTunnelSurface\(mw\)\)/);
    expect(src).toMatch(/skipHeadersWhen: isTunnelSurface/);
  });
});

describe('DB pool lane of tunnel-host requests (#8840)', () => {
  const parsed = parseTunnelOriginConfig({
    NODE_ENV: 'production', PUBLIC_APP_URL: 'https://us.breeze-app.test',
    TUNNEL_ORIGIN_TEMPLATE: 'https://{id}.us.breezetunnel.test',
  });
  if (!parsed.ok || !parsed.config) throw new Error('fixture config invalid');
  const config = parsed.config;
  const APP_HEADERS = { host: 'us.breeze-app.test' };
  const TUNNEL_HEADERS = { host: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.us.breezetunnel.test', 'x-breeze-tunnel-site': '1' };

  /** What a DB permit taken by the handler that answered would be charged to. */
  function probe(surface: string): Hono {
    const app = new Hono();
    app.all('*', (c) => {
      const store = getPoolLaneStore();
      return c.json({ surface, lane: effectivePoolLane(store), unauthenticated: store?.unauthenticated ?? false });
    });
    return app;
  }

  /** The lane, classifier and dispatch mounts exactly as index.ts writes and orders them. */
  function chainFromIndex(): Hono {
    const mounts = src.split('\n').filter((line) =>
      /^app\.use\('\*', .*(publicAuthPoolLane|tunnelHostClassifier|tunnelHostDispatch)\(.*\);$/.test(line));
    expect(mounts).toHaveLength(3);
    const app = new Hono();
    new Function(
      'app', 'publicAuthPoolLane', 'exceptTunnelSurface', 'tunnelHostClassifier', 'tunnelHostDispatch', 'tunnelHostRoutes',
      mounts.join('\n'),
    )(app, publicAuthPoolLane, exceptTunnelSurface, () => tunnelHostClassifier(() => config), tunnelHostDispatch, probe('tunnel'));
    app.route('/', probe('app'));
    return app;
  }

  it.each([
    ['POST', '/api/v1/auth/login'],
    ['GET', '/api/v1/sso/callback'],
    ['POST', '/api/v1/portal/auth/login'],
  ])('%s %s is background on a tunnel host and pre-auth interactive on the API host', async (method, url) => {
    const app = chainFromIndex();
    expect(await (await app.request(url, { method, headers: APP_HEADERS })).json())
      .toEqual({ surface: 'app', lane: 'interactive', unauthenticated: true });
    expect(await (await app.request(url, { method, headers: TUNNEL_HEADERS })).json())
      .toEqual({ surface: 'tunnel', lane: 'background', unauthenticated: false });
  });
});
