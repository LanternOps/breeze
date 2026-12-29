/**
 * Records which registration call added each Hono route entry, for the route
 * contract walk in `routeChains.ts`.
 *
 * Why the walk cannot read this from Hono itself (hono 4.13, `hono-base.js`):
 *   - `.use(path, mw)` and `.all(path, handler)` both call `#addRoute('ALL', path, h)`
 *     and produce identical entries `{ basePath, path, method: 'ALL', handler }` in
 *     `app.routes` and in the router. Nothing in the router data tells a middleware
 *     apart from a terminal `.all()` endpoint.
 *   - "the handler never calls next()" is not a discriminator either:
 *     extensions/gateway.ts `dispatchAlias` is an `.all()` endpoint that calls next().
 *   - Two `.get('/x', ...)` calls in a row add adjacent entries with the same method
 *     and path; nothing marks where the first call's handlers end.
 *
 * So the record is taken at registration time. A test mocks the module with
 *
 *   vi.mock('hono', async (importOriginal) =>
 *     (await import('./helpers/routeRegistrationTracking')).trackRouteRegistrations(
 *       await importOriginal<typeof import('hono')>()));
 *
 * Every router then is a `Hono` subclass that tags each entry a `.use()`, `.get()`
 * (any method), `.all()` or `.on()` call adds with that call's id and kind, and
 * carries the tags across `.route()`, which copies a sub-router's entries into the
 * parent one for one, in order. Entries made some other way (a `basePath()` clone,
 * a Hono from a different package copy) stay untagged; the contract test asserts
 * there are none, so the walk can never silently fall back to guessing.
 *
 * This module must not import a value from 'hono': it runs inside that module's mock.
 */
type HonoModule = typeof import('hono');

export interface RegistrationTag {
  /** Distinct per registration call (per method/path pair for `.on([...], [...])`). */
  call: number;
  /** `use`: middleware. `route`: a `.get()`/`.post()`/.../`.all()`/`.on()` endpoint call. */
  kind: 'use' | 'route';
}

const tags = new WeakMap<object, RegistrationTag>();
let nextCall = 1;
let active = false;

/** The registration call that added `entry`, or undefined if it was not tracked. */
export function registrationTag(entry: object): RegistrationTag | undefined {
  return tags.get(entry);
}

/** True once a tracked Hono has been constructed (the mock is in effect). */
export function registrationTrackingActive(): boolean {
  return active;
}

type AnyFn = (...args: unknown[]) => unknown;
type Tracked = { routes: object[] } & Record<string, unknown>;

const ENDPOINT_METHODS = ['get', 'post', 'put', 'delete', 'options', 'patch', 'all'] as const;

function tagAdded(target: Tracked, before: number, kind: RegistrationTag['kind'], chunk: number): void {
  const added = target.routes.slice(before);
  for (let i = 0; i < added.length; i += 1) {
    if (i % chunk === 0) nextCall += 1;
    tags.set(added[i]!, { call: nextCall, kind });
  }
}

export function trackRouteRegistrations(actual: HonoModule): HonoModule {
  class TrackedHono extends actual.Hono {
    constructor(...args: ConstructorParameters<typeof actual.Hono>) {
      super(...args);
      active = true;
      const self = this as unknown as Tracked;
      for (const method of ENDPOINT_METHODS) {
        const original = self[method] as AnyFn;
        self[method] = (...callArgs: unknown[]) => {
          const before = self.routes.length;
          const result = original(...callArgs);
          tagAdded(self, before, 'route', Number.MAX_SAFE_INTEGER);
          return result;
        };
      }
      const originalOn = self.on as AnyFn;
      // .on(methods, paths, ...handlers) adds handlers.length entries per method/path pair.
      self.on = (...callArgs: unknown[]) => {
        const before = self.routes.length;
        const result = originalOn(...callArgs);
        tagAdded(self, before, 'route', Math.max(1, callArgs.length - 2));
        return result;
      };
      const originalUse = self.use as AnyFn;
      self.use = (...callArgs: unknown[]) => {
        const before = self.routes.length;
        const result = originalUse(...callArgs);
        tagAdded(self, before, 'use', Number.MAX_SAFE_INTEGER);
        return result;
      };
      const originalRoute = self.route as AnyFn;
      self.route = (path: unknown, subApp: unknown) => {
        const before = self.routes.length;
        const result = originalRoute.call(self, path, subApp);
        const copied = (subApp as Tracked).routes;
        copied.forEach((entry, i) => {
          const tag = tags.get(entry);
          const parentEntry = self.routes[before + i];
          if (tag && parentEntry) tags.set(parentEntry, tag);
        });
        return result;
      };
    }
  }
  return { ...actual, Hono: TrackedHono as typeof actual.Hono };
}
