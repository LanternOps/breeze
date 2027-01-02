import type { Browser, BrowserContext } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForLoginFormReady } from './pages/hydration';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Directory that holds every persisted storageState for a run. */
export const AUTH_DIR = path.resolve(__dirname, '.auth');

/** Mirrors `REFRESH_COOKIE_NAME` in `apps/api/src/routes/auth/schemas.ts`. */
export const REFRESH_COOKIE_NAME = 'breeze_refresh_token';

/**
 * One storageState file per Playwright worker.
 *
 * Why per worker and not one for the run: each login mints its own
 * refresh-token FAMILY, and `/auth/refresh` rotates the token on every
 * full-page navigation (Astro MPA). A context that replays a cookie the
 * family has already rotated past — outside the API's 15 s
 * `REFRESH_ROTATION_GRACE_SECONDS` window — is treated as token reuse: the
 * whole family is revoked and every context on it lands on "Your session
 * expired". Four workers sharing one family do exactly that within seconds
 * (#6447). A family per worker keeps rotations linear, since a worker runs
 * its tests one at a time.
 */
export function workerStoragePath(parallelIndex: number): string {
  return path.join(AUTH_DIR, `worker-${parallelIndex}.json`);
}

export type StorageStateLike = { cookies?: Array<{ name: string; value: string }> };

/** True when the snapshot still carries a live API refresh cookie. */
export function hasRefreshCookie(state: StorageStateLike): boolean {
  return (state.cookies ?? []).some((c) => c.name === REFRESH_COOKIE_NAME && c.value !== '');
}

export function adminCredentials(): { email: string; password: string } {
  const email = process.env.E2E_ADMIN_EMAIL;
  const password = process.env.E2E_ADMIN_PASSWORD;
  if (!email || !password) {
    throw new Error('[auth-state] E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD must be set');
  }
  return { email, password };
}

type RefreshRequest = { method(): string; url(): string; failure?(): { errorText: string } | null };
type RefreshEvents = { on(event: string, handler: (arg: any) => void): unknown };
type RefreshPage = RefreshEvents & { waitForTimeout(ms: number): Promise<void> };

export type RefreshTracker = {
  /** Number of POST /auth/refresh requests started so far. */
  readonly starts: number;
  /** Number of those that have finished (successfully or not). */
  readonly completed: number;
  readonly inflight: number;
  /** The refresh requests still in flight. */
  readonly pending: ReadonlySet<unknown>;
  readonly failures: string[];
};

const trackers = new WeakMap<object, RefreshTracker>();

/** Attach listeners that follow every POST /auth/refresh a page or context makes. */
export function trackRefreshes(page: RefreshEvents): RefreshTracker {
  const isRefresh = (r: RefreshRequest) =>
    r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/auth/refresh');
  const inflight = new Set<unknown>();
  const failures: string[] = [];
  let starts = 0;
  let completed = 0;
  page.on('request', (r: RefreshRequest) => {
    if (!isRefresh(r)) return;
    starts++;
    inflight.add(r);
  });
  page.on('requestfinished', (r: RefreshRequest) => {
    if (isRefresh(r) && inflight.delete(r)) completed++;
  });
  page.on('requestfailed', (r: RefreshRequest) => {
    if (!isRefresh(r)) return;
    if (inflight.delete(r)) completed++;
    failures.push(`request failed: ${r.failure?.()?.errorText ?? 'unknown'}`);
  });
  page.on('response', (res: { request(): RefreshRequest; status(): number }) => {
    if (!isRefresh(res.request())) return;
    const status = res.status();
    if (status < 200 || status >= 300) failures.push(`HTTP ${status}`);
  });
  const tracker: RefreshTracker = {
    get starts() { return starts; },
    get completed() { return completed; },
    get inflight() { return inflight.size; },
    pending: inflight,
    failures,
  };
  trackers.set(page, tracker);
  return tracker;
}

/**
 * Waits until the refresh that a page makes soon after a sign-in has ended. A page load
 * (or a closed page) before that loses the cookie the server has already rotated to.
 */
export async function waitForMountRefresh(
  page: Pick<RefreshPage, 'waitForTimeout'>,
  tracker: RefreshTracker,
  opts: { deadline?: number; pollMs?: number; what?: string } = {}
): Promise<void> {
  const { deadline = Date.now() + 30_000, pollMs = 100, what = 'sign-in' } = opts;
  while (tracker.starts < 1 || tracker.inflight > 0) {
    if (Date.now() > deadline) {
      throw new Error(
        `[auth-state] ${what}: saw ${tracker.starts} POST /auth/refresh start(s), ${tracker.inflight} still in flight. ` +
          "The page's mount heartbeat never completed, so its refresh cookie may be one the server " +
          'has rotated past (stale-cookie race, #9252).'
      );
    }
    await page.waitForTimeout(pollMs);
  }
}

/** Presses the button of a filled sign-in form, waits for the page after it and for that page's first refresh. */
export async function submitSignIn(
  page: RefreshPage & {
    getByTestId(id: string): { click(): Promise<void> };
    waitForURL(url: string | RegExp | ((url: URL) => boolean), opts: { timeout: number }): Promise<void>;
  },
  landing: string | RegExp | ((url: URL) => boolean) = (url) => !url.pathname.startsWith('/login'),
): Promise<void> {
  const tracker = trackRefreshes(page);
  await page.getByTestId('login-submit').click();
  await page.waitForURL(landing, { timeout: 30_000 });
  await waitForMountRefresh(page, tracker);
}

/**
 * Snapshot a freshly logged-in context's storage state only once the
 * dashboard's mount heartbeat (`AdminSessionManager`, a POST /auth/refresh that
 * fires a few seconds after landing on '/', later on a loaded runner) has
 * COMPLETED. Snapshotting before it captures the pre-rotation refresh jti;
 * closing the context then aborts the client while the server commits the
 * rotation, and every context built from the snapshot gets `refresh_raced`
 * (#9252). A "nothing in flight" check cannot see a refresh that has not
 * started yet, so this requires at least one completed refresh. After the
 * first, the manager does not refresh again for minutes. Throws rather than
 * returning a possibly stale snapshot.
 */
export async function snapshotAfterMountRefresh<S>(
  ctx: { storageState(): Promise<S> },
  page: RefreshPage,
  tracker: RefreshTracker,
  opts: { deadlineMs?: number; pollMs?: number; maxAttempts?: number } = {}
): Promise<S> {
  const { deadlineMs = 30_000, pollMs = 100, maxAttempts = 3 } = opts;
  const deadline = Date.now() + deadlineMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await waitForMountRefresh(page, tracker, { deadline, pollMs, what: `snapshot attempt ${attempt}` });
    const before = tracker.starts;
    const snap = await ctx.storageState();
    if (tracker.failures.length > 0) {
      throw new Error(
        `[auth-state] login's POST /auth/refresh failed (${tracker.failures.join(', ')}); ` +
          'refusing to save a storage state whose refresh cookie may be stale (refresh_raced / rotation race).'
      );
    }
    // A refresh that started (even if it also finished) while storageState()
    // ran, or is running now, may have rotated the cookie after we read it.
    if (tracker.starts === before && tracker.inflight === 0) return snap;
  }
  throw new Error(
    `[auth-state] a POST /auth/refresh kept starting during ${maxAttempts} storageState snapshots; ` +
      'refusing to save a storage state whose refresh cookie may be stale.'
  );
}

/**
 * Log in through the real form in a throwaway context and persist the result.
 *
 * #5266 — read the login RESPONSE rather than inferring from the URL. Several
 * stack-level conditions leave this login unusable, and every one of them
 * previously surfaced only as `Timeout 30000ms exceeded` from `waitForURL('/')`
 * — two fixer sessions lost a stack to exactly that. The URL is also racy: the
 * app can touch `/` a moment before it bounces to /auth/mfa/setup, so a URL
 * check can capture a storage state that then 428s inside every spec.
 */
export async function loginAndSaveState(browser: Browser, baseURL: string, statePath: string): Promise<void> {
  const { email, password } = adminCredentials();
  mkdirSync(path.dirname(statePath), { recursive: true });
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  try {
    // The collector is attached BEFORE the click (and before the goto): an
    // `await page.waitForResponse(...)` registered afterwards cannot see a
    // response that already arrived — on loopback that race is real — and the
    // app's own 428 re-POST would be just as easy to miss between iterations.
    type LoginResponse = { status: number; text: string };
    const loginResponses: Promise<LoginResponse>[] = [];
    const tracker = trackRefreshes(page);
    page.on('response', (res) => {
      if (res.request().method() !== 'POST') return;
      if (!new URL(res.url()).pathname.endsWith('/auth/login')) return;
      loginResponses.push(
        res.text().then(
          (text) => ({ status: res.status(), text }),
          () => ({ status: res.status(), text: '' })
        )
      );
    });

    await page.goto('/login');
    await waitForLoginFormReady(page);
    await page.locator('[data-testid="login-email-input"]').fill(email);
    await page.locator('[data-testid="login-password-input"]').fill(password);
    await page.locator('[data-testid="login-submit"]').click();

    // 428 auth_binding_rotation_required is not terminal: the app rotates its
    // binding and re-POSTs. Anything else is the answer we act on.
    const deadline = Date.now() + 30_000;
    let consumed = 0;
    let settled: LoginResponse | undefined;
    while (!settled && Date.now() < deadline) {
      while (consumed < loginResponses.length) {
        const res = await loginResponses[consumed++];
        if (res.status !== 428) {
          settled = res;
          break;
        }
      }
      if (!settled) await page.waitForTimeout(200);
    }

    const remedy =
      'Set MFA_FORCE_FOR_PARTNER_ADMIN=false in the stack env and restart the api container ' +
      '(`pnpm wt-stack up` pins this for you — a stack brought up any other way does not), ' +
      'or enrol TOTP for that account once. ' +
      'See e2e-tests/README.md ("Seeded admin and forced MFA").';

    if (!settled) {
      throw new Error(
        `[auth-state] no usable POST /auth/login response for ${email} within 30s ` +
          `(${loginResponses.length} seen; any that arrived were 428 auth_binding_rotation_required, ` +
          'i.e. the client and server auth epochs never converged). The login never completed, so ' +
          'no storage state can be written.'
      );
    }
    if (settled.status === 429) {
      throw new Error(
        `[auth-state] login as ${email} was rate limited (429). A stale per-email window ` +
          'survived: the limiter clear before this login needs REDIS_PASSWORD to reach an ' +
          'authenticated redis (`pnpm wt-stack test` passes it for you). Wait for the window to ' +
          'expire or clear `login:*` in redis by hand, then re-run.'
      );
    }
    if (settled.status >= 400) {
      throw new Error(
        `[auth-state] login as ${email} failed with HTTP ${settled.status}: ` +
          `${settled.text.slice(0, 300) || '<empty body>'}`
      );
    }
    let body: { mfaEnrollmentRequired?: boolean };
    try {
      body = JSON.parse(settled.text) as { mfaEnrollmentRequired?: boolean };
    } catch {
      // Never silently treat an unreadable body as "no MFA required" — that
      // lands back on the generic navigation timeout this block replaces.
      throw new Error(
        `[auth-state] login as ${email} returned an unparseable body (HTTP ${settled.status}): ` +
          `${settled.text.slice(0, 300) || '<empty body>'}`
      );
    }
    if (body.mfaEnrollmentRequired === true) {
      // The seeded admin holds the system Partner Admin role, which stores
      // `force_mfa = true` (#4491). With enforcement on it is minted
      // `mfa: false`, every protected request answers 428
      // `mfa_enrollment_required`, and the app parks on /auth/mfa/setup.
      throw new Error(
        `[auth-state] login as ${email} came back \`mfaEnrollmentRequired: true\`: this stack ` +
          `enforces the Partner Admin force_mfa flag, so no spec can run. ${remedy}`
      );
    }

    await page.waitForURL('/', { timeout: 30_000 });
    const state = await snapshotAfterMountRefresh(ctx, page, tracker);
    writeFileSync(statePath, JSON.stringify(state, null, 2));
  } finally {
    await ctx.close();
  }
}

/** Mirrors `CSRF_COOKIE_NAME` and `CSRF_HEADER_NAME` of the API's auth routes. */
const CSRF_COOKIE_NAME = 'breeze_csrf_token';
const CSRF_HEADER_NAME = 'x-breeze-csrf';

/**
 * Renews the session of a fresh context as the app does on a page load; false when the API refuses the cookie.
 *
 * `persistStorageState` cannot save every session: a page load that cuts off a POST /auth/refresh can lose the
 * cookie the server has already rotated to (#9476). The worker's next test would then start signed out, for
 * what the test before it did. The statuses are those `apps/web/src/lib/refreshVerdict.ts` takes as final.
 */
export async function renewSession(ctx: Pick<BrowserContext, 'cookies' | 'request'>, baseURL: string): Promise<boolean> {
  const csrf = (await ctx.cookies()).find((c) => c.name === CSRF_COOKIE_NAME)?.value;
  // The browser finds `*.localhost` by itself, Node does not (playwright.tunnel-origin.config.ts): no answer.
  const res = await ctx.request.post(new URL('/api/v1/auth/refresh', baseURL).href, {
    headers: { origin: new URL(baseURL).origin, ...(csrf ? { [CSRF_HEADER_NAME]: decodeURIComponent(csrf) } : {}) },
  }).catch(() => null);
  // No answer and any other one (a rate limit, a server fault) say nothing about the cookie: the test itself meets it.
  return !res || ![401, 403, 409].includes(res.status());
}

/**
 * Write a context's current COOKIES back to its worker's state file so the
 * NEXT context on this worker starts from the latest rotation instead of the
 * one the login produced. Skipped (with a warning) when the context has lost
 * its refresh cookie — persisting a logged-out state would poison every later
 * test on the worker.
 *
 * The storage of the pages stays as the login left it: the organization in
 * view, the language and the like are the choices of one test, and the next
 * one would start in them.
 *
 * With a `tracker` (the one `trackRefreshes(ctx)` made), the context must be closed
 * right after: every new POST /auth/refresh is held so it never reaches the
 * API, and the save waits out any already on the wire. A test that ends on a
 * full page load would otherwise save the cookie the server is rotating past
 * (#12618). Not saved when one is still in flight at the deadline.
 */
export async function persistStorageState(
  ctx: Pick<BrowserContext, 'route' | 'storageState'>,
  statePath: string,
  tracker: RefreshTracker | undefined = trackers.get(ctx),
  deadlineMs = 15_000
): Promise<boolean> {
  if (tracker) {
    const held = new Set<unknown>();
    await ctx.route('**/auth/refresh', (route) => void held.add(route.request()));
    const deadline = Date.now() + deadlineMs;
    while ([...tracker.pending].some((r) => !held.has(r))) {
      if (Date.now() > deadline) {
        console.warn(`[auth-state] not persisting ${path.basename(statePath)}: a POST /auth/refresh is still in flight`);
        return false;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const state = await ctx.storageState();
  if (!hasRefreshCookie(state)) {
    console.warn(`[auth-state] not persisting ${path.basename(statePath)}: context has no refresh cookie`);
    return false;
  }
  const origins = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).origins : state.origins;
  writeFileSync(statePath, JSON.stringify({ ...state, origins }, null, 2));
  return true;
}
