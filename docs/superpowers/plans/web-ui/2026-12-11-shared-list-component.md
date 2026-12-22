---
tracking_issue: LanternOps/breeze#13852
---

# One List Component, Devices First — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every page that lists devices mounts one shared list (`ObjectList` core plus the
`DeviceListView` preset) that filters, sorts and pages on the server through `POST /devices/query`,
with the same selection, bulk bar, row menu, columns, states and URL state as the Devices list.

**Architecture:** The API gains one list endpoint that compiles scope, exclusions, the filter
condition group (`buildGroupSQL`), search and a sort whitelist into a fixed number of statements that
does not grow with the number of organizations, plus a per-list preference write. A measured
10,000-device benchmark gates the web cutover. The web builds a generic core in
`components/shared/list/` and a device preset, mounts it on the Devices page behind a per-partner
preview feature, then makes it the default (with "select all matching", classes, CSV and the deploy
hand-off), removes the old list one release later, and moves the other device lists onto it page by
page.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod validators in
`packages/shared`, Astro + React islands, Vitest (unit, integration, web jsdom), Playwright.

**Spec:** `docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md` (approved; owner
rulings in §8, 2026-12-11). § numbers below refer to it.

**Written against:** `origin/main` at `407f47a2f6` (2026-12-11). Re-check every `path:line` before
editing; lines drift.

**Evidence labels.** **verified**: the plan author re-read the code at that revision. **reported**: a
read-only exploration pass cited `path:line` and the author did not re-read it. **not checked**: an
assumption the wave must confirm before relying on it. Every factual claim about existing code below
carries one of these.

**Read before any wave:** `CLAUDE.md`, `docs/agents/ui-coherence.md` (web waves, all of it),
`apps/web/DESIGN.md` (Tables; Dialogs, Drawers & Menus; density), `docs/agents/testing.md`,
`docs/agents/tenancy-rls.md`, `apps/api/migrations/README.md` (waves with a migration slot).

## Global Constraints

- **No tenancy change** (spec §5). No new table, no new tenant-scoped column, no RLS policy change, no
  cascade or export registration. If a wave finds it needs one, it stops and the plan is amended under
  `docs/agents/tenancy-rls.md` first.
- **No bulk endpoint changes** (OD-3, OD-4). Bulk endpoints keep receiving `deviceIds` and keep their
  caps: 500 for commands, lifecycle, scripts and maintenance, 100 for site move (verified:
  `routes/devices/schemas.ts:418-421, :520-524, :534-548`, `services/scriptRunRequest.ts:28-34`;
  `services/maintenanceStepUpLimits.ts:24` reported). No task edits `EXECUTION_REFUSED_AGENT_FIELDS`
  or `isExecutionRefusedFilterField` (`services/filterEngine.ts:130-151, :172-175`, verified).
- **A fixed number of reads per request.** `POST /devices/query` issues at most three data reads: one
  batched reference read (only when groups are named or an included projection declares `verifyArgs`,
  W6a: the patch ring), the page, and the count (W3a1 folds the
  class counts into the count). Each data read runs under `withFilterStatementTimeout`
  (`services/filterEngine.ts:883`, verified), which adds its own setup and restore statements; reads run
  **in sequence**, never in a `Promise.all` (the helper opens a savepoint; `docs/agents/tenancy-rls.md`,
  `withDbTransaction` traps). Neither the data reads nor the total round trips depend on the number of
  organizations.
- **The list never shows** Quick Support (ephemeral) or parked devices, and shows decommissioned
  devices only on request — the same conditions `GET /devices` applies (`routes/devices/core.ts:910,
  :1003-1004`; :910 verified, :1003 reported).
- **Request path** under `withDbAccessContext` (the device routers' `authMiddleware`; reported
  `middleware/auth.ts:971`). A caught query failure is isolated with `withDbTransaction`, catch
  outside it.
- **Web:** mutations through `runAction`; transient state in `window.location.hash`
  (`lib/hashParams.ts`, `lib/useHashState.ts`); dates and numbers through `lib/dateTimeFormat.ts` and
  `lib/i18n/format.ts`; overlays are `Dialog`, `ConfirmDialog`, `Drawer`; empty states use
  `shared/EmptyState.tsx`; every new interactive element carries a `data-testid`.
- **Locales:** every new or removed `en` key changes in all 8 locales (`de-DE en es-419 fr-CA fr-FR
  it-IT pt-BR tr-TR`, reported). New error codes go in `packages/shared/src/constants/errorCodes.ts`
  and `errors.json` in every locale (`translationCoverage.test.ts`, reported).
- **Copy:** "Organization", "Device", "Network asset", "Manual asset", "Device group", "Preview
  feature" (`ui-coherence.md` §2). "View" is not used for a saved set.
- **Guard tests are shrink-only.** A wave that removes a hand-written overlay, tab strip,
  `window.confirm` or local date formatter from a file in a guard baseline removes that file from the
  baseline in the same PR (§"Guard baselines per wave").
- **Public repository:** no person, customer or company names, hosts or IPs in code, tests, commits
  or PR bodies. Benchmark output is posted as numbers only.
- **PR statement:** every web PR carries the `ui-coherence.md` §6 statement (page type, shared parts
  used, count of hand-written tables, overlays, tab strips, search boxes and formatters added, with a
  reason and an issue for any above zero; exceptions to rule 6 and every column that loses sort).
- After the last commit of an API wave, run the **whole** API unit suite (`cd apps/api && npx vitest
  run`); several registry contracts fail only in the full run.

## Review Focus

Inputs the spec implies that a happy-path test does not reach. Each has a test in the task named.

1. **A user restricted to some sites, or with an empty site allowlist, querying all organizations,
   a group, or "select all matching".** Only allowed sites' devices; an empty allowlist is zero rows,
   never all rows; a site outside the allowlist in `scope.siteIds` is 403. (W1a Task 3, W3a1 Task 2)
2. **A filter at the bounds** (21 conditions, depth 4, an unknown field, a one-character search, a
   `groupId` the caller cannot read — including inside a negated condition, an org-wide group seen by a
   site-restricted user, a partner-wide group seen by an org-scoped caller, an `in` with 10,000
   values). 400 for the shape, 404 for the group, members limited to the caller's organizations and
   sites. (W1a Tasks 1 and 4)
3. **Ties and blanks across pages.** 120 devices with the same `lastSeen` (or null) paged at 50: every
   device appears exactly once across pages 1–3, blanks last in both directions. (W1a Task 2)
4. **"Select all matching" where the set changes between the count and the confirm** (a device goes
   decommissioned, a row is excluded, the set crosses the cap). The dialog shows the server's
   eligible and skipped counts at confirm time; over the cap the action is disabled with its reason;
   no ids are returned over the cap. (W3a1 Task 2, W3a2 Task 2)
5. **Two tabs writing preferences for two lists at once**, and a second account in the same browser.
   Neither list's preferences are lost; the second account starts from defaults. (W1b Task 1,
   W2a Task 3)

---

## Waves

Sub-waves of one wave run **in parallel off `main`** against the contracts below; none is stacked on
another. "Merges after" is a merge-order gate, not a base branch.

| Wave | Scope | Area | Size | Depends on (merged) | Exit criterion |
|---|---|---|---|---|---|
| W1a | `POST /devices/query` (agent class): scope, exclusions, filter, search, sort whitelist, page, total, caps, typed timeout, groups; shared types and validator; RLS integration test; benchmark script | API + shared | L | — | merged; integration suite green |
| W1b | Per-list preference write `PATCH /users/me/preferences/lists/:listId` | API + shared | S | — | merged |
| O1 | Benchmark run on W1a code; numbers posted on #13124 | operator | — | W1a | every §3.14 target met, or a recorded owner decision per miss |
| W2-0 | Web list contract types (`components/shared/list/types.ts`, `lib/deviceList/types.ts`) | web | S | W1a, W1b | merged |
| W2a | Generic core `components/shared/list/` | web | L | W2-0 | merged; Test Web green |
| W2b | Device preset modules: data client, column and action registries, legacy hash and storage adapters | web | M | W2-0, W1a (C1 constants), W1b | merged |
| W2c | `DeviceListView` on the Devices page behind preview feature `device_list_v2`; the device-list guard | web + shared key | M | W2a, W2b, O1 | merged; old list still the default |
| W3a1 | `/devices/query` classes (`UNION ALL`, class counts), `/devices/query/targets`, `/devices/query/export` | API | M | W1a | merged |
| O1b | Benchmark re-run with classes and the targets case | operator | — | W3a1 | targets p95 ≤ 500 ms; class cases within C6 targets |
| W3a2 | Devices list completion behind the flag: select all matching, classes, grid on the source, CSV, live updates, test ports | web | L | W2c, W3a1 | merged; Playwright green with the preview on |
| W3a4 | Default on, old list reachable for one release; C8 writers switch to new keys | web + shared key | S | W3a2, W3a3, O1b | merged |
| W3a5 | Group review in the new device list (#14079): `admission` projection and filter, server-resolved Admit and Dismiss, column, state filter, counts and decisions on the Devices page | API + shared + web | M | W3a2, W3a3, #13833, #13834, #13835 | merged before W3a4 |
| W3a3 | Action registry drives `DeviceActions.tsx`; org Devices tab (behind the flag); the whole deploy hand-off by reference (writer and reader) | web | M | W2c, W3a1 | merged |
| W3b | Remove the old list, the Devices page's `fetchAllDevices` call and group-membership fetch, `DeviceFilterBar` and its switch; stop writing old hash keys | web | S | W3a4 in a release | merged one release after W3a4 |
| W4a | `software` projection | API | M | W1a | merged |
| W4b | Software Inventory application drawer becomes `DeviceListView` (#13115) | web | M | W3a4, W4a | merged; S3 passes in a browser |
| W5 | Group A device lists, one PR per page | web | M | W3a4 | each page merged |
| W6a | `patch` projection, one PR (`policyCompliance` is out of the feature, owner ruling 1) | API | M | W1a, W4a | merged; projection integration suites green; three `patch` benchmark cases recorded |
| W6b | Group B pages, one PR per page; a page needing another projection gets its API PR first | web (+ API per page) | L | W3a4; W6a for `PatchComplianceView` | each page merged, or closed as deferred group B |
| W7 | `DeviceCell` in group C tables | web | M | W2a, W2b | merged |

Plan wave names map to the feature's sub-issues in table order (W1a → #13853 … W7 → #13869); O1 and O1b are operator steps without sub-issues.

Branches: one per row, `feature/13852-shared-list-component/wave-<sub-issue#>`. PR body:
`Closes #<sub-issue#>`.

### Issues this unblocks

| Issue | Unblocked by | What it uses |
|---|---|---|
| #13115 Software Inventory device list | **W4b** (with W4a) | the drawer is `DeviceListView` with the `software` preset; selection, bulk bar, row menu |
| #8959 Mass-uninstall discovered software | **W4b** | the preset's page-action slot for "Uninstall <application>"; the action itself ships in #8959's own plan with its bulk endpoint |
| #13139 Pinned groups on the dashboard | **W1a + W1b** | the counter is `POST /devices/query { scope: { groupIds: [id] }, pageSize: 10 }` reading `total`, so it equals the list's rows for the same user; pins live in `users.preferences` under their own key, written with C3's atomic per-key statement (#13139's plan adds that route), and are resolved under the user's current access on every read |
| #8957 Config policy assignment filters | **W1a** | the assignment "match preview" (count and a sample) is `POST /devices/query` with the assignment's filter; its resolver and `groupId` exclusion work are its own |
| #7947 Multi-select everywhere | device lists: **W2c** (flagged) / **W3a4** (default) through **W6b**; other objects: a later feature on the same core | #7947 closes after the last wave of `docs/superpowers/plans/web-ui/2026-12-19-multi-select-non-device-lists.md` (W8b). Alerts move onto the shared list in the page review (ui-coherence D8), not here (owner ruling OD-10, 2026-12-19). |

## Sequencing and gates

1. **W1a and W1b** start at once; they touch different files.
2. **O1 gates W2c.** W2-0, W2a and W2b may build and merge before O1, because nothing user-visible
   mounts them. W2c, which puts the list in front of a partner, merges only after O1 records every
   §3.14 target met, or after the owner decides on each miss in the W1a PR thread.
3. **W3a1 and W4a** are API-only and may start any time after W1a merges, in parallel with W2.
   **W6a** starts after W4a merges (it registers against W4a's `projections/compile.ts` and the C2
   interface as W4a amended it); W4a merged on 2026-12-12 (#13936), so W6a may start now.
4. **W3a2 and W3a3** start after W2c and W3a1 merge, in parallel with each other, both behind the
   flag. **W3a4** (the default flip) starts after both merge and O1b has recorded the targets
   measurement, so the deploy hand-off and the record-page registry ship with the cutover. W3a3 owns
   the deploy writer and reader end to end; W3a2 does not edit `components/devices/list/deviceActions.ts`
   or `lib/selectionHandoff.ts`. The old list keeps its own deploy writer (`DevicesPage.tsx:1880-1893`,
   verified) until W3b deletes it with the old list.
5. **W3b** waits for a release that carries W3a4, and starts after that release.
6. **W4b, W5, W6b** need W3a4 merged (the device list is the default, so a page that mounts it shows
   the shipped list). Each W5 and W6b page is its own PR and may run in parallel with the others.
7. The UI coherence guard tests (#13816) are on `main`, so waves use `uiCoherenceGuard.ts` and shrink baselines in the same PR.
8. `pnpm test` runs neither RLS coverage nor integration suites. W1a, W3a1, W4a and W6a run
   `pnpm test-stack up`, the named integration files, then `pnpm test-stack down`.

## Operator steps (not fixer tasks)

| Id | When | What | Output goes to |
|---|---|---|---|
| O1 | W1a merged | `DEVICE_LIST_BENCHMARK_CONFIRM=1 pnpm --filter @breeze/api device-list-query:benchmark` on a production-class Postgres (C6). Read-only against its own seeded database. | #13124 comment: the C6 table, numbers only; gate for W2c |
| O1b | W3a1 merged | The same with `--classes` (network and manual assets seeded) and the targets case | #13124 comment; gate for W3a4 |
| O2 | W2c deployed | Switch on `device_list_v2` for our own partner first (Administration → Preview features), then for partners who ask | #13124 comment: which regions, no partner names |
| O3 | W3a4 deployed | Rerun `ui-coherence.md` §4 S3 and S4 in a browser; update the "today" column | `docs/agents/ui-coherence.md` §4 in the W4b PR |
| O4 | W3a4 released | Start the W3b clock: one release with the old list reachable | release notes |

## Migration slots

Newest committed migration at `407f47a2f6`: `2027-02-16-210000-webhook-deliveries-generation-backfill.sql`
(verified). Slots are reserved, not promised: W1a adds a file only if its measurements need it.

- W1a, sort indexes if a sort key misses its target: `2027-02-17-100000-devices-list-sort-indexes.sql`
- W1a, trigram search index only if substring search misses its target (OD-9):
  `2027-02-17-110000-devices-list-search-trgm.sql`. `pg_trgm` is already installed
  (`migrations/0001-baseline.sql:9253`, verified: `gin_trgm_ops` in use).

Rules: first line `-- @no-transaction`; `CREATE INDEX CONCURRENTLY IF NOT EXISTS`; no row writes; no
inner `BEGIN;`; re-check the newest name on `origin/main` before enqueue and rename to sort after it;
`pnpm db:check-drift`. No other wave has a migration.

## Contracts between waves

A wave's implementer sees only their own wave. These names and shapes are shared; a wave that changes
one updates it here in the same PR.

### C1. Shared types and validator (W1a, `packages/shared`)

`packages/shared/src/types/deviceList.ts` (create), exported from the types barrel:

```ts
export type DeviceListClass = 'agent' | 'network' | 'manual' | 'all';
export type DeviceRowClass = Exclude<DeviceListClass, 'all'>;
export type DeviceListSortDir = 'asc' | 'desc';
export const DEVICE_LIST_PAGE_SIZES = [10, 25, 50, 100, 200] as const;
export type DeviceListPageSize = (typeof DEVICE_LIST_PAGE_SIZES)[number];

export interface DeviceListQuery {
  scope: { orgIds?: string[]; siteIds?: string[]; groupIds?: string[] };
  class: DeviceListClass;              // W1a accepts 'agent' only; W3a1 adds the rest
  filter?: FilterConditionGroup;
  search?: string;                     // trimmed, 2..100 chars
  sort?: { key: DeviceListSortKey; dir: DeviceListSortDir };  // absent = natural order
  page: number;                        // 1-based
  pageSize: DeviceListPageSize;
  include?: DeviceListProjectionRequest[];   // ≤ 3; registry empty until W4a
  includeDecommissioned?: boolean;
  includeTotal?: boolean;              // default true
  fields?: Array<'disks' | 'warranty'>; // optional heavy fields, sent only when their column is on
}

export interface DeviceSummary {
  rowId: string;                       // `${class}:${id}` (§3.1)
  id: string;
  class: DeviceRowClass;
  orgId: string; orgName: string;
  siteId: string | null; siteName: string | null;
  hostname: string; displayName: string | null;
  status: string; os: string | null; osVersion: string | null;
  lastSeenAt: string | null; enrolledAt: string | null;
  // + every field a W2b default-visible or chooser column reads; the W1a PR lists them and
  //   trims to what columns use (§3.2 rule 6). Optional fields appear only when requested via
  //   `fields` (disks, warranty: §3.14 response size).
  projections?: Record<string, unknown>;
}

export interface DeviceListPage {
  data: DeviceSummary[];
  pagination: { page: number; pageSize: DeviceListPageSize; total: number | null };
  classCounts?: Record<DeviceRowClass, number>;   // W3a1
  appliedSort: { key: DeviceListSortKey; dir: DeviceListSortDir } | null;
  evaluatedAt: string;
}
```

`packages/shared/src/constants/deviceListColumns.ts` (create): `DEVICE_LIST_COLUMN_IDS` (the column
ids of `components/devices/columnVisibility.ts:9-66`, 44 reported) and
`DEVICE_LIST_SORT: Record<DeviceListColumnId, { key: DeviceListSortKey } | { lostSort: string }>`.
`DeviceListSortKey` is the union of the `key` values. Every column the browser sorts today
(`DeviceList.tsx:844-1000` `sortValue` keys, verified: hostname class type organization site os
osVersion osBuild architecture role isHeadless status pendingReboot cpu ram power cpuModel cores
ramTotal diskTotal lastSeen agentVersion watchdogVersion helperVersion wanIp lanIp serverUrl tags
lastUser uptime enrolled desktopAccess reliability hardwareHealth warranty vpn serial productSku
hardwareModel assetTag location source, plus `diskUsage`, which sorts by a scope-sensitive computed
value, `DeviceList.tsx:1362-1368`, verified; `attention` is not sortable today) gets an entry.
`lostSort` carries the reason that goes in the PR statement. The natural order today is `displayName ||
hostname` with numeric, case-insensitive collation (`host-2` before `host-10`), blanks last, `id` last
(`mergedListFilter.ts:387-392`, verified); W1a Task 6 either reproduces it on the server (an ICU
`und-u-kn-true` collation in the sort-index slot) or records the change in the PR.

`packages/shared/src/constants/deviceBulkActions.ts` (create, W1a so W2b and W3a1 both build on
`main`): `DEVICE_BULK_ACTIONS: Record<DeviceBulkActionId, { minTargets: number; maxTargets: number;
classes: DeviceRowClass[]; excludeStatuses: string[]; sameOrg?: true; matching: boolean }>` for every
id the bulk bar uses today (reported `DeviceList.tsx:3134-3569`: compare, reboot, send-message,
run-script, deploy-software, maintenance-on, maintenance-off, move-site, add-to-group,
remove-from-group, wake, link-multiboot, link-vm-host, decommission, delete-manual, restore,
permanent-delete; the page also handles reboot_safe_mode, shutdown, lock). Limits come from the
schemas: 500 commands, lifecycle, scripts, maintenance, group remove (and 500 on group add, as the
web does today, reported `bulkActionGating.ts:208`); move-site 100 with `sameOrg`; link groups 2–10
(verified `routes/devices/schemas.ts:481`); compare 2–4 (reported `DevicesPage.tsx:1749`).
`matching: false` for compare and the link actions, which are offered only on ticked rows.

`packages/shared/src/validators/deviceList.ts` (create): `deviceListQuerySchema` (strict), with
`MAX_FILTER_CONDITIONS = 20` (leaves, counted recursively), `MAX_FILTER_DEPTH = 3` (the root group is
depth 1), `MAX_FILTER_VALUES = 500` per `in`/`notIn` operand, `MAX_PROJECTIONS = 3`, `MAX_SCOPE_IDS
= 100` per array, search `2..100` after trim, `page` integer `1..10_000`. The shared
`filterConditionGroupSchema` has no maximum and recurses through `z.lazy` (`validators/filters.ts:119-132`,
verified), so the bounds are enforced by `checkFilterBounds(raw: unknown): FilterBoundsIssue | null`,
an iterative walk that runs **before** the recursive parse and stops at the first excess (depth,
leaves, operand length). Field, operator and value combinations are validated before compilation
(C2 `filter.ts`), so every malformed filter is a 400, never a 500 from the compiler.

### C2. `POST /devices/query` (W1a; classes W3a1)

Route file `apps/api/src/routes/devices/query.ts` exporting `deviceQueryRoutes`, mounted in
`routes/devices/index.ts` **before** `coreRoutes`, like the bulk routers (verified :150-167). Middleware:
`authMiddleware`, `requireScope('organization','partner','system')`, `requirePermission(DEVICES_READ)`
(as `GET /devices`, reported `core.ts:867-872`). Not behind a preview feature (it is an API; #13139
and #8957 call it).

Responses:

| Case | Status | Body `code` |
|---|---|---|
| ok | 200 | `DeviceListPage` |
| schema, unknown filter field, unknown sort key, unknown projection, sort key not valid for the class | 400 | `INVALID_LIST_QUERY` with `details.path` |
| `scope.orgIds` naming an org outside `auth.canAccessOrg` | 403 | `ACCESS_DENIED` |
| `scope.siteIds` outside the site allowlist | 403 | `ACCESS_DENIED` |
| a `groupIds` entry or a `groupId` condition the caller cannot read | 404 | `DEVICE_GROUP_NOT_FOUND` |
| any statement over its time budget | 503 | `LIST_QUERY_TIMEOUT` (never a partial page) |

Compilation (`apps/api/src/services/deviceListQuery/`, create; one file per concern):

- `scope.ts` `deviceListScopeConditions(auth, permissions, query): SQL[]`: `eq(isEphemeral,false)`,
  `notParkedDeviceCondition()`, `auth.orgCondition(devices.orgId)` (one `IN` list of accessible org
  ids, reported `middleware/auth.ts:405-416`), `scope.orgIds` after the 403 check, the site rules
  exactly as `core.ts:939-966` (verified): with an allowlist, a requested site outside it is 403 and
  an empty allowlist is `sql\`false\``; without one, requested `siteIds` still narrow the result.
  Decommissioned unless `includeDecommissioned`. W3a1 applies the same function's org and site rules
  inside the network and manual branches (their routes do the same, reported `network.ts:191-244`,
  `manualAssetOps.ts:203`). W3a1 as built: `orgAndSiteConditions` in `scope.ts` holds those rules for
  all three branches; `classCounts` is returned on every request that reads a total, whatever its
  class; a network row's status is its reachability (read for the page's network rows through
  `loadReachability`, one more bounded read only when the page holds one), so a `status` condition
  never matches a network row and a `status` sort puts network rows last.
- `groups.ts` `resolveReadableGroups(auth, permissions, ids): Promise<ReadableGroup[]>`: one batched
  read of every group named in `scope.groupIds` **and** in any `groupId` condition of the filter,
  positive or negated, under the caller's RLS (the partner-wide SELECT branch on `device_groups`,
  reported `migrations/2027-01-12-200000-device-groups-partner-ownership.sql:111-113`). Each group must
  then pass the same checks the group routes apply: `canReadGroup` (verified `routes/groups.ts:246-252`:
  org groups by org access, partner groups only for a partner caller whose org access is not `none`)
  and `groupSiteAllowed` for site-restricted callers (verified `services/groupSiteAccess.ts:13-18`; an
  org-wide group fails closed for them). Extract both into a service both routes call; do not copy
  them. Any failure is the 404. Membership is `EXISTS (SELECT 1 FROM device_group_memberships m WHERE
  m.device_id = devices.id AND m.group_id = ANY(...))`, constrained like `memberOrgCondition`
  (reported `routes/groups.ts:307`) to the caller's organizations, and by the outer site conditions.
  Memberships reference agent devices only, so a group condition fails for network and manual rows in
  W3a1. `buildGroupSQL` compiles `groupId` conditions as `EXISTS` (reported `filterEngine.ts:527-551`).
- `filter.ts` `compileDeviceListFilter(group): SQL`: validate every leaf field against
  `FILTER_FIELDS` (`services/filterFieldCatalog.ts`), `custom.*`, and the request's projection
  fields; unknown → 400; then `buildGroupSQL` (verified :744).
- `search.ts`: `deviceSearchCondition(term, fields = 'name')` in `routes/devices/searchFilter.ts`
  (reported :12, today hostname and display name) gains a `'list'` field set: hostname, display name,
  serial, asset tag, last user, WAN IP (`devices.lastSeenIp`, reported `core.ts:1379`) and LAN IP
  (an `EXISTS` on the source `core.ts:1271-1297` reads, reported; not checked which table). `GET
  /devices` keeps `'name'`. Substring `ILIKE` with `escapeLike` (OD-9).
- `sort.ts` `buildDeviceListOrder(sort, dir): SQL[]`: from `DEVICE_LIST_SORT`; blanks last in both
  directions; final tie-breakers `class` then `id` in the same direction (class matters once W3a1
  unions three tables whose ids are independent); natural order when absent (C1). Organization and
  Site sort by name through joins on `organizations` and `sites`.
- `run.ts` `runDeviceListQuery(auth, permissions, query): Promise<DeviceListPage>`: the deadline
  (`DEVICE_LIST_REQUEST_DEADLINE_MS = 1500`) starts before the group read. Read 1 groups (when named),
  read 2 page (`LIMIT pageSize OFFSET (page-1)*pageSize`), read 3 `count(*)` with the same
  `FROM`/`WHERE` (skipped when `includeTotal: false`). In sequence, each in
  `withFilterStatementTimeout` with `timeoutMs = min(500, floor(remaining))`; when `floor(remaining) <
  1` the request answers 503 without calling the helper (which throws an ordinary error for a
  non-positive value, verified :888-890). `FilterQueryTimeoutError` (reported `filterEngine.ts:847,
  :951`) maps to 503 `LIST_QUERY_TIMEOUT`. Offset paging is stable for an unchanged set; a write between
  two page reads may shift rows, which is why the live-update banner (W3a2) exists.
- `projections/index.ts`: `DEVICE_LIST_PROJECTIONS: Record<string, DeviceListProjection>` (empty in
  W1a; `software` from W4a) with

```ts
export interface DeviceListProjection {
  name: string;
  argsSchema: z.ZodTypeAny;                 // parse failure: 400 at include.<i>.args
  lateral(args: unknown): SQL;              // LEFT JOIN LATERAL ... ON true, one row per device
  select: Record<string, SQL>;              // becomes projections.<name>; reads the lateral's alias
  sortKeys?: Record<string, SQL>;           // join the whitelist for this request; read the lateral's alias,
                                            // so the ordering statement adds the lateral too
  filterFields?: Record<string, {
    deviceReported: boolean;
    // W4a: takes the parsed args, so a field matches on the same row as the projection
    // (software: name, vendor and version on one installation). Self-contained: it also
    // runs in the count statement, which has no projection join.
    compile(op: string, value: unknown, args: unknown): SQL;
  }>;
}
```

  `projections/compile.ts` (W4a) checks `include` (unknown name, args, a name twice: 400) and binds
  each projection's filter fields and sort keys to its args; `run.ts` passes them to `filter.ts` and
  `sort.ts` and adds the joins and `jsonb_build_object(...) AS proj_<name>` columns to the page
  statement only. A projection adds no read. Projection sort keys are listed in
  `DEVICE_LIST_PROJECTION_SORT_KEYS` (`packages/shared/src/constants/deviceListColumns.ts`) so the
  shared validator accepts them; the API answers 400 when the projection is not included.
  W3a1 x W4a (merge, the spec and this plan were silent on projections for the asset classes; the
  conservative reading): a projection reads data only agent devices have, so its lateral joins the
  agent branch alone. Network and manual rows carry the projection's `empty` value (declared on the
  projection: for `software`, what the lateral yields for a device without the application); a
  projection filter field fails its leaf for them like any field the class lacks; a projection sort
  key is a NULL of its declared `sortKeyTypes` type there, so they sort last in both directions. The
  count statement still takes no projection join. Targets accept `include` and list a projection
  filter field declared `deviceReported` in `deviceReportedFields`; export accepts it for filter and
  sort but never reads or writes a projection value (projections are not column ids).

  W6a adds an optional `verifyArgs?(args): DeviceListArgsCheck | undefined` to `DeviceListProjection`,
  with `DeviceListArgsCheck = (tx, auth) => Promise<void>` (as built: a binder, so a projection whose
  args name nothing to check adds no read; `patch` without `ringId` returns `undefined`).
  `compile.ts` collects the checks as `argChecks`; `run.ts`'s `assertCompiledGroupsReadable` runs
  them inside the reference read (the group check's bounded read), and each throws a typed 404 for an
  argument naming something the caller cannot read (`patch`: `PATCH_RING_NOT_FOUND` for the ring).
  Compilation stays free of reads. Targets (resolution and preflight) and export call the same
  `assertCompiledGroupsReadable`, so they take `patch` like any projection: its filter fields and
  sort keys choose and order their rows under the list's scope, and a ring the caller cannot read is
  the same 404 `PATCH_RING_NOT_FOUND` (pinned in `deviceListPatchProjection.integration.test.ts`).

  W5 (#13866, Quarantined Devices) registers a projection, `quarantine`: no args, no
  filter fields, no read check. Its lateral names only the listed device's own `quarantined_at` and
  `quarantined_reason`, each null unless `devices.status = 'quarantined'`, so a row shows what
  `GET /agents/quarantined` shows for that device and nothing for a device in another status.
  `projections.quarantine = { at, reason }`; sort key `quarantine.at` (`timestamp`, blanks last).
  Pinned in `deviceListQuarantineProjection.integration.test.ts`, including the same devices and
  values as `GET /agents/quarantined` for partner, organization, site-restricted and empty-allowlist
  callers.

  W3a5 as built (#14079): projection `admission`, args `{ groupId }`, value
  `{ state, decidedBy, decidedAt, ruleMatches, groupRevision }` (`GroupAdmissionState` or null), filter field
  `admission.state` (`equals`, `in`), no sort key (the old list has none). The values are those of
  `GET /groups/:id/admissions` and so is the check of who reads them (`services/groupAdmissionAccess.ts`,
  used by both). A caller with no review list for the group gets 200 with no state on every row and a
  filter that matches nothing, the same answer for every reason and for an unknown id. The group's rule is
  part of the SQL, so `DeviceListProjection` gains an optional `resolveArgs(args, auth, permissions)`: it
  runs in one bounded read of its own after the reference read, and the request is compiled again with its
  answer (until then the projection compiles to "no state"). `run.ts` `prepareDeviceListQuery` does the
  whole sequence for the list, the targets and the export.

### C3. Per-list preferences (W1b)

`PATCH /users/me/preferences/lists/:listId` in `apps/api/src/routes/userListPreferences.ts` (create),
mounted under `/users` before `userRoutes` (reported `index.ts:956`). `listId` matches
`^[a-z][a-z0-9.-]{0,63}$`. Body `listPreferencesSchema` (`packages/shared/src/validators/listPreferences.ts`):

```ts
{ v: 1, columns: Array<{ id: string; visible: boolean }> /* ≤ 120 */, pageSize: ListPageSize,
  sort?: { key: string; dir: 'asc' | 'desc' } }
```

W1b owns `LIST_PAGE_SIZES = [10, 25, 50, 100, 200]` and `ListPageSize` in that file and adds the
`PREFERENCES_TOO_LARGE` error code (with `errors.json` × 8), so it builds on `main` without W1a. W2-0
adds a test that `DEVICE_LIST_PAGE_SIZES` (C1) equals `LIST_PAGE_SIZES`. The body replaces the whole
list entry (the route is a per-key write; the spec names it `PATCH`).

One statement: `UPDATE users SET preferences = coalesce(preferences,'{}'::jsonb) ||
jsonb_build_object('lists', coalesce(preferences->'lists','{}'::jsonb) || jsonb_build_object($id,
$value)) WHERE id = <me> AND octet_length((<that expression>)::text) <= 65536 RETURNING
preferences->'lists'->$id`. No row returned → 400 `PREFERENCES_TOO_LARGE` (64 KB, the same cap
`PATCH /users/me` enforces, verified `routes/users.ts:906-908`). `DELETE` on the same path removes the
key. The router declares its own `use('*', authMiddleware)`, as `userRoutes` does (verified
`routes/users.ts:66`), because it is mounted before `userRoutes`.

`PATCH /users/me` changes in one way: it never writes the `lists` key from its body and merges the
rest atomically in SQL (`preferences = coalesce(preferences,'{}') || $patchWithoutLists`, the 64 KB
check in the same statement), instead of the read-then-write merge at `routes/users.ts:902-910`
(verified). Without this, the web's whole-object PATCH (`lib/userPreferences.ts:8-27`, verified in the
spec) would overwrite a list written by C3 in another tab. `GET /users/me` already returns
`preferences` (not checked).

### C4. Web contract types (W2-0)

`apps/web/src/components/shared/list/types.ts`: `ListColumn<Row>` (spec §3.1, verbatim, plus
`testId?: string`), `ObjectAction<Row, Q>` (§3.4, with `run: (targets: ActionTargets<Q>)`,
`minTargets?: number` and, for ticked rows whose page is gone, `appliesToFacts?: (facts: RowFacts)`,
which `bulk`-surface actions set), `ListLoadError { kind: 'forbidden' | 'timeout' | 'invalid' |
'network'; message: string }`, `ListContext { scope: 'all' | 'org'; orgId:
string | null; permissions: ReadonlySet<string> }`, `ListQueryState { filter; search; sort; page;
pageSize; cls?; groupIds?; columns?; includeTotal? }`, `Page<Row> { rows: Row[]; total: number | null; classCounts? }`,
`ListSource<Row, Q> = { kind: 'server'; toServerQuery(state: ListQueryState): Q; load(q: Q, signal:
AbortSignal): Promise<Page<Row>> } | { kind: 'static'; rows: Row[] }`, `Selection<Q>` (§3.3, with
`query: Q`), `RowFacts { class; status; orgId; siteId; decommissioned: boolean }`, `ActionTargets<Q> =
{ mode: 'ids'; ids: string[]; facts: RowFacts[] } | { mode: 'matching'; query: Q; excluded: string[] }`,
`ListPreferences` (C3 body), `MatchingCount { eligible: number; overCap: boolean; blockReason:
BlockReason | null }` and `MatchingResolution` (C7's resolution body, generic over the id type). A
`matching` selection stores the **effective server query** (`Q`, for
devices the full `DeviceListQuery`: scope, locked preset ANDed with the user filter, search, class,
projections and `includeDecommissioned`) captured when the user chooses "select all matching", never
a re-derivation from UI state, so a hand-off or a later resolution cannot widen it.

`apps/web/src/lib/deviceList/types.ts`: re-exports `DeviceSummary`, `DeviceListQuery`,
`DeviceListPage` from `@breeze/shared` and declares `DeviceRow = DeviceSummary`.

### C5. `ObjectList` props (W2a)

```ts
export interface ObjectListProps<Row, Q = unknown> {
  listId: string;                         // preference key
  hashPrefix?: string;                    // hash key prefix; set when two lists share a page
  label: string;                          // accessible name of the table
  columns: ListColumn<Row>[];
  defaultColumns: string[];
  source: ListSource<Row, Q>;
  getRowId(row: Row): string;
  getRowLabel?(row: Row): string;         // "Select <name>", "Actions for <name>"; defaults to the id
  getRowFacts?(row: Row): RowFacts;
  isSelectable?(row: Row): true | { reason: string };
  actions?: ObjectAction<Row, Q>[];       // row, bulk surfaces
  toolbar?: ReactNode | ((api: ListToolbarApi) => ReactNode);  // filter toolbar slot; the function form reads and writes filter, search, class and groups
  presetChip?: { label: string };         // locked preset shown as a chip
  states?: Partial<Record<'empty' | 'noMatch' | 'error' | 'forbidden' | 'orgRequired', ReactNode>>;
  requiresOrg?: boolean;
  onMatchingPreflight?(actions: ObjectAction<Row, Q>[], query: Q, excluded: string[]): Promise<Record<string, MatchingCount>>;
  testId: string;
}
```

W2a changes from the first draft: `label` and `getRowLabel` added (the table and the row controls need
accessible names), `toolbar` also takes a function of `ListToolbarApi` (the filter state lives in the
list's hash state, so a static node could not change it), and `onMatchingResolve` is left for W3a2,
whose confirm step calls it and decides its shape (an optional prop, so adding it is additive). A
bulk action's `run` receives every ticked row (`ids` with aligned `facts`) or the captured matching
query; eligibility gates the control and gives the skip count, it does not filter the targets.

W3a2 as built (additive): the confirm step of "select all matching" lives in the device preset
(`components/devices/list/MatchingConfirmDialog.tsx`, called from `DeviceListView`'s action `run`), so
`ObjectList` gains no `onMatchingResolve`. `ObjectList` gains `renderBody(rows)` (the grid view draws
the page as cards: same source, states and pager), `liveRow(row)` (live changes patched into the
page's rows in place) and `ListToolbarApi.selection` (ticked row ids, or all matching with its
exclusions; the CSV menu reads it). `ListColumn` gains `sortDisabledReason` (a header that cannot
sort now says why: class `all` and the asset classes sort only by `DEVICE_LIST_CLASS_SORT_KEYS`,
`@breeze/shared`, pinned to the API's `classes.ts` by a test). The web `MatchingResolution.skipped`
keys are the server's (`MatchingSkipReason`: `excluded`, `notAgent`, `notManual`, `decommissioned`,
`status`). The three CSV exports (this page, the ticked rows, all matching) all go through
`/devices/query/export`, the page by its row ids, so every file has the one format of the owner ruling.

W3a5 as built (additive): `ObjectList` gains `narrowKey` (the page's own narrowing outside the filter: a
change goes to page one and clears the selection) and `selectionKey` (a change clears the selection);
`ObjectAction` gains `blockedReason` (disabled everywhere with that reason); `RowFacts` gains
`admission`. `DeviceListView` gains `groupReview` (`components/devices/list/useDeviceListReview.tsx`).

Exports from `components/shared/list/index.ts`: `ObjectList`, `ColumnChooser`, `BulkBar`, `ListPager`,
`ListStates`, `useListHashState`, `useListSelection`, `useListPreferences`, `DeviceCell` (W7).

### C6. Benchmark (W1a code, O1 run)

`apps/api/scripts/device-list-query-benchmark.ts` + `.lib.ts` + `.lib.test.ts`, package script
`device-list-query:benchmark`, refusing to run without `DEVICE_LIST_BENCHMARK_CONFIRM=1` (precedent:
`partner-group-eval-benchmark`, reported `apps/api/package.json:29`, seeding with `generate_series`
and an in-process devices-list probe at `.lib.ts:373`).

Fixture (`seedDeviceListFixture`): one partner; 300 organizations; 10,000 agent devices: one org of
3,000, nine of 400, 290 sharing the remaining 3,400 (none above 20); 3 sites per org; 40 installed
applications per device in `software_inventory`; two custom fields; 50 network assets and 50 manual
assets per large org (O1b re-runs with them). Users: a partner user with access to all organizations
(fleet view), and an organization user in the 3,000-device organization restricted to one of its three
sites (site restriction is an organization-user axis; partner users have none, verified
`routes/users.ts:156-161`).

Cases, each run as `breeze_app` through the request RLS context, 50 iterations after 5 warm-ups,
recording p50, p95, max, statement count and response bytes:

| Case | Target (spec §3.14) |
|---|---|
| all orgs, no filter, page 1, size 50 | p95 ≤ 300 ms |
| same, last page | p95 ≤ 300 ms |
| three-condition filter with one `software.*` condition | p95 ≤ 600 ms |
| same, site-restricted organization user | p95 ≤ 600 ms |
| one `custom.*` condition | p95 ≤ 600 ms |
| count statement alone | p95 ≤ 150 ms (else the client 30 s reuse is the plan of record) |
| search `"web"` (substring) | p95 ≤ 300 ms (else the trigram slot) |
| 8 concurrent requests of the filter case | p95 ≤ 600 ms each |
| response size, page of 50, default columns | ≤ 250 KB |
| statement count, 1 org vs 300 orgs | equal |
| each sort key in `DEVICE_LIST_SORT` | p95 ≤ 300 ms, else index slot or `lostSort` |
| O1b: class `all`, page 1 and last page | p95 ≤ 300 ms |
| O1b: targets resolution for run-script, 3,000 matching | p95 ≤ 500 ms |
| W4a: `software` projection, three-condition filter, sorted by `software.app.version` | p95 ≤ 600 ms |
| W6a: `patch` projection sorted by `patch.attention`, page 1, all orgs | p95 ≤ 600 ms, each statement under 500 ms |
| W6a: filter `patch.failed greaterThan 0` with the count | p95 ≤ 600 ms |
| W6a: site-restricted organization user, `ringId`, `patch.compliant equals false` | p95 ≤ 600 ms |
| W6b: `securityStatus` projection sorted by `securityStatus.status desc`, page 1, all orgs | p95 ≤ 600 ms |
| W6b: filter `securityStatus.passwordPolicyCompliant equals false` with the count | p95 ≤ 600 ms |

`evaluateDeviceListBenchmark(results): { pass: boolean; misses: string[] }` pins these thresholds; the
`.lib.test.ts` asserts each threshold fails one millisecond above.

### C7. Selection resolution and export (W3a1)

`POST /devices/query/targets` body `{ query: DeviceListQuery, excluded: string[] /* rowIds, ≤ 1000 */ }`
plus either `{ countOnly: true, actions: DeviceBulkActionId[] }` or `{ action: DeviceBulkActionId }`.

- **Preflight (`countOnly`)**, called when a `matching` selection opens the bulk bar: one read with
  `count(*) FILTER (WHERE <eligible for a>)` per action, returning `{ counts: Record<id, { eligible;
  overCap; blockReason: BlockReason | null }> }` with `BlockReason = 'mixedOrg' | 'belowMin'`, so an over-cap or blocked item is disabled with its
  reason before the user clicks.
- **Resolution (`action`)**, called when the user confirms: one read (a CTE over the matching rows)
  that returns the skip counts, the eligible count and at most `maxTargets + 1` eligible ids together,
  so the counts and ids are consistent:

```ts
{ eligibleIds: string[];          // empty when overCap or blocked
  eligibleCount: number; maxTargets: number; overCap: boolean;
  blockReason: BlockReason | null;
  skipped: Partial<Record<'notAgent' | 'notManual' | 'status' | 'decommissioned' | 'excluded', number>>;
  moveFacts?: Array<{ id: string; siteId: string }>;   // move-site: the per-device expectedSiteId
  deviceReportedFields: string[];  // field ids; 'group:hidden' when a group's rule is not readable
}
```

An action with `matching: false` is 400 here. W3a1: a row whose class the action does not take is
`notAgent` (agent actions) or `notManual` (`delete-manual`); nothing eligible is `belowMin`. There is
no separate `removed` reason: a row outside an action's statuses (restore, permanent delete) is
`status`, and a decommissioned row an action skips is `decommissioned`. Order: excluded, class, status. `deviceReportedFields` holds the fields of the effective
filter, of the stored rules of every referenced dynamic group (positive or negated, following nested
references the way `services/deviceGroupTargetJudge.ts` does, reported :11), and the list search's
fields when `search` is set (`hostname`, `displayName`, `lastUser`), for which `isExecutionRefusedFilterField` is true (for example `software.installed`,
verified `filterEngine.ts:141-145`). A partner group whose rule the caller may not read (rules are
redacted for non-partner callers, verified `routes/groups.ts:360-365`), and any referenced group the
caller could not read through the groups API (organization, partner and site axes, so a group outside a
site-restricted caller's sites too), contributes `'group:hidden'` instead of its field ids, and the confirmation shows the generic note "Selected by a device group whose
rule may use values devices report about themselves." (owner answer 1). Exact field labels still appear
for filters and groups the user can read. Projection filter fields count when their
`deviceReported` is true (`software.app.*`; every `patch.*` field except `patch.lastScannedAt`, W6a).
`projections/compile.ts` returns only the leaf compilers today, so W3a1 makes it also return the flag
of each projection field the filter uses.

**W6a2 as built (#14080, additive).** `DeviceBulkActionId` gains `patch-scan` and `patch-install`
(agent class, decommissioned skipped, `matching: true`, 500 each, pinned by
`deviceBulkActions.parity.test.ts` to `PATCH_SCAN_MAX_DEVICES` and `PATCH_INSTALL_MAX_DEVICES` in
`routes/patches/schemas.ts`). They are **page-only** (`DEVICE_PAGE_BULK_ACTION_IDS`): the web standard
registry (`bulkSpecs()`, `DEVICE_ACTION_PERMISSIONS`, C4/C5 `DeviceActionId`) is keyed by
`DeviceStandardBulkActionId` and never offers them, and `DeviceListView` treats a `pageActions` entry whose
id is a page-only id as resolving through C7: its limits come from `DEVICE_BULK_ACTIONS`, its permission
from `DEVICE_PAGE_ACTION_PERMISSIONS` (`devices:execute`), ticked rows go to its own `run`, and "all
matching" goes through the resolution, `MatchingConfirmDialog` and `onMatchingTargets(id, …)`. The bulk
endpoints are `POST /patches/scan` (at most 500 `deviceIds`) and `POST /patches/install`
(`{ deviceIds }`, one patch job per organization; see `services/patchBulkInstall.ts`).

**W3a5 as built (#14079, additive).** `DeviceBulkActionId` gains the page-only `group-admit` and
`group-dismiss` (agent class, decommissioned skipped, `matching: true`, at most
`MAX_GROUP_ADMISSION_DEVICE_IDS`, with `admissionStates`: the review states each takes). They resolve
against the query's `admission` projection (400 without one); a row in another state is skipped as
`admissionState`. Their resolution adds `groupRevision` (sent back with the decision) and `reviewDevices`
(the resolved devices with name, organization, site, enrollment time and state): the confirmation lists
them and the decision is made on exactly those, so a device proposed after the confirmation opened is
never admitted. A set chosen by its review state reports the group rule's device-reported fields. The
endpoint stays `devices:read`: `POST /groups/:id/admissions` alone decides who may decide. Remove, Keep
and Undo dismissal take ticked rows only.

`POST /devices/query/export` body `{ query, columns: DeviceListColumnId[], rowIds?: string[] /* ≤
10,000, ids-mode selection, intersected with the query's scope */ }` → `text/csv`. One read of at
most 10,001 rows inside the request's RLS transaction; more than 10,000 is 422 `EXPORT_TOO_LARGE`
before any header is sent; the accepted rows are serialized after the read, so nothing streams past
the transaction (precedent `routes/pamAuditExport.ts`, cited by the advisor, not re-read). **Format:
today's Devices export, column by column (owner ruling 2026-12-13)**, so no spreadsheet changes at
cutover: the Device column first, then the requested columns in request order; header text is the
Column chooser's English label with the unit for a numeric cell (`deviceListExportHeader`,
`@breeze/shared`); cells are display labels (class, type, role, OS, OS version, English status, VPN
provider names with inactive VPNs after active ones), `Yes`/`No` booleans (Pending Reboot `Yes` or
blank), ISO 8601 timestamps, bare numbers (CPU/RAM one decimal, blank unless the agent is online),
and an empty cell where the list draws a dash; filename `devices-YYYY-MM-DD.csv`. Pinned by
`export.parity.test.ts`. Not written by the server: `attention`, `diskUsage` (400) and custom-field
columns (not in the list row). Cells starting with `= + - @` are neutralized by the shared `csvRow`.

### C8. Hash keys (W2b codec, W2c writes, W3b stops writing old)

New: `filters` (base64url condition group), `group` (comma-separated `scope.groupIds`), `q`, `sort`
(`<key>.<dir>`), `page`, `size`, `class`, prefixed `<hashPrefix>.` when the page sets `hashPrefix` (a short key chosen per page, e.g.
`devices`; not the `listId`). A copied link
carries the effective class, group, sort and size even where they equal the user's defaults (§3.12). Legacy read: `filtersV2`, `sort` (old form not
checked), `deviceClass`, `orgId` (`components/devices/filterUrl.ts:6, :35-56`,
`deviceClassFilter.ts:58, :94-98`, reported). `orgId` stays the org switcher's. Writers that must
change with W3a4: `components/dashboard/dashboardLinks.ts:68-75` and its callers,
`contracts/deviceCoverageLinks.ts`, `devices/DeviceGroupsPage.tsx`, `devices/UnconvertedSavedFilters.tsx`
(reported).

## CI map

| Job | Catches in this feature |
|---|---|
| Check Migrations | W1a slots only: naming, replay on Postgres 16 and 18, drift |
| Test API | route tests; `parkedFanout.contract.test.ts` (a new `services/` file that reads `devices` must be classified, reported :98-121, :620); `bulkLifecycle.mountorder.test.ts` (mount order); `errorCodes` users; full-suite registry contracts |
| Integration Tests | `deviceListQuery.rls.integration.test.ts`, `deviceListQuery.groups.integration.test.ts`, `deviceListTargets.integration.test.ts`, `userListPreferences.integration.test.ts`, projection suites (`deviceListSoftwareProjection`, `deviceListPatchProjection`), `patchInstallAttemptSql.integration.test.ts`. These never fail in Test API. |
| Test Shared | `deviceList.test.ts` validator caps; `featureMaturity.test.ts` (pins key count, reported :86-95) |
| Test Web | component tests; guard tests (`no-*.test.ts`); `localeParity.test.ts`; `translationCoverage.test.ts`; `no-silent-mutations.test.ts` (literal file list, reported :37, :189) |
| Lint | `.github/scripts/unit-always-tests.txt` for tests that read files (guards, parity) |
| Smoke / Playwright | `e2e-tests/tests/devices-list.spec.ts` (W3a2) |

Cross-package parity: `filterFields.apiParity.test.ts` and `executionRefusedFields.test.ts` read API
source (reported). No wave changes `FILTER_FIELDS` or `EXECUTION_REFUSED_AGENT_FIELDS`.

## Guard baselines per wave

From the guard baselines in `apps/web/src/lib/__tests__/baselines/` (#13816, on `main`) and
`no-clipped-tables`:

| Wave | File | Baseline that shrinks |
|---|---|---|
| W3b | `components/devices/DeviceList.tsx` (deleted) | `no-locale-date-time`; the new device-list guard |
| W4b | `components/software/DeviceDrawer.tsx` | `no-fixed-inset-overlay`, `no-locale-date-time`; device-list guard |
| W5 | `components/admin/QuarantinedDevices.tsx` | `no-fixed-inset-overlay`, `no-locale-date-time` (each only if that page's overlay or formatter is replaced in the move) |
| W5 | `components/devices/DeviceLinkedProfilesTab.tsx` | `no-locale-date-time` |
| W6b | `components/patches/PatchComplianceView.tsx` | `no-locale-date-time` |
| W6b | `components/fleet/FindingDrawer.tsx` (if it moves) | `no-fixed-inset-overlay` |
| W3a3 | `components/devices/DeviceActions.tsx` | none: it stays in `no-fixed-inset-overlay` unless its overlay is replaced, which is not in scope |

No wave file is in `no-handwritten-tablist`, `no-window-confirm`, `no-orphan-pages` or the
`no-clipped-tables` allowlist (verified by grep of those lists). Every W5/W6b page leaves the
device-list guard's baseline in its PR.

---

## W1a — `POST /devices/query`

**Goal:** the list endpoint of C2 for agent devices, bounded, scoped and measured.

**Files:** create `packages/shared/src/types/deviceList.ts`, `constants/deviceListColumns.ts`,
`constants/deviceBulkActions.ts`, `validators/deviceList.ts` (+ tests),
`apps/api/src/__tests__/deviceBulkActions.parity.test.ts`; create `apps/api/src/routes/devices/query.ts` (+ test),
`services/deviceListQuery/{scope,groups,filter,search,sort,run}.ts` and `projections/index.ts`
(+ tests); modify `routes/devices/index.ts`, `routes/devices/searchFilter.ts`,
`packages/shared/src/constants/errorCodes.ts`, `apps/web/src/locales/*/errors.json`,
`__tests__/parkedFanout.contract.test.ts` (classify the new service files); create
`apps/api/src/__tests__/integration/deviceListQuery.{rls,groups}.integration.test.ts`,
`apps/api/scripts/device-list-query-benchmark{,.lib,.lib.test}.ts`; modify `apps/api/package.json`.

### Task 1: Shared contract (C1)

- [ ] Red, `packages/shared/src/validators/deviceList.test.ts`: `accepts the minimal agent query`;
  `rejects 21 leaf conditions` and `accepts 20`; `rejects depth 4` and `accepts depth 3`;
  `rejects a one-character search after trim`; `rejects pageSize 500`; `rejects page 0`;
  `rejects unknown top-level keys` (strict); `rejects 101 orgIds`; `accepts fields disks and warranty and
  rejects any other`; `rejects an in operand of 501
  values`; `checkFilterBounds stops at depth 4 without recursing further` (a 10,000-deep payload
  returns an issue, no stack overflow).
- [ ] Red, `constants/deviceBulkActions.test.ts`: each id's `maxTargets` equals the API schema constant
  it mirrors (import `BULK_COMMAND_MAX_DEVICES`, `BULK_LIFECYCLE_MAX_DEVICES`, `BULK_SITE_MOVE_CAP`
  from the API in an API-side parity test, `apps/api/src/__tests__/deviceBulkActions.parity.test.ts`).
- [ ] Red, `constants/deviceListColumns.test.ts`: `every DEVICE_LIST_COLUMN_IDS entry has a
  DEVICE_LIST_SORT entry`; `every lostSort reason is non-empty`.
- [ ] Implement C1 (types, columns, bulk actions, validator). Errors: `INVALID_LIST_QUERY`, `LIST_QUERY_TIMEOUT`, `DEVICE_GROUP_NOT_FOUND` (if
  absent), `EXPORT_TOO_LARGE` in `errorCodes.ts` and `errors.json` × 8 (`PREFERENCES_TOO_LARGE` is
  W1b's).
- [ ] Green; commit `feat(shared): device list query contract (#13124 W1a)`.

### Task 2: Scope, sort and page

- [ ] Red, `services/deviceListQuery/run.test.ts` (Drizzle mocked; `breeze-testing` patterns):
  `issues the same data reads and the same total round trips for one org and for 300 orgs`;
  `answers 503 without calling the timeout helper when the deadline is spent`; `skips the count when includeTotal is
  false`; `runs the count after the page, never concurrently`; `maps FilterQueryTimeoutError to
  LIST_QUERY_TIMEOUT`; `gives the second statement only the remaining deadline`.
- [ ] Red, `sort.test.ts`: every `DEVICE_LIST_SORT` key compiles; `class, id` are the last order terms
  in the sort's direction; blanks last for asc and desc; natural order when absent; `host-2` before
  `host-10` in natural order, or the test records the accepted change (Task 6).
- [ ] Implement `scope.ts`, `sort.ts`, `run.ts` per C2.
- [ ] Integration red/green in `deviceListQuery.rls.integration.test.ts` (real Postgres, `breeze_app`):
  `120 devices with equal lastSeen appear exactly once across pages 1-3 at size 50`; `null lastSeen
  sorts last in both directions`; `total equals the filtered count`; `a Quick Support device and a
  parked device are never listed`; `decommissioned only with includeDecommissioned`.
- [ ] Commit.

### Task 3: Organization and site scoping

- [ ] Red (integration, same file): two partners; `a partner-1 user sees no partner-2 device through
  any filter, sort, search or include`; `scope.orgIds naming a partner-2 org is 403`;
  `an org-scoped user naming a sibling org is 403`; `a site-restricted user sees only allowed sites`;
  `an empty site allowlist returns zero rows and total 0`; `scope.siteIds outside the allowlist is
  403`; `an unrestricted caller's scope.siteIds narrows the result`; `an org-scoped token sees only its org with no scope given`.
- [ ] Implement in `scope.ts`; route-level 403s in `routes/devices/query.ts`.
- [ ] Commit.

### Task 4: Filter, groups and search

- [ ] Red, `filter.test.ts`: `unknown field → INVALID_LIST_QUERY with the condition path`;
  `custom.<key> passes validation`; `a projection field is unknown when the projection is not
  requested`.
- [ ] Red, `deviceListQuery.groups.integration.test.ts`: `scope.groupIds returns the group's members`;
  `an org-scoped caller reading a partner-wide group of its own partner sees only its org's members`;
  `a partner caller with org access none is 404 for a partner group`; `a site-restricted user naming an
  org-wide group is 404`; `a group of another partner is 404`; `a groupId condition the caller cannot
  read is 404, not empty, also inside notIn`; `groups are read in one batched read`;
  `a software.* condition and a custom.* condition compile in the WHERE clause (one statement)`.
- [ ] Red, `routes/devices/searchFilter.test.ts`: `'name' set unchanged for GET /devices`;
  `'list' set matches serial, asset tag, last user, WAN IP and LAN IP`; `% and _ in the term are
  literal`.
- [ ] Implement `filter.ts`, `groups.ts` (extract `canReadGroup` and `groupSiteAllowed` use into
  a shared service the group routes also call), `search.ts` (read `core.ts:1271-1297` for the LAN IP
  source first).
- [ ] Commit.

### Task 5: Route

- [ ] Red, `routes/devices/query.test.ts`: every C2 status row; `POST /devices/query` is not reached by
  core's `/:id` (extend `bulkLifecycle.mountorder.test.ts` with the new path); `DEVICES_READ` required;
  `class 'network' is 400 until W3a1`.
- [ ] Implement: the route validates, resolves groups, and calls `runDeviceListQuery`, which composes
  `scope.ts`, `groups.ts`, `filter.ts`, `search.ts` and `sort.ts` (this task wires them). Mount before
  `coreRoutes`. Classify `services/deviceListQuery/*.ts` in
  `parkedFanout.contract.test.ts` as fan-out modules calling `notParkedDeviceCondition` (pinned guard
  count) — read the file's rule text first.
- [ ] Commit.

### Task 6: Sort-key inventory and measured indexes

- [ ] For each `DEVICE_LIST_SORT` key: server key with an existing index, or a measured plan at 10,000
  devices from C6, or `lostSort` with the reason. The W1a PR body carries the table.
- [ ] `custom.<key>` sort keys: allowed when the field's type is text, number, date or boolean, compiled
  from the same normalized-value subquery `filterEngine` uses for `custom.*` (reported :228-270); other
  types are 400. Red: `sorts by a number custom field`, `a custom field of another org's definition sorts
  as blank`, `an unsortable type is 400`.
- [ ] If a key needs an index, the slot migration (Migration slots) with a `pg_indexes` assertion in
  the integration suite; `pnpm db:check-drift`.
- [ ] Commit.

### Task 7: Benchmark (code only)

- [ ] Red, `device-list-query-benchmark.lib.test.ts`: the fixture distribution sums to 10,000 over 300
  orgs with one org of 3,000 and none of the 290 small orgs above 20; `evaluateDeviceListBenchmark`
  fails each C6 threshold one unit above it and passes at it.
- [ ] Implement C6; package script. Not run in CI.
- [ ] Commit `perf(devices): device list query benchmark (#13124 W1a)`.

**Exit:** whole API unit suite; Integration Tests; PR body: C2 table, sort-key inventory, "benchmark
not yet run (O1)". Docs: none until W3a (the contract may still change).

### Execution split and parallelism (W1a)

- PARALLEL GROUP A (after Task 1): Task 2 (`run.ts`, `sort.ts`), Task 4 (`filter.ts`, `groups.ts`,
  `searchFilter.ts`), Task 7 (`scripts/`). File-disjoint. Task 3 edits `scope.ts`, which Task 2
  creates: run Task 3 after Task 2.
- Then Task 5 (route; needs 2–4), then Task 6 (needs 7's harness).
- **Opus:** Tasks 2, 3, 4, 5 (scoping, RLS, statement shape). **Sonnet:** Tasks 1, 6 (inventory
  table), 7 (fixture and thresholds).

## W1b — Per-list preference write

**Files:** create `packages/shared/src/validators/listPreferences.ts` (+ test),
`apps/api/src/routes/userListPreferences.ts` (+ test), `apps/api/src/routes/users.ts` (PATCH merge),
`apps/api/src/__tests__/integration/userListPreferences.integration.test.ts`; modify
`apps/api/src/index.ts` (mount), `packages/shared/src/constants/errorCodes.ts` and
`apps/web/src/locales/*/errors.json` (`PREFERENCES_TOO_LARGE`).

### Task 1: Endpoint (C3)

- [ ] Red, integration: `two concurrent PATCHes to different listIds both survive`; `a list PATCH leaves theme
  and other keys unchanged`; `a PATCH /users/me carrying a stale lists object does not change lists`;
  `a PATCH /users/me racing a list PATCH keeps both changes`; `the router answers 401 without a session`; `a body that would push the row past 64 KB is 400 PREFERENCES_TOO_LARGE
  and changes nothing`; `DELETE removes only that list`; `a user cannot write another user's row`
  (the statement keys on the caller's id; forged id in the body is rejected by the strict schema).
- [ ] Red, unit: `listId pattern`; `columns ≤ 120`; `v must be 1`.
- [ ] Implement C3; one statement, no read-modify-write.
- [ ] Green; whole API unit suite; commit `feat(users): per-list preference write (#13124 W1b)`.

### Execution split and parallelism (W1b)

One task, one agent. **Opus** (concurrency and RLS on `users`).

## W2-0 — Web contract types

- [ ] Create C4's two files; a type-only test `types.test-d.ts` or a compile check in an existing test
  run (`cd apps/web && pnpm exec astro check`, as CI runs it, reported `.github/workflows/ci.yml:610`).
  Add the page-size parity test (C3).
- [ ] Commit `feat(web): list contract types (#13124 W2-0)`. **Sonnet.**

## W2a — Generic core `components/shared/list/`

**Goal:** C5, with every behaviour in spec §3.3, §3.5, §3.7–§3.10, §3.12, §3.13 tested on a fake row
type. Nothing mounts it outside tests.

**Files:** create under `apps/web/src/components/shared/list/`: `ObjectList.tsx`, `ListTable.tsx`,
`ListCards.tsx`, `ColumnChooser.tsx` (moved from `components/devices/ColumnChooser.tsx`, behaviour
unchanged; the old file re-exports it until W3b), `BulkBar.tsx`, `ListPager.tsx`, `ListStates.tsx`,
`useListSelection.ts`, `useListHashState.ts`, `useListPreferences.ts`, `useRovingRows.ts`,
`index.ts`, and a test per file; `lib/listPreferences.ts` (client for C3 through `runAction`);
`locales/*/common.json` (`list.*` keys × 8); `lib/__tests__/no-silent-mutations.test.ts` (add
`lib/listPreferences.ts`).

### Task 1: Hash codec

- [ ] Red `useListHashState.test.ts`: round trip of every C8 key; prefixed keys when `hashPrefix` is set;
  keys it does not own (a parent tab, `orgId`, a sibling list) survive a write; a change of filter,
  search, class or scope resets `page` to 1; `size=500` reads as 200; writes with `replaceState`.
- [ ] Implement on `parseHashGrammar` / `writeHashKeys` (reported `lib/hashParams.ts:67, :91`). Commit.

### Task 2: Selection model and announcements

- [ ] Red `useListSelection.test.ts`: header tick adds the page's selectable rows and untick removes
  them; tri-state; ticks survive paging and sorting; `matching` mode after a full page; unticking in
  `matching` adds to `excluded`; a filter, search, scope or class change clears and announces
  "Selection cleared because the filter changed"; shift-click selects a range on the current page
  only; a row with `isSelectable → {reason}` cannot be ticked; row facts are captured at tick time.
- [ ] Implement with a polite `aria-live` region owned by `ObjectList`. Commit.

### Task 3: Preferences

- [ ] Red `useListPreferences.test.ts`: first paint reads `localStorage` key
  `breeze.list.<userId>.<listId>`; a second user id starts from defaults; a server write goes through
  `lib/listPreferences.ts` (`runAction`, PATCH C3) debounced 500 ms; a failed write keeps the local copy
  and toasts once; unknown column ids from storage are dropped.
- [ ] Implement. Commit.

### Task 4: Table, headers and columns

- [ ] Red `ListTable.test.tsx`: renders through `ResponsiveTable` (reported props `table`, `cards`);
  sortable headers are `SortableTh` with `aria-sort` (`namespace` set; reported default `'billing'`);
  a column with `available → {reason}` is hidden in the table and shown disabled with its reason in
  the chooser; `locked` columns cannot be hidden; column order follows preferences;
  `aria-rowcount = total + 1` and `aria-rowindex = offset + index + 2`.
- [ ] Red `ColumnChooser.test.tsx`: today's behaviour (move the existing
  `DeviceList.columnChooser.test.tsx` cases that test the chooser alone).
- [ ] Implement. Commit.

### Task 5: Row menu, inline action, roving focus

- [ ] Red `useRovingRows.test.tsx` modelled on `organizations/board/AccountBoardTable.test.tsx:81-91`
  (verified in the spec): only the active row's controls have `tabIndex 0`; Up/Down move the active
  row and focus its name link; Home/End; Tab walks checkbox → link → inline action → menu; after a row
  action focus returns to that row's menu trigger; a removed row moves focus to the next row.
- [ ] Red: each row has `ActionMenu` (reported props `label`, `items`, `triggerTabIndex`) with the
  `row` surface actions, and at most one `primary` inline action; an action whose `appliesTo` returns
  a reason renders disabled with that reason; an action without its `permission` is absent.
- [ ] Implement. Commit.

### Task 6: Pager and states

- [ ] Red `ListPager.test.tsx`: "1–50 of 3,214" through `lib/i18n/format.ts`; first, previous, numbers
  with ellipses, next, last; sizes 10/25/50/100/200; past the end after a filter change moves to the
  last page; `total: null` shows "Page 3" without a total and no "last".
- [ ] Red `ListStates.test.tsx`: loading skeleton in the column layout, previous rows dimmed on a
  refetch over 300 ms; empty vs no-match (`EmptyState`, Clear filters); error with the server message
  and Retry, filter toolbar still usable; 403 → `AccessDenied`; `requiresOrg` with scope "all" → org
  prompt; a 503 `LIST_QUERY_TIMEOUT` → "Narrow the filter or retry" with bulk actions unavailable.
- [ ] Implement. Commit.

### Task 7: Cards below `sm`

- [ ] Red `ListCards.test.tsx`: `DataCard`/`CardField`/`CardActions` (reported :64-141); `title`,
  `subtitle`, `field` in column order, `hidden` omitted; checkbox top-left; menu in `CardActions`;
  sort becomes a select above the cards; the bulk bar docks to the viewport bottom while anything is
  selected.
- [ ] Implement. Commit.

### Task 8: Bulk bar and assembly

- [ ] Red `ObjectList.test.tsx`: the bulk bar is `role="toolbar"` with a label and shows the selected
  count, "All 3,214 matching selected" (minus exclusions); actions gated on the **eligible** count from
  row facts in `ids` mode; above `maxTargets` the item is disabled with "Run script takes up to 500
  devices; 3,214 are eligible. Narrow the filter."; overflow uses `ActionMenu`; focus returns to the
  bulk trigger after an action; a `staticSource` with more rows than the page size logs one dev-mode
  warning; one request in flight (a new query aborts the old); filter and search debounced 300 ms; a
  server source reuses the last total for 30 s across page turns of the same query and sends
  `includeTotal: false` meanwhile.
- [ ] Implement. Commit.

**Exit:** Test Web green; locale parity; PR §6 statement (shared parts: `ResponsiveTable`,
`SortableTh`, `ActionMenu`, `EmptyState`, `AccessDenied`, `Dialog`; added hand-written tables 0).

### Execution split and parallelism (W2a)

- PARALLEL GROUP A: Task 1 (`useListHashState`), Task 2 (`useListSelection`), Task 3
  (`useListPreferences`, `lib/listPreferences.ts`), Task 6 (`ListPager`, `ListStates`). File-disjoint.
- PARALLEL GROUP B (after A): Task 4 (`ListTable`, `ColumnChooser`) and Task 7 (`ListCards`).
- Then Task 5 (edits `ListTable` row cells), then Task 8.
- Locale keys (`common.json` `list.*` × 8) are owned by Task 8's agent; earlier tasks use the keys
  listed in their tests and Task 8 adds them in one commit.
- **Opus:** Tasks 2, 5, 8 (selection semantics, focus, gating). **Sonnet:** Tasks 1, 3, 4, 6, 7.

## W2b — Device preset modules

**Goal:** everything device-specific that `DeviceListView` (W2c) assembles, built against C4 without
the core.

**Files:** create `apps/web/src/lib/deviceList/deviceListClient.ts`,
`components/devices/list/deviceColumns.tsx`, `components/devices/list/deviceActions.ts`,
`components/devices/list/legacyHash.ts`, `components/devices/list/legacyStorage.ts`, tests for each;
`lib/__tests__/no-silent-mutations.test.ts` (add `deviceActions.ts` if it calls the API).

- [ ] **Task 1 — client.** Red `deviceListClient.test.ts`: `loadDevicePage(query, signal)` POSTs C1 to
  `/devices/query`, passes the signal, maps 403/503/400 to typed `ListLoadError { kind: 'forbidden' |
  'timeout' | 'invalid' | 'network' }`; a preset filter is ANDed with the user filter (preset first).
  Implement. Commit. **Sonnet.**
- [ ] **Task 2 — columns.** Red `deviceColumns.test.tsx`: one `ListColumn<DeviceRow>` per
  `DEVICE_LIST_COLUMN_IDS` entry; `sortKey` present exactly when `DEVICE_LIST_SORT` has a `key`;
  Organization `available` only when `useOrgScope` scope is `all` (reported `hooks/useOrgScope.ts:49`);
  hostname is `locked`, card `title`, an `EntityLink`; organization, site and group cells are
  `EntityLink`s; custom fields become `custom.<key>` columns, sortable when the field type allows; every
  cell renders what today's cell renders (port the per-column assertions from the `DeviceList.*.test.tsx`
  files named in W3a2 Task 5). The Attention column (on by default, reported `columnVisibility.ts:23,
  :228`) is display-only and keeps its batch read for the visible page (`GET
  /devices/attention-counts`, reported; OD-5 B), never sorted or filtered, and is listed as a rule-6
  exception. Implement. Commit. **Sonnet** (mechanical port; Opus review).
- [ ] **Task 3 — actions.** Red `deviceActions.test.ts`: one `ObjectAction<DeviceRow, DeviceListQuery>` per
  `DEVICE_BULK_ACTIONS` id plus the row-only actions (Connect, View, Edit); `appliesTo` reuses
  `bulkActionGating.ts` (reported: `isCommandQueueable` :63, `DECOMMISSION_BLOCKED_BULK_ACTIONS` :96,
  `bulkMoveSiteBlock` :186, `bulkGroupMembershipBlock` :219, `classifyBulkSelection` :264);
  `maxTargets` and `minTargets` equal `DEVICE_BULK_ACTIONS[id]` (from W1a); `confirm: 'destructive'` exactly for
  `CONFIRM_REQUIRED_BULK_COMMANDS` (reported :383) plus decommission and permanent delete; Connect is
  the `primary` for agents, View for network assets, Edit for manual assets; `run` calls the handler
  the page passes in (the dialogs stay in `DevicesPage`). Implement. Commit. **Opus.**
- [ ] **Task 4 — legacy adapters.** Red `legacyHash.test.ts`: `#filtersV2`, old `#sort`,
  `#deviceClass` read and rewritten to C8 with `replaceState`; `#orgId` left to the switcher and adopted
  before the first fetch. Red `legacyStorage.test.ts`: `breeze.devices.columns`,
  `breeze.devices.customColumns`, `breeze.devices.pageSize` (500 → 200) and
  `breeze.devices.columns.orgTab` (→ `org.devices`) migrate once into C3's shape behind a marker key.
  Implement. Commit. **Sonnet.**

### Execution split and parallelism (W2b)

All four tasks are file-disjoint: PARALLEL GROUP A = Tasks 1, 2, 3, 4. Opus for Task 3; Sonnet for
1, 2, 4.

## W2c — `DeviceListView` on the Devices page behind `device_list_v2`

**Goal:** a partner with the preview switched on uses the new list on `/devices`; everyone else keeps
the old one. The device-list guard lands here, because this is the wave that makes the shared list
available to mount.

**Files:** `packages/shared/src/featureMaturity.ts` (`device_list_v2: 'hidden'` in `FEATURE_MATURITY`
and `PARTNER_PREVIEWABLE_FEATURE_KEYS`, verified :15, :106-108) and `featureMaturity.test.ts` (key
count); `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` (reported; read its rule:
a key joins the list only when every check resolves the caller's partner — the web check is
`useFeatureAvailable`, reported `lib/featureMaturity.ts:66`, which does); create
`components/devices/list/DeviceListView.tsx` (+ test); `components/devices/DevicesPage.tsx` (mount
switch near the list mount, reported :2736-2762); create
`apps/web/src/lib/__tests__/no-new-device-tables.test.ts` and its baseline; create
`apps/web/src/lib/__tests__/no-new-fetch-all-devices.test.ts`; `.github/scripts/unit-always-tests.txt`;
`docs/agents/ui-coherence.md` §7 (name the component); contributor note in `CLAUDE.md` Key Patterns
(one line: device lists mount `DeviceListView`).

- [ ] **Task 1 — `DeviceListView`.** Red `DeviceListView.test.tsx`: mounts `ObjectList` with W2b's
  columns, actions and client; a `preset` is a locked chip ANDed with the toolbar filter;
  `DeviceFilterToolbar` with the Groups menu and Save as group is the toolbar (reported mount
  `DevicesPage.tsx:2614`); "Open in Devices" links to `/devices` with preset and user filter in C8;
  page selection and the standard bulk actions on ids call the page's handlers; a page's `pageActions`
  are added after the standard actions and a page cannot pass a list that removes a standard action
  (the prop accepts additions only; test that the standard set is always present); an `emptyState`
  prop supplies the preset's "what to do next" (Devices: add a device; a group: edit its rule); the new
  codec reads old and new keys and **writes both** (C8). Implement. Commit. **Opus.**
- [ ] **Task 2 — flag mount.** Red `DevicesPage.listV2.test.tsx`: with `device_list_v2` unavailable the
  old `DeviceList` renders and `fetchAllDevices` is called (today :706, reported); with it available
  `DeviceListView` renders, `fetchAllDevices` is not called and the `/device-groups?includeMemberships=true`
  fetch (reported :764) is not made; the grid toggle stays on the old path in this wave. Implement.
  Commit. **Opus.**
- [ ] **Task 3 — guards.** Red: `no-new-device-tables.test.ts` per spec §3.15: flags a non-test `.tsx`
  outside `components/shared/list/` that draws rows (`<table`, `<tbody`, or `DataCard` inside `.map(`)
  **and** reads a device row source (imports `fetchAllDevices`, `Device` or `DeviceSummary` types, or
  calls `/devices?`, `/devices/query`, `/device-groups/:id/devices`,
  `/software-inventory/:name/devices`, `/patches/compliance`). Baseline generated by the scan, each
  entry tagged `<group A|B|C|D>: <reason>`; three tests: no new file, no stale entry, no new A/B
  entry. A report-only `hostname|deviceName` listing prints candidates. `no-new-fetch-all-devices.test.ts`:
  callers exactly `DevicesPage.tsx` and `integrations/unifi/unifiHelpers.ts` (reported :119). Both
  registered in `unit-always-tests.txt`. Both match on comment-stripped source (`stripComments` from
  `uiCoherenceGuard.ts`), and the fetch-all guard matches imports and call
  sites only (`lib/scriptsFetch.ts:68` names it in a comment, reported). Add one line naming
  `DeviceListView` to `ui-coherence.md` §7 and to `CLAUDE.md` Key Patterns. Commit. **Sonnet.**
- [ ] **Task 4 — Playwright.** `e2e-tests/tests/devices-list-v2.spec.ts` with the preview switched on
  in the seed: filter, sort, page, reload keeps filter, sort, page and search. `data-testid` only.
  **Sonnet.**

**Exit:** Test Web, Test Shared, Test API (preview-key contract) green; O1 recorded; PR §6 statement.

### Execution split and parallelism (W2c)

PARALLEL GROUP A: Task 1 (`DeviceListView.tsx`), Task 3 (guards, shared key), Task 4 (e2e). Task 2
after Task 1.

## W3a1 — Classes, targets, export (API)

**Files:** `services/deviceListQuery/classes.ts` (create), `run.ts`, `routes/devices/query.ts`;
create `routes/devices/queryTargets.ts`, `routes/devices/queryExport.ts` (`DEVICE_BULK_ACTIONS` is
W1a's);
`__tests__/integration/deviceListTargets.integration.test.ts`; `deviceListQuery.rls.integration.test.ts`.

### Task 1: `UNION ALL` classes (OD-2)

- [ ] Red, integration: `class 'all' pages agents, network assets and manual assets in one order
  with one total`; `row ids are class:id and unique`; `network branch lists only approved, unlinked
  assets`; `manual branch lists only non-retired, unlinked assets` (today's rules, reported
  `network.ts:247-248`, `manualAssetOps.ts:228-230`); `classCounts are computed without the class and
  equal each branch's count`; `a condition on a field a class lacks fails that leaf, so an OR's other
  side still matches`; `a negated operator on a field a class lacks also fails` (field absent never
  matches); `a single class queries only its branch`; `a sort key outside the common projection with
  class 'all' is 400`; site allowlist and org scope apply inside each branch (repeat Task 3 of W1a for
  network and manual).
- [ ] Implement `buildGroupSQLForClass(group, cls)` in `classes.ts` (leaf mapping per class; manual
  assets have no IP and no last-seen columns, reported `db/schema/manualAssets.ts:24`, so those are
  `NULL` in the projection), the union page statement, and one count statement returning the total and
  `classCounts`. Statement count stays two.
- [ ] Commit.

### Task 2: `/devices/query/targets` (OD-3, C7)

- [ ] Red, integration: `returns eligible ids for 40 matching agents`; `600 eligible → overCap, no ids,
  eligibleCount 600`; `600 selected of which 150 network assets → 450 eligible, not over cap`;
  `a set crossing 500 between preflight and resolution answers overCap at resolution`; `network and
  manual rows are counted under notAgent for run-script`; `excluded rowIds are skipped and counted`;
  `decommissioned devices are skipped for reboot`; `rows outside an action's statuses are counted under
  status`; `move-site across two organizations is blocked
  mixedOrg with no ids`; `move-site returns moveFacts with each device's site`; `compare is 400 in
  matching mode`; `deviceReportedFields lists software.installed for a software filter, the stored
  rule's fields for a referenced dynamic group (also negated and nested), and hostname for a search`;
  `a redacted partner group contributes group:hidden`; `preflight returns counts for every requested
  action from one read`; `reads at most maxTargets + 1 ids` (spy on the limit); `a site-restricted
  user's targets stay within the allowlist`; `unknown action is 400`.
- [ ] Implement C7 (route mounted before core; `DEVICE_BULK_ACTIONS` from W1a).
- [ ] Commit.

### Task 3: `/devices/query/export` (OD-7)

- [ ] Red, route test: `returns header and rows for 120 devices`; `10,001 matching is 422
  EXPORT_TOO_LARGE before any header`; `rowIds outside the query's scope are dropped`; `unknown column
  is 400`; `writes today's Devices export format` (parity fixture, owner ruling 2026-12-13); `formula-leading cells (= + - @) are neutralized` (match
  `deviceCsvExport.ts` — not checked).
- [ ] Implement: one read of at most 10,001 rows with the same compile as `/devices/query`, inside the
  request transaction; serialize after the read.
- [ ] Commit; whole API unit suite; Integration Tests; O1's cases re-run with classes (PR body).

### Execution split and parallelism (W3a1)

PARALLEL GROUP A: Tasks 1 (`classes.ts`, `run.ts`), 2 (`queryTargets.ts`), 3 (`queryExport.ts`),
file-disjoint. Tasks 2 and 3 call the W1a compile through `runDeviceListQuery`'s exported builder and
write their agent-class tests first; their class tests (network and manual rows) are added after Task 1
is merged into the wave branch. All **Opus**.

## W3a2 — Devices list completion behind the flag (web)

**Files:** `DeviceListView.tsx`, `DevicesPage.tsx`, `components/devices/list/*` except
`deviceActions.ts` (W3a3),
`DeviceCard` grid path, locales,
`e2e-tests/tests/devices-list.spec.ts` (create), `e2e-tests/pages/DevicesPage.ts` (reported 127 lines).

- [ ] **Task 1 — classes.** Red: the class segment shows `classCounts`; "All" uses the server union;
  sort headers outside the common projection are disabled with a reason in "All". Implement.
- [ ] **Task 2 — select all matching.** Red: after a full page, "Select all 3,214 matching devices"
  (a button with the count in its name); the selection captures the effective `DeviceListQuery`;
  opening the bulk bar calls the `countOnly` preflight and disables over-cap or blocked items with
  their reason; compare and link actions are absent in matching mode; confirming calls the resolution;
  the confirm dialog shows eligible and skipped counts and, when `deviceReportedFields` is non-empty,
  "Selected by <field labels>, which devices report about themselves" (or the generic note for
  `group:hidden`); the bulk endpoint receives `deviceIds` (and move-site its `moveFacts`) from the
  response. Implement.
- [ ] **Task 3 — grid and CSV.** Red: grid view reads the same source and page; CSV offers page
  (column `exportValue`), selection (`ids` mode, through the export endpoint with `rowIds`, because
  off-page ticks hold only row facts) and all matching (≤ 10,000; above it disabled with the reason).
  Implement.
- [ ] **Task 4 — live updates.** Read the existing device status subscription in `DevicesPage.tsx`
  first (not checked). Red: a status event for a visible row patches it in place; an event that can
  move rows (new device, group membership change) shows "The list has changed. Refresh"; no reflow
  under the pointer. Implement.
- [ ] **Task 5 — tests that move.** Port `DeviceList.test.tsx` (2,113 lines, reported) and the 26
  `DeviceList.*.test.tsx` and 8 `DevicesPage.*.test.tsx` files (reported) to the new components; any
  case that cannot port is listed in the PR with its reason. Playwright `devices-list.spec.ts`: filter,
  sort, page, select all matching, run script on 600 → disabled with reason, reload keeps filter,
  sort, page and search.

**Exit:** Test Web and Playwright (preview on) green; PR §6 statement.

### Execution split and parallelism (W3a2)

Tasks 1, 2 and 4 all edit `DeviceListView.tsx` and Tasks 3 and 4 touch `DevicesPage.tsx`, so they run
in sequence: 1 → 2 → 3 → 4. PARALLEL with that chain: Task 5 (test ports, one file per agent; each
port is file-disjoint). Locale keys for the wave are added by Task 4's agent in one commit; other tasks
name the keys they need in their commit message. **Opus:** 2, 4. **Sonnet:** 1, 3, 5.

## W3a3 — Registry on the record page, org tab, deploy hand-off (web)

**Files:** `components/devices/DeviceActions.tsx` (reported 1,547 lines, inline `role="menuitem"`
buttons ~:611-1400), `components/organizations/record/OrgDevicesTab.tsx` (reported :4, :311-319),
create `lib/selectionHandoff.ts`, the deploy wizard reader (`SoftwareCatalog` consumes `#deploy=`,
reported comment at `DevicesPage.tsx:1882`), `components/devices/list/deviceActions.ts` (deploy
action), tests.

- [ ] **Task 1 — record page.** Red `DeviceActions.registry.test.tsx`: each record-page action reads
  `deviceActions.ts` (`record` surface) for its label, permission and `appliesTo` reason; the
  disabled reason equals the list's for the same device state (the #13116 case: an offline agent's
  Run script follows the same rule on both). Replace `unavailableTitle` (reported :120) with the
  registry. **Opus.**
- [ ] **Task 2 — org tab.** Red `OrgDevicesTab.test.tsx`: mounts `DeviceListView` with `listId
  'org.devices'`, `scope.orgIds = [orgId]`, the org tab column preset, Organization column unavailable,
  when `device_list_v2` is available; the old `DeviceList` mount otherwise (W3a4 removes the check).
  **Sonnet.**
- [ ] **Task 3 — deploy hand-off, writer and reader.** Red `selectionHandoff.test.ts`:
  `putSelection(sel): nonce` writes `sessionStorage` under the nonce; the registry's
  `deploy-software` action writes `#deploy=@<nonce>`; the wizard reads it once and deletes it; a
  `matching` selection carries its captured `DeviceListQuery` and is resolved through
  `/devices/query/targets` with action `deploy-software`, never re-derived; `#deploy=<ids>` up to 200
  still works for old links; 600 ticked ids arrive as 600 (no truncation). **Opus.**

### Execution split and parallelism (W3a3)

All three file-disjoint: PARALLEL GROUP A = Tasks 1, 2, 3.

## W3a4 — Default on (web)

**Files:** `DevicesPage.tsx`, `DeviceListView.tsx`, `packages/shared/src/featureMaturity.ts` and its
test, `apps/api/src/__tests__/partnerPreviewableKeys.contract.test.ts` (only if it lists the key),
`components/dashboard/dashboardLinks.ts` and the other C8 writers, `OrgDevicesTab.tsx` (drop the flag
check W3a3 added), locales, release-notes draft.

- [ ] **Task 1 — default on.** Red: with `device_list_v2` absent the new list is the default; the old
  list is reachable for one release from a link in the page's overflow menu (`#list=classic`, and the
  codec keeps reading it until W3b); the dashboard and other C8 writers write new keys;
  `device_list_v2` becomes GA (removed from `FEATURE_MATURITY` and `PARTNER_PREVIEWABLE_FEATURE_KEYS`); the org Devices tab mounts the new list for everyone.
  Implement. **Opus.**

**Exit:** Test Web, Test Shared, Playwright green; release-notes entry (how Devices loads; "select all
matching"); PR §6 statement with the rule-6 exceptions and every `lostSort` column. One agent.

## W3b — Remove the old list (one release after W3a4)

- [ ] Delete `components/devices/DeviceList.tsx`, the old `ColumnChooser.tsx` re-export, the
  `fetchAllDevices` call in `DevicesPage.tsx`, `filters/DeviceFilterBar.tsx` and its `filtersV2Flag`
  switch (`components/devices/filterUrl.ts:76-107`, reported), the `#list=classic` path.
- [ ] The codec stops writing old keys and keeps reading them.
- [ ] Shrink `no-locale-date-time` (DeviceList.tsx), the device-list guard and
  `no-new-fetch-all-devices` (DevicesPage). Retire unused locale keys in all 8 locales and their
  `humanizedKeyBaseline.json` entries.
- [ ] Test Web green. **Sonnet**, one agent.

## W4a — `software` projection (API)

**Files:** `services/deviceListQuery/projections/software.ts` (+ test), registry entry,
`__tests__/integration/deviceListSoftwareProjection.integration.test.ts`.

- [ ] Red, integration: args `{ name, vendor? }`; an absent vendor matches any vendor and an empty
  string matches only installations with no vendor; name, vendor and version are matched on the
  **same** installation row; a device with two versions is one row with `versions` both, sorted
  descending, and sorts by its highest version; a projection filter field named `software.app.version`
  (equals, in, below, atLeast, matched on the same installation row; distinct from the catalog's
  `software.version`, which matches any installation, reported `services/filterFieldCatalog.ts:108`),
  declared device-reported so C7 lists it in `deviceReportedFields`; the
  projection inherits the list's exclusions (Quick Support, parked, decommissioned) and scope because
  it is a lateral on the list statement; device counts, not installation rows.
- [ ] Implement C2's `DeviceListProjection`. A C6 benchmark case (`software` projection with the
  three-condition filter, p95 ≤ 600 ms) recorded in the PR. Commit; whole API unit suite.
- **Opus**, one agent.

## W4b — Software Inventory drawer (web, #13115)

**Files:** `components/software/DeviceDrawer.tsx` (reported 182 lines), `SoftwareInventory.tsx`
(reported :96, :376, :393, :575-578), locales, guard baselines.

- [ ] Red `DeviceDrawer.test.tsx`: the drawer is the shared `Drawer` containing `DeviceListView` with
  `listId 'software.app-devices'`, `preset = software.installed(name, vendor)`,
  `include: [{ name: 'software', args }]`, a Version column (sortable, `software.app.version`), default
  columns `hostname, organization, status, software.app.version, lastSeen`; selection, bulk bar, row menu, "Open in Devices";
  a failed request shows the error state with Retry, not "No devices found"; the page-action slot is
  present and empty (filled by #8959).
- [ ] Implement; drawer open state goes to the hash (`#software&app=<name>`), and the drawer's list
  uses `hashPrefix: 'devices'` so its keys (`devices.page=2`) do not collide with the inventory list's
  (spec §3.12 example).
- [ ] Release-notes draft entry: the Software Inventory device list gains selection and actions.
- [ ] Shrink `no-fixed-inset-overlay` and `no-locale-date-time` (DeviceDrawer.tsx) and the device-list
  guard.
- [ ] O3: S3 and S4 rerun; update `ui-coherence.md` §4.
- **Sonnet** for the mount, **Opus** review. One agent.

## W5 — Group A device lists (one PR per page)

Pages (spec Appendix B A): `devices/PartnerGroupDetails` (members via `scope.groupIds`),
`devices/DeviceLinkedProfilesTab` (`staticSource`), `admin/QuarantinedDevices`,
`remote/RemoteDeviceLauncherPage`, `devices/UnassignedDevicesPage` (keeps its own authorization and
assignment flow and takes only the list; read `routes/preAssignment.ts` first, not checked).

Per page:

- [ ] Red: the page's list is `DeviceListView` with its preset and `listId`; every column the old table
  showed is available (and on by default where it was); the page's own actions appear as page actions
  in the row menu and bulk bar; empty, error and 403 states render; existing test cases for the page
  pass against the new list or are listed in the PR with a reason.
- [ ] Implement; shrink each baseline the page leaves (Guard baselines per wave); PR §6 statement.

`devices/UnassignedDevicesPage` uses the generic `ObjectList` with a `static` source fed by its own
`GET /pre-assignment/devices`, not `DeviceListView` and `POST /devices/query` (owner ruling
2026-12-14): the device list never shows parked devices, and the page keeps its own gates and
assignment dialog. The page's assign actions are its row and bulk actions. The static source gains
optional `loading`, `error` and `onRetry` (the page fetches the rows), a tick on a row that leaves
a static source is dropped, and `ListToolbarApi.selection` lists ticked rows also when the list gives
no row facts. With `device_list_v2` off the page keeps its table, as the other W5 pages do.

As built for `DeviceLinkedProfilesTab` (#13866): `DeviceListView` takes `staticRows` (spec §3.2
`staticSource`), an additive prop. The tab keeps its `GET /devices/:id/link-group` read and maps
each member to a row; the list sorts and pages them in the browser, offers only `defaultColumns` and
`extraColumns`, and leaves out the filter toolbar, class segment, Open in Devices, export and "select
all matching". Advisor quorum (own position and one independent `codex exec` read): both chose the
static source over a link-group scope on `POST /devices/query`, which would grow the shared query,
validator, targets and export contracts for a list of at most ten rows.

### Execution split and parallelism (W5)

Every page is file-disjoint: all five in parallel, one agent each. **Sonnet** for
`DeviceLinkedProfilesTab`, `RemoteDeviceLauncherPage`, `QuarantinedDevices`; **Opus** for
`PartnerGroupDetails` (partner-wide scope) and `UnassignedDevicesPage` (authorization flow).

## W6a — `patch` projection (API)

**Amended 2026-12-12** (#13867). Written against `origin/main` at `46c8fe9a37`, after W4a (#13936)
merged the projection plumbing (`projections/compile.ts`, the C2 interface as amended, projection
sort keys in `sort.ts`, projection filter fields in `filter.ts`). Evidence labels as in the header.

**Depends on:** W1a and **W4a** (merged). W6a registers against W4a's `compile.ts` and C2 interface;
without them a projection is accepted and ignored. Not on W3a1: C7 reads the `deviceReported` flags
this wave declares, but W6a does not need C7 to build or test.

**Scope:** one projection, `patch`, in one PR. `policyCompliance` is **not** in this wave and, by owner
ruling 1 (2026-12-13), not in this feature (see "Group B pages" below and Spec deviation 5).

### Group B pages and the projection each needs

Every group B page (spec Appendix B) was read for its row, its columns, sorts and filters, and the
endpoint behind it (read-only survey at `46c8fe9a37`; **reported** unless marked). No page reads
`automation_policy_compliance` (grep of each page and its handler: **verified** for the patch,
security, OneDrive and posture paths; the monitor resolver body not read).

| Page | Row | Projection | Today's columns → list fields | Sorts today | Filters today → list filter |
|---|---|---|---|---|---|
| `patches/PatchComplianceView` | one device (`key={device.id}`, :759) | **`patch`** (this wave) | Device → summary; Status → `patch.compliant`, `patch.critical`, `patch.pending`; Approved → `patch.approved`; Pending approval → `patch.awaitingApproval`; Failed → `patch.failed`; OS patches → `patch.os`; Third party → `patch.thirdParty`; Critical → `patch.critical`; Last activity → `patch.lastActivity`; Reboot → summary `pendingReboot` | none; fixed server order critical desc, pending desc, non-compliant first, id (`complianceDevices.ts`, compareRows) | status select: compliant → `patch.compliant equals true`; needs-patches → `patch.compliant equals false`; failed → `patch.failed greaterThan 0`; critical → `patch.critical greaterThan 0`; reboot → catalog `system.rebootRequired equals true`; third-party → `patch.thirdParty greaterThan 0`; search → list search; ring (parent prop) → `include: [{ name: 'patch', args: { ringId } }]` |
| `patches/VendorUpdatesView` | one device (`key={device.deviceId}`) | its own `oemUpdate` projection, specified in its W6b API PR: `device_oem_update_status` and the trusted `device_oem_policy_side` row, both unique per device, through `oemDisplayStateSql` with the request's evaluation time (`routes/oemUpdates/fleet.ts:77-179`) | Vendor (lane), State, Last run, Last success; organization and site from the summary | none (hostname, id) | state tiles, lane select |
| `security/{Encryption,Firewall,PasswordPolicy,Antivirus}Page` | one device (`key={d.deviceId}`) | one `securityStatus` projection, specified in the first of these four W6b PRs: `security_status` (unique `device_id`), plus active recovery-key escrow from `device_recovery_keys` for Encryption (`routes/security/compliance.ts:162-178`) | per page: method, status, escrow; firewall enabled; compliant and account counts; provider, status, real-time protection | none | status, OS, escrow or compliance selects; search |
| `onedrive/OneDriveFleetPage` | one device (`onedrive_device_state` keyed by `device_id`) | its own `onedrive` projection in its W6b API PR, with a preset that requires a reported state row (today an inner join, `routes/onedrive.ts:131`) | signed in, files on demand, KFM, mounted, entitled, drift, last reported | none | four tiles (client-side today) |
| `devices/FleetPostureReport` drill-down | one device (lateral `LIMIT 1`) | a `managementPosture` projection over `devices.management_posture` (args category, product, status), in its W6b API PR | detected version, scanned at | none | parent's category, product, status, staleness |
| `fleet/FindingDrawer` members | one device per finding | a `fleetFinding` projection (args `findingId`) in its W6b API PR; membership also checks the finding's organization and the caller's site and device restrictions (`services/fleetFindings/query.ts:510-545`) | source, last seen | none | none |
| `monitoring/MonitorDevicesTable` | one device per monitor | **deferred group B**: membership comes from the monitor resolver in application code (`routes/monitorDefinitions.ts:583-670`); the page stays on its table until that rule has a SQL form | — | — | — |
| `configurationPolicies/featureTabs/WakeStatusPanel` | one device | **deferred group B**: membership is the `wake_on_lan` policy winner resolved in application code (`services/wakeStatusPanel.ts:107-163`) | — | — | — |
| `devices/time/DomainGroupView` | one device | **deferred group B**: health and findings are evaluated per device in application code (`services/timeSync/fleet.ts:187-192`), and the domain view pins the PDC row | — | — | — |
| `endpointMessages/EndpointMessageDetailView` | one **delivery** | none: **group C** (rows are deliveries; the device cell becomes `DeviceCell`, W7) | — | — | — |

"Deferred group B" means the rows are devices, so the page is not group C, but it cannot move onto
`DeviceListView` until its membership or status rule compiles to SQL; its W6b PR states that and
closes without moving it.

### `patch` — specification

**Source.** `device_patches` (`dp`, unique `(device_id, patch_id)`, `device_patches_device_patch_unique`,
verified `migrations/0001-baseline.sql:9337`) joined to `patches` (`p`) on `p.id = dp.patch_id`.
Outstanding means `dp.status = 'pending'` (`OUTSTANDING_DEVICE_PATCH_STATUSES`, reported
`db/schema/patches.ts:68`); `missing` is a tombstone and never counts.

**Args** `{ ringId?: string /* uuid */ }`, strict.

- Absent: every patch the device reports is counted.
- Present: only patches with an **exact** approved approval for that ring by the device's own partner
  are counted (`pa.ring_id = ringId`, as today's ring scope, verified `routes/patches/compliance.ts:180-198`).
  Container images are left out (as `imageTermAppliesToView`, verified
  `services/workloads/imageCompliance.ts:110-116`). With a ring, every counted patch is approved, so
  `awaitingApproval` is 0 and `approved + failed = pending`.
- The ring is checked before the page is read: it must be visible to the caller under its RLS context
  (`patch_policies` own-partner SELECT branch, verified
  `migrations/2026-11-13-140000-patch-partner-axis-own-partner-select.sql:35-38`), be a ring
  (`kind = 'ring'`, not checked), and belong to the caller's partner unless the caller is system scope
  (as `compliance.ts:84-97`, verified). Otherwise **404 `PATCH_RING_NOT_FOUND`**, for unknown and
  foreign rings alike. A visible ring with no approvals is valid and counts nothing (today's answer,
  verified `compliance.ts:236-259`). Without this check a stale ring id would make
  `patch.compliant equals true` match every device in scope. The check runs inside the existing first
  read (C2 `verifyArgs`, below), so the request still has at most three reads.

**One row per device.** The lateral is one aggregate `SELECT` with no `GROUP BY`, correlated on the
outer `devices.id`, so it yields exactly one row for every listed device, including a device with no
`device_patches` rows (counts 0, timestamps null). The unique index means the `patches` join cannot
double-count. Approval and failure are `EXISTS` tests inside `FILTER`, never joins. The image term is
a scalar subquery inside the same lateral (one row per device, counted per distinct `(repository,
tag)`). Every row predicate also carries `dp.org_id = devices.org_id`, so rows stamped with another
organization never count (the invariant is maintained on an org move, reported
`services/patchOutstandingDevices.ts:51-58`; the predicate makes it explicit).

**Approval** of a row: `EXISTS (SELECT 1 FROM patch_approvals pa WHERE pa.partner_id = <partner of
devices.org_id> AND pa.patch_id = dp.patch_id AND pa.status = 'approved' [AND (pa.ring_id = ringId OR
pa.ring_id IS NULL)])`, the same rule today's correlated path uses (verified `compliance.ts:274-295`).
The partner comes from `organizations` for the outer device's organization, never from the request.

**Failed** of a row: outstanding, and the **latest** install attempt at that `(device, patch)` failed,
the rule `loadFailedInstallPairs` applies today (verified `services/patchInstallFailures.ts:79-145`).
Attempts are `patch_job_results` rows (any age) whose job's organization is the device's current
organization, and standalone `install_patches` commands (no `patchJobId`, status in `pending, sent,
completed, failed, timeout`, created in the last 90 days) whose `submitted_org_id` is the device's
current organization, or is null with `deliver_by` null (a legacy row; null with `deliver_by` set
means the originating organization was erased, reported `services/commandClaimEligibility.ts:796-812`).
Each source's newest attempt by `(created_at, id)` is taken first; the later of the two by
`completed_at ?? created_at` wins, a job winning a tie. Only the winning command's result is decoded:
`timeout` fails; `completed`/`failed` read the per-patch entry (first entry whose `id` or `patchId`
is the patch) from `result->'stdout'` (an object, or a string cast to `jsonb` only when
`pg_input_is_valid(text, 'jsonb')`; precedent reported `services/wisp/serviceProof.ts:205`);
`status = 'failed'` or `success = false` fails; no entry falls back to the command status.

This rule is one SQL builder, `latestInstallAttemptFailedSql(deviceSql, patchSql, orgSql)` in
`services/patchInstallAttemptSql.ts`, and `loadFailedInstallPairs` is rewritten to use it, so the
Patches compliance page and the projection cannot disagree. The TypeScript decoder stays for the
device Patches tab's error text. Two edges change for the compliance page and are stated in the PR:
a job from the device's previous organization no longer counts, and a result whose text JSON parses
in JavaScript but not as `jsonb` (an escaped NUL) falls back to the command-level outcome.

**Severity** of a row: `effectivePatchSeverityFor` applied to `p.source`, `p.severity` and
`dp.reported_severity` (the alias-aware builder, verified `services/patchSeverityOverlay.ts:49-52`),
never a plain `COALESCE` (the shared value counts only for third-party sources).

**Fields** (`projections.patch`, all present on every row):

| Field | Type | Value |
|---|---|---|
| `pending` | integer | outstanding rows |
| `approved` | integer | outstanding, not failed, approved |
| `awaitingApproval` | integer | outstanding, not failed, not approved |
| `failed` | integer | outstanding, latest attempt failed (`approved + awaitingApproval + failed = pending`) |
| `critical` | integer | outstanding, effective severity `critical` |
| `important` | integer | outstanding, effective severity `important` |
| `os` | integer | outstanding, `p.source in ('microsoft','apple','linux')` |
| `thirdParty` | integer | outstanding, `p.source in ('third_party','custom')` |
| `staleImages` | integer | distinct container `(repository, tag)` with any replica `behind` (as `containerImageComplianceTerms`, including `dw.org_id = devices.org_id`); 0 with a ring |
| `compliant` | boolean | `pending = 0 and staleImages = 0` |
| `lastInstalledAt` | ISO string \| null | `max(installed_at)` over installed rows |
| `lastScannedAt` | ISO string \| null | `max(last_checked_at)` over all the device's rows |
| `lastActivity` | ISO string \| null | `greatest(lastInstalledAt, lastScannedAt)`, the page's "Last activity" |

Change from today, stated in the W6b PR: a compliant device now shows its last scan and install
(today both are blank because only devices with outstanding patches get an aggregate row, verified
`compliance.ts:398, :436-449`).

**Sort keys** (added to `DEVICE_LIST_PROJECTION_SORT_KEYS`): `patch.attention` (the page's default:
`ROW(critical, pending, NOT compliant)` descending, so ties keep today's order except the final id
tie-breaker, which follows the direction as C2 says), `patch.pending`, `patch.critical`,
`patch.failed`, `patch.approved`, `patch.awaitingApproval`, `patch.os`, `patch.thirdParty`,
`patch.staleImages`, `patch.lastActivity`, `patch.lastInstalledAt`, `patch.lastScannedAt`. Counts are
never null; timestamps sort blanks last in both directions (C2). If `sort.ts` cannot order by a row
value, `patch.attention` is a bigint packing with stated bounds; the PR says which. As built: a
bigint packing, `least(critical, 999999) * 2000000000 + least(pending, 999999999) * 2 + (NOT
compliant ? 1 : 0)` (`sort.ts` orders by one expression, and W3a1's union needs a typed NULL per sort
key, which a row value cannot give); each count is clamped to its bound (999,999 critical,
999,999,999 pending), so counts above a bound compare equal on that part.

**Filter fields.** Each is self-contained (it runs in the count statement, which has no lateral) and
is built from the **same** row-predicate builders as the lateral's `FILTER` clauses, so a filter and a
column cannot disagree. `ringId` binds into every leaf.

| Field | Operators | Compiles to | `deviceReported` |
|---|---|---|---|
| `patch.pending`, `patch.approved`, `patch.awaitingApproval`, `patch.failed`, `patch.critical`, `patch.important`, `patch.os`, `patch.thirdParty` | `equals`, `notEquals`, `greaterThan`, `greaterThanOrEquals`, `lessThan`, `lessThanOrEquals` (a non-negative integer) | `(SELECT count(*) … WHERE dp.device_id = devices.id AND <bucket>) <op> $n`; `greaterThan 0` and `equals 0` compile to `EXISTS` / `NOT EXISTS` | true |
| `patch.staleImages` | as above | the image subquery | true |
| `patch.compliant` | `equals`, `notEquals` (boolean) | `NOT EXISTS (outstanding) AND <no stale image>` | true |
| `patch.lastInstalledAt`, `patch.lastActivity` | `before`, `after`, `withinLast`, `notWithinLast`, `isNull`, `isNotNull` | the max expression | true |
| `patch.lastScannedAt` | as above | the max expression | **false** |

Anything else is a 400 (`FilterValueError`), and every field is a 400 when the request does not
include `patch` (W4a's rule).

**Device-reported (C7).** The agent's scan chooses which patches it reports and their source, its own
severity and `installed_at` (reported `routes/agents/patches.ts:425, :654`,
`routes/agents/schemas.ts:1354`), and the images it runs; so every count, `compliant` and the install
time are device-reported. `last_checked_at` is stamped by the server when the scan arrives, so
`lastScannedAt` is not. This marks more than the catalog does: the catalog's `patches.pending` (a
yes/no existence test) is tier "allowed" (verified `services/filterEngine.ts:106, :355-361`). No wave
changes the catalog; owner ruling 2 (2026-12-13) keeps this split. A `deviceReported` field only
adds the C7 confirmation note; it never blocks an action.

**Exclusions and scope inherited.** The lateral and every filter leaf are correlated on the outer
`devices` row, which the list's `WHERE` already limits to the caller's organizations and sites, and
which excludes Quick Support, parked and (unless requested) decommissioned devices. That is the same
population as today's page (`techFacingDeviceConditions`, reported `services/deviceStats.ts:42-48`).
Agent class only (W3a1 owns classes; W4a's rule).

### Tenancy: what the projection reads

| Table | RLS shape | How the projection reaches it |
|---|---|---|
| `devices` | org axis (forced) | the base statement; the projection adds no `devices` row |
| `device_patches` | org axis, `breeze_has_org_access(org_id)`, forced (verified `migrations/2026-04-11-bucket-c-phase-2-security-patch-rls.sql:42-52`) | `dp.device_id = devices.id AND dp.org_id = devices.org_id` |
| `patches` | global reference, no RLS (verified `rls-coverage.integration.test.ts:1553`) | only through `dp.patch_id`; returns source and severity |
| `patch_approvals` | partner axis plus own-partner SELECT branch (verified, migration above :40-43) | pinned to the outer device's partner; RLS also limits it to the caller's partner(s) |
| `patch_policies` | partner axis plus own-partner SELECT branch | the ring check (first read) only |
| `organizations` | org-scoped read (reported `migrations/2026-04-11-organizations-rls.sql:31`) | the outer device's own row, for its partner id |
| `patch_jobs`, `patch_job_results` | `patch_job_results`: device-join RLS (reported `…-phase-5-admin-cold-rls.sql:148`); `patch_jobs`: org axis (not checked) | correlated on the outer device; job org = device org |
| `device_commands` | **no RLS** (reported `services/patchInstallFailures.ts:329`) | correlated `dc.device_id = devices.id` and the provenance rule above; never read uncorrelated |
| `device_workloads` | org axis, forced (verified migration policy `breeze_has_org_access(org_id)`) | `dw.device_id = devices.id AND dw.org_id = devices.org_id` |

**Why it cannot widen the list.** Every read is correlated on a `devices` row the base `WHERE`
already chose; the lateral is an aggregate, so it adds exactly one row per listed device and never a
device; filter leaves are `AND`ed onto the same row. A partner-wide approval or ring is configuration
of the device's own partner: it can only change the counts of a device already in scope, the partner
id comes from the device's organization (never the request), and `ringId` only narrows. RLS still
applies to every table that has it, so a caller never reads another tenant's rows even through
`device_commands`, which the correlation alone scopes. No new table, column, policy or registration
(Global Constraints).

### Contract changes (recorded in C2, C6, C7 in this PR)

- C2: `DeviceListProjection` gains optional `verifyArgs?(args): DeviceListArgsCheck | undefined`
  (as built; the first draft here was `verifyArgs?(tx, auth, args)`), whose check runs inside the
  first read (with the group check); `run.ts` runs that read when groups are named **or** an included
  projection's args returned a check. `patch` uses it for the ring.
  New error `PATCH_RING_NOT_FOUND` (404) with `errors.json` in all 8 locales.
- C6: three `patch` cases (below), with a patch fixture in the benchmark script (2,000-patch
  catalog, 80 `device_patches` rows a device, approvals and a ring, install attempts, container
  workloads). Measured on a local test stack only; the operator run on a production-class database
  (O1) decides the targets.
- C7: W3a1 reads each used projection filter field's `deviceReported`; `compile.ts` today keeps only
  the leaf compilers (verified: `projections/compile.ts`, the `filterFields` loop), so W3a1 adds the flag to what it
  returns. Not W6a's change.

### Benchmark (C6 harness)

Fixture additions in `device-list-query-benchmark.ts` (`seedDeviceListFixture`): a 2,000-row
`patches` catalog across all five sources and severities; 80 `device_patches` rows per device (about
10% `pending`, a mix of `installed`, `skipped`, `missing`, with `reported_severity` on half the OS
rows); partner approvals for 30% of patches, one ring approving 200; failed job results and
competing retries for 1% of pending pairs and `install_patches` commands (object, string and plain
text `stdout`) for another 1%; three container workloads on 10% of devices with mixed upstream status.

| Case | Target |
|---|---|
| `patch` included, sort `patch.attention desc`, all organizations, page 1, size 50 | p95 ≤ 600 ms, and each statement under its 500 ms timeout (a timeout is a miss) |
| filter `patch.failed greaterThan 0`, with the count | p95 ≤ 600 ms |
| site-restricted organization user, `ringId` set, filter `patch.compliant equals false` | p95 ≤ 600 ms |

The sorted case computes the sort value for every device in scope before `LIMIT` (verified `run.ts:188-205`).
Capture `EXPLAIN (ANALYZE, BUFFERS)` as `breeze_app` for it and record whether Postgres drops the
lateral's unused aggregates in the inner statement. If it does not, and the case misses, a sort key
gets its own narrow lateral (a C2 change recorded in the PR). W6a has **no migration slot**: an index
need is a recorded miss with an owner decision, as O1.

**As built (W6a3, #14147).** Every `patch.*` sort key is read without the projection's lateral.
`DeviceListProjection` (C2) gains optional `candidateSortKeys`: per key, a statement selecting
`id, sort_value` over the matching devices (`list_candidates`, `deviceListQuery/candidates.ts`) that
reads only the rows the key orders by, grouped once. The page is cut from it, in the agent statement
and in the agent branch of the class union, and the lateral runs for the page's rows only. `failed` and
the counted `approved` / `awaitingApproval` fields read each device's install attempts once
(`failedInstallAttemptPatchesSql`, built from the same parts as `latestInstallAttemptFailedSql` and
tested equal to it), and a date field stops at the first row that decides it. The rows both are built from are in `projections/patchRows.ts`.

### Files

Create `apps/api/src/services/patchInstallAttemptSql.ts` (+ `.integration.test.ts`),
`services/deviceListQuery/projections/patch.ts` (+ `patch.test.ts`),
`__tests__/integration/deviceListPatchProjection.integration.test.ts`. Modify
`services/patchInstallFailures.ts` (`loadFailedInstallPairs` only), `projections/index.ts`
(interface and registry), `projections/compile.ts`, `run.ts` (first read), `errors.ts`,
`packages/shared/src/constants/deviceListColumns.ts` (+ test), `packages/shared/src/types/deviceList.ts`,
`packages/shared/src/constants/errorCodes.ts`, `apps/web/src/locales/*/errors.json`,
`apps/api/scripts/device-list-query-benchmark{,.lib,.lib.test}.ts`, and this plan (C2, C6, C7).

### Task 1: Latest install attempt in SQL

- [ ] Red, `services/patchInstallAttemptSql.integration.test.ts` (test stack): for one fixture, the
  pairs where `latestInstallAttemptFailedSql` is true equal `loadFailedInstallPairs`'s pairs today
  for: a job failure superseded by a newer command success; a command failure superseded by a newer
  job retry that is still running; a tie on `completed_at ?? created_at` (job wins); per-patch
  `failed` and `success: false` entries; an entry matched by `patchId`; object and string `stdout`;
  plain-text `stdout` (command-level fallback); `timeout`; `cancelled` ignored; a command 91 days
  old ignored; a patch no longer outstanding ignored. And, as the two stated changes: a job from the
  device's previous organization does not count; a command with null `submitted_org_id` and a set
  `deliver_by` does not count. Mutation check: drop the latest-wins ordering and watch the
  supersede cases go red.
- [ ] Implement the builder; rewrite `loadFailedInstallPairs` on it; `routes/patches/compliance`
  tests stay green. **Opus.**

### Task 2: Shared contract

- [ ] Red, `packages/shared`: `deviceListColumns.test.ts` accepts each `patch.*` sort key and still
  rejects an unknown one; types `DeviceListPatchProjectionArgs` and `DeviceListPatchProjection`
  exported; `PATCH_RING_NOT_FOUND` in `errorCodes.ts` (`translationCoverage.test.ts` red until all 8
  `errors.json` have it).
- [ ] Implement. **Sonnet.**

### Task 3: Ring check in the first read (C2 `verifyArgs`)

- [ ] Red, `run.test.ts` and `compile.test.ts`: a request with `include: [{ name: 'patch', args: {
  ringId } }]` and no groups runs `jit-off, reference, jit-off, page, jit-off, count` (W4a's statement
  sequence plus one read); without `ringId` there is no reference read; `verifyArgs` throwing maps to
  404 `PATCH_RING_NOT_FOUND`; a spent deadline before the reference read is 503.
- [ ] Implement in `projections/index.ts`, `compile.ts`, `run.ts`, `errors.ts`. **Opus.**

### Task 4: The projection

- [ ] Red, `projections/patch.test.ts` (unit, SQL shape): the lateral has no `GROUP BY` and every
  row predicate carries `dp.org_id = devices.org_id`; each filter leaf is self-contained (no
  reference to the lateral alias); `greaterThan 0` compiles to `EXISTS`; an unknown operator,
  a negative or non-integer count, and a non-boolean `compliant` value are `FilterValueError`;
  `ringId` appears in every leaf when set; args reject unknown keys and a non-uuid ring.
- [ ] Red, `deviceListPatchProjection.integration.test.ts` (test stack, real RLS as `breeze_app`):
  - `one row per device`: a device with 30 patch rows and a device with none each appear once; the
    second has zero counts and `compliant: true`.
  - buckets partition: `approved + awaitingApproval + failed = pending` on every row, with a failed
    approved patch counted only as failed.
  - severity uses the overlay: an OS patch with catalog severity `critical` and reported `low` counts
    as `low`; a third-party patch with catalog `critical` counts as critical.
  - `ringId`: only exact-ring patches count, `awaitingApproval` is 0, images are 0; another
    partner's ring and an unknown id are 404; a visible ring with no approvals is 200 with zeros.
  - `compliant equals true` with a stale-image-only device: it is not compliant.
  - a moved device: rows, job results and commands stamped with its previous organization do not
    count in the projection, the filter or the count.
  - each sort key orders with blanks last both ways; `patch.attention` reproduces today's order on
    the fixture (critical desc, pending desc, non-compliant first).
  - each filter field compiles, matches the projection's value on the same device, and is 400 when
    `patch` is not included; the count equals the number of filtered rows across pages.
  - `scope and site allowlist apply`; an empty allowlist is zero rows; another partner's devices,
    approvals and rings are invisible; `Quick Support, parked and decommissioned devices are absent`.
  - `/patches/compliance` and the projection agree on every count for the same organization and
    ring (the page's numbers do not move when W6b switches it).
- [ ] Implement `projections/patch.ts`, register it. **Opus.**

### Task 5: Benchmark

- [ ] Red, `device-list-query-benchmark.lib.test.ts`: the three `patch` thresholds pinned and each
  fails one millisecond above.
- [ ] Fixture and cases in the script; run on the test stack; record p50, p95, max and the
  `EXPLAIN` finding in the PR (numbers only). **Sonnet** for the fixture, **Opus** to read the plans.

### Task 6: Close

- [ ] `pnpm test-stack up`; the two new integration files plus `deviceListQuery.rls`,
  `deviceListQuery.groups` and `deviceListSoftwareProjection` integration files, one at a time;
  `pnpm test-stack down`. Whole API unit suite (`cd apps/api && npx vitest run`); shared tests; API
  typecheck. Commit.

### Execution split and parallelism (W6a)

- **PARALLEL GROUP 1:** Task 1 (Opus; `patchInstallAttemptSql.ts`, `patchInstallFailures.ts`),
  Task 2 (Sonnet; `packages/shared`, locales), Task 5's lib thresholds (Sonnet; benchmark `.lib` files).
  File-disjoint.
- **Then, sequential:** Task 3 (Opus; `deviceListQuery/{projections/index,compile,run,errors}.ts`),
  then Task 4 (Opus; `projections/patch.ts`, registry line in `projections/index.ts`), then Task 5's
  fixture and run, then Task 6. Tasks 3 and 4 share `projections/index.ts`, so one agent does both.
- **One PR.** `policyCompliance` is out of the feature (owner ruling 1), so there is one projection
  and no second W6a PR.

**Exit criterion:** merged; the new integration files green on the test stack; whole API unit suite
green; the three benchmark cases recorded in the PR, each met or with an owner decision per miss.

## W6b — Group B pages (one PR per page)

Each page's projection, its current columns, sorts and filters are mapped in W6a's "Group B pages"
table. Order and treatment (amended 2026-12-12, #13867):

1. `patches/PatchComplianceView`: `patch` (W6a). `listId 'patches.compliance'`; default sort
   `patch.attention desc`; the ring prop becomes the projection's `ringId`; Status, Approved, Pending
   approval, Failed, OS, Third party, Critical and Last activity columns are sortable and filterable;
   the status select becomes preset filters (W6a table); "Reboot" uses the summary's `pendingReboot`
   and the catalog's `system.rebootRequired`. The bulk Scan and Install move onto the page actions;
   "select all matching" with Install resolves through C7. The PR states two visible changes: compliant
   devices now show last scan and install times, and the final tie-breaker follows the sort direction.
   **As built:** with `device_list_v2` off the page keeps its table, as the W5 pages do. C5 gains
   additive props, for the pages that follow: `ObjectList` `defaultSort` and `sourceKey` (a change of the
   projection's arguments or the preset clears the selection and returns to page 1), `DeviceListView`
   `defaultSort`, `filterFields` (a projection's filter fields, offered and labelled in this list's filter
   controls only; a filter that uses one is neither previewed nor saved as a device group) and
   `quickFilters` (the page's one-click filters in place of the standard ones); an `extraColumns` entry
   with a standard column's id takes its place. The status select becomes quick filters, and a
   `#compliance&status=…` link becomes the list's own filter. A bulk install links to each organization's
   patch job, whose results say what each device's update ring let it install.
2. `patches/VendorUpdatesView`: API PR first for an `oemUpdate` projection (evaluation time and the
   trusted OEM policy side; today's population includes parked devices, the list does not; the PR
   states it).

   **As built (API, #13868).** Projection `oemUpdate`, no request args (`{}`, strict). Parsing the
   args reads the clock and the vendor update gates once, so the lateral, the filter and the
   sort value of one request evaluate the state at the same instant.
   `projections.oemUpdate` (`DeviceListOemUpdateProjection`): `state`, `lane`, `lastOutcome`,
   `lastAttemptAt`, `lastSuccessAt`, `rebootPendingSince`, `scheduleNotHandedBack` (what
   `GET /oem-updates/fleet` returns per device) and `pendingRefresh` (no trusted policy side yet).
   The state, the lane and the policy side's trust join are one definition shared with the fleet
   endpoint (`services/oemUpdates/fleetStateSql.ts`, over `oemDisplayStateSql`); the gates
   fingerprint and the release reason moved to db-free modules (`policySideGates.ts`,
   `releaseReasons.ts`), re-exported where they were. Reads: `device_oem_update_status` and the
   trusted `device_oem_policy_side` (both org axis, forced RLS, at most one row per device), each
   pinned to the listed device and `org_id = devices.org_id`; with the flag off the policy side
   never joins. Sort keys (all `candidateSortKeys`, one join of the matching devices to the two
   rows): `oemUpdate.state` (the fleet tab's state order), `oemUpdate.lane`,
   `oemUpdate.lastAttemptAt`, `oemUpdate.lastSuccessAt`; blanks last. Filter fields, which
   share one read of the listed device's two rows however many conditions test them (`filterRead`;
   conditions on the dates alone do not read the policy side): `oemUpdate.state` (`equals`, `notEquals`, `in`,
   `notIn`; device-reported), `oemUpdate.lane` (those plus `isNull`, `isNotNull`;
   device-reported), `oemUpdate.lastAttemptAt` (date operators; **not** device-reported: the
   server stamps it when it sends a run), `oemUpdate.lastSuccessAt` (date operators;
   device-reported). Permission: `devices:read`, the same as the fleet endpoint, so a caller who
   cannot read the tab gets no values (403 from both). Population, against `origin/main`: the
   fleet endpoint already leaves out parked and Quick Support devices (`oemFleetDeviceCondition`),
   so the plan's note above no longer holds; the one difference is that the list shows
   decommissioned devices on request (`includeDecommissioned`) and the tab never does. The list
   never computes a pending policy side: such a device reads as not managed with
   `pendingRefresh: true`, where the endpoint computes up to 500 before answering. The page move
   must keep a refresh trigger. Pinned by `deviceListOemUpdateProjection.integration.test.ts`
   (values, sorts, filters, targets, and parity with `GET /oem-updates/fleet` for partner,
   organization, site-restricted, empty-allowlist, other-partner and no-permission callers, flag
   on and off) and `deviceListOemUpdateQueryWork.integration.test.ts` (each matching device's rows
   read at most once per table, the projection for the page only, one small organization's rows
   only). No C6 case: the plan-work bounds stand in for it (no benchmark run in this PR).
3. `security/{Encryption,Firewall,PasswordPolicy,Antivirus}Page`: one `securityStatus` API PR first
   (with recovery-key escrow for Encryption), then one PR per page. Today these pages filter and page
   in memory; on the list they filter and sort in SQL.

   **As built (`securityStatus`, #13868).** `projections/securityStatus.ts` (the projection) and
   `projections/securityStatusValues.ts` (its values in SQL); the shared shape is
   `DeviceListSecurityStatusProjection`, the sort keys `DEVICE_LIST_SECURITY_STATUS_SORT_KEYS`. No args.
   - Values: what `/security/encryption`, `/security/firewall`, `/security/password-policy` and
     `/security/status` return for the device, the never-reported defaults included. The endpoints'
     parsers (`routes/security/helpers.ts`) stay the definition; an integration test compares every value
     with the endpoints' over a corpus of reports, for partner, organization, site-restricted and
     out-of-scope callers. Not repeated: the firewall page's `profiles` and `rulesCount`, which are a
     function of the OS and `firewallEnabled`, and `tpmPresent`, which no agent reports. Two
     stated differences: every value reads the first 100 volumes, 100 checks and 1000 accounts of a
     report (`VOLUMES_READ`, `CHECKS_READ`, `ACCOUNTS_READ`; the counts a report states itself count in
     full), and a numeric string in hexadecimal, octal or binary, or longer than 400 characters, reads
     as no value.
   - Read permission: `devices:read`, which the list route and all four endpoints require. Escrow is a
     yes/no, as the Encryption page shows it; no key column or id is read.
   - Sort keys, all read over the matching devices in one pass: `status` and `riskLevel` (healthiest
     first), `provider`, `realTimeProtection`, `threatsDetected`, `lastScanAt`, `definitionsUpdatedAt`,
     `firewallEnabled`, `encryptionStatus`, `encryptionMethod`, `recoveryKeyEscrowed`,
     `passwordPolicyCompliant`, `localAccounts`, `adminAccounts`.
   - Filter fields: the same less the two dates, each one `EXISTS` or `NOT EXISTS` over the device's
     report row; `encryptionMethod`, `passwordPolicyCompliant` and the two account counts, which come
     from the report's JSON lists, instead share one read of it per device (`filterRead`), joined once
     around all of a filter's conditions that use it (`filter.ts`). The row, a sort and that read take
     the report's JSON through `reportRead`, which reads each JSON column once per device whatever it
     lists. All are `deviceReported: true`: the agent reports them, escrowed keys included. The OS
     select is the catalog's `osType`; the list search matches the device, not the provider name or the
     device id that the Antivirus page's search also matches.
   - Population: the endpoints list Quick Support devices and the list never does. For every
     organization and partner caller, parked devices are in neither.

   | Table | RLS shape | How the projection reaches it |
   |---|---|---|
   | `security_status` | org axis, forced; unique per device | `device_id = devices.id AND org_id = devices.org_id` |
   | `device_recovery_keys` | org axis, forced | the same, `status = 'active'`, existence only |
   | `devices` | org axis, forced | the base row; a posture sort joins the candidate's own row for its status |
4. `onedrive/OneDriveFleetPage`: API PR first for `onedrive`, preset "has a reported state".
   **As built (API, #13868).** `projections/onedrive.ts`, no args. Reads `onedrive_device_state`
   (org axis, forced RLS; keyed by `device_id`) pinned to the listed device and its organization
   (`ods.org_id IS NOT DISTINCT FROM devices.org_id`). `projections.onedrive`
   (`DeviceListOneDriveProjection`): `reported`, `signedIn`, `filesOnDemandOn`, `oneDriveVersion`,
   `kfmFolders`, `kfmRedirected`, `kfmProtected`, `mountedCount`, `entitledCount`, `driftCount`,
   `lastReportedAt`; with no state row, `reported: false` and the rest null. Counts, not the lists:
   the page shows counts, and the signed-in accounts are never read. The counts are generated
   columns of the state row (`kfm_folder_count`, `kfm_redirected_count`, `mounted_library_count`,
   `entitled_library_count`, `drift_entry_count`; migration
   `2027-02-19-230000-onedrive-device-state-counts.sql`, expressions in
   `db/schema/onedriveStateBounds.ts`), computed when the row is written: no value, sort or filter
   reads the stored JSON, so a device's work does not depend on what it stored, compressed or not.
   Counts are exact, with no bound inside them: a row stored before the heartbeat's bounds reads
   its true count. The heartbeat (`routes/agents/schemas.ts`) caps each list and map by entries
   (64 folders; 20,000 mounted, from the agent's union over every session's synced folders; 1000
   entitled or drift entries, deduplicated per device by the agent) and each string by length; a
   field over its bound is stored as JSON null (unknown), replacing the previous value, and the rest
   of the report is kept. A JSON null reads as a NULL (blank) count; any other unexpected type as 0. Sort keys (`candidateSortKeys`,
   one join of `list_candidates` to the state rows; blanks last): `onedrive.signedIn`,
   `filesOnDemandOn`, `kfmRedirected`, `mountedCount`, `entitledCount`, `driftCount`,
   `lastReportedAt`. Filter fields (a blank matches no comparison): `onedrive.reported`, `signedIn`,
   `filesOnDemandOn` (each an `EXISTS` on the device's row), and `kfmProtected` (equals, notEquals)
   and the five counts (the six comparisons), which test the projection's one shared read
   (`filterRead`, once per device however many conditions), `lastReportedAt` (before, after, withinLast,
   notWithinLast, isNull, isNotNull). `deviceReported` true for every field, `lastReportedAt` too:
   the server stamps it, but only when the agent sends a state. Read permission: the list's own `devices:read` in organization, partner or system
   scope, as `GET /onedrive/state`; no `verifyArgs`. The page's preset is
   `onedrive.reported equals true`; its tiles are `signedIn equals true`, `kfmProtected equals false`
   (the KFM gap) and `driftCount greaterThan 0`. Population differences from `GET /onedrive/state`:
   the list leaves out Quick Support and parked devices, decommissioned devices unless requested, and
   a device whose state row still carries a previous organization. No C6 benchmark case; plan-work
   bounds per sort and filter, a device holding several MB of old JSON (compressible and not) beside
   small ones, 20 conditions, and onedrive and securityStatus filters in one request (one shared read
   each) in `deviceListOneDriveQueryWork.integration.test.ts`.
5. `devices/FleetPostureReport` drill-down: API PR first for `managementPosture`.
   **As built (API, #13868).** `projections/managementPosture.ts`, args `{ category, product, status? }`
   (strict; the drill-down's own bounds). `projections.managementPosture = { detected, status, version,
   scannedAt }`: the detection shown is the drill-down's (active, then installed, then any other; among
   equals the first the scan lists, where the drill-down's `LIMIT 1` had no tie-breaker). Sort keys
   `managementPosture.status`, `.version` (natural order), `.scannedAt`; filter fields
   `managementPosture.detected` and `managementPosture.scannedAt`, both `deviceReported` (the agent sends
   the scan and its `collectedAt`). Shared types in `types/deviceListManagementPosture.ts`. Deviation from
   the W6a table: the projection reads no other table, only the listed row's own `devices.management_posture`
   (each value is an expression on that row, flattened into the scan of `devices`; a filter's conditions
   share one read of the stored scan per device, `filterRead`), so it needs no
   tenancy table of its own and no `verifyArgs`; the read permission is the drill-down's, `devices:read`,
   which `POST /devices/query` already requires. The page's preset is `managementPosture.detected equals
   true` with `scope.orgIds` the drill-down's organization; parity with
   `GET /devices/management-posture/devices` is pinned for partner, organization, site-restricted and
   out-of-scope callers in `deviceListManagementPosture.integration.test.ts`, and the plan work of every
   sort and filter in `deviceListManagementPostureQueryWork.integration.test.ts`. `scannedAt` is ISO
   8601 UTC (the drill-down returns `collectedAt` as stored) and null unless it is an ISO date-time with a
   zone. Entries match in strict, silent jsonpath mode: a stored shape the ingest schema refuses (nested
   arrays, a non-array category, a non-string name) matches nothing and never fails the request. No C6 benchmark
   case was added in this PR (the benchmark script is shared with the parallel projection PRs); whether
   one is wanted for a value read from the row itself is open for the owner.
6. `fleet/FindingDrawer`: API PR first for `fleetFinding` (membership checks the finding's
   organization and the caller's site and device limits).

   **As built (API, #13868).** `services/deviceListQuery/projections/fleetFinding.ts`. Args
   `{ findingId: uuid }`, strict. `projections.fleetFinding = { member, sourceKind, firstSeenAt,
   lastSeenAt }` (`DeviceListFleetFindingProjection`); a non-member, network or manual row carries
   `{ member: false, sourceKind: null, firstSeenAt: null, lastSeenAt: null }`.
   - **Membership** is `getFleetFinding`'s rule: a `fleet_finding_devices` row of the finding whose
     organization is the finding's (`ff.org_id = ffd.org_id`), paired with a listed device of that
     organization. The list's `WHERE` already holds the device to the caller's organizations and
     site allowlist; RLS (org axis, forced) holds both finding tables. Device limits: the device-axis
     allowlist is set only for device-bound AI agent runs, which reach tools, not this route, so the
     list's scope is the population. A finding in another organization, one whose members are all
     outside the caller's sites, and an id that names nothing read the same: no member on any row,
     no error, no `verifyArgs` read (pinned: the response for each equals the unknown-id response).
   - **Filter fields** (both `deviceReported: true`; membership is decided by metrics, event logs
     and reliability the device reports): `fleetFinding.member` (`equals`, `notEquals`, boolean) and
     `fleetFinding.sourceKind` (`equals`, `in` up to 20, each 1–40 characters). Anything else is a 400.
   - **Sort keys** (`DEVICE_LIST_PROJECTION_SORT_KEYS`): `fleetFinding.lastSeenAt` (the drawer's
     order, desc), `fleetFinding.firstSeenAt` (timestamp), `fleetFinding.sourceKind` (text), all
     `candidateSortKeys`; non-members sort last both ways.
   - **Query shape.** A filter and a sort value each read the finding's member rows once per statement
     as an uncorrelated subquery: an InitPlan `jsonb` map from `device/org` key to value. Both filter
     fields test one lookup in that map (`filterRead`, `sharedRead`), so a filter reads the member rows
     once however many conditions it has. A correlated `EXISTS`, and a join to an `OFFSET 0` subquery, were both planned as one
     lookup per matching device on the test stack (`deviceListFleetFindingQueryWork.integration.test.ts`
     red on both). The lateral runs for the page's rows only, one keyed lookup each.
   - **Population vs. `GET /fleet/findings/:id`.** The drawer's endpoint lists Quick Support and
     decommissioned members; the list does not (decommissioned with `includeDecommissioned`).
     Neither shows a parked device. Otherwise the members, their source and times, and their order
     are equal for partner, organization and site-restricted callers
     (`deviceListFleetFindingProjection.integration.test.ts`).
   - **Tenancy: what it reads.**

     | Table | RLS shape | How the projection reaches it |
     |---|---|---|
     | `devices` | org axis (forced) | the base statement; the projection adds no `devices` row |
     | `fleet_findings` | org axis, `breeze_has_org_access(org_id)`, forced (`migrations/2026-08-16-fleet-hygiene-findings.sql`) | by `ff.id = findingId`, only to pin a member row to the finding's organization |
     | `fleet_finding_devices` | org axis, forced (same migration) | rows of `findingId` with `ffd.org_id = ff.org_id`, paired with a listed device by `(device_id, org_id)` |

     Every value is paired with a device the list's `WHERE` already chose; the lateral yields at
     most one row per device (primary key `(finding_id, device_id)`), and the filter and sort
     subqueries add no row. `memberEvidence` (jsonb) is not read.
   - No table, column, index, policy or registration change. No C6 benchmark case in this PR (the
     plan-work test bounds each sort and filter); the owner decides whether the O1 run needs one.

   **As built (web, #13868).** `components/fleet/FindingMembersList.tsx` and `findingMembers.tsx`:
   `listId 'fleet.finding-members'`, hash prefix `members` (the hash's first token stays the open
   finding's id, `#<id>&members.sort=…`; `FindingsFeed` reads only that token), `include: fleetFinding
   { findingId }`, locked preset `fleetFinding.member equals true` with no "Open in Devices" link
   (`openInDevicesFilter: null`, the same additive prop as the posture drill-down), `scope.orgIds` the
   finding's organization, default sort `fleetFinding.lastSeenAt desc`, Source and "Last seen in
   finding" as `extraColumns`. No page or bulk action: the drawer's actions are the finding's
   (remediate, acknowledge, dismiss, reopen). The drawer shows a finding's details and members only
   once that finding's details are loaded, so the list of another finding is never shown under a new
   id, and a change of finding clears the previous list's `members.*` keys from the URL. The drawer keeps its own overlay (still in the `no-fixed-inset-overlay` baseline). C5 change:
   `DeviceListView` shows the "no permission to run bulk actions" hint only when the page offers a bulk
   action the user's permissions remove, not on a list whose page offers none.
7. **Deferred group B**, each closed with a written reason and no move until its rule compiles to
   SQL: `monitoring/MonitorDevicesTable`, `configurationPolicies/featureTabs/WakeStatusPanel`,
   `devices/time/DomainGroupView`.
8. **Group C** (W7): `endpointMessages/EndpointMessageDetailView` (delivery rows).

No group B page consumes `policyCompliance`, which is not built in this feature (owner ruling 1). Each PR first states that the page is one row per
device. A page that needs a projection the API lacks gets an API PR first (W6a shape, with its own
tenancy table, `deviceReported` per field and a C6 case), never a browser loader for a filtered or
sorted column (OD-5; a display-only column may use a loader).

Per page: as W5. Parallel: every page its own agent once its API PR is merged; **Sonnet** for the
mount, **Opus** for any projection PR.

## W7 — `DeviceCell`

- [ ] Red `DeviceCell.test.tsx`: name `EntityLink`, status dot, organization in fleet view, the same
  `ActionMenu` with the registry's `row` actions.
- [ ] Adopt in order: `scripts/ExecutionHistory`, `alerts/AlertList`, `software/DeploymentProgress`,
  then the rest of group C, one PR per area.
- Parallel: one agent per area after the component lands. **Sonnet.**

---

## Spec deviations

1. **Guard lands in W2c, not W3a** (spec §9 "Lands in W3a"). The guard belongs in the wave that makes
   `DeviceListView` available to mount; from W2c a new device table has a shared alternative.
2. **W2 is split into W2-0, W2a, W2b, W2c** and **W3a into W3a1–W3a4**, and the API parts of W4 and
   W6 are their own sub-waves (W4a, W6a), so no PR mixes API and web behaviour on the seam and no wave
   exceeds about eight tasks. Three cross-package edits remain, all registries or tests, not behaviour:
   a new error code's `errors.json` entries ride with the API wave that adds the code (W1a, W1b;
   `translationCoverage.test.ts` requires them together); the preview key lives in `packages/shared`
   and the API's `partnerPreviewableKeys.contract.test.ts` reads it (W2c, W3a4); and
   `deviceBulkActions.parity.test.ts` reads API constants (W1a).
3. **`deviceSearchCondition` gains a field-set argument** rather than widening `GET /devices` search,
   so `GET /devices` search is unchanged (spec §3.2 rule 4 says "extends"; owner answer 2).
4. **`PATCH /users/me` changes** (W1b): it stops writing `lists` and merges atomically. The spec
   placed the atomic write on the new route only; the advisor showed the general PATCH can still
   overwrite it.
5. **`policyCompliance` is not built in this feature** (spec §3.6 names it as one of the first three
   projections). No group B page reads `automation_policy_compliance`; the one page that lists its
   rows (`configurationPolicies/ComplianceStatusTab`) is one row per device per check, group C in the
   spec. By owner ruling 1 (2026-12-13) it is removed from feature #13852: policy compliance device rows
   belong to whichever later feature owns a compliance page. W6a ships `patch` only; W6b loses no page.
6. **Projections may validate their arguments with one read** (`verifyArgs`, C2), folded into the
   existing first read, so a `patch` ring the caller cannot read is a 404 instead of an all-zero list.
   The request keeps at most three reads.
7. **`devices/UnassignedDevicesPage` uses `ObjectList`, not `DeviceListView`** (spec Appendix B
   group A; owner ruling 2026-12-14). Its rows are parked devices, which the device list never shows,
   so the page keeps `GET /pre-assignment/devices` and its own gates and moves only the table onto
   the generic list with a `static` source (W5).

## Not verified by this plan

- The benchmark has not been run; every §3.14 number is a target (O1).
- The old `#sort` hash format, the LAN IP source table, the live-update subscription, the CSV
  injection handling in `deviceCsvExport.ts`, `routes/preAssignment.ts`: **not checked**; each task
  names where to read first.
- W6a (amended 2026-12-12): the group B row, column, sort and filter facts come from a read-only
  survey (**reported**); the patch compliance route, failure overlay, severity overlay, image term
  and RLS migrations were re-read (**verified** where marked). Not checked: `patch_policies.kind`
  for rings, `patch_jobs` RLS, the monitor resolver body, and whether Postgres drops unused
  aggregates of a lateral in the inner page statement (W6a Task 5 measures it).
- Facts marked **reported** came from a read-only exploration pass and were not re-read by the author.

## Advisor quorum

One independent `codex exec` review (`gpt-6.2-astra`, `xhigh`, read-only) of this plan against the
spec and the code. It raised twelve findings; each was checked against the code before folding and all
twelve were folded: group readability through the group routes' own checks (org access, partner org
access, site allowlist) for every named group including negated ones; site narrowing for unrestricted
callers and inside each class branch; the read budget counting the group read and the helper's own
statements, with the deadline starting first and a spent deadline answering 503; bounds checked before
the recursive parse and on `in` operands; numeric natural order, `diskUsage` sort, and `(class, id)`
ties; `DEVICE_BULK_ACTIONS` moved to W1a so W2b and W3a1 both build on `main`, and the whole deploy
hand-off in one wave; the benchmark's site-restricted user as an organization user, and a targets
measurement gating the default flip; the captured effective query in a matching selection and group
scope in copied links; per-action limits, move-site facts and the mixed-organization block; a
preflight count before the click and one consistent read at confirm; export read once inside the
transaction; the general preference PATCH no longer able to overwrite `lists`.

**Review round.** One independent review pass over the folded plan raised sixteen findings (two
blockers); all were folded: W1b made self-contained (its own page-size constant and error code) and
W2-0 made to depend on it; `DEVICE_BULK_ACTIONS` owned by W1a only; an optional `fields` request key
for disks and warranty; the projection's version filter renamed `software.app.version` and marked
device-reported; `ACCESS_DENIED` for 403s; `ObjectList` generic over the captured query; a `status`
skip bucket and one `BlockReason` union; `custom.*` sort keys; the default flip split into W3a4 so each
row is one PR; sequential chains where tasks share `DeviceListView.tsx` or `DevicesPage.tsx`, one owner
for locale and registry files, and the org tab behind the flag until W3a4; the Attention column as a
display-only loader, the missing group B pages, additions-only page actions, the preset empty state,
the drawer's hash prefix, projection benchmark cases and the W4 release note; `PATCH` for the per-list
write, as the spec says; the web typecheck command; comment-stripped guard matching; concrete
assertions for W5 and W6a.

**Where the advisor and the plan differ:** nowhere on substance after folding.

**W6a round (2026-12-12, #13867).** One independent `codex exec` review (`gpt-6.2-astra`, `xhigh`,
read-only) of the W6a design: eight decisions put to it, one agreed (W6a depends on W4a, one PR),
seven changed, each checked against the code before folding. Folded: Monitor, Wake and Domain Group
are deferred group B, not group C (their rows are devices; the missing piece is a SQL form of their
membership rule), and Endpoint Message Detail is group C; the per-page notes for Vendor Updates
(evaluation time, trusted policy side), Encryption (escrow), Finding Drawer (membership checks) and
OneDrive (reported-state preset); ring membership by an **exact** approved ring row, with
`awaitingApproval` 0 under a ring, and the ring checked for visibility before the page (404) instead
of silently counting nothing; `dp.org_id = devices.org_id`, job organization and command provenance
(null `submitted_org_id` with `deliver_by` set is an erased organization) so a moved device's
history from another organization never counts; distinct `(repository, tag)` image counting;
`effectivePatchSeverityFor` with aliases; both timestamps nullable; a `patch.attention` key that keeps
today's triage order and a `patch.lastActivity` key for the visible column; "Needs patches" as
`compliant equals false`; C7 needs `compile.ts` to keep each field's flag; the 500 ms statement
timeout and an `EXPLAIN` of the sorted case in the benchmark, with competing retries seeded.

**Where W6a's advisor and the plan differ:**

- **C7 classification of `patch.*` fields.** My first position followed the catalog tiers (counts
  derived from the pending status not device-reported, like `patches.pending`; severity counts and
  stale images device-reported). The advisor's: every field device-reported except `lastScannedAt`,
  because the device chooses which patches and severities it reports, so it can choose a count.
  Resolved on the merits toward the advisor (the cost is a confirmation note, never a block), with
  the catalog mismatch put to the owner and ruled the same way (owner ruling 2).
- **Failed-install parity.** The advisor prefers, if exact parity on strings `jsonb` rejects is
  required, persisting typed per-patch outcomes when a command result is stored. The plan keeps one
  SQL builder that both the compliance page and the projection use (so they agree by construction)
  and states the one edge where it differs from the JavaScript decoder; persisting outcomes is a
  later change if that edge matters.

**W3a5 round (2026-12-15, #14079).** Own position first, then one independent `codex exec` read
(`gpt-6.3-astra`, `high`, read-only) of the built design on three questions. Verdict: agree with
changes.

- **Projection and permission shape.** Both: the `admission` projection with `{ groupId }`, read
  through the admissions route's own check (`groupAdmissionAccess.ts`) and `isReviewableGroup`, and one
  answer (200, no state, a state filter that matches nothing) for an unknown id and for every refusal,
  so the device list itself stays readable. The advisor's objection: "no state" does not tell "not in
  the review list" from "no review list"; the web reads the review list's own endpoint for that, as
  built.
- **Admit and Dismiss on all matching.** Both: resolve a bounded set through `/devices/query/targets`
  (read only), show the exact devices, then send exactly those ids with the resolved revision to
  `POST /groups/:id/admissions`, which alone decides who may decide. A one-step query-and-decide
  endpoint was rejected by both: it could decide on devices proposed after the person looked. Folded:
  the confirmation's devices are now read in the statement that resolves the ids (one read, the
  organization and site the scope matched), not a second read by id.
- **The confirmation note.** Both: name the group rule's device-reported fields and list each device
  with organization, site and enrollment time. Folded: each row also shows the start of the device id,
  so devices with the same name, site and enrollment time can be told apart.

**Where W3a5's advisor and the build differ** (kept, for the owner): a decision made after another
person decided the same device (same group revision) replaces it, as on the old list; a dismissed
device that has left the members, or a pinned device outside a site group's site, is offered Admit and
answered `not_member` per device, as on the old list; an organization named in the hash that has no
count narrows nothing, and the bar shows the unnarrowed state (the old list's rule); the group row is
read once per request, before the page, and not again for it: a rule saved between the two reads is
caught by the decision's revision check, and the page's rows stay within the caller's own scope
whatever the group row says.

## Owner rulings (2026-12-13)

1. **`policyCompliance` is removed from feature #13852.** W6a builds only the `patch` projection, as
   one PR. Policy compliance device rows belong to whichever later feature owns a compliance page;
   that feature specifies its projection and consuming page then.
2. **Every `patch.*` filter field is device-reported for C7 except `patch.lastScannedAt`.** "Select
   all matching" on such a filter shows the confirmation note. This is stricter than the catalog's
   `patches.pending`, which stays "allowed"; the flag only adds the note and never blocks an action.

## Owner answers

Answered 2026-12-12.

1. **"Select all matching" confirmation when the set was chosen by a partner-wide group whose rule the
   user may not read: option A, a generic note.** "Selected by a device group whose rule may use values
   devices report about themselves." The rule stays redacted (verified `routes/groups.ts:360-365`);
   exact field labels still appear for filters and groups the user can read.
2. **`GET /devices` search: option A, unchanged.** It keeps matching hostname and display name only.
   Only `POST /devices/query` also searches serial, asset tag, last user and IPs.
