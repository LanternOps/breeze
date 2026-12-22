---
tracking_issue: LanternOps/breeze#14677
issue: LanternOps/breeze#13139
---

# Device Groups on the Dashboard (#13139) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec
> sections named below, the global sections of this plan, and then your wave. Steps use checkbox
> (`- [ ]`) syntax.

**Goal:** A user puts device groups on their dashboard. Each one shows its member count, and the count opens the
Devices list for that group. The count equals the number of rows that list shows, for the same user.

**Architecture:** The pins are a new key in `users.preferences`. They are written one group at a time by atomic
per-key statements, modelled on the `lists` route. A read route returns the pins resolved under the caller's
current access. The card reads every count in one `POST /devices/query/counts` request, built from the same list
state as the link it draws. No table, column or migration is added.

**Tech stack:** Hono/TypeScript API, PostgreSQL + Drizzle under forced RLS, Zod in `packages/shared`, Astro +
React islands, Vitest (unit, integration, web jsdom).

**Spec:** `docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md` §3.8 (preferences, atomic
writes, pins resolved on every read), §3.12 (a link carries its class), §4 row #13139, §5 (tenancy). Model plan:
`docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md` "Issues this unblocks" row #13139 and C3.
Those documents settle the design. This plan does not reopen them.

**Written against:** `origin/main` at `053169fcda` (2026-12-19). Re-check every `path:line` before editing;
lines drift.

**Evidence labels.** **verified**: the author read the code at that revision. **inferred**: reasoned from code
that was read, not run. **not checked**: an assumption the wave confirms first.

**Read before any wave:** `CLAUDE.md`, `docs/agents/testing.md`, `docs/agents/tenancy-rls.md` (API wave),
`docs/agents/ui-coherence.md` and `apps/web/DESIGN.md` (web waves).

## What exists today (verified unless marked)

- Nothing in `apps/web/src/components/dashboard/**` refers to device groups or to pins. The page is a fixed
  layout (`DashboardPage.tsx:160-215`). `DashboardCustomizer.tsx` exists, but no file imports it.
- The list hash reads and writes `group=` (`shared/list/useListHashState.ts:85-86, :122`), and
  `ObjectList.tsx:291` passes it to the query as `groupIds`. `devicesListHref` writes only `orgId`, `class`,
  `filters` and extra keys (`devices/list/devicesHref.ts:19-26`). `openInDevicesHref`
  (`DeviceListView.tsx:351-359`) writes a filter and a search. Neither can write `group=`.
- A group can be named by reference in the filter instead. The Devices page Groups menu does exactly this, and
  shows the group as chosen (name, evaluated time, Refresh) only when the filter is exactly `groupId equals
  <id>` (`deviceGroupMenuData.ts:101-114`, `DeviceGroupMenu.tsx:5-9, :113-114`). The Device groups page's "View
  devices" link uses `groupId in [<id>]` (`DeviceGroupsPage.tsx:1031-1036`). That link opens the right devices,
  but the Groups menu does not show the group as chosen.
- A `groupId` condition and `scope.groupIds` compile to the same membership `EXISTS`
  (`services/filterEngine.ts:559-568`, `services/deviceListQuery/groups.ts:75-81`).
- `users.preferences` is jsonb. Only `lists` has an atomic write route: `PATCH|DELETE
  /users/me/preferences/lists/:listId` (`routes/userListPreferences.ts`, mounted before `userRoutes` at
  `index.ts:1025`; SQL in `services/userPreferencesSql.ts`). `PATCH /users/me` drops `lists` from its body and
  merges the rest in SQL (`routes/users.ts:906-918`). The web still sends its whole cached object there
  (`lib/userPreferences.ts:8-27`).
- `POST /devices/query` takes `scope.groupIds` and `groupId` conditions. Every named group must pass
  `canListGroupMembers` and `groupSiteAllowed`, or the whole request is 404 `DEVICE_GROUP_NOT_FOUND`
  (`services/deviceListQuery/groups.ts:56-72`; predicate at `services/deviceGroupReadAccess.ts:46-58`).
- `POST /devices/query/counts` (`routes/devices/queryCounts.ts`) answers each count as the list's total for
  `query` with the count's filter ANDed in, at most 8 a request (`MAX_LIST_COUNTS`,
  `packages/shared/src/validators/deviceList.ts:111`), same scope and permission as the list. Its web client
  `loadDeviceListCounts` (`lib/deviceList/deviceListClient.ts:208-230`) already serves `security/securityTiles.ts`.
- `device_group_memberships.is_pinned` already means "a device pinned into a group"
  (`db/schema/devices.ts:843`), with the copy "Pinned, not matched" (`locales/en/devices.json:5810`).

## Global Constraints

- **No tenancy change.** No new table, column, RLS policy, cascade or export entry, and no migration.
  `users.preferences` is classified `excludedOpen` today (`services/tenantExportPolicyRegistry.ts:1238`,
  verified). A new key inside it changes nothing: the column is excluded as a whole. If a wave finds it needs a
  schema change, it stops.
- **One key, server-owned:** `users.preferences.dashboardGroups = { v: 1, groupIds: string[] }`. The key is
  named for the dashboard, not "pins", so it does not collide with membership pins. It is written only by the C1
  routes. `PATCH /users/me` drops it from its body, as it does `lists`.
- **Cap: 8 groups** (`MAX_DASHBOARD_GROUPS = MAX_LIST_COUNTS`), so one counts request reads them all.
- **The count is the list's count.** The card's counts request and its link come from one function (C3). No
  count reaches the card by any other path. There is no server-side count cache.
- **Web:** mutations go through `runAction`. Numbers on the dashboard render only through `DashboardMetric`
  (`dashboardInventory.test.tsx`). Dates go through `lib/dateTimeFormat.ts`. Empty states use
  `shared/EmptyState.tsx`. Every new interactive element has a `data-testid`.
- **Locales:** every new `en` key goes in all 8 locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`). New
  error codes go in `packages/shared/src/constants/errorCodes.ts` and in `errors.json` × 8.
- **Copy:** the card title is "Device groups". The actions are "Show on dashboard" and "Remove from dashboard".
  Do not say "pin" in UI copy (membership pins above). This default can be changed in one place.

## Review Focus

1. **A pinned group the user can no longer read** (deleted, moved out of the user's organizations or sites,
   partner access set to none). It is absent from the read, the card shows the others, and no error appears. A
   write prunes it. (W1 Task 2, W2b Task 3)
2. **Two tabs adding different groups at once, and a stale whole-object `PATCH /users/me`.** Both adds survive,
   and the stale PATCH changes neither. (W1 Task 2)
3. **Adding a 9th group, re-adding one already shown, or adding near the 64 KB cap.** The 9th is 409
   `DASHBOARD_GROUPS_LIMIT`, a re-add is 200 with nothing changed, and an oversize row is 400
   `PREFERENCES_TOO_LARGE`. (W1 Task 2)
4. **A site-restricted user, an organization user with a partner-wide group, and a partner user in all
   organizations.** Each card count equals `POST /devices/query` `total` for the link's state. (W1 Task 3, W2b
   Task 1)
5. **The organization switcher changes while the counts are loading.** Counts from the previous scope are never
   drawn under the new one (`staleScope`). (W2b Task 3)

---

## Waves

| Wave | Scope | Area | Model | Depends on (merged) | Migration |
|---|---|---|---|---|---|
| W1 | Dashboard group preferences: shared schema, GET/PUT/DELETE routes, `PATCH /users/me` guard, integration suite with count parity | API + shared (+ `errors.json` × 8) | Opus | none | no |
| W2a | One link to a group's devices: `deviceGroupDevicesHref`, used by the Device groups page | web | Sonnet | none | no |
| W2b | The dashboard card, the counts request, and "Show on dashboard" on the Device groups page and the Groups menu | web | Opus session, Sonnet tasks named | W1, W2a | no |

W1 and W2a share no files. They start at once, each based on `main`. W2b is based on `main` after both merge.
Branches follow `feature/13139-dashboard-groups/wave-<sub-issue#>` once the owner registers the feature. Each PR
body has `Closes #<sub-issue>`.

## Contracts

### C1. Routes (W1), `apps/api/src/routes/userDashboardGroups.ts`

Mounted at `/users` before `userRoutes`, next to `userListPreferenceRoutes` (`index.ts:1025`). `authMiddleware`
is attached per route, not with `use('*')`, for the reason in `userListPreferences.ts:28-29`. Each route also
uses `requireScope('organization','partner','system')` and `requirePermission(devices.read)`, as
`queryCounts.ts:34-36` does. A group a user cannot list is of no use on the card.

| Route | Answer |
|---|---|
| `GET /users/me/preferences/dashboard-groups` | `{ data: DashboardGroup[] }`: stored order, readable groups only, nothing written |
| `PUT /users/me/preferences/dashboard-groups/:groupId` | 200 `{ data: { groupIds } }`. 404 `DEVICE_GROUP_NOT_FOUND` if the group is not readable; 409 `DASHBOARD_GROUPS_LIMIT` at the cap; 400 `PREFERENCES_TOO_LARGE` |
| `DELETE /users/me/preferences/dashboard-groups/:groupId` | 200 `{ data: { groupIds } }`. Idempotent; no readability check (a user can always remove) |

`DashboardGroup` (`packages/shared/src/types/dashboardGroups.ts`): `{ id; name; ownerScope: 'organization' |
'partner'; orgId: string | null; siteId: string | null; type: 'static' | 'dynamic'; evaluation: GroupEvaluation
| null }`. `evaluation` comes from `groupEvaluationState` (`services/deviceGroupEvaluationState.ts:34`). It is
null under the same redaction as `routes/groups.ts:252-254`; move that predicate into `deviceGroupReadAccess.ts`
as `redactsPartnerGroup` and import it from both places.

"Readable" means exactly what the list applies: `canListGroupMembers && groupSiteAllowed`. Extract
`readableGroupIds(tx, auth, permissions, ids): Promise<Set<string>>` from `assertReadableGroups`
(`deviceListQuery/groups.ts:56-72`). `assertReadableGroups` then calls it, so the two cannot drift.

**Write statement.** The statement is one `UPDATE users ... WHERE id = <me>`. Add helpers to
`services/userPreferencesSql.ts` that, like the existing ones, read only the row being updated:
`preferencesWithDashboardGroups({ add?: string; remove: string[] }): SQL` keeps stored order, removes `remove`,
appends `add` if absent, and writes `{ v: 1, groupIds }`. `dashboardGroupsWithinCap(next)` checks
`jsonb_array_length <= 8`. The WHERE also has `preferencesWithinCap(next)`. For PUT, `remove` is the stored ids
that `readableGroupIds` rejects, so a dead pin never holds a slot. When no row comes back, one read of the
stored ids decides 409 or 400. Concurrent writers each recompute from the locked row version, which is the
property the `lists` suite pins (inferred from that suite).

`packages/shared/src/validators/dashboardGroups.ts`: `dashboardGroupsPreferenceSchema` (`v: 1`, `groupIds` uuid
array ≤ 8, unique), `MAX_DASHBOARD_GROUPS`, and `DASHBOARD_GROUPS_PREFERENCE_KEY = 'dashboardGroups'`. The GET
reads the stored value through the schema. A malformed value reads as empty and is not written back.

### C2. `PATCH /users/me` (W1)

`routes/users.ts:908` drops `dashboardGroups` as well as `lists`, through `SERVER_OWNED_PREFERENCE_KEYS`.

### C3. One state for the link and the count (W2a, W2b)

`apps/web/src/components/devices/list/devicesHref.ts` (W2a):

- `deviceGroupListState(groupId: string): ListHashState` returns `{ ...EMPTY_LIST_HASH_STATE, cls: 'agent',
  filter: groupReference(groupId) }`. Class `agent` is explicit (spec §3.12). `groupReference` comes from
  `deviceGroupMenuData.ts:101`, so the Groups menu shows the group as chosen.
- `deviceGroupDevicesHref(groupId: string): string` returns `devicesListHref` of that state. It never carries
  `orgId` (dashboard rule R3).

`apps/web/src/components/dashboard/dashboardGroupCounts.ts` (W2b): `dashboardGroupCountsRequest(context:
DeviceListContext, groupIds: string[]): DeviceListCountsRequest`. `query` is `toDeviceListQuery({
...deviceGroupListState(x), filter: null }, context)`. The counts are `groupIds.map((id, i) => ({ key: 'g' + i,
filter: deviceGroupListState(id).filter }))`, with at most 8, otherwise it throws. This is the
`securityTilesRequest` pattern (`securityTiles.ts:35-49`).

---

## W1: Dashboard group preferences (API + shared). Opus.

**Files:** create `packages/shared/src/validators/dashboardGroups.ts` (+ test),
`packages/shared/src/types/dashboardGroups.ts`, `apps/api/src/routes/userDashboardGroups.ts` (+ test),
`apps/api/src/__tests__/integration/userDashboardGroups.integration.test.ts`. Modify the shared index exports,
`packages/shared/src/constants/errorCodes.ts` (`DASHBOARD_GROUPS_LIMIT`), `apps/web/src/locales/*/errors.json` ×
8, `apps/api/src/services/userPreferencesSql.ts` (+ a new `userPreferencesSql.test.ts`),
`apps/api/src/services/deviceListQuery/groups.ts`, `apps/api/src/services/deviceGroupReadAccess.ts`,
`apps/api/src/routes/groups.ts` (import only), `apps/api/src/routes/users.ts` (C2), and `apps/api/src/index.ts`
(mount).

### Task 1: Shared schema and error code (Sonnet)

- [ ] Red, `dashboardGroups.test.ts`: `accepts { v: 1, groupIds: [] }`; `rejects v 2`; `rejects 9 ids`; `rejects
      a duplicate id`; `rejects a non-uuid`; `MAX_DASHBOARD_GROUPS equals MAX_LIST_COUNTS`.
- [ ] Implement C1's shared part and the error code with `errors.json` × 8. Green: `cd packages/shared && npx
      vitest run src/validators/dashboardGroups.test.ts`.

### Task 2: Routes and SQL (Opus)

- [ ] Red, unit `userDashboardGroups.test.ts` (Drizzle mocks, `breeze-testing` skill): `401 without a session`;
      `403 without devices read`; `PUT on an unreadable group is 404 DEVICE_GROUP_NOT_FOUND and writes nothing`;
      `DELETE does not read the group`; `a malformed stored value reads as []`.
- [ ] Red, unit `userPreferencesSql.test.ts`: the add expression keeps order, skips an id already present, and
      removes the `remove` ids.
- [ ] Red, integration `userDashboardGroups.integration.test.ts`: `two concurrent PUTs of different groups both
      survive`; `a PATCH /users/me carrying a stale dashboardGroups changes nothing in it`; `a PUT and a list
      PATCH racing keep both`; `the 9th PUT is 409 and changes nothing`; `a PUT prunes a deleted group and a
      group in an organization the user lost`; `a row near 64 KB is 400 PREFERENCES_TOO_LARGE`; `GET omits a
      deleted group, an org group outside a site-restricted user's sites, and a partner group after partner
      access is none`; `GET returns evaluation null for a partner group read in an organization session`; `GET
      writes nothing` (row `updated_at` and bytes unchanged).
- [ ] Implement C1 and C2 and extract `readableGroupIds`. Green: run the unit files with `cd apps/api && npx
      vitest run src/routes/userDashboardGroups.test.ts src/services/userPreferencesSql.test.ts`. Then run the
      integration file with `cd apps/api && npx vitest run --config vitest.integration.config.ts
      src/__tests__/integration/userDashboardGroups.integration.test.ts` after `pnpm test-stack up` at the repo
      root; `pnpm test-stack down` after.
- [ ] Re-run the existing suites the extraction touches: `cd apps/api && npx vitest run
      src/services/deviceListQuery src/routes/groups.test.ts src/routes/userListPreferences.test.ts` (check the
      file count: the filters are substring matches) and `--config vitest.integration.config.ts
      src/__tests__/integration/deviceListQuery.groups.integration.test.ts
      src/__tests__/integration/userListPreferences.integration.test.ts`.

### Task 3: Count parity (Opus)

- [ ] Red, in the same integration file: for an organization user, a site-restricted user, an organization user
      with their partner's partner-wide group, and a partner user in all organizations, `POST
      /devices/query/counts` with C3's request equals `POST /devices/query` `pagination.total` for `{ scope,
      class: 'agent', filter: groupReference(id) }`. The fixture has a decommissioned member, a Quick Support
      member and a member outside the user's sites, so the exclusions are exercised.
- [ ] Green. Run the whole API unit suite (`cd apps/api && npx vitest run`). Commit `feat(users): dashboard
      device group preferences (#13139 W1)`.

**Execution split (W1).** PARALLEL GROUP A: Task 1 (Sonnet) beside Task 2's SQL helpers (file-disjoint); then
Task 2's routes; then Task 3. Session Opus.

**CI traps (W1).** The integration file fails only under Integration Tests, never Test API. The PR is based on
`main` and gets CI by itself. `errors.json` is web-owned, but it lands here, as it did in the `lists` wave (C3
of the model plan).

**Not verified (W1):** that `readableGroupIds` takes the request `db` handle as well as the statement-timeout
`tx` (`FilterQueryTx`, not checked).

## W2a: One link to a group's devices (web). Sonnet.

**Files:** modify `apps/web/src/components/devices/list/devicesHref.ts` (+ a test beside it) and
`apps/web/src/components/devices/DeviceGroupsPage.tsx:1031-1036`. Also update the test that pins that href
(`DeviceGroupsPage.viewDevices.test.tsx`, not checked).

- [ ] Red, `devicesHref.test.ts`: `deviceGroupDevicesHref(id)` parses back through `parseListHash` to `{ cls:
      'agent', filter: groupReference(id), groupIds: [] }`; it has no `orgId`; `referencedGroupId(parsed.filter)
      === id`.
- [ ] Red, `DeviceGroupsPage.viewDevices.test.tsx`: the "View devices" href equals
      `deviceGroupDevicesHref(group.id)`.
- [ ] Implement C3's first half and switch the Groups page link to it. The link changes from `in [id]` to
      `equals id`, so the Groups menu now shows the group as chosen. State this in the PR.
- [ ] Green: `cd apps/web && npx vitest run src/components/devices/list/devicesHref
      src/components/devices/DeviceGroupsPage.viewDevices`. Commit `feat(web): one link to a device group's
      devices (#13139 W2a)`.

**Not verified (W2a):** in a browser, that the Groups menu shows the group as chosen with its evaluated time
after the Device groups page "View devices" link is opened.

## W2b: The dashboard card and "Show on dashboard" (web). Opus session.

**Files:** create `apps/web/src/components/dashboard/DashboardGroupsCard.tsx` (+ test),
`apps/web/src/components/dashboard/dashboardGroupCounts.ts` (+ test), and `apps/web/src/lib/dashboardGroups.ts`
(+ test; the client and `useDashboardGroups()` hook). Modify `hooks/useDashboardQuery.ts` (+ test),
`components/dashboard/DashboardPage.tsx`, `components/dashboard/dashboardLinks.ts` (+ test),
`components/dashboard/dashboardInventory.test.tsx`, `components/devices/DeviceGroupsPage.tsx`,
`components/devices/DeviceGroupMenu.tsx`, `lib/__tests__/no-silent-mutations.test.ts` (list
`lib/dashboardGroups.ts`, as `:704` lists `listPreferences.ts`), and `locales/*/common.json` and
`locales/*/devices.json` × 8.

**Card place** (Owner question 1): the bottom row's right column, above Recently viewed (`DashboardPage.tsx:208-213`).

**States**, in the dashboard cards' own pattern (`PatchComplianceCard.tsx:30-52`):

| State | Shows |
|---|---|
| Loading | the card frame with `skeleton` rows; previous rows stay on a refetch |
| Empty (no groups) | `EmptyState` `size="sm" variant="plain"`: "Show the device groups you watch here." Action is a link "Open Device groups" to `/devices/groups` |
| Error | title plus `getErrorMessage(error)` and a Retry that calls the page's `refresh` |
| No permission (403 from the read) | card hidden (`unavailable`), as other cards do |
| Group no longer available | absent from the read, so it is not drawn. A counts 404 re-reads the groups once, then shows Error |
| Groups in other organizations only | the Empty frame, with the line below |

Each row has the group name and count as one `DashboardMetric` (`label` = name, so the link reads "Name 12") to
`deviceGroupDevicesHref`. Below it, muted: the evaluated time through `formatRelativeTime` (omitted when
`evaluation` is null), `AllOrgsBadge` for a partner group, and, with all organizations selected, the
organization as an `EntityLink` (rules 2, 10). Each row has a "Remove from dashboard" icon button. Below sm the
rows stack.

**Organization switcher.** With one organization selected, the card shows that organization's groups and
partner-wide groups. A partner-wide group then counts only that organization's members, as the list does. With
all organizations selected, it shows every readable group. Groups that are hidden stay stored. A muted line says
"2 more in other organizations". It is a `DashboardMetric` registered `exempt`, with the reason that it counts
the user's own settings, not devices.

### Task 1: Counts request and parity (Opus)

- [ ] Red, `dashboardGroupCounts.test.ts`: for `{ scope: 'org', orgId }` and `{ scope: 'all' }`, each count's `{
      ...query, filter: count.filter }` deep-equals
      `toDeviceListQuery(parseListHash(hashOf(deviceGroupDevicesHref(id))), context)` without its page fields.
      Keys are `g0..g7`, and 9 ids throw.
- [ ] Red, `useDashboardQuery.test.ts`: `init` with a POST body is sent with `skipOrgIdInjection`; a body change
      refetches; a slow answer from the previous org scope is dropped.
- [ ] Implement C3's second half and extend `useDashboardQuery` with `{ init?: { method: 'POST'; body: string;
      skipOrgIdInjection?: boolean } }`. Do not add a second query hook.

### Task 2: Client and hook (Sonnet)

- [ ] Red, `dashboardGroups.test.ts`: `showOnDashboard(id)` and `removeFromDashboard(id)` go through
      `runAction`; a 409 toasts the limit message; `useDashboardGroups()` updates its list from the write answer
      without a re-read.
- [ ] Implement in `lib/dashboardGroups.ts` and add the file to `no-silent-mutations.test.ts`.

### Task 3: Card, registry and page (Opus review)

- [ ] Red, `DashboardGroupsCard.test.tsx`: each row of the states table; `staleScope` counts are not drawn; a
      counts 404 re-reads once; the hidden line counts other-organization groups; in all organizations an
      organization link shows. Red, `dashboardLinks.test.ts`: `dashboardGroups.count` is `count`, its href
      equals `deviceGroupDevicesHref`, and it is gated by `/devices`. Red, `dashboardInventory.test.tsx`: the
      card's digits sit inside `[data-metric]`. Mock `formatRelativeTime` as `formatTimeAgo` is mocked at `:25`.
- [ ] Implement: `DashboardData` gains `groupId?: string`. Add entries `dashboardGroups.count` and
      `dashboardGroups.otherOrgs` (exempt). Mount the card in `DashboardPage.tsx` and add its slots to
      `allQueries` (`:152`).

### Task 4: Where a user adds a group (Sonnet)

Primary place: the **Device groups page** row actions, next to "View devices" (rule 3: the object carries its
actions). Secondary: the chosen group's header in the Devices list **Groups menu**
(`DeviceGroupMenu.tsx:322-330`). The card only removes; its empty state links to the primary place.

- [ ] Red: on both, the toggle reads "Show on dashboard" or "Remove from dashboard". At 8 groups the add control
      is disabled with the title "Your dashboard shows up to 8 device groups. Remove one first." (rule 9). Test
      ids: `group-dashboard-toggle-<id>`, `group-menu-dashboard-toggle`.
- [ ] Implement with `useDashboardGroups()`.

### Task 5: Locales (Sonnet)

- [ ] `common.json` × 8: `dashboard.groups.{title, empty, emptyAction, remove, otherOrgs_one, otherOrgs_other,
      evaluated, loadFailed, retry}`. `devices.json` × 8: `deviceGroupsPage.dashboard.{show, remove, limit}` and
      `deviceGroupMenu.dashboard.{show, remove}`.
- [ ] Green: `cd apps/web && npx vitest run src/components/dashboard src/lib/dashboardGroups
      src/hooks/useDashboardQuery src/components/devices/DeviceGroupsPage src/components/devices/DeviceGroupMenu
      src/locales src/lib/__tests__`, then `cd apps/web && npx vitest run` (the whole web suite). Commit
      `feat(web): device groups on the dashboard (#13139 W2b)`.

**Execution split (W2b).** PARALLEL GROUP A: Task 1 (`dashboardGroupCounts.ts`, `useDashboardQuery.ts`) and Task
2 (`lib/dashboardGroups.ts`, guard list). GROUP B: Task 3 (dashboard files) and Task 4 (devices files). GROUP C:
Task 5. Tasks 2, 4 and 5 are Sonnet with an Opus reviewer.

**PR statement (ui-coherence §6):** page type Overview; shared parts `DashboardMetric`, `EmptyState`,
`EntityLink`, `AllOrgsBadge`, `runAction`; hand-written tables, overlays, tab strips, search boxes and
formatters added: 0; no new noun.

**Not verified / needs a browser (W2b):** the card layout at sm, md and lg next to Recently viewed; that the
Devices page passes no preset and no `includeDecommissioned` by default (not checked; Task 1 pins the query
shape, and W1 Task 3 pins the counts).

## Final acceptance walk (local stack, browser)

1. As an organization technician, add two groups on the Device groups page, one from the Groups menu. On the
   dashboard, each count opens the Devices list with the same number of rows, and the Groups menu shows the
   group as chosen.
2. As a site-restricted user, repeat step 1 with a group that spans sites. The counts match the list.
3. As a partner user in all organizations, add a partner-wide group. It shows the All orgs badge and the total
   across organizations. Switch to one organization: the count drops to that organization's members and matches
   the list. An org group from another organization moves to the "more in other organizations" line.
4. Delete a shown group in another tab, then remove the user's access to another group's organization. Both
   leave the card at the next refresh, with no error. With 8 groups shown, the add control says why it is off.
5. Stop the API: the card shows its error and Retry. With no groups, the empty state links to Device groups.
6. Update `docs/agents/ui-coherence.md` §4 S6 "Today" with the result of this walk.

## Owner questions

**Rulings at plan approval (owner, 2026-12-20).** The plan is approved: (1) the card sits in the dashboard's bottom row, right column, above Recently viewed; (2) a user may show up to 8 groups.


1. **Where does the card sit on the dashboard?**
   - A. In the bottom row's right column, above Recently viewed, beside Recent activity. That is the user's own
     column, and a user without groups sees only a small empty card there.
   - B. A full-width row under the KPI strip. It is more prominent, but every user gets an empty row.
   - **Recommend A.** It keeps the fixed layout for everyone else. It can move to B later without a data change.
2. **How many groups may a user show?**
   - A. 8. This is one counts request, and the limit is already in the API.
   - B. 16. This is two counts requests in sequence, and the cap and the card need a second slot.
   - **Recommend A.** It is enough for one status view. Raising it later is one constant and one more request.
