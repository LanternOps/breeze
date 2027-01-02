# Breeze E2E Tests

Playwright Test (TypeScript) end-to-end suite. **`data-testid`-based selectors only** — no text, role, label, or CSS selectors. This is a hard rule, not a guideline.

## Quick Start

```bash
cd e2e-tests
pnpm install
pnpm exec playwright install chromium

pnpm test          # run all specs (parallel, headless)
pnpm test:ui       # interactive Playwright UI
pnpm test:headed   # see the browser
pnpm test:debug    # PWDEBUG=1, single worker, opens devtools
pnpm test:report   # show last HTML report
```

## Layout

```
e2e-tests/
├── playwright.config.ts   # standard @playwright/test config
├── global-setup.ts        # seeds DB + probe login (fail fast on bad credentials)
├── auth-state.ts          # per-worker login + storageState persistence
├── fixtures.ts            # workerStorageState (login per worker) + authedPage + cleanPage
├── seed-fixtures.sql      # required test data
├── pages/                 # Page Object Models — one per surface
│   └── BasePage.ts
└── tests/                 # one .spec.ts per domain
```

## The `data-testid` Convention

**Why this and only this:** copy can change ("Welcome" → "Good afternoon"), styles can change, ARIA roles can change. Test IDs only change when the test author renames them. That's the contract.

### Naming

`<domain>-<element>[-<modifier>]`, all lowercase, kebab-case.

| Element type | Pattern | Example |
|---|---|---|
| Page heading (h1) | `<page>-heading` | `data-testid="dashboard-heading"` |
| Section / card | `<page>-<section>-card` | `data-testid="dashboard-total-devices-card"` |
| Primary action button | `<page>-<action>-button` | `data-testid="alert-ack-button"` |
| Form input | `<form>-<field>-input` | `data-testid="login-email-input"` |
| Form submit | `<form>-submit` | `data-testid="login-submit"` |
| Table | `<entity>-table` | `data-testid="device-table"` |
| Table row (indexed) | `<entity>-row-<id>` | `` data-testid={`device-row-${device.id}`} `` |
| Table column header | `<entity>-col-<name>` | `data-testid="device-col-status"` |
| Modal | `<purpose>-modal` | `data-testid="invite-user-modal"` |
| Empty state | `<page>-empty` | `data-testid="alerts-empty"` |
| Tab button | `<page>-tab-<name>` | `data-testid="security-tab-recommendations"` |

### Apply to

- ✅ All h1 page headings
- ✅ Stat / summary cards
- ✅ Primary CTAs (buttons, links acting as buttons)
- ✅ All form fields + submit buttons
- ✅ Table containers + rows (with indexed id)
- ✅ Modal containers + their primary actions
- ✅ Tab buttons
- ✅ Empty / error / loading states
- ✅ Anything a test wants to assert visibility of

### Don't apply to

- ❌ Decorative elements (icons used purely for visual flair)
- ❌ Layout containers with no testable assertion
- ❌ Navigation icons that already have stable `aria-label` *and* are never asserted on

## Writing a New Test

1. **Open the live page in your browser.** Identify what assertions matter (e.g. "the page loads with a heading and a primary CTA").

2. **Add `data-testid` to the relevant components** in `apps/web/src/components/<domain>/` (or `apps/web/src/pages/<domain>/`). Follow the naming above. If a testid already exists for what you need, reuse it.

3. **Create or extend a Page Object** in `e2e-tests/pages/`. Example:

   ```ts
   // e2e-tests/pages/DevicesPage.ts
   import { BasePage } from './BasePage';

   export class DevicesPage extends BasePage {
     url = '/devices';
     heading = () => this.page.getByTestId('devices-heading');
     searchInput = () => this.page.getByTestId('devices-search-input');
     deviceTable = () => this.page.getByTestId('device-table');
     deviceRow = (id: string) => this.page.getByTestId(`device-row-${id}`);

     async goto() {
       await this.page.goto(this.url);
       await this.heading().waitFor();
     }
   }
   ```

4. **Write the spec** under `e2e-tests/tests/`:

   ```ts
   import { test, expect } from '../fixtures';
   import { DevicesPage } from '../pages/DevicesPage';

   test.describe('Devices', () => {
     test('list page loads', async ({ authedPage }) => {
       const devices = new DevicesPage(authedPage);
       await devices.goto();
       await expect(devices.deviceTable()).toBeVisible();
     });
   });
   ```

5. **Run it live** against the local stack:
   ```bash
   pnpm test tests/devices.spec.ts
   ```
   Iterate until green. Don't merge a spec that hasn't been verified against a running stack.

## Fixtures

```ts
import { test, expect } from '../fixtures';

// Logged in — for 99% of tests. Each Playwright WORKER logs in once and owns
// its own refresh-token family; `authedPage` seeds a fresh context from that
// worker's storageState and writes the rotated cookies back on teardown.
// (One family shared across workers trips the API's refresh reuse-detection
// and logs the whole run out — #6447.)
test('something authed', async ({ authedPage }) => { ... });

// One context for a whole serial file: open it in beforeAll, hand the session on
// in afterAll so the next file on this worker continues the chain.
test.beforeAll(async ({ openWorkerContext }) => {
  ctx = await openWorkerContext();
});
test.afterAll(async ({ workerStorageState }) => {
  await persistStorageState(ctx, workerStorageState); // from '../auth-state'
  await ctx.close();
});

// Fresh browser context, no auth — for testing real login/logout/redirect flows.
test('login round-trip', async ({ cleanPage }) => { ... });
```

All three mark the product tour as seen. A spec that signs in a user of its own calls `skipProductTour(ctx)`
(`helpers/skipProductTour.ts`) before its first page, otherwise the tour covers the page under test.

A spec that fills the sign-in form itself presses the button with `submitSignIn(page, landing?)` from `auth-state.ts`
(`LoginPage.login` and `AuthPage.signIn` do). It also waits for the refresh that the first page makes: a page load
before that loses the new cookie, and the browser is signed out a little later.

### Specs share one stack

The whole folder runs on one seeded stack with several workers, in any order, and more than once:

- **Other specs leave rows behind.** Look a row up by search or by its id, never by its place in the list. Name the
  organization in a request: the seeded partner soon has more than one.
- **A setting that exists once per installation** (the platform admin flag, the AI models) is taken with
  `claimSpecLock(name)` from `helpers/specLock.ts`, so that two workers do not change it under each other.
- **The sign-out test uses its own user**: signing out ends every session of that user, also those of the other workers.
- `test.fail(true, reason)` marks a test that is right about a page that is wrong. It turns red when the page is
  repaired; then the line goes.

## Configuration

Set in the parent `.env` file. Playwright reads via `process.env`:

| Variable | Purpose |
|---|---|
| `E2E_BASE_URL` | Web app URL (default `http://localhost:4321`) |
| `E2E_API_URL` | API base URL |
| `E2E_ADMIN_EMAIL` | Login email (required) |
| `E2E_ADMIN_PASSWORD` | Login password (required) |
| `E2E_MACOS_DEVICE_ID` | Enrolled macOS device UUID (tests that need it skip when unset) |
| `E2E_WINDOWS_DEVICE_ID` | Enrolled Windows device UUID |
| `E2E_LINUX_DEVICE_ID` | Enrolled Linux device UUID |
| `REDIS_PASSWORD` | Used by globalSetup to clear login rate-limit |

### Seeded admin and forced MFA (RMM-QA-164 / #5266)

A fresh stack seeds the system Partner Admin role with `force_mfa = true`
(#4491), and the seeded `admin@breeze.local` (or your
`BREEZE_BOOTSTRAP_ADMIN_EMAIL`) holds that role. When enforcement is on, that
admin is minted `mfa: false` and receives `428 mfa_enrollment_required` on the
first protected request — `globalSetup`'s login lands on
`/auth/mfa/setup?forced=1` instead of the dashboard, the shared storage state is
never written, and every spec fails before it starts.

Enforcement is gated by the API's `MFA_FORCE_FOR_PARTNER_ADMIN` flag. **Do not
rely on its shipping default**: it was `true` until #5307, is `false` for this
release only, and returns to `true` once #5306 (the grace-window feature) lands.
The stack must pin it explicitly.

- **`pnpm wt-stack up` pins it for you.** `scripts/dev/wt-stack/env.ts` writes
  `MFA_FORCE_FOR_PARTNER_ADMIN=false` into the generated `.env.stack`, which
  compose loads *after* your root `.env`, so it wins even if your `.env` sets the
  var. Nothing to do. (The `portal-dev-e2e` CI job writes the same value into its
  own `.env`.)
- **Any other stack** (a hand-rolled `docker compose -f docker-compose.yml -f
  docker-compose.override.yml.dev up`) is governed by your root `.env` and the
  shipping default. Set `MFA_FORCE_FOR_PARTNER_ADMIN=false` there and restart
  `api`, or enrol TOTP for that admin once (Settings → Security → Two-factor).

The flag suppresses **only** the role-force component; an org's or partner's
`security.requireMfa` setting is still enforced, so MFA-policy specs keep
working. Nothing here changes the stored `force_mfa` flag — the Partner Admin
posture is intact, and `globalSetup` fails fast with the remedy above rather
than timing out if it ever lands on `/auth/mfa/setup`.

Separately, new partners now default to the *settings-level* **Require MFA**
(`security.requireMfa = true`, since 2026-09-18). That axis ignores
`MFA_FORCE_FOR_PARTNER_ADMIN`. The seeded Default Partner opts out of it
explicitly in `apps/api/src/db/seed.ts` (`DEV_SEED_DEFAULT_PARTNER_SETTINGS`),
which is why seeded admins can still log in password-only. A partner created
through the UI during a run gets the default and its users must enrol.

### WebAuthn specs need `PUBLIC_APP_URL` to match the browser origin

`intent-self-approve.spec.ts` and `ai-operator-approve-after-browser-close.spec.ts`
run real WebAuthn ceremonies against Chrome's virtual authenticator. The server
derives its Relying Party ID from `PUBLIC_APP_URL`, and the browser refuses any
ceremony whose RP ID is not a suffix of the page's own origin
(`SecurityError: The relying party ID is not a registrable domain suffix ...`).
A stack whose `.env` still carries the production `PUBLIC_APP_URL` will fail
these two specs and only these two. Point it at the stack's own base URL (e.g.
`PUBLIC_APP_URL=http://localhost:<webPort>` from `.breeze-stack.json`) and
restart `api`.

`wt-stack up` pins this for you (`WEBAUTHN_ORIGIN`/`WEBAUTHN_RP_ID`, #6443), and the
`portal-dev-e2e` CI job runs both specs (#5786) with `E2E_MACOS_DEVICE_ID` set to the
seeded macOS fixture device — the operator spec silently skips without it, and needs `AI_OPERATOR_TASKS_ENABLED` + `AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED` (set in the job .env).

Note also that the register-and-refresh ceremony ROTATES the refresh token,
which revokes the JTI the page's session store is holding — the browser session
that performs it is unusable afterwards ("Your session expired"). Enrol the key
in a session that has no in-app work left, and carry it to the next context with
`exportCredentials` / `importCredentials` (`e2e-tests/webauthn.ts`).

## Topology browser performance gate (manual, reference host)

`tests/topology-performance.spec.ts` is the M1 enablement gate for the topology explorer's browser budgets (design spec §9, `docs/superpowers/specs/monitoring/2026-09-15-intelligent-network-topology-design.md`). It is **not** a CI job and the default config ignores it. It has its own config, `playwright.topology-performance.config.ts`, which starts the **built** production web server (real module layout worker, real ELK engine worker, shipped CSP) and serves the V200/V500/V1000 projections (seed `topology-v1`) through a controlled in-page API. It needs no Postgres, Redis or API.

What it measures, per projection: a cold open (reported separately) plus 30 independent opens of the discovery topology tab at 1440×900, 4× CPU throttle, 100 ms RTT and 10 Mbps. For each open it records time-to-interactive after the graph response, worker layout time, and whether the layout fell back (ELK failure, the controller's 3 s timeout, or a worker crash). The spec header defines every timing point.

Budgets, enforced only when `TOPOLOGY_PERF_REFERENCE=1`: V200/V500 interactive p95 ≤ 2 s, V200 layout p95 ≤ 1 s, V1000 layout p95 ≤ 3 s, every projection interactive p95 ≤ 4 s (INDEX rollback line), and layout fallbacks ≤ 1% of measured layouts. Without the flag the run records and prints the same report but does not fail on budgets. A laptop run is never gate evidence. Before #7285, every V500 and V1000 open hit the controller's 3 s timeout and fell back to the overflow grid. The ELK options were too expensive for those graphs. #7285 cut that cost (see `toElkGraph` in `apps/web/src/components/topology/layoutAdapter.ts`). A later laptop record run, on a contended M5 Max with 30 opens per projection, gave these layout p95s: V200 0.35 s, V500 0.76 s, V1000 1.18 s. It had 0 fallbacks in 90 layouts. No reference-host result is recorded yet. The layout workers are not CPU-throttled (see the limitation below), so the reference run is what decides the gate.

Reference host (§9: Linux x86-64, Intel Core i7-12700 with 8 performance cores, 16 GiB, SSD, no competing jobs):

```bash
pnpm install --frozen-lockfile
(cd e2e-tests && npm ci && npx playwright install chromium)
pnpm --filter @breeze/web build:prod
# Pin the run to the P-cores (check yours with `lscpu --extended`; on an i7-12700, P-core threads are usually CPUs 0-15).
cd e2e-tests && TOPOLOGY_PERF_REFERENCE=1 TOPOLOGY_PERF_HOST_NOTE="OptiPlex, taskset 0-15, performance governor" \
  taskset -c 0-15 npx playwright test --config=playwright.topology-performance.config.ts
```

The machine-readable artifact is written to `e2e-tests/test-results/topology-performance.json`, or to `TOPOLOGY_PERF_OUTPUT` if set. Playwright empties `test-results/` at the start of every run, so copy the file somewhere else before running again. The artifact holds the mode, verdict, commit, dirty flag, lockfile hashes, bundle worker assets, host CPU/OS/memory/governor, browser version, throttle profile, and each projection's raw samples with p50/p95/max. It also records the budget verdicts and a CPU-throttle calibration. The baseline and the candidate must come from the same host with the same settings.

Record-mode knobs, which a reference run refuses: `TOPOLOGY_PERF_SAMPLES` (default 30), `TOPOLOGY_PERF_PROJECTIONS` (e.g. `V200,V500`), `TOPOLOGY_PERF_CPU_RATE`. On a host that does not match §9, `TOPOLOGY_PERF_ALLOW_HOST_MISMATCH=1` records the mismatch instead of failing on it.

Known limitation: Chromium applies CDP CPU throttling to the page main thread only. Worker targets reject `Emulation.setCPUThrottlingRate`, so the layout workers run at host speed. The artifact's per-projection `calibration` records the effective main-thread and worker ratios, and the main-thread ratio is asserted.

## Troubleshooting

### `globalSetup` fails on docker exec

Bring the local stack up:
```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml.dev up --build -d
```

When you're done, tear it down with the same `-f` files (nothing does this for you):
```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml.dev down -v --remove-orphans
pnpm wt-stack down     # if you used `pnpm wt-stack up` instead
docker compose ls -a   # confirm nothing is still listed
```
Full checklist for stacks left behind by other worktrees: `.claude/skills/worktree-stack/SKILL.md` → "Tear down when done".

### Login 429 (rate limited)

`globalSetup` clears the per-email rate-limit window before it logs in, and now
reports a 429 as a 429 instead of letting it look like a login hang.

That clear talks to redis as `redis-cli -a $REDIS_PASSWORD`, so it **silently
no-ops when `REDIS_PASSWORD` is absent from the environment** and a stack whose
redis requires auth rejects the `DEL` (#5266). `pnpm wt-stack test` now passes
the value through from the stack's own env files; if you invoke `playwright
test` directly, export `REDIS_PASSWORD` yourself. If it still fires, your
stack's redis isn't reachable from the host — confirm the redis container is
running.

### Selector not found

Open the trace viewer:
```bash
pnpm test:report
```
Verify the `data-testid` exists on the live page (DevTools → search for `data-testid`). If the test ID was renamed in the component but the POM wasn't updated, fix the POM.

### Adding a feature → adding test IDs

Adding `data-testid` to a component **does not** require an immediate test. It's enough to add the attribute now so future tests can find the element. Apply test IDs as part of building or modifying components, not as a separate task.
