import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import type { ExtensionManifestV1 } from '@breeze/extension-sdk';

import { agentAuthMiddleware } from '../middleware/agentAuth';
import { authMiddleware, hasSatisfiedMfa } from '../middleware/auth';
import { helperAuth } from '../middleware/helperAuth';
import { requireAgentRole } from '../middleware/requireAgentRole';
import { getUserPermissions, hasPermission } from '../services/permissions';
import type { ExtensionRequestAuthorization } from '@breeze/extension-sdk';
import { recordExtensionRequest } from './metrics';
import type {
  ExtensionContributionRegistry,
  StagedExtensionContributions,
} from './contributionRegistry';

type LoaderAuthKind = 'user' | 'agent' | 'helper';
const LOADER_AUTH_KIND = 'extensionLoaderAuthKind';

declare module 'hono' {
  interface ContextVariableMap {
    extensionAuthorization: ExtensionRequestAuthorization;
  }
}

/**
 * Resolve product RBAC once at the host boundary and expose only decisions to
 * the extension. Tenant reachability remains a separate, outer ceiling.
 */
async function loadExtensionAuthorization(
  c: Context,
  next: () => Promise<void>,
): Promise<void> {
  const auth = c.get('auth');
  if (!auth) {
    c.res = c.json({ error: 'Not authenticated' }, 401);
    return;
  }

  if (auth.scope === 'system') {
    if (!auth.user.isPlatformAdmin) {
      c.res = c.json({ error: 'Permission denied' }, 403);
      return;
    }
    c.set('extensionAuthorization', {
      hasPermission: () => true,
      mfaSatisfied: hasSatisfiedMfa(auth),
    });
    return next();
  }

  const userPermissions = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId ?? undefined,
    orgId: auth.orgId ?? undefined,
  });
  if (!userPermissions) {
    c.res = c.json({ error: 'Permission denied' }, 403);
    return;
  }

  // `mfaSatisfied` crosses a trust boundary into extension code: it means the
  // session satisfies the tenant's effective MFA policy (see requireMfa()),
  // NOT that a second factor was presented. An extension needing a proven
  // fresh factor must not treat this flag as one.
  c.set('extensionAuthorization', {
    hasPermission: (resource, action) =>
      hasPermission(userPermissions, resource, action),
    mfaSatisfied: hasSatisfiedMfa(auth),
    ...(userPermissions.allowedSiteIds === undefined
      ? {}
      : { allowedSiteIds: userPermissions.allowedSiteIds }),
  });
  return next();
}

function skipIfLoaderAuthed(
  inner: MiddlewareHandler,
  kind: LoaderAuthKind,
): MiddlewareHandler {
  return (c, next) => {
    if (c.get(LOADER_AUTH_KIND) === kind) return next();
    return inner(c, next);
  };
}

/**
 * Extension agent paths serve the main agent only, with the answer core agent
 * routes give through requireAgentRole. Called inside agent auth and on every
 * later pass, so a pass that skips authentication still checks the role.
 */
async function admitMainAgentOnly(c: Context, next: () => Promise<void>): Promise<void> {
  let admitted = false;
  const refused = await requireAgentRole(c, async () => {
    admitted = true;
    await next();
  });
  if (!admitted && refused) c.res = refused;
}

export const legacyExtensionAuthMiddleware = skipIfLoaderAuthed(authMiddleware, 'user');
export const legacyExtensionAgentAuthMiddleware = skipIfLoaderAuthed(agentAuthMiddleware, 'agent');
export const legacyExtensionHelperAuthMiddleware = skipIfLoaderAuthed(helperAuth, 'helper');

/**
 * `helperRoutes` is a legacy-manifest flag the loader carries on the staged
 * manifest for this guard; it is not part of the v1 wire schema yet (see the
 * TODO in packages/extension-sdk/src/manifest.ts).
 */
type GatewayManifest = Pick<ExtensionManifestV1, 'publicRoutes'> & { helperRoutes?: boolean };

/**
 * Default-deny auth selection for an extension namespace.
 *
 * Agent paths always use agent auth, even if a malformed/unvalidated manifest
 * attempts to list one as public. Exact/prefix public declarations are the only
 * paths that may skip user auth; every other path uses user auth.
 */
export function buildExtensionAuthGuard(
  mountPrefix: string,
  manifest: GatewayManifest,
): MiddlewareHandler {
  const publicExact = new Set<string>();
  const publicPrefixes: string[] = [];
  for (const route of manifest.publicRoutes ?? []) {
    if (route.endsWith('/*')) {
      publicPrefixes.push(route.slice(0, -1));
    } else {
      publicExact.add(route);
    }
  }

  return (c, next) => {
    const relativePath = c.req.path.slice(mountPrefix.length) || '/';
    if (relativePath === '/agent' || relativePath.startsWith('/agent/')) {
      // Serving another credential (the watchdog) here would need a new manifest flag and its own check.
      if (c.get(LOADER_AUTH_KIND) === 'agent') return admitMainAgentOnly(c, next);
      c.set(LOADER_AUTH_KIND, 'agent');
      return agentAuthMiddleware(c, () => admitMainAgentOnly(c, next));
    }
    if (
      manifest.helperRoutes
      && (relativePath === '/helper' || relativePath.startsWith('/helper/'))
    ) {
      // Before the publicRoutes check — helper paths can never be public.
      if (c.get(LOADER_AUTH_KIND) === 'helper') return next();
      c.set(LOADER_AUTH_KIND, 'helper');
      return helperAuth(c, next);
    }
    if (
      publicExact.has(relativePath)
      || publicPrefixes.some((prefix) => relativePath.startsWith(prefix))
    ) {
      return next();
    }
    c.set(LOADER_AUTH_KIND, 'user');
    return authMiddleware(c, () => loadExtensionAuthorization(c, next));
  };
}

/**
 * The single label every request that did not reach one of the extension's own
 * registered route patterns collapses to (unmatched path, 404, a 401/403 from
 * the auth guard, a rate-limit rejection, …).
 */
export const EXTENSION_ROUTE_LABEL_OTHER = 'other';
/** The single label used for a 503 emitted before any wrapper dispatch. */
export const EXTENSION_ROUTE_LABEL_UNAVAILABLE = 'unavailable';

/**
 * Retry-After on the 503 for a registered extension that is disabled or
 * withdrawn (#12713). Re-enabling it is an operator action, so a caller gains
 * nothing by asking again within the minute; without the hint the workspace
 * index agent loop re-ran full agent auth and the enabled check every minute.
 * Thirty minutes matches the Go agent's no-hint minimum
 * (`unavailableBackoffMin` in agent/internal/workspaceindex/loop.go); keep
 * them in step. The agent adds up to 10% jitter to the hint.
 *
 * An unknown extension name gets the plain 503: that is a request for
 * something this build does not serve, not a state an operator flips.
 */
export const EXTENSION_UNAVAILABLE_RETRY_AFTER_SECONDS = 1800;

function extensionDisabled(c: Context): Response {
  c.header('Retry-After', String(EXTENSION_UNAVAILABLE_RETRY_AFTER_SECONDS));
  return c.json({ error: 'extension unavailable' }, 503);
}

/**
 * Bounded `route` metric label resolution for one snapshot wrapper.
 *
 * The label is NEVER derived from the request URL. It is looked up in a map
 * sealed at wrapper-construction time from the route PATTERNS the extension's
 * sealed route app actually registered (`/items/:id`, not `/items/42`), so the
 * label set is `registeredPatterns ∪ {'other'}` — finite, fixed by the bundle,
 * and not influenceable by a caller. An unauthenticated attacker hammering
 * random paths only ever increments the single `other` series.
 *
 * The matched pattern is read from Hono's own router via `c.req.routePath`
 * inside the wrapper (compose sets `routeIndex` per executed handler and never
 * restores it, so after `await next()` it points at the deepest handler that
 * ran). Results are handed back to the dispatcher through a WeakMap keyed by
 * the raw Request — the same instance `wrapper.fetch()` receives — which keeps
 * this concurrency-safe without threading state through Hono's env.
 */
class RouteLabeler {
  readonly #mountPrefix: string;
  readonly #patterns = new Map<string, string>();
  readonly #captured = new WeakMap<Request, string>();

  constructor(mountPrefix: string) {
    this.#mountPrefix = mountPrefix;
  }

  /** Registered first so its `await next()` wraps every downstream handler. */
  readonly middleware: MiddlewareHandler = async (c, next) => {
    try {
      await next();
    } finally {
      this.#captured.set(c.req.raw, this.#resolve(c));
    }
  };

  /** Freeze the allowed pattern set from the routes composed after `fromIndex`. */
  seal(wrapper: Hono, fromIndex: number): void {
    for (const route of wrapper.routes.slice(fromIndex)) {
      if (this.#patterns.has(route.path)) continue;
      this.#patterns.set(route.path, route.path.slice(this.#mountPrefix.length) || '/');
    }
  }

  labelFor(raw: Request): string {
    return this.#captured.get(raw) ?? EXTENSION_ROUTE_LABEL_OTHER;
  }

  #resolve(c: Context): string {
    let matched: string | undefined;
    try {
      matched = c.req.routePath;
    } catch {
      matched = undefined;
    }
    if (matched === undefined) return EXTENSION_ROUTE_LABEL_OTHER;
    return this.#patterns.get(matched) ?? EXTENSION_ROUTE_LABEL_OTHER;
  }
}

/** A snapshot's Hono wrapper plus its bounded route-label resolver. */
interface SnapshotWrapper {
  readonly app: Hono;
  readonly labeler: RouteLabeler;
}

function createSnapshotWrapper(
  active: StagedExtensionContributions,
  mountPrefix: string,
): SnapshotWrapper {
  const wrapper = new Hono();
  const labeler = new RouteLabeler(mountPrefix);
  wrapper.use('*', labeler.middleware);
  wrapper.use('*', buildExtensionAuthGuard(mountPrefix, active.manifest));
  const beforeCompose = wrapper.routes.length;
  active.routeApp?.composeInto(wrapper, mountPrefix);
  labeler.seal(wrapper, beforeCompose);
  wrapper.notFound((c) => c.json({ error: 'not found' }, 404));
  wrapper.onError((error) => {
    throw error;
  });
  return { app: wrapper, labeler };
}

/**
 * Reads `installed_extensions.enabled` inside a system DB context that is
 * already held (#13615): agent auth runs it in its device lookup transaction.
 */
export type ReadEnabledInAgentLookup = (name: string) => Promise<boolean>;

/**
 * The enabled decision for an agent request, after agent auth passed.
 * Uses the read agent auth ran in its lookup transaction when there is one;
 * otherwise (no read supplied, or a caller path that did not go through the
 * lookup) falls back to the separate `isEnabled` read. A failed lookup read is
 * rethrown here, the point where a failed `isEnabled` throws.
 */
async function agentRequestEnabled(
  c: Context,
  name: string,
  isEnabled: (name: string) => Promise<boolean>,
): Promise<boolean> {
  const outcome = c.get('agentAuthLookupReadOutcome');
  if (outcome === undefined) return isEnabled(name);
  if (!outcome.ok) throw outcome.error;
  return outcome.value === true;
}

function createAgentSnapshotWrapper(
  active: StagedExtensionContributions,
  mountPrefix: string,
  isEnabled: (name: string) => Promise<boolean>,
  readEnabledInAgentLookup: ReadEnabledInAgentLookup | undefined,
): SnapshotWrapper {
  const wrapper = new Hono();
  const labeler = new RouteLabeler(mountPrefix);
  const authGuard = buildExtensionAuthGuard(mountPrefix, active.manifest);

  wrapper.use('*', labeler.middleware);
  if (readEnabledInAgentLookup && active.enabled) {
    // #13615: agent auth runs this inside the system transaction it opens for
    // the device lookup, so the enabled flag costs no separate transaction or
    // second pooled connection. Still read on every request; acted on below,
    // after auth passes, exactly where the separate read was.
    wrapper.use('*', async (c, next) => {
      c.set('agentAuthLookupRead', () => readEnabledInAgentLookup(active.name));
      await next();
    });
  }
  // agentAuthMiddleware reads c.req.param('id'). A plain '*' middleware only
  // sees the wildcard's own params, not downstream route params, so match the
  // agent-id segment explicitly before the catch-all default-deny guard.
  wrapper.use(`${mountPrefix}/agent/:id`, authGuard);
  wrapper.use(`${mountPrefix}/agent/:id/*`, authGuard);
  wrapper.use('*', authGuard);
  wrapper.use('*', async (c, next) => {
    // Agent prefixes may be exempt from the global limiter, so availability
    // must be checked only after agent auth (and its own rate limits) runs.
    if (!active.enabled || !(await agentRequestEnabled(c, active.name, isEnabled))) {
      return extensionDisabled(c);
    }
    await next();
  });
  const beforeCompose = wrapper.routes.length;
  active.routeApp?.composeInto(wrapper, mountPrefix);
  labeler.seal(wrapper, beforeCompose);
  wrapper.notFound((c) => c.json({ error: 'not found' }, 404));
  wrapper.onError((error) => {
    throw error;
  });
  return { app: wrapper, labeler };
}

function executionContext(c: Context): Context['executionCtx'] | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

/**
 * Dispatch into a snapshot's Hono wrapper while recording bounded request
 * metrics (extension + route + status/duration). The `route` label comes from
 * the wrapper's {@link RouteLabeler} — a matched registered pattern or the
 * constant `other` — never from the request URL. A wrapper throw (an extension
 * route that re-raised past its onError) is still counted — as a 500 — and then
 * re-thrown UNCHANGED so the outer app's error handler and fault attribution
 * behave exactly as before.
 */
async function dispatchMeasured(
  wrapper: SnapshotWrapper,
  extension: string,
  c: Context,
): Promise<Response> {
  const startedAt = performance.now();
  try {
    const response = await wrapper.app.fetch(c.req.raw, c.env, executionContext(c));
    recordExtensionRequest(
      extension,
      wrapper.labeler.labelFor(c.req.raw),
      response.status,
      (performance.now() - startedAt) / 1000,
    );
    return response;
  } catch (error) {
    recordExtensionRequest(
      extension,
      wrapper.labeler.labelFor(c.req.raw),
      500,
      (performance.now() - startedAt) / 1000,
    );
    throw error;
  }
}

export function mountExtensionGateway(
  app: Hono,
  registry: ExtensionContributionRegistry,
  isEnabled: (name: string) => Promise<boolean>,
  /**
   * #13615: when supplied, agent requests read the enabled flag inside agent
   * auth's device lookup transaction instead of calling `isEnabled`. User
   * routes always use `isEnabled`.
   */
  readEnabledInAgentLookup?: ReadEnabledInAgentLookup,
): void {
  const wrappers = new WeakMap<StagedExtensionContributions, Map<string, SnapshotWrapper>>();
  const agentWrappers = new WeakMap<StagedExtensionContributions, Map<string, SnapshotWrapper>>();

  const dispatchSnapshot = async (
    c: Context,
    active: StagedExtensionContributions,
    mountPrefix: string,
  ): Promise<Response> => {
    const relativePath = c.req.path.slice(mountPrefix.length) || '/';
    if (relativePath === '/agent' || relativePath.startsWith('/agent/')) {
      let byPrefix = agentWrappers.get(active);
      if (!byPrefix) {
        byPrefix = new Map();
        agentWrappers.set(active, byPrefix);
      }
      let agentWrapper = byPrefix.get(mountPrefix);
      if (!agentWrapper) {
        agentWrapper = createAgentSnapshotWrapper(active, mountPrefix, isEnabled, readEnabledInAgentLookup);
        byPrefix.set(mountPrefix, agentWrapper);
      }
      return dispatchMeasured(agentWrapper, active.name, c);
    }

    if (!active.enabled || !(await isEnabled(active.name))) {
      // Record the 503 too: after a disable an operator must see a 503 signal,
      // not traffic silently vanishing from the request counter. Constant
      // (bounded) route label — no wrapper ran, so no pattern was matched.
      recordExtensionRequest(active.name, EXTENSION_ROUTE_LABEL_UNAVAILABLE, 503, 0);
      return extensionDisabled(c);
    }

    let byPrefix = wrappers.get(active);
    if (!byPrefix) {
      byPrefix = new Map();
      wrappers.set(active, byPrefix);
    }
    let wrapper = byPrefix.get(mountPrefix);
    if (!wrapper) {
      wrapper = createSnapshotWrapper(active, mountPrefix);
      byPrefix.set(mountPrefix, wrapper);
    }

    return dispatchMeasured(wrapper, active.name, c);
  };

  const dispatchCanonical = async (c: Context): Promise<Response> => {
    const name = c.req.param('extension');
    if (!name) return c.json({ error: 'extension unavailable' }, 503);
    const active = registry.get(name);
    if (!active) return c.json({ error: 'extension unavailable' }, 503);
    return dispatchSnapshot(c, active, `/api/v1/ext/${name}`);
  };

  const dispatchAlias: MiddlewareHandler = async (c, next) => {
    const routeNamespace = c.req.param('routeNamespace');
    const active = routeNamespace
      ? registry.getByRouteNamespace(routeNamespace)
      : undefined;
    if (!active) {
      await next();
      return c.res;
    }
    return dispatchSnapshot(c, active, `/api/v1/${routeNamespace}`);
  };

  app.all('/api/v1/ext/:extension', dispatchCanonical);
  app.all('/api/v1/ext/:extension/*', dispatchCanonical);
  app.all('/api/v1/:routeNamespace', dispatchAlias);
  app.all('/api/v1/:routeNamespace/*', dispatchAlias);
}
