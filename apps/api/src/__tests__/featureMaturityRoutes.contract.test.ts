/**
 * CONTRACT TEST — API routes of a hidden feature are gated, and only those.
 *
 * The feature maturity registry (`@breeze/shared` featureMaturity.ts) keeps
 * features marked hidden unavailable unless the operator lists them in
 * BREEZE_PREVIEW_FEATURES. Each hidden feature has an ownership manifest
 * (`@breeze/shared/featureOwnership`) naming the API paths it owns. Once a
 * manifest is `enforced`, every route under those paths must answer
 * 404 `{ error: 'Not found' }` while the feature is hidden. A route added later
 * under the same prefix, or a gate attached with `use('*')` on a router that
 * shares its prefix with unrelated routes, is easy to miss in review; this test
 * makes both mechanical.
 *
 * How it works (runtime, not a source grep):
 *   1. Compose every router `index.ts` mounts on one app in mount order (same
 *      composition as `writeRoutePermissionGate.contract.test.ts`).
 *   2. For every registered route, ask Hono's own router which handlers run
 *      for a request to it — the chain production executes.
 *   3. A route under an enforced manifest's `apiRoutes` must have a
 *      `requireFeature(key)` handler in that chain: after the authentication
 *      middleware when the chain has one (so callers without a session still
 *      get 401) and before any permission gate (so a hidden feature does not
 *      reveal itself through a 403). A route with no authentication middleware
 *      (a public callback) must run the gate first.
 *   4. No route outside a key's `apiRoutes` may carry that key's gate. This is
 *      what catches `use('*', requireFeature(...))` on a router mounted at a
 *      shared prefix, which would 404 every sibling route.
 *   5. Every `apiRoutes` entry, enforced or not, must still match a route, so
 *      ownership cannot point at paths that were renamed away.
 *   6. A behavioural probe sends real requests through the composed app with
 *      authentication mocked to full access: hidden ⇒ exactly the 404 body and
 *      the handler is never reached; previewed ⇒ the handler runs.
 *
 * Plain unit test: no database. Route modules are imported, not served.
 */
import type { Hono } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HiddenFeatureKey } from '@breeze/shared';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import { authMiddleware } from '../middleware/auth';
import { agentAuthMiddleware } from '../middleware/agentAuth';
import { apiKeyAuthMiddleware } from '../middleware/apiKeyAuth';
import { bearerTokenAuthMiddleware } from '../middleware/bearerTokenAuth';
import { clientAiAuthMiddleware } from '../middleware/clientAiAuth';
import { helperAuth } from '../middleware/helperAuth';
import { partnerApiAuthMiddleware } from '../middleware/partnerApiAuth';
import { partnerServicePrincipalMcpAuthMiddleware } from '../middleware/partnerServicePrincipalMcpAuth';
import { permissionGateLabel } from '../middleware/permissionGate';
import { featureGateKey } from '../middleware/requireFeature';
import { portalAuthMiddleware } from '../routes/portal/auth';
import { chargingMounts, indexCallsChargingMount, indexMounts, indexRouteCallCount } from './helpers/indexMounts';
import {
  composeIndexApp,
  groupRegistrations,
  normaliseRoutePath,
  resolveChain,
  unwrap,
  type Handler,
} from './helpers/routeChains';

// Opt-in routers register their real routes only when enabled, and some read
// the flag at import time, so set it before any route module loads.
// Vitest isolates each test file, so this does not reach other suites.
vi.hoisted(() => {
  process.env.MCP_OAUTH_ENABLED = 'true';
  process.env.SYNTHETIC_TEST_TOKEN ??= 'feature-maturity-routes-contract-token';
});

const probe = vi.hoisted(() => ({
  ORG_ID: '55555555-5555-4555-8555-555555555555',
  listCircuitDtos: vi.fn(async () => ({ items: [], nextCursor: null })),
  createCircuit: vi.fn(async (orgId: string, body: Record<string, unknown>) => ({ id: '44444444-4444-4444-8444-444444444444', orgId, ...body })),
}));

// Full-access caller for the behavioural probe. The structural walk only reads
// handler identity and markers, so it is unaffected: every router imports this
// same mocked module, and `requirePermission` keeps its permission-gate marker.
vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  const { markPermissionGate } = await import('../middleware/permissionGate');
  const passThrough = async (_c: unknown, next: () => Promise<void>) => next();
  return {
    ...actual,
    authMiddleware: async (c: { set: (key: string, value: unknown) => void }, next: () => Promise<void>) => {
      c.set('auth', {
        user: { id: '66666666-6666-4666-8666-666666666666', email: 'probe@example.com', name: 'Probe', isPlatformAdmin: false },
        token: { sub: '66666666-6666-4666-8666-666666666666', scope: 'organization', type: 'access', mfa: true },
        scope: 'organization',
        partnerId: null,
        orgId: probe.ORG_ID,
        accessibleOrgIds: [probe.ORG_ID],
        orgCondition: () => undefined,
        canAccessOrg: (orgId: string) => orgId === probe.ORG_ID,
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }], partnerId: null, orgId: probe.ORG_ID, roleId: 'probe', scope: 'organization' });
      await next();
    },
    requireScope: () => passThrough,
    requirePermission: (resource: string, action: string) =>
      markPermissionGate(async (_c: unknown, next: () => Promise<void>) => next(), `${resource}:${action}`),
    requireMfa: () => passThrough,
  };
});
vi.mock('../services/circuits', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listCircuitDtos: probe.listCircuitDtos,
  createCircuit: probe.createCircuit,
}));
vi.mock('../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  writeRouteAudit: vi.fn(),
}));

/** Authentication middleware, identified by reference. A chain may run several. */
const AUTH_GATES = new Set<unknown>([
  authMiddleware,
  agentAuthMiddleware,
  apiKeyAuthMiddleware,
  bearerTokenAuthMiddleware,
  clientAiAuthMiddleware,
  helperAuth,
  partnerApiAuthMiddleware,
  partnerServicePrincipalMcpAuthMiddleware,
  portalAuthMiddleware,
]);

const MANIFESTS: HiddenFeatureOwnership[] = Object.values(HIDDEN_FEATURE_OWNERSHIP);
const ENFORCED = MANIFESTS.filter((manifest) => manifest.enforced);

/** True when `normalisedPath` equals `entry` or lies below it (both normalised). */
function underEntry(normalisedPath: string, entry: string): boolean {
  const normalisedEntry = normaliseRoutePath(entry);
  return normalisedPath === normalisedEntry || normalisedPath.startsWith(`${normalisedEntry}/`);
}

function ownerOf(path: string): HiddenFeatureOwnership | undefined {
  const normalised = normaliseRoutePath(path);
  return MANIFESTS.find((manifest) => manifest.apiRoutes.some((entry) => underEntry(normalised, entry)));
}

let app: Hono;
let registrationCount = 0;
let registrationPaths: string[] = [];
let unresolved: string[] = [];
const ownedByKey = new Map<HiddenFeatureKey, string[]>();
let ungated: string[] = [];
let misordered: string[] = [];
let leaked: string[] = [];

beforeAll(async () => {
  const composed = await composeIndexApp();
  app = composed.app;
  const registrations = groupRegistrations(app.routes);
  registrationCount = registrations.length;
  registrationPaths = registrations.map((registration) => registration.path);

  for (const registration of registrations) {
    const mount = composed.routeMounts[registration.firstIndex]?.expression ?? '?';
    const label = `${registration.key} (${mount})`;
    const chain = resolveChain(app, registration);
    if (!chain) {
      unresolved.push(label);
      continue;
    }
    const handlers = chain.map((handler: Handler) => unwrap(handler));
    const owner = ownerOf(registration.path);
    if (owner) ownedByKey.set(owner.key, [...(ownedByKey.get(owner.key) ?? []), registration.key]);

    // Leakage: any feature gate here must belong to this route's owner.
    for (const handler of handlers) {
      const key = featureGateKey(handler);
      if (key !== undefined && key !== owner?.key) leaked.push(`${label} runs requireFeature('${key}')`);
    }

    if (!owner?.enforced) continue;
    const gateIndex = handlers.findIndex((handler) => featureGateKey(handler) === owner.key);
    if (gateIndex < 0) {
      ungated.push(label);
      continue;
    }
    const lastAuthIndex = handlers.reduce((last, handler, i) => (AUTH_GATES.has(handler) ? i : last), -1);
    const firstPermissionIndex = handlers.findIndex((handler) => permissionGateLabel(handler) !== undefined);
    if (lastAuthIndex < 0 && gateIndex !== 0) {
      misordered.push(`${label}: public route, requireFeature must be the first handler (is #${gateIndex})`);
    } else if (lastAuthIndex >= 0 && gateIndex < lastAuthIndex) {
      misordered.push(`${label}: requireFeature (#${gateIndex}) runs before authentication (#${lastAuthIndex})`);
    }
    if (firstPermissionIndex >= 0 && gateIndex > firstPermissionIndex) {
      misordered.push(`${label}: requireFeature (#${gateIndex}) runs after a permission gate (#${firstPermissionIndex})`);
    }
  }
  for (const list of [unresolved, ungated, misordered, leaked]) list.sort();
}, 300_000); // Cold imports of every route module traverse the whole service graph.

describe('feature maturity route ownership contract', () => {
  it('discovers every index.ts mount and a realistic number of routes', () => {
    expect(indexCallsChargingMount).toBe(true);
    expect(indexMounts).toHaveLength(indexRouteCallCount + chargingMounts.length);
    // Guards against a vacuous pass if discovery or composition breaks.
    expect(registrationCount).toBeGreaterThan(1000);
  });

  it('resolves the handler chain of every route', () => {
    expect(unresolved, 'extend SAMPLE_SEGMENTS so a sample path reaches these routes').toEqual([]);
  });

  it('keeps asset_circuits enforced (meta)', () => {
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.enforced).toBe(true);
    // 8 circuit routes, the device and discovered-asset sub-resources, and the topology
    // interface WAN role.
    expect((ownedByKey.get('asset_circuits') ?? []).length).toBeGreaterThanOrEqual(11);
  });

  it('gates every route an enforced feature owns', () => {
    expect(
      ungated,
      'these routes sit under an enforced feature\'s apiRoutes but run no requireFeature(key) for it: '
        + 'add requireFeature(key) inline on each route (after authentication, before any permission gate)',
    ).toEqual([]);
  });

  it('runs each gate after authentication and before permission checks', () => {
    expect(misordered).toEqual([]);
  });

  it('never runs a feature gate on a route the feature does not own', () => {
    expect(
      leaked,
      'a requireFeature gate reaches routes outside its manifest\'s apiRoutes: attach it inline per route, '
        + 'never with use(\'*\') on a router that shares its mount prefix, or add the path to the manifest',
    ).toEqual([]);
  });

  it('matches every apiRoutes entry to at least one mounted route', () => {
    const stale = MANIFESTS.flatMap((manifest) =>
      manifest.apiRoutes
        .filter((entry) => !registrationPaths.some((path) => underEntry(normaliseRoutePath(path), entry)))
        .map((entry) => `${manifest.key}: ${entry}`),
    );
    expect(stale, 'these apiRoutes entries match no mounted route: fix or remove them').toEqual([]);
  });
});

/**
 * One read and one write request per enforced key, sent through the composed
 * app. `reached` reports whether the route's final handler ran.
 */
interface ProbeRequest {
  method: string;
  path: string;
  body?: unknown;
  reached: () => boolean;
}

const PROBES: Partial<Record<HiddenFeatureKey, { read: ProbeRequest; write: ProbeRequest }>> = {
  asset_circuits: {
    read: { method: 'GET', path: '/api/v1/circuits', reached: () => probe.listCircuitDtos.mock.calls.length > 0 },
    write: {
      method: 'POST',
      path: '/api/v1/circuits',
      body: { providerName: 'Probe Telecom', cid: 'PROBE-1' },
      reached: () => probe.createCircuit.mock.calls.length > 0,
    },
  },
};

async function send(request: ProbeRequest): Promise<{ status: number; body: unknown }> {
  const response = await app.request(request.path, {
    method: request.method,
    headers: request.body === undefined ? undefined : { 'content-type': 'application/json' },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON body: compared as text.
  }
  return { status: response.status, body };
}

describe('feature maturity route behaviour', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('has a probe for every enforced feature', () => {
    expect(ENFORCED.map((manifest) => manifest.key).filter((key) => !PROBES[key])).toEqual([]);
  });

  const cases = ENFORCED.flatMap((manifest) => {
    const probes = PROBES[manifest.key];
    return probes ? [probes.read, probes.write].map((request) => ({ key: manifest.key, request })) : [];
  });

  it.each(cases)('$key: $request.method $request.path is 404 while hidden', async ({ request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const { status, body } = await send(request);
    expect(status).toBe(404);
    expect(body).toEqual({ error: 'Not found' });
    expect(request.reached(), 'the route handler ran while the feature was hidden').toBe(false);
  });

  it.each(cases)('$key: $request.method $request.path reaches its handler while previewed', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', key);
    const { status, body } = await send(request);
    expect({ status, body }).not.toEqual({ status: 404, body: { error: 'Not found' } });
    expect(request.reached(), `${request.method} ${request.path} answered ${status} without reaching its handler`).toBe(true);
  });
});
