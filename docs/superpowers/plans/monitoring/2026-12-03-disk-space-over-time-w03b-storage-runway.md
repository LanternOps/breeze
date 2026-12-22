# Disk Space Over Time W03b — Storage Runway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A technician sees, across every client they can reach, which volumes fill soonest, and the AI
answers the same question from the same stored forecasts.

**Architecture:** One service, `listStorageRunway`, reads W03a's stored forecasts from `device_volumes`
joined to devices, organizations and sites, with the caller's scope passed in as SQL conditions that
apply to the rows, the total and the "still gathering" count alike. `GET /analytics/storage-runway`
(a sub-router mounted under `/analytics`) and `query_analytics` both call it. `get_device_details` adds a
plain read of the device's stored forecasts. On the web, a `StorageRunway` list replaces the
fleet-averaged Capacity Forecast chart on the Analytics capacity tab.

**Tech Stack:** Hono + zod, Drizzle, Vitest (API unit and integration, web with Testing Library), i18next.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` §7.2, §7.3,
§10.2, §12 (first bullet).
**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. Consumes C1, C2, C4, C6;
produces C5 exactly. **Read first:** `docs/agents/tenancy-rls.md` (site axis), `docs/agents/testing.md`.

## Global Constraints

- C5 is binding: route path, query (`withinDays` of `30 | 90 | 180 | all`, default `90`; `orgId`;
  `page`; `limit`), and `StorageRunwayRow` / `StorageRunwayResponse` field for field.
- A row is a volume with `forecast_state = 'growing'` and the stored columns non-null, on a device that
  is not Quick Support (`is_ephemeral`), not parked (`notParkedDeviceCondition()`) and not
  decommissioned. Window: `projected_full_on <= today + withinDays` (`all` = no bound). A projection
  already in the past is included. Order: `projected_full_on` ascending, then volume id.
- `gatheringCount` counts volumes with `forecast_state = 'insufficient_history'` under the same scope and
  device exclusions, not windowed.
- Scope, applied in SQL before anything is ranked or counted (§7.2): the analytics org scope
  (`resolveAnalyticsOrgScope`), the caller's site allowlist, and the exact-device allowlist when the
  caller carries one. An empty site allowlist returns an empty page without querying.
- Read only. No migration, no new table, no setting, no AI tool, no change to any AI tool's input schema,
  description or search hint (so the chat tool index does not grow).
- `GET /analytics/capacity` stays in place; only the web stops calling it (§7.2).
- Web: sizes with `formatBytes` (`apps/web/src/lib/utils.ts:23`); days and pace with W02b's
  `formatForecastDay` and `formatPaceMonthly` (`apps/web/src/components/devices/storage/storageCardModel.ts`,
  W02b plan Task 1), so the list and the Storage card say the same thing. New strings in all eight
  locales. Test ids only for Playwright-facing hooks.
- No internal hostnames, IPs or customer names in code, tests, fixtures or the PR. Fixture names are
  generic (`Org A`, `SRV-01`).

## Review Focus

Inputs most likely to bite a user that no task would test unprompted. Each has a named test in its task.

1. **A site-restricted technician** must not learn about other sites through the numbers: not in rows,
   not in `pagination.total`, not in `gatheringCount`. Tests: `a site-restricted caller sees only their
   sites' rows, total and gathering count` (Task 1), `a site-restricted user gets only allowed sites over
   HTTP` and `an empty site list returns an empty page without querying` (Task 2).
2. **The window edge.** "Fills within 30 days" includes a volume projected to fill on day 30 and excludes
   day 31; `all` includes a projection three years out. Test: `the window includes today + withinDays and
   excludes the day after` (Task 1).
3. **A forecast built partly on estimated history** must say so in the list (the AI response too), or a
   technician acts on a guess as if it were measured. Tests: `marks a row that used estimated history`
   (Task 4), `the stored-forecast answer carries usesEstimatedHistory` (Task 3).
4. **Dates at both ends.** A volume already full or past its date reads "due now", not a negative day
   count; a date beyond 90 days reads month and year, not a false precise day. Test:
   `projected dates: past, within 90 days, beyond 90 days` (Task 4).
5. **A failed request versus an empty list.** "No volumes are projected to fill" must never appear when
   the request failed. Test: `a failed request shows the error, not the empty state` (Task 4).

## Decisions this plan makes

1. **Site restriction in SQL** with `normalizeSiteAllowlist(perms?.allowedSiteIds)` →
   `inArray(devices.siteId, [...])` and the `seesNoSites` short-circuit, as the executive-summary route
   does (`routes/analytics.ts:2008-2016`), rather than the capacity route's id-list prefetch
   (`resolveSiteAllowedDeviceIds`, `:115`, used at `:1507`), which covers only one org and loads every
   device of it into memory. The spec's "as `GET /analytics/capacity` does" is met in effect: the
   restriction applies before ranking and counting. Noted as a contract deviation; accepted by the
   owner (resolved 2026-12-04, shipped as described here).
2. **Exact-device axis** too: `auth.allowedDeviceIds` (`middleware/auth.ts:274`, set only for
   device-bound agent runs) becomes `inArray(deviceVolumes.deviceId, …)` when present, so the HTTP route
   and the AI tool apply the same axes.
3. **Route file.** `routes/analytics.ts` is 2155 lines; the new route goes in
   `routes/analyticsStorageRunway.ts`, mounted with `analyticsRoutes.route('/', analyticsStorageRunwayRoutes)`
   directly after `analyticsRoutes.use('*', authMiddleware)` (`:459`), so it inherits authentication
   (precedent: `routes/orgs.ts:532-535`).
4. **AI.** `query_analytics` `capacity_predictions` answers from stored forecasts when `metricType` is
   absent or `disk` (absent already falls back to disk today, `services/aiToolsAnalytics.ts:328`); `cpu`
   and `memory` keep the current path. `get_device_details` gains `volumeForecasts`.
5. **Removal.** `CapacityForecast.tsx` has one caller (`AnalyticsPage.tsx:19`, `:1089-1095`) and one test
   (`chartHeight.test.tsx:20-33`); both go, with the `analytics.capacityForecast.*` and
   `analytics.analyticsPage.widgets.capacity.*` keys once `rg` shows no other reader.
6. **Web state.** The capacity tab already owns `window.location.hash` (`#capacity`), so the window and the
   page are component state, not URL state. The list fetches only while the capacity tab is shown, and
   refetches when the page's date-range-driven refresh runs (a `refreshToken` prop).

## File structure

| File | Change | Responsibility |
|---|---|---|
| `packages/shared/src/types/volumeHistory.ts` | modify (W02a creates it) | C5 types |
| `apps/api/src/services/storageRunway.ts` | create | `listStorageRunway` |
| `apps/api/src/__tests__/integration/storageRunway.integration.test.ts` | create | service and route on real Postgres |
| `apps/api/src/routes/analyticsStorageRunway.ts` (+ `.test.ts`) | create | `GET /storage-runway` |
| `apps/api/src/routes/analytics.ts:459` | modify | mount the sub-router |
| `apps/api/src/services/mcpCoverage.ts:348` | modify | entry for the new route file |
| `apps/api/src/services/aiGuardrails.routeBinding.contract.test.ts:911` | modify | bind the disk action to the new route |
| `apps/api/src/__tests__/parkedFanout.contract.test.ts:122` | modify | classify `storageRunway.ts` as visibility |
| `apps/api/src/services/aiToolsAnalytics.ts:268-377` | modify | disk branch reads stored forecasts |
| `apps/api/src/services/aiToolsDevice.ts:321-378` | modify | `volumeForecasts` in `get_device_details` |
| `apps/api/src/services/aiToolsAnalytics.{siteScope,deviceScope}.test.ts`, `aiToolsDevice.volumeForecasts.test.ts`, `__tests__/integration/aiToolsOpsReadsSiteScope.integration.test.ts` | modify / create | AI tests |
| `apps/web/src/components/analytics/StorageRunway.tsx` (+ `.test.tsx`) | create | the list |
| `apps/web/src/components/analytics/AnalyticsPage.tsx` (+ `papercuts`, `customRange` tests) | modify | swap the card, drop the capacity fetch |
| `apps/web/src/components/analytics/CapacityForecast.tsx`, `chartHeight.test.tsx` | delete / modify | removal |
| `apps/web/src/locales/<8>/reports.json` | modify | `analytics.storageRunway.*` |

---

### Task 1: Shared types and `listStorageRunway`

**Files:** Modify `packages/shared/src/types/volumeHistory.ts`. Create
`apps/api/src/services/storageRunway.ts`, `apps/api/src/__tests__/integration/storageRunway.integration.test.ts`.
Modify `apps/api/src/__tests__/parkedFanout.contract.test.ts` (`VISIBILITY_MODULES`).

**Interfaces:**
- Consumes: C1 `deviceVolumes`, C4 columns; `devices`, `organizations`, `sites`;
  `notParkedDeviceCondition` (`services/unassignedPool/selectorPredicate.ts:36`).
- Produces: C5 `StorageRunwayRow`, `StorageRunwayResponse` (verbatim), and

```ts
export type StorageRunwayWindow = 30 | 90 | 180 | 'all';
export async function listStorageRunway(params: {
  scope: ReadonlyArray<SQL | undefined>;   // ANDed into rows, total and gatheringCount
  withinDays: StorageRunwayWindow;
  page: number; limit: number;
  today: string;                           // YYYY-MM-DD (C2 utcDay)
}): Promise<StorageRunwayResponse>;
```

Runs in the caller's DB context (request or tool call); three statements in sequence (rows, total,
gathering). `deviceName = coalesce(devices.display_name, devices.hostname)`. Fixture: `createPartner`,
`createOrganization`, `createSite` (two sites), `createDevice` from `./db-utils`; volumes and forecast
columns seeded through the admin connection; the service called inside `withSystemDbAccessContext` with
the scope conditions a test supplies.

- [ ] **Step 1: Write the failing integration tests.** `TODAY = '2026-12-03'` passed explicitly.

```ts
it('lists growing volumes soonest first with every C5 field', async () => {
  // V1 growing 2026-12-20, V2 growing 2026-12-10 (earliest null), V3 'flat', V4 'insufficient_history'.
  // withinDays 90 -> data [V2, V1]; V2 row toEqual { volumeId, deviceId, deviceName: 'SRV-01', orgId, orgName: 'Org A',
  //   siteId, siteName: 'Site 1', mountPoint: 'D:', totalBytes, freeBytes, paceBytesPerDay, projectedFullOn: '2026-12-10',
  //   earliestFullOn: null, usesEstimatedHistory: false }; pagination { page: 1, limit: 50, total: 2 }; gatheringCount 1.
});
it('the window includes today + withinDays and excludes the day after', async () => {
  // projected 2027-01-02 (today + 30) and 2027-01-03 (+31), 2026-11-30 (past), 2029-11-01 (far)
  // 30 -> ['2026-11-30', '2027-01-02']; 'all' -> all four.
});
it('leaves out Quick Support, parked and decommissioned devices', async () => {
  // one growing volume each on: is_ephemeral device, device in an 'unassigned_pool' org, decommissioned device,
  // plus one insufficient_history volume on each -> data [], gatheringCount 0.
});
it('a site-restricted caller sees only their sites\' rows, total and gathering count', async () => {
  // site 1: 2 growing + 1 gathering; site 2: 3 growing + 2 gathering.
  // scope [inArray(devices.siteId, [site1])] -> total 2, gatheringCount 1, every row siteId site1.
});
it('pages with a stable order', async () => {
  // 5 volumes, two sharing a projected day; limit 2 -> pages 1..3 concatenated = the unpaged order, total 5 on each.
});
it('another org\'s volumes never appear under an org condition', async () => {
  // scope [eq(deviceVolumes.orgId, orgA)] with org B volumes present -> no org B row, org B not in the counts.
});
```

- [ ] **Step 2: Run and see them fail.** `pnpm test-stack up` (once), then this file alone:
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/storageRunway.integration.test.ts`.
  Expected: FAIL, cannot resolve `../../services/storageRunway`.

- [ ] **Step 3: Implement** the types and `listStorageRunway`: base conditions (`growing`, the C4 columns
  non-null, `eq(devices.isEphemeral, false)`, `notParkedDeviceCondition()`,
  `ne(devices.status, 'decommissioned')`), the window, then `...scope`. Inner join `devices` on id and
  org, inner join `organizations`, left join `sites`. Add to `VISIBILITY_MODULES`:
  `'services/storageRunway.ts': 'read model: Analytics storage runway list and query_analytics disk answers, under the caller org, site and exact-device scope; selects no fan-out targets'`.

- [ ] **Step 4: Run it.** Step 2's command, plus
  `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(api): list stored volume forecasts across clients"`.

---

### Task 2: `GET /analytics/storage-runway`

**Files:** Create `apps/api/src/routes/analyticsStorageRunway.ts` and `.test.ts`. Modify
`routes/analytics.ts` (mount), `services/mcpCoverage.ts`, `services/aiGuardrails.routeBinding.contract.test.ts`,
`__tests__/integration/storageRunway.integration.test.ts`.

**Interfaces:**
- Consumes: Task 1; `resolveAnalyticsOrgScope` (`routes/analyticsQueryScope.ts:47`);
  `normalizeSiteAllowlist` (`services/siteAllowlist.ts:23`); `requireScope`, `requirePermission`
  (`middleware/auth`); `PERMISSIONS.DEVICES_READ`; C2 `utcDay`.
- Produces: C5 route; `export const analyticsStorageRunwayRoutes: Hono`.

Handler: `requireScope('organization', 'partner', 'system')`,
`requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action)`, `zValidator('query', …)`
with `withinDays: z.enum(['30','90','180','all']).default('90')`, `orgId: z.string().uuid().optional()`,
`page: z.coerce.number().int().min(1).default(1)`, `limit: z.coerce.number().int().min(1).max(100).default(50)`.
Then org scope (400/403 as the resolver returns), site allowlist (empty → `{ data: [], pagination: { page,
limit, total: 0 }, gatheringCount: 0 }` with no query), device allowlist, and `listStorageRunway` with
`scope: [orgScope.orgCondition(deviceVolumes.orgId), siteCondition, deviceCondition]`,
`today: utcDay(new Date())`.

- [ ] **Step 1: Write the failing tests.** Unit (`analyticsStorageRunway.test.ts`, mocks as in
  `routes/analytics.test.ts` around the capacity cases at `:545`, with `../services/storageRunway`
  mocked):

```ts
it('defaults to 90 days, page 1, limit 50', async () => {
  // GET /storage-runway -> listStorageRunway called with withinDays 90, page 1, limit 50, today = utcDay(now)
});
it.each([['withinDays=45'], ['limit=101'], ['page=0'], ['orgId=nope']])('rejects %s with 400', async (q) => {});
it('rejects an orgId the caller cannot reach with 403 and never queries', async () => {});
it('an empty site list returns an empty page without querying', async () => {
  // permissions.allowedSiteIds = [] -> 200 { data: [], pagination: { page: 1, limit: 50, total: 0 }, gatheringCount: 0 };
  // listStorageRunway not called
});
it('passes the exact-device allowlist as a condition', async () => {});
```

  Integration (append to `storageRunway.integration.test.ts`; `analyticsRoutes` mounted on a Hono app
  under `/analytics`, tokens from `setupTestEnvironment`, site list set as
  `__tests__/integration/analyticsSiteScope.integration.test.ts` does with `setSiteList` and
  `clearPermissionCache`):

```ts
it('a site-restricted user gets only allowed sites over HTTP', async () => {
  // same seed as the Task 1 site test -> data all site 1, pagination.total 2, gatheringCount 1
});
it('a partner user sees every reachable org, and ?orgId narrows to one', async () => {});
it('a user without devices.read gets 403', async () => {});
```

- [ ] **Step 2: Run and see them fail.**
  `cd apps/api && npx vitest run src/routes/analyticsStorageRunway.test.ts` (FAIL: module missing) and the
  integration file alone (FAIL: 404).

- [ ] **Step 3: Implement, mount and register.**
  - Mount after `:459` with a comment naming spec §7.2.
  - `mcpCoverage.ts`: `'analyticsStorageRunway.ts': { tools: ['query_analytics'] }`.
  - Route binding: keep the `/capacity` row at `:911` as
    `{ tool: 'query_analytics', action: 'capacity_predictions', input: { metricType: 'cpu' }, routeFile: 'analytics.ts', method: 'get', path: '/capacity' }`
    and add `{ tool: 'query_analytics', action: 'capacity_predictions', input: { metricType: 'disk' }, routeFile: 'analyticsStorageRunway.ts', method: 'get', path: '/storage-runway' }`.
    The `input` form exists (`:736`, `:929`); both routes require `devices.read`, as does the tool
    (`services/aiGuardrails.ts:2219`).

- [ ] **Step 4: Run them.** Step 2's commands, plus
  `cd apps/api && npx vitest run src/__tests__/mcp-coverage.test.ts src/services/aiGuardrails.routeBinding.contract.test.ts src/routes/analytics.test.ts`
  and `pnpm --filter @breeze/api test:site-scope-coverage` (the route scanner must see the new file's
  site gate). Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(api): GET /analytics/storage-runway"`.

---

### Task 3: AI tools read the stored forecasts

**Files:** Modify `apps/api/src/services/aiToolsAnalytics.ts`, `aiToolsDevice.ts`,
`aiToolsAnalytics.siteScope.test.ts`, `aiToolsAnalytics.deviceScope.test.ts`,
`__tests__/integration/aiToolsOpsReadsSiteScope.integration.test.ts`. Create
`apps/api/src/services/aiToolsDevice.volumeForecasts.test.ts`.

**Interfaces:**
- Consumes: Task 1; `orgWhere` (`aiToolsAnalytics.ts:29`); `siteScopeCondition`, `deviceScopeCondition`,
  `siteAllowlistOf`, `SITE_SCOPE_EMPTY_NOTE` (`services/aiToolsSiteScope.ts`).
- Produces: `query_analytics` disk answer
  `{ source: 'volume_forecasts', capacityPredictions: StorageRunwayRow[], showing, total, gatheringCount }`
  (`withinDays: 'all'`, `limit` = the tool's existing `limit`, page 1; `input.deviceId` adds
  `eq(deviceVolumes.deviceId, …)`; an empty site allowlist returns
  `{ capacityPredictions: [], showing: 0, scopeNote: SITE_SCOPE_EMPTY_NOTE }`).
  `get_device_details` adds `volumeForecasts: Array<{ mountPoint, state, paceBytesPerDay, projectedFullOn,
  earliestFullOn, basisDays, usesEstimatedHistory, computedFor, totalBytes, freeBytes }>`: the device's
  `device_volumes` rows with `forecast_state IS NOT NULL`, by `mount_point`, at most 16, as a seventh read
  in the handler's existing `Promise.all` (`aiToolsDevice.ts:321-378`).

- [ ] **Step 1: Write the failing tests.**

```ts
// aiToolsAnalytics.siteScope.test.ts (storageRunway mocked)
it('the disk answer comes from stored forecasts, scoped by org, site and device', async () => {
  // { action: 'capacity_predictions' } with allowedSiteIds ['site-A'] -> listStorageRunway called once,
  // withinDays 'all'; its scope renders the org, site and device conditions; source 'volume_forecasts'.
});
it('the stored-forecast answer carries usesEstimatedHistory', async () => {});
it('an empty site list returns the scope note without reading', async () => {});
// existing rollup-fallback and capacity_predictions-table cases: input gains metricType 'cpu'.

// aiToolsAnalytics.deviceScope.test.ts: the four exact-device cases (:94-151) run twice, once with
// metricType 'cpu' (old path, unchanged assertions) and once for disk (listStorageRunway scope carries
// the device condition).

// aiToolsDevice.volumeForecasts.test.ts (rigTables pattern from aiToolsDevice.placement.test.ts)
it('get_device_details includes each volume\'s stored forecast', async () => {});
it('a device with no stored forecasts returns volumeForecasts []', async () => {});
```

  Integration (`aiToolsOpsReadsSiteScope.integration.test.ts:274-330`): re-seed the disk case as
  `device_volumes` forecasts (in-site, out-of-site, cross-org) instead of `capacity_predictions` rows; the
  three existing expectations stay (only the in-site volume returns).

- [ ] **Step 2: Run and see them fail.**
  `cd apps/api && npx vitest run src/services/aiToolsAnalytics.siteScope.test.ts src/services/aiToolsAnalytics.deviceScope.test.ts src/services/aiToolsDevice.volumeForecasts.test.ts`.
  Expected: FAIL, `listStorageRunway` not called; `volumeForecasts` undefined.

- [ ] **Step 3: Implement** the branch at the top of the `capacity_predictions` block (before the
  `capacityPredictions` read) and the seventh read. Keep the devices join inside `storageRunway.ts`;
  `aiToolsAnalytics.ts` passes conditions only, so the parked fan-out discovery does not newly pick it up.

- [ ] **Step 4: Run them.** Step 2's command, the integration file alone, and the AI contract tests:
  `cd apps/api && npx vitest run src/services/aiToolIndex.test.ts src/services/aiGuardrails.routeBinding.contract.test.ts src/services/aiTools.userOwnedRelease.contract.test.ts src/services/aiToolOutput.test.ts`.
  Expected: PASS, index bytes unchanged (budget 7040 B, `aiToolIndex.test.ts`).

- [ ] **Step 5: Commit.** `git commit -m "feat(api): AI tools answer disk capacity from stored forecasts"`.

---

### Task 4: The Storage runway list (web)

**Files:** Create `apps/web/src/components/analytics/StorageRunway.tsx` and `StorageRunway.test.tsx`.
Modify `apps/web/src/locales/{de-DE,en,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/reports.json`.

**Interfaces:**
- Consumes: C5 types (`@breeze/shared`); `fetchWithAuth` (`apps/web/src/stores/auth`, adds `?orgId=`);
  `ResponsiveTable` (`components/shared/ResponsiveTable.tsx`); `formatBytes`; W02b `formatForecastDay`,
  `formatPaceMonthly`, `utcToday`.
- Produces: `export default function StorageRunway(props: { refreshToken: number }): JSX.Element`.
  Test ids: `analytics-storage-runway` (root), `storage-runway-window-<30|90|180|all>`,
  `storage-runway-row`, `storage-runway-estimated`, `storage-runway-empty`, `storage-runway-error`.

Layout per §10.2: title "Storage runway", window buttons (`aria-pressed`), columns Device (link to
`/devices/<deviceId>#performance/storage`, C6), Client (shipped as "Organization", with the site name
below it), Volume, Used (`formatBytes(total − free, 1)` /
`formatBytes(total, 1)`), Pace (`formatPaceMonthly(pace, true)` + "/mo"), Projected full
(`formatForecastDay`; within 90 days adds "(in N days)"; on or before today "(due now)"). Page size 25,
previous / next. Empty: "No volumes are projected to fill in this window" plus, when `gatheringCount > 0`,
"{{count}} volume(s) still gathering history" (`_one` / `_other`). As shipped (#13090, C5 amendment):
each row carries `computedFor`, and the Used cell adds "as of <date>" when `computedFor` is more than one
day before today (UTC); a forecast that used estimated history carries an "Estimated" badge.

- [ ] **Step 1: Write the failing tests** (`fetchWithAuth` mocked; `vi.setSystemTime('2026-12-03T12:00:00Z')`).

```ts
it('requests 90 days on mount and again for each window', async () => {
  // first call '/analytics/storage-runway?withinDays=90&page=1&limit=25'; click window 30 -> withinDays=30&page=1
});
it('renders a row per volume, linking to the device Storage card', async () => {
  // href '/devices/dev-1#performance/storage'; 'SRV-01', 'Org A', 'D:', '1.6 GB / 1.8 GB'-style used text
});
it('marks a row that used estimated history', async () => {
  // usesEstimatedHistory true -> storage-runway-estimated inside that row only
});
it('projected dates: past, within 90 days, beyond 90 days', async () => {
  // '2026-12-01' -> '(due now)'; '2027-01-14' -> contains '(in 42 days)'; '2027-04-20' -> month and year, no '(in'
});
it('shows the empty state with the gathering count', async () => {
  // data [], gatheringCount 3 -> storage-runway-empty contains '3 volumes still gathering history'
});
it('a failed request shows the error, not the empty state', async () => {
  // 500 -> storage-runway-error present, storage-runway-empty absent
});
it('pages forward and back', async () => {});
it('refetches when refreshToken changes', async () => {});
```

- [ ] **Step 2: Run and see them fail.** `cd apps/web && npx vitest run src/components/analytics/StorageRunway.test.tsx`.
  Expected: FAIL, cannot resolve `./StorageRunway`.

- [ ] **Step 3: Implement** the component and add `analytics.storageRunway.*` to `en/reports.json`,
  then the same keys translated in the other seven (`_one` / `_other` plurals only).

- [ ] **Step 4: Run it.** Step 2's command, plus
  `cd apps/web && npx vitest run src/lib/i18n/localeParity.test.ts src/lib/i18n/keyUsage.test.ts`.
  Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(web): Storage runway list"`.

---

### Task 5: Swap it into the Analytics capacity tab

**Files:** Modify `apps/web/src/components/analytics/AnalyticsPage.tsx`,
`AnalyticsPage.papercuts.test.tsx`, `AnalyticsPage.customRange.test.tsx`, `chartHeight.test.tsx`, the
eight `reports.json`. Delete `apps/web/src/components/analytics/CapacityForecast.tsx`.

**Interfaces:** Consumes Task 4. Produces no new export.

- [ ] **Step 1: Write the failing tests.**

```ts
// AnalyticsPage.papercuts.test.tsx — replaces 'names the capacity metric in the card title' (:64-68)
it('the capacity tab shows the Storage runway list', async () => {
  window.location.hash = 'capacity';
  render(<AnalyticsPage />);
  expect(await screen.findByTestId('analytics-storage-runway')).toBeInTheDocument();
  expect(screen.queryByText('Disk Capacity Forecast')).not.toBeInTheDocument();
});
it('never requests /analytics/capacity', async () => {
  // on overview and on capacity: no fetch URL starts with '/analytics/capacity'
});
it('requests storage-runway only on the capacity tab, without date-range params', async () => {
  // overview: no storage-runway call; capacity: one call, URL has no startDate/endDate/range
});
// AnalyticsPage.customRange.test.tsx (:52, :70): the path lists drop '/analytics/capacity'.
```

- [ ] **Step 2: Run and see them fail.**
  `cd apps/web && npx vitest run src/components/analytics/AnalyticsPage.papercuts.test.tsx src/components/analytics/AnalyticsPage.customRange.test.tsx`.
  Expected: FAIL, `analytics-storage-runway` not found; `/analytics/capacity` still requested.

- [ ] **Step 3: Implement.** Remove the capacity fetch, state and normaliser (`:82`, `:308`, `:530`,
  `:733-741`, the `'capacity'` entry in the error join near `:856`), the `capacityCard`, and the import;
  render `<StorageRunway refreshToken={…} />` in the capacity tab panel (`:1299-1312`) where `capacityCard`
  was, the token incremented by the same effect that calls `fetchAnalyticsData` (`:868-870`). Delete
  `CapacityForecast.tsx` and its `chartHeight.test.tsx` case. Delete
  `analytics.capacityForecast.*` and `analytics.analyticsPage.widgets.capacity` from all eight locales
  after `rg -n "capacityForecast\.|widgets\.capacity" apps/web/src` shows no reader.

- [ ] **Step 4: Run them.** Step 2's command, plus
  `cd apps/web && npx vitest run src/components/analytics src/lib/i18n`. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(web): Storage runway replaces the capacity chart on Analytics"`.

---

### Task 6: Pre-PR checks

- [ ] **Step 1: Whole suites.** `pnpm --filter @breeze/api test --run` and `pnpm --filter @breeze/web test --run`.
  Expected: PASS (registry and contract tests go red only in the full run).
- [ ] **Step 2: Typecheck.** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit; echo "exit=$?"`
  then `pnpm --filter @breeze/shared typecheck` and `cd apps/web && pnpm exec astro check; echo "exit=$?"`
  (the CI typecheck job's steps, `.github/workflows/ci.yml:593-599`). Expected: `exit=0` for each. Never
  pipe through `tail`.
- [ ] **Step 3: Integration and coverage,** against `pnpm test-stack up`, one file at a time:
  `storageRunway`, `aiToolsOpsReadsSiteScope`, `analyticsSiteScope`, each with
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/<name>.integration.test.ts`;
  then `pnpm --filter @breeze/api test:site-scope-coverage`, `pnpm --filter @breeze/api test:integration-suite-coverage`,
  and `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`. A "No test files
  found" line means the suite did not run. No migration in this wave, so `pnpm db:check-drift` must
  report nothing new.
- [ ] **Step 4: See it.** On a `worktree-stack` with W03a run once, open `/analytics#capacity` as a
  partner user, then as a site-restricted user; screenshot both for the PR. Check a row's link lands on
  the device's Storage card.
- [ ] **Step 5: Tear down.** `pnpm wt-stack down` and `pnpm test-stack down`; say what is left running.
- [ ] **Step 6: PR.** Body: `Closes #<W03b sub-issue>`; Merge Danger: the Analytics capacity tab changes
  from a chart to a list, the web no longer calls `GET /analytics/capacity`, `query_analytics` disk answers
  change source; Review Focus test names; Contract notes below. Docs are W05's.

## Contract notes

1. **Site restriction pattern** (decision 1) differs from the spec's wording "as `GET /analytics/capacity`
   does with its allowed device ids" (`routes/analytics.ts:1500-1512`). Same effect, applied in SQL and
   across orgs.
2. **Route-binding row.** The existing `/capacity` binding (`aiGuardrails.routeBinding.contract.test.ts:911`)
   gains `input: { metricType: 'cpu' }`, and a second row binds the disk answer to `/storage-runway`.

## Not verified

- W02b's exports (`formatForecastDay`, `formatPaceMonthly`, `utcToday`) are taken from the W02b plan; if
  they land under other names, use those and keep the tests' expected strings.
- Whether `siteScopeCondition` (`aiToolsSiteScope.ts:96`) returns a condition that renders `false` for an
  empty list as the comment says, or whether the tool should test `siteAllowlistOf(auth)?.length === 0`
  first; the plan tests the empty-list case either way.
- Whether the site-scope route scanner reads sub-router files mounted from `analytics.ts`; Task 2 Step 4
  runs it.
