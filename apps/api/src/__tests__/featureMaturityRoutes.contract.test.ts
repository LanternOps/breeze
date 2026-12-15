/**
 * CONTRACT TEST — API routes of a hidden feature are gated, and only those.
 *
 * The feature maturity registry (`@breeze/shared` featureMaturity.ts) keeps
 * features marked hidden unavailable unless the operator lists them in
 * BREEZE_PREVIEW_FEATURES. Each hidden feature has an ownership manifest
 * (`@breeze/shared/featureOwnership`) naming the API paths it owns. Once a
 * manifest is `enforced`, every route under those paths must answer exactly
 * like a path no route matches (index.ts `app.notFound`) while the feature is
 * hidden. A route added later under the same prefix, or a gate attached with
 * `use('*')` on a router that shares its prefix with unrelated routes, is easy
 * to miss in review; this test makes both mechanical.
 *
 * How it works (runtime, not a source grep):
 *   1. Compose every router `index.ts` mounts on one app in mount order (same
 *      composition as `writeRoutePermissionGate.contract.test.ts`). 'hono' is
 *      mocked with `routeRegistrationTracking.ts`, which records the
 *      registration call behind each route entry: Hono's own route data cannot
 *      tell a `.use()` middleware from a terminal `.all()` endpoint, nor where
 *      one `.get('/x', ...)` call ends and a second `.get('/x', ...)` begins.
 *   2. For every registration call (`.get()`/.../`.all()`/`.on()`; `.use()` is
 *      middleware), ask Hono's own router which handlers run for a request to
 *      it — the chain production executes. A second registration of the same
 *      method and path is checked on its own and gets no credit for the first
 *      one's gate.
 *   3. A route under an enforced manifest's `apiRoutes` must have a
 *      `requireFeature(key)` handler in that chain, before any permission gate
 *      (so a hidden feature does not reveal itself through a 403). Where it
 *      sits relative to authentication depends on the route group:
 *      - feature-exclusive group (the `apiRoutes` entry is an index.ts mount
 *        path, so its router serves only that feature): the gate runs before
 *        every authentication middleware, so a caller without credentials gets
 *        the same 404 as a path no router owns while the feature is hidden,
 *        and the normal 401 once it is previewed for the whole server
 *        (BREEZE_PREVIEW_FEATURES). A partner-previewable key
 *        (PARTNER_PREVIEWABLE_FEATURE_KEYS) that is not previewed for the
 *        whole server answers like a path no router owns to every caller except one
 *        signed in to a partner it is switched on for (or to one of that
 *        partner's organizations), who then goes through authentication: no
 *        credentials, a token that fails verification, and a partner without
 *        the grant get the same status, body and header names (the check reads
 *        the token quietly, middleware/quietPreviewIdentity.ts);
 *      - a path inside a router shared with visible functionality: the gate
 *        runs after authentication, because that router answers 401 to a
 *        caller without credentials for every path under its prefix, missing
 *        ones included; a 404 there would single the hidden path out.
 *      A route with no authentication middleware (a public callback) must run
 *      the gate first.
 *   4. No route outside a key's `apiRoutes` may carry that key's gate. This is
 *      what catches `use('*', requireFeature(...))` on a router mounted at a
 *      shared prefix, which would 404 every sibling route.
 *   5. Every `apiRoutes` entry, enforced or not, must still match a route, so
 *      ownership cannot point at paths that were renamed away.
 *   6. A behavioural probe sends real requests through the composed app with
 *      authentication mocked to full access: hidden ⇒ the same status and body
 *      (path aside) as a missing sibling path under the same mount, and the
 *      handler is never reached; previewed ⇒ the handler runs. Each probe is
 *      repeated without credentials: hidden ⇒ a feature-exclusive route
 *      answers like a path no router owns, a shared-router route like its
 *      missing sibling; previewed ⇒ 401. For a partner-previewable key, the
 *      probe also switches it on for the caller's partner only (reaches the
 *      handler) and for another partner only (answers like a missing route),
 *      and compares the three refusals above.
 *
 * Fixture tests at the end run the same analysis on tiny apps, proving the
 * `.all()` and duplicate-registration cases are flagged.
 *
 * Plain unit test: no database. Route modules are imported, not served.
 */
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PARTNER_PREVIEWABLE_FEATURE_KEYS, type HiddenFeatureKey } from '@breeze/shared';
import { HIDDEN_FEATURE_OWNERSHIP, type HiddenFeatureOwnership } from '@breeze/shared/featureOwnership';
import { authMiddleware } from '../middleware/auth';
import { agentAuthMiddleware } from '../middleware/agentAuth';
import { apiKeyAuthMiddleware } from '../middleware/apiKeyAuth';
import { bearerTokenAuthMiddleware } from '../middleware/bearerTokenAuth';
import { clientAiAuthMiddleware } from '../middleware/clientAiAuth';
import { helperAuth } from '../middleware/helperAuth';
import { notFoundResponse } from '../middleware/notFoundResponse';
import { partnerApiAuthMiddleware } from '../middleware/partnerApiAuth';
import { partnerServicePrincipalMcpAuthMiddleware } from '../middleware/partnerServicePrincipalMcpAuth';
import { permissionGateLabel } from '../middleware/permissionGate';
import { featureGateKey, requireFeature } from '../middleware/requireFeature';
import { portalAuthMiddleware } from '../routes/portal/auth';
import {
  chargingMounts,
  indexCallsChargingMount,
  indexMounts,
  indexRouteCallCount,
  indexSource,
} from './helpers/indexMounts';
import {
  composeIndexApp,
  groupRegistrations,
  normaliseRoutePath,
  resolveChain,
  unwrap,
  type Handler,
  type RouterRoute,
} from './helpers/routeChains';
import { registrationTag, registrationTrackingActive } from './helpers/routeRegistrationTracking';

// Record the registration call behind every route entry (see routeRegistrationTracking.ts).
vi.mock('hono', async (importOriginal) =>
  (await import('./helpers/routeRegistrationTracking')).trackRouteRegistrations(
    await importOriginal<typeof import('hono')>(),
  ));

// Opt-in routers register their real routes only when enabled, and some read
// the flag at import time, so set it before any route module loads.
// Vitest isolates each test file, so this does not reach other suites.
vi.hoisted(() => {
  process.env.MCP_OAUTH_ENABLED = 'true';
  process.env.SYNTHETIC_TEST_TOKEN ??= 'feature-maturity-routes-contract-token';
});

const probe = vi.hoisted(() => ({
  ORG_ID: '55555555-5555-4555-8555-555555555555',
  USER_ID: '66666666-6666-4666-8666-666666666666',
  /** The probe caller's partner (its organization's owning partner). */
  PARTNER_ID: '88888888-8888-4888-8888-888888888888',
  /** Some other partner. */
  OTHER_PARTNER_ID: '99999999-9999-4999-8999-999999999999',
  /** The only Authorization value the mocked authentication and quiet identity accept. */
  TOKEN: 'Bearer feature-maturity-probe',
  /**
   * A token the quiet identity reads as a member of PARTNER_ID that authentication then refuses
   * (say, the user was disabled after issue): the grant must not let it skip authentication.
   */
  QUIET_ONLY_TOKEN: 'Bearer granted-but-refused-by-authentication',
  /** Preview keys switched on per partner (the stored grants the resolver would read). */
  grants: new Map<string, HiddenFeatureKey[]>(),
  /** Every call into authMiddleware, accepted or not. */
  authCalls: vi.fn(),
  listCircuitDtos: vi.fn(async () => ({ items: [], nextCursor: null })),
  createCircuit: vi.fn(async (orgId: string, body: Record<string, unknown>) => ({ id: '44444444-4444-4444-8444-444444444444', orgId, ...body })),
  // Backup and Cloud Backup handlers resolve the caller's org first; the probe records that call
  // and answers "no org" so the handler stops (400) before it reads the database.
  backupOrgResolved: vi.fn((): string | null => null),
  c2cOrgResolved: vi.fn((): string | null => null),
}));

// Full-access caller for the behavioural probe when the request carries the
// probe's Authorization header; otherwise the real authMiddleware answers (its
// missing-header and failed-verification 401s touch no database). Only authMiddleware is replaced:
// requireScope and requireMfa are the real ones (they read only the auth context
// set here), and requirePermission is the real one too, with its one database
// read (getUserPermissions) answered with a full-access grant below. The
// structural walk only reads handler identity and markers, so it is unaffected:
// every router imports this same mocked module.
vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: async (
      c: { req: { header: (name: string) => string | undefined }; set: (key: string, value: unknown) => void },
      next: () => Promise<void>,
    ) => {
      probe.authCalls();
      if (c.req.header('authorization') !== probe.TOKEN) return actual.authMiddleware(c as never, next as never);
      c.set('auth', {
        user: { id: probe.USER_ID, email: 'probe@example.com', name: 'Probe', isPlatformAdmin: false },
        token: { sub: probe.USER_ID, scope: 'organization', type: 'access', mfa: true },
        scope: 'organization',
        partnerId: probe.PARTNER_ID,
        orgId: probe.ORG_ID,
        accessibleOrgIds: [probe.ORG_ID],
        orgCondition: () => undefined,
        canAccessOrg: (orgId: string) => orgId === probe.ORG_ID,
      });
      await next();
    },
  };
});
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: [{ resource: '*', action: '*' }],
    partnerId: null,
    orgId: probe.ORG_ID,
    roleId: 'probe',
    scope: 'organization',
  })),
}));
// The quiet token read on a feature-exclusive router: the probe token is a member of
// probe.PARTNER_ID; anything else (no header, a token that fails verification) is nobody.
// Its own verification is pinned by middleware/quietPreviewIdentity.test.ts.
vi.mock('../middleware/quietPreviewIdentity', () => ({
  quietPreviewPartnerId: vi.fn(async (c: { req: { header: (name: string) => string | undefined } }) =>
    c.req.header('authorization') === probe.TOKEN || c.req.header('authorization') === probe.QUIET_ONLY_TOKEN
      ? probe.PARTNER_ID
      : null),
}));
// The resolver without its database read: server-wide keys ∪ the partner's grants, filtered by
// the real PARTNER_PREVIEWABLE_FEATURE_KEYS. previewPartnerIdForAuth stays the real one.
vi.mock('../services/partnerFeaturePreviews', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/partnerFeaturePreviews')>();
  const { previewedFeatureKeys } = await import('../services/featureMaturity');
  const { effectivePreviewKeys } = await import('@breeze/shared');
  return {
    ...actual,
    previewKeysForPartner: vi.fn(async (partnerId: string | null) =>
      effectivePreviewKeys(previewedFeatureKeys(), partnerId === null ? [] : probe.grants.get(partnerId) ?? [])),
  };
});
vi.mock('../services/circuits', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listCircuitDtos: probe.listCircuitDtos,
  createCircuit: probe.createCircuit,
}));
vi.mock('../routes/backup/helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveScopedOrgId: probe.backupOrgResolved,
}));
vi.mock('../routes/c2c/helpers', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveScopedOrgId: probe.c2cOrgResolved,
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

function ownerIn(manifests: HiddenFeatureOwnership[], path: string): HiddenFeatureOwnership | undefined {
  const normalised = normaliseRoutePath(path);
  return manifests.find((manifest) => manifest.apiRoutes.some((entry) => underEntry(normalised, entry)));
}

interface Findings {
  registrationKeys: string[];
  registrationPaths: string[];
  /** The last entry of every registration: the endpoint a request is answered by. */
  endpoints: Set<RouterRoute>;
  unresolved: string[];
  ownedByKey: Map<HiddenFeatureKey, string[]>;
  ungated: string[];
  misordered: string[];
  leaked: string[];
}

/** Full paths of the routers index.ts mounts (`api` mounts sit under /api/v1), normalised. */
function mountFullPaths(mounts: readonly { owner: 'api' | 'app'; path: string }[]): Set<string> {
  return new Set(mounts.map((mount) => {
    const full = `${mount.owner === 'api' ? '/api/v1' : ''}${mount.path === '/' ? '' : mount.path}`;
    return normaliseRoutePath(full === '' ? '/' : full);
  }));
}

/**
 * True when `path` lies under an `apiRoutes` entry that is itself a mount path: the router
 * mounted there exists only for the feature, so its gate runs before authentication.
 */
function inExclusiveGroup(manifest: HiddenFeatureOwnership, path: string, mountPaths: ReadonlySet<string>): boolean {
  const normalised = normaliseRoutePath(path);
  return manifest.apiRoutes.some((entry) => mountPaths.has(normaliseRoutePath(entry)) && underEntry(normalised, entry));
}

/** Steps 2–4 of the header, for any app. `mountOf` labels a registration by its first entry. */
function analyse(
  target: Hono,
  manifests: HiddenFeatureOwnership[],
  mountOf: (index: number) => string,
  mountPaths: ReadonlySet<string> = new Set(),
): Findings {
  const registrations = groupRegistrations(target.routes);
  const findings: Findings = {
    registrationKeys: registrations.map((registration) => registration.key),
    registrationPaths: registrations.map((registration) => registration.path),
    endpoints: new Set(registrations.map((registration) => registration.last)),
    unresolved: [],
    ownedByKey: new Map(),
    ungated: [],
    misordered: [],
    leaked: [],
  };

  for (const registration of registrations) {
    const label = `${registration.key} (${mountOf(registration.firstIndex)})`;
    const chain = resolveChain(target, registration);
    if (!chain) {
      findings.unresolved.push(label);
      continue;
    }
    const handlers = chain.map((handler: Handler) => unwrap(handler));
    const owner = ownerIn(manifests, registration.path);
    if (owner) findings.ownedByKey.set(owner.key, [...(findings.ownedByKey.get(owner.key) ?? []), registration.key]);

    // Leakage: any feature gate here must belong to this route's owner.
    for (const handler of handlers) {
      const key = featureGateKey(handler);
      if (key !== undefined && key !== owner?.key) findings.leaked.push(`${label} runs requireFeature('${key}')`);
    }

    if (!owner?.enforced) continue;
    const gateIndex = handlers.findIndex((handler) => featureGateKey(handler) === owner.key);
    if (gateIndex < 0) {
      findings.ungated.push(label);
      continue;
    }
    const firstAuthIndex = handlers.findIndex((handler) => AUTH_GATES.has(handler));
    const lastAuthIndex = handlers.reduce((last, handler, i) => (AUTH_GATES.has(handler) ? i : last), -1);
    const firstPermissionIndex = handlers.findIndex((handler) => permissionGateLabel(handler) !== undefined);
    if (lastAuthIndex < 0 && gateIndex !== 0) {
      findings.misordered.push(`${label}: public route, requireFeature must be the first handler (is #${gateIndex})`);
    } else if (inExclusiveGroup(owner, registration.path, mountPaths)) {
      if (firstAuthIndex >= 0 && gateIndex > firstAuthIndex) {
        findings.misordered.push(
          `${label}: feature-exclusive group, requireFeature (#${gateIndex}) must run before authentication (#${firstAuthIndex})`,
        );
      }
    } else if (lastAuthIndex >= 0 && gateIndex < lastAuthIndex) {
      findings.misordered.push(`${label}: requireFeature (#${gateIndex}) runs before authentication (#${lastAuthIndex})`);
    }
    if (firstPermissionIndex >= 0 && gateIndex > firstPermissionIndex) {
      findings.misordered.push(`${label}: requireFeature (#${gateIndex}) runs after a permission gate (#${firstPermissionIndex})`);
    }
  }
  for (const list of [findings.unresolved, findings.ungated, findings.misordered, findings.leaked]) list.sort();
  return findings;
}

let app: Hono;
let findings: Findings;
let untracked: string[] = [];
let mountPaths: Set<string> = new Set();

beforeAll(async () => {
  const composed = await composeIndexApp();
  app = composed.app;
  // index.ts answers an unmatched path with this handler (asserted below).
  app.notFound(notFoundResponse);
  untracked = app.routes
    .map((route, i) => ({ route, i }))
    .filter(({ route }) => !registrationTag(route))
    .map(({ route, i }) => `${route.method} ${route.path} (${composed.routeMounts[i]?.expression ?? '?'})`);
  mountPaths = mountFullPaths(indexMounts);
  findings = analyse(app, MANIFESTS, (index) => composed.routeMounts[index]?.expression ?? '?', mountPaths);
}, 300_000); // Cold imports of every route module traverse the whole service graph.

describe('feature maturity route ownership contract', () => {
  it('discovers every index.ts mount and a realistic number of routes', () => {
    expect(indexCallsChargingMount).toBe(true);
    expect(indexMounts).toHaveLength(indexRouteCallCount + chargingMounts.length);
    // Guards against a vacuous pass if discovery or composition breaks.
    expect(findings.registrationKeys.length).toBeGreaterThan(1000);
  });

  it('knows the registration call behind every route entry', () => {
    expect(registrationTrackingActive()).toBe(true);
    expect(
      untracked,
      'these entries were not added through a tracked Hono (a basePath() clone, or another copy of hono): '
        + 'the walk cannot tell a .use() from an .all() or split repeated registrations for them',
    ).toEqual([]);
  });

  it('checks terminal .all() handlers as routes', () => {
    // index.ts mounts routers with `.all()` endpoints (oauth, trust page, tunnel); the walk must see them,
    // and must not mistake the hundreds of `.use()` entries (also method ALL) for routes.
    const allKeys = findings.registrationKeys.filter((key) => key.startsWith('ALL '));
    expect(allKeys).toContain('ALL /api/v1/tunnel-http/:tunnelId/*');
    expect(allKeys).toContain('ALL /oauth/*');
    expect(allKeys.length).toBeLessThan(app.routes.filter((route) => route.method === 'ALL').length / 4);
  });

  it('resolves the handler chain of every route', () => {
    expect(findings.unresolved, 'extend SAMPLE_SEGMENTS so a sample path reaches these routes').toEqual([]);
  });

  it('keeps asset_circuits enforced (meta)', () => {
    expect(HIDDEN_FEATURE_OWNERSHIP.asset_circuits.enforced).toBe(true);
    // 8 circuit routes, the device and discovered-asset sub-resources, and the topology
    // interface WAN role.
    expect((findings.ownedByKey.get('asset_circuits') ?? []).length).toBeGreaterThanOrEqual(11);
  });

  it('gates every route an enforced feature owns', () => {
    expect(
      findings.ungated,
      'these routes sit under an enforced feature\'s apiRoutes but run no requireFeature(key) for it: '
        + 'add requireFeature(key) inline on each route (after authentication, before any permission gate)',
    ).toEqual([]);
  });

  it('runs each gate before permission checks, and before or after authentication by route group', () => {
    expect(findings.misordered).toEqual([]);
  });

  it('treats exactly the whole-router groups as feature-exclusive (meta)', () => {
    const exclusive = MANIFESTS.flatMap((manifest) =>
      manifest.apiRoutes
        .filter((entry) => inExclusiveGroup(manifest, entry, mountPaths))
        .map((entry) => `${manifest.key}: ${entry}`),
    ).sort();
    expect(exclusive).toEqual(['asset_circuits: /api/v1/circuits', 'c2c_backup: /api/v1/c2c']);
  });

  it('never runs a feature gate on a route the feature does not own', () => {
    expect(
      findings.leaked,
      'a requireFeature gate reaches routes outside its manifest\'s apiRoutes: attach it inline per route, '
        + 'never with use(\'*\') on a router that shares its mount prefix, or add the path to the manifest',
    ).toEqual([]);
  });

  it('matches every apiRoutes entry to at least one mounted route', () => {
    const stale = MANIFESTS.flatMap((manifest) =>
      manifest.apiRoutes
        .filter((entry) => !findings.registrationPaths.some((path) => underEntry(normaliseRoutePath(path), entry)))
        .map((entry) => `${manifest.key}: ${entry}`),
    );
    expect(stale, 'these apiRoutes entries match no mounted route: fix or remove them').toEqual([]);
  });
});

/**
 * One read and one write request per enforced key, sent through the composed
 * app. `reached` reports whether the route's final handler ran. `missing` is a
 * sibling path under the same mount that no route matches (checked below).
 */
interface ProbeRequest {
  method: string;
  path: string;
  missing: string;
  body?: unknown;
  reached: () => boolean;
}

const PROBE_UUID = '77777777-7777-4777-8777-777777777777';

const PROBES: Partial<Record<HiddenFeatureKey, { read: ProbeRequest; write: ProbeRequest }>> = {
  asset_circuits: {
    read: {
      method: 'GET',
      path: '/api/v1/circuits',
      missing: '/api/v1/circuits/__no_such_route__/probe',
      reached: () => probe.listCircuitDtos.mock.calls.length > 0,
    },
    write: {
      method: 'POST',
      path: '/api/v1/circuits',
      missing: '/api/v1/circuits/__no_such_route__/probe',
      body: { providerName: 'Probe Telecom', cid: 'PROBE-1' },
      reached: () => probe.createCircuit.mock.calls.length > 0,
    },
  },
  c2c_backup: {
    read: {
      method: 'GET',
      path: '/api/v1/c2c/connections',
      missing: '/api/v1/c2c/__no_such_route__/probe',
      reached: () => probe.c2cOrgResolved.mock.calls.length > 0,
    },
    write: {
      method: 'POST',
      path: `/api/v1/c2c/configs/${PROBE_UUID}/run`,
      missing: '/api/v1/c2c/__no_such_route__/probe',
      reached: () => probe.c2cOrgResolved.mock.calls.length > 0,
    },
  },
  backup_client_encryption: {
    read: {
      method: 'GET',
      path: '/api/v1/backup/encryption/keys',
      missing: '/api/v1/backup/encryption/__no_such_route__/probe',
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
    write: {
      method: 'POST',
      path: '/api/v1/backup/encryption/keys',
      missing: '/api/v1/backup/encryption/__no_such_route__/probe',
      body: { name: 'Probe key', encryptedPrivateKey: 'probe-encrypted-private-key', keyHash: 'probe-key-hash-0001' },
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
  },
  backup_instant_boot: {
    read: {
      method: 'GET',
      path: '/api/v1/backup/restore/instant-boot/active',
      missing: '/api/v1/backup/__no_such_route__/probe',
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
    write: {
      method: 'POST',
      path: '/api/v1/backup/restore/instant-boot',
      missing: '/api/v1/backup/__no_such_route__/probe',
      body: { snapshotId: PROBE_UUID, targetDeviceId: PROBE_UUID, vmName: 'Probe VM' },
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
  },
  // Owns no route: POST /backup/restore/as-vm also serves the rebuild engine, so the handler
  // refuses the Hyper-V engine itself. Both probes are that request, engine defaulted and explicit.
  backup_vm_restore_new: {
    read: {
      method: 'POST',
      path: '/api/v1/backup/restore/as-vm',
      missing: '/api/v1/backup/__no_such_route__/probe',
      body: { snapshotId: PROBE_UUID, targetDeviceId: PROBE_UUID, hypervisor: 'hyperv', vmName: 'Probe VM' },
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
    write: {
      method: 'POST',
      path: '/api/v1/backup/restore/as-vm',
      missing: '/api/v1/backup/__no_such_route__/probe',
      body: { engine: 'hyperv', snapshotId: PROBE_UUID, targetDeviceId: PROBE_UUID, hypervisor: 'hyperv', vmName: 'Probe VM' },
      reached: () => probe.backupOrgResolved.mock.calls.length > 0,
    },
  },
};

/** A path no router owns: what a caller without credentials gets for an unknown address. */
const UNMOUNTED_PATH = '/api/v1/__no_such_route__/probe';

interface ProbeResponse {
  status: number;
  body: unknown;
  /** Response header names, sorted. */
  headerNames: string[];
}

/** An Authorization header that fails verification. */
const BAD_TOKEN = 'Bearer not-a-valid-token';

async function send(
  request: Pick<ProbeRequest, 'method' | 'path' | 'body'>,
  path = request.path,
  { signedIn = true, authorization }: { signedIn?: boolean; authorization?: string } = {},
): Promise<ProbeResponse> {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers.authorization = authorization;
  else if (signedIn) headers.authorization = probe.TOKEN;
  if (request.body !== undefined) headers['content-type'] = 'application/json';
  const response = await app.request(path, {
    method: request.method,
    headers,
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON body: compared as text.
  }
  return { status: response.status, body, headerNames: [...response.headers.keys()].sort() };
}

/** Status and body, with an echoed request path (the not-found body's `path`) written as a placeholder. */
function withoutPath(response: ProbeResponse, path: string): { status: number; body: unknown } {
  const { body } = response;
  if (body && typeof body === 'object' && (body as { path?: unknown }).path === path) {
    return { status: response.status, body: { ...body, path: '<request path>' } };
  }
  return { status: response.status, body };
}

/** Status, body (path aside) and header names: everything a caller can compare. */
function observable(response: ProbeResponse, path: string) {
  return { ...withoutPath(response, path), headerNames: response.headerNames };
}

describe('feature maturity route behaviour', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    probe.grants.clear();
  });

  it('registers the same not-found handler as index.ts', () => {
    expect(indexSource).toMatch(/\bapp\.notFound\(notFoundResponse\);/);
  });

  // A feature that owns no API route has nothing to probe; every enforced feature that owns one needs a probe.
  const keysMissingProbe = (
    manifests: readonly { key: HiddenFeatureKey; apiRoutes: readonly string[] }[],
    probes: Partial<Record<HiddenFeatureKey, unknown>>,
  ) => manifests.filter((manifest) => manifest.apiRoutes.length > 0).map((manifest) => manifest.key).filter((key) => !probes[key]);

  it('has a probe for every enforced feature that owns an API route', () => {
    expect(keysMissingProbe(ENFORCED, PROBES)).toEqual([]);
  });

  it('still fails an enforced manifest that owns a route and has no probe', () => {
    const synthetic = [
      { key: 'device_compare' as const, apiRoutes: ['/api/v1/devices/compare'] },
      { key: 'session_recording' as const, apiRoutes: [] },
    ];
    expect(keysMissingProbe(synthetic, {})).toEqual(['device_compare']);
  });

  const cases = ENFORCED.flatMap((manifest) => {
    const probes = PROBES[manifest.key];
    return probes ? [probes.read, probes.write].map((request) => ({ key: manifest.key, request })) : [];
  });

  it.each(cases)('$key: $request.method $request.missing matches no route', ({ request }) => {
    const [matches] = app.router.match(request.method, request.missing) as unknown as [[[unknown, RouterRoute], unknown][]];
    const endpoints = matches.filter(([[, route]]) => findings.endpoints.has(route)).map(([[, route]]) => `${route.method} ${route.path}`);
    expect(endpoints, 'pick a missing path no registration answers').toEqual([]);
  });

  it.each(cases)('$key: $request.method $request.path answers like a missing route while hidden', async ({ request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    const hidden = await send(request);
    const missing = await send(request, request.missing);
    expect(missing.status).toBe(404);
    expect(withoutPath(hidden, request.path)).toEqual(withoutPath(missing, request.missing));
    expect(request.reached(), 'the route handler ran while the feature was hidden').toBe(false);
  });

  it('answers a request without credentials for a path no router owns with 404', async () => {
    const missing = await send({ method: 'GET', path: UNMOUNTED_PATH }, UNMOUNTED_PATH, { signedIn: false });
    expect(missing.status).toBe(404);
  });

  it.each(cases)('$key: $request.method $request.path without credentials answers like a missing route while hidden', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    // Feature-exclusive group: like a path no router owns. Shared router: like its missing
    // sibling, which that router's authentication answers (401) for every path under its prefix.
    const exclusive = inExclusiveGroup(HIDDEN_FEATURE_OWNERSHIP[key], request.path, mountPaths);
    const reference = exclusive ? UNMOUNTED_PATH : request.missing;
    const hidden = await send(request, request.path, { signedIn: false });
    const missing = await send(request, reference, { signedIn: false });
    expect(hidden.status).toBe(exclusive ? 404 : 401);
    expect(withoutPath(hidden, request.path)).toEqual(withoutPath(missing, reference));
    expect(request.reached(), 'the route handler ran without credentials').toBe(false);
  });

  it.each(cases)('$key: $request.method $request.path without credentials answers 401 while previewed', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', key);
    const previewed = await send(request, request.path, { signedIn: false });
    expect(previewed.status).toBe(401);
    expect(request.reached(), 'the route handler ran without credentials').toBe(false);
  });

  it.each(cases)('$key: $request.method $request.path reaches its handler while previewed', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', key);
    const previewed = await send(request);
    const missing = await send(request, request.missing);
    expect(withoutPath(previewed, request.path)).not.toEqual(withoutPath(missing, request.missing));
    expect(request.reached(), `${request.method} ${request.path} answered ${previewed.status} without reaching its handler`).toBe(true);
  });

  // Preview features per partner: the key is off for the whole server and on for one partner.
  const partnerCases = cases.filter(({ key }) => PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key));

  it('asset_circuits is partner-previewable and keeps its probes (meta)', () => {
    expect(PARTNER_PREVIEWABLE_FEATURE_KEYS).toContain('asset_circuits');
    expect(partnerCases.map(({ key, request }) => `${key} ${request.method} ${request.path}`)).toEqual(
      expect.arrayContaining(['asset_circuits GET /api/v1/circuits', 'asset_circuits POST /api/v1/circuits']),
    );
  });

  it.each(partnerCases)('$key: $request.method $request.path granted to the caller\'s partner only: reaches its handler', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    probe.grants.set(probe.PARTNER_ID, [key]);
    const granted = await send(request);
    const missing = await send(request, request.missing);
    expect(withoutPath(granted, request.path)).not.toEqual(withoutPath(missing, request.missing));
    expect(request.reached(), `${request.method} ${request.path} answered ${granted.status} without reaching its handler`).toBe(true);
  });

  it.each(partnerCases)('$key: $request.method $request.path granted to the caller\'s partner: authentication still decides', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    probe.grants.set(probe.PARTNER_ID, [key]);
    const refused = await send(request, request.path, { authorization: probe.QUIET_ONLY_TOKEN });
    expect(refused.status).toBe(401);
    expect(probe.authCalls).toHaveBeenCalled();
    expect(request.reached(), 'the route handler ran for a token authentication refused').toBe(false);
  });

  it.each(partnerCases)('$key: $request.method $request.path granted to another partner only: answers like a missing route', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    probe.grants.set(probe.OTHER_PARTNER_ID, [key]);
    const refused = await send(request);
    const missing = await send(request, request.missing);
    expect(missing.status).toBe(404);
    expect(withoutPath(refused, request.path)).toEqual(withoutPath(missing, request.missing));
    expect(request.reached(), 'the route handler ran for a partner without the grant').toBe(false);
  });

  it.each(partnerCases)(
    '$key: $request.method $request.path granted to a partner: no credentials and a token that fails verification answer like a path no router owns (feature-only router) or like the missing sibling (shared router)',
    async ({ key, request }) => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      probe.grants.set(probe.OTHER_PARTNER_ID, [key]);
      const exclusive = inExclusiveGroup(HIDDEN_FEATURE_OWNERSHIP[key], request.path, mountPaths);
      const reference = exclusive ? UNMOUNTED_PATH : request.missing;
      for (const authorization of [undefined, BAD_TOKEN]) {
        const label = authorization ?? 'no credentials';
        const refused = await send(request, request.path, { signedIn: false, authorization });
        const missing = await send(request, reference, { signedIn: false, authorization });
        expect(refused.status, label).toBe(exclusive ? 404 : 401);
        expect(observable(refused, request.path), label).toEqual(observable(missing, reference));
      }
      expect(request.reached(), 'the route handler ran for a caller without valid credentials').toBe(false);
    },
  );

  it.each(partnerCases)('$key: $request.method $request.path the three refusals carry identical status, body and header names', async ({ key, request }) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    probe.grants.set(probe.OTHER_PARTNER_ID, [key]);
    const exclusive = inExclusiveGroup(HIDDEN_FEATURE_OWNERSHIP[key], request.path, mountPaths);
    const noCredentials = await send(request, request.path, { signedIn: false });
    const badToken = await send(request, request.path, { authorization: BAD_TOKEN });
    const ungranted = await send(request);
    if (exclusive) {
      // Before authentication: indistinguishable from each other and from an address no router owns.
      const unmounted = await send(request, UNMOUNTED_PATH, { signedIn: false });
      expect(observable(noCredentials, request.path)).toEqual(observable(unmounted, UNMOUNTED_PATH));
      expect(observable(badToken, request.path)).toEqual(observable(noCredentials, request.path));
      expect(observable(ungranted, request.path)).toEqual(observable(noCredentials, request.path));
      // The check refused all three before authentication ran.
      expect(probe.authCalls).not.toHaveBeenCalled();
    } else {
      // After authentication: each refusal matches the missing sibling for the same caller.
      const refusals: Array<[ProbeResponse, { signedIn?: boolean; authorization?: string }]> = [
        [noCredentials, { signedIn: false }],
        [badToken, { authorization: BAD_TOKEN }],
        [ungranted, {}],
      ];
      for (const [response, options] of refusals) {
        expect(observable(response, request.path)).toEqual(observable(await send(request, request.missing, options), request.missing));
      }
    }
    expect(request.reached(), 'the route handler ran for a refused caller').toBe(false);
  });
});

/** The analysis above, run on a tiny app whose `/fixture/x` paths belong to an enforced asset_circuits. */
describe('route walk fixtures', () => {
  const FIXTURE_MANIFESTS: HiddenFeatureOwnership[] = [
    { ...HIDDEN_FEATURE_OWNERSHIP.asset_circuits, enforced: true, apiRoutes: ['/fixture/x'] },
  ];
  const ok = (c: Context) => c.json({ ok: true });
  const ok2 = (c: Context) => c.json({ ok: 2 });
  const passThrough: MiddlewareHandler = async (_c, next) => next();

  function fixture(build: (target: Hono) => void): Findings {
    const target = new Hono();
    build(target);
    return analyse(target, FIXTURE_MANIFESTS, () => 'fixture');
  }

  it('flags a terminal .all() handler under an owned prefix that runs no gate', () => {
    const result = fixture((target) => {
      target.all('/fixture/x/*', ok);
    });
    expect(result.ungated).toEqual(['ALL /fixture/x/* (fixture)']);
    expect(result.registrationKeys).toEqual(['ALL /fixture/x/*']);
  });

  it('passes a gated .all() handler, and never treats .use() middleware as a route', () => {
    const result = fixture((target) => {
      target.use('/fixture/x/*', passThrough);
      target.all('/fixture/x/*', requireFeature('asset_circuits'), ok);
      target.use('/fixture/x', passThrough);
      target.get('/fixture/x', requireFeature('asset_circuits'), ok);
    });
    expect(result.registrationKeys).toEqual(['ALL /fixture/x/*', 'GET /fixture/x']);
    expect(result.unresolved).toEqual([]);
    expect(result.ungated).toEqual([]);
  });

  it('flags an ungated second registration of a gated method and path', () => {
    const result = fixture((target) => {
      target.get('/fixture/x', requireFeature('asset_circuits'), ok);
      target.get('/fixture/x', ok2);
    });
    expect(result.ungated).toEqual(['GET /fixture/x (fixture)']);
    expect(result.registrationKeys).toEqual(['GET /fixture/x', 'GET /fixture/x']);
  });

  it('does not credit a route with the gate of an .all() endpoint on the same path', () => {
    const result = fixture((target) => {
      target.all('/fixture/x', requireFeature('asset_circuits'), ok);
      target.get('/fixture/x', ok2);
    });
    expect(result.ungated).toEqual(['GET /fixture/x (fixture)']);
  });

  it('passes one gated registration per method and path', () => {
    const result = fixture((target) => {
      target.get('/fixture/x', requireFeature('asset_circuits'), ok);
      target.post('/fixture/x', requireFeature('asset_circuits'), ok);
    });
    expect(result.registrationKeys).toEqual(['GET /fixture/x', 'POST /fixture/x']);
    expect(result.ungated).toEqual([]);
  });
});
