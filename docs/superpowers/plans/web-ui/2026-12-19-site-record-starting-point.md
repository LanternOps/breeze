---
tracking_issue: TBD
---

# The Site Record as a Starting Point — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** From a site's record a technician reaches that site's devices, policies, networks, software, alerts
and tickets without the sidebar, and every page a jump-off opens is already filtered to the site and its
organization (ui-coherence rules 10 and 13, scenario S2).

**Architecture:** The site page becomes a Record (header, `OverflowTabs`, Overview first) built in
`components/sites/record/`, with the shared device list mounted in a Devices tab and the site-level policy
assignments on `ObjectList`. One link producer (`lib/siteLinks.ts`) writes each destination's own hash grammar.
One hook (`hooks/useSiteFromHash.ts`) resolves a site key before a destination's first read, switches the header
to the site's organization, and blocks rows for an unreadable site. Destinations gain a site filter one wave at a
time (Discovery, Alerts, Software inventory, Printers, baselines, Tickets); the API gains `siteId` params and one
summary read. The palette gains sites and organizations. The URL moves to `/sites` last.

**Tech stack:** Hono/TypeScript API under forced RLS, Zod validators in `packages/shared`, Astro + React islands,
Vitest (unit, integration, web jsdom), Playwright (`data-testid` only).

**Spec:** `docs/superpowers/specs/web-ui/2026-12-19-site-record-starting-point-spec.md` (approved 2026-12-19;
rulings in §7). § numbers below refer to it.

**Written against:** `origin/main` at `6a2d8491e9`. Re-check every `path:line` before editing; lines drift.

**Evidence labels.** **verified**: the plan author re-read the code at that revision. **reported**: an
exploration pass cited it and the author did not re-read it. **not checked**: an assumption the wave confirms
before relying on it.

**Read before any wave:** `CLAUDE.md`, `docs/agents/ui-coherence.md` (all of it), `apps/web/DESIGN.md` (Tables;
Navigation; Dialogs), `docs/agents/testing.md`, `docs/agents/settings.md`; API waves also
`docs/agents/tenancy-rls.md`.

## Global Constraints

- **No tenancy change** (spec §5): no table, column, migration, RLS policy, cascade or export registration. A
  wave that finds it needs one stops, and the plan is amended under `docs/agents/tenancy-rls.md` first.
- **No new device table, tab strip or overlay.** Device lists mount `DeviceListView`/`PinnedDeviceList`; other
  lists mount `ObjectList` (`components/shared/list/ObjectList.tsx`, verified); tabs are `OverflowTabs`;
  overlays are `Dialog`, `ConfirmDialog`, `Drawer`.
- **Never show rows for the wrong site.** A destination opened with a site key reads nothing until
  `useSiteFromHash` has resolved it. An unreadable or unknown site shows its state with no rows (spec §4.4).
- **Hash, not query string,** for new state (`lib/useHashState.ts`, `lib/hashParams.ts`). Each destination keeps
  its own grammar (spec §4.4 table).
- **Web:** mutations through `runAction` (guarded by `lib/__tests__/no-silent-mutations.test.ts`); dates and
  numbers through `lib/dateTimeFormat.ts` and `lib/i18n/format.ts`; empty states through `shared/EmptyState.tsx`;
  every new interactive element carries a `data-testid`.
- **Locales:** a new or removed `en` key changes in all 8 locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR
  tr-TR`, verified `apps/web/src/locales/`). Machine drafts are acceptable; say so in the PR.
- **Copy:** "Organization", "Site", "Device", "Network asset", "Configuration policy", "Device group"
  (ui-coherence §2). "Assigned at this site" names the Policies tab's content.
- **Guard baselines are shrink-only** (`apps/web/src/lib/__tests__/baselines/`). No site-record file is in any of
  them today (verified by grep); none may join.
- **Public repository:** no person, customer or company names, hosts or IPs in code, tests, commits or PR bodies.
- **API waves:** after the last commit run the whole API unit suite (`cd apps/api && npx vitest run`); some
  registry contracts fail only in the full run. Then `pnpm pre-pr`.
- **Every PR** carries the ui-coherence §6 statement; a PR that touches `pages/settings/**` or
  `components/settings/**` also carries the settings rule 9 statement. Both are given per wave.
- **Base every wave on `main`** (`docs/agents/stacked-prs.md`: wave PRs stay based on `main` until a code stack has
  gone through). One branch per wave: `feature/<parent#>-site-record/wave-<sub-issue#>`, PR body
  `Closes #<sub-issue#>`.

## Review Focus

1. **A site-restricted organization user, and one with an empty allowlist.** The record shows the no-permission
   card; a destination link naming a site outside the list shows the no-access state with zero rows, never the
   organization's rows; every new `siteId` param answers 403. (W01, W04, W05, W06, W08, W11, W13)
2. **All organizations selected, and another organization selected.** A pasted jump-off resolves the site, then
   switches the header with a toast, then reads. Discovery's organization prompt never renders first. (W04)
3. **A manual organization switch while resolution is pending.** The pending switch is cancelled; the page shows
   "Not in <organization>" with no rows. (W04)
4. **Count parity.** Two sites in one organization and a second partner: every Overview count equals the row
   total of the list its link opens, and no second-partner row appears. (W08, W09)
5. **Back and reload.** Removing the chip pushes a hash; Back restores it; reload shows the same view. (W04–W07)

---

## Waves

Dispatch order. Each wave is one PR against `main`, independently mergeable, leaves `main` working.

| Wave | Spec id | Title | Depends on (merged) | Rigor | Files (approx.) |
|---|---|---|---|---|---|
| W01 | W1 (part) | Record skeleton: header, Overview, Details, states, one editor, `lib/siteLinks.ts`, tickets link | — | low | 13 + locales |
| W02 | W1 (part) | Devices tab: `PinnedDeviceList` preset, Add device with the site | W01, PR #14447 | low | 8 |
| W03 | W1 (part) | Policies tab on `ObjectList`, `EntityLink` policy kind, pinned picker | W01 | low | 7 + locales |
| W04 | W2 | `useSiteFromHash`, site chip; network map, discovered assets, network changes | W01 | high | 13 + locales |
| W05 | W3a | Alerts by site: API, page, summary strip, jump-off | W04 | high | 13 |
| W06 | W3b | Software inventory by site: API, page, drawer, jump-off | W04 | high | 12 |
| W07 | W4 | Printers sends `siteId`; network baselines by site | W04 | low | 8 |
| W08 | W5 (API) | `GET /orgs/sites/:id/summary` and its shared type | W05 | high | 8 |
| W09 | W5 (web) | Overview counts with partial-failure retry | W08, W04, W05 | low | 5 |
| W10 | W6 | Organization record jump-offs | W04 | low | 5 + locales |
| W11 | W7 (sites) | Palette: sites as search results, with their tabs | — | high | 6 + locales |
| W12 | W7 (organizations) | Palette: organizations as search results, with their tabs | W11 | high | 5 |
| W13 | W8 | Tickets on this site's devices | W04 | high | 11 |
| W14 | W9 | URL move to `/sites`, redirects, registries | W01–W13 | low | 16 |
| — | W10 | Site custom field values | #3843 | — | not registered (Q1) |

"Files" counts code and test files; "+ locales" means one key change in each of the 8 locale files.

### Dependency graph

```
            ┌─ W02 (also waits for PR #14447)
W01 ────────┼─ W03
            └─ W04 ──┬─ W05 ── W08 ── W09
                     ├─ W06
                     ├─ W07
                     ├─ W10
                     └─ W13
W11 ── W12                                   (no dependency on the record)
W01…W13 ── W14 (last)
#3843 ── custom field values (not registered)
```

- **Start immediately:** W01 and W11. W11 links to the record at its current URL; W14 updates it.
- **After W01:** W02 (once PR #14447 is merged), W03 and W04 in parallel; they edit different files (W01 creates
  the full tab registry with each tab's component in its own file).
- **After W04:** W05, W06, W07, W10, W13 in parallel. W07 and W04 both edit `DiscoveryPage.tsx`, which is why W07
  waits for W04.
- **API before W01?** The API halves of W05, W06 and W13 touch no web file and could open first, but each ships with
  its page in one PR so the filter is never live without the UI that shows it (spec ruling). W08 is API-only and
  waits for W05 because the alert section reuses W05's site predicate. W11's API half starts now.
- **PR #14447** (remove the old Devices list) was **OPEN, not merged** when this plan was written (`gh pr view
  14447 --json state,mergedAt`: `state: OPEN`, `mergedAt: null`). W02 waits for it (Q2).

### Shared constants

A constant or type needed by an API wave and a web wave lives in **one** wave, never split across two PRs:

- `SiteSummary` (`packages/shared/src/types/siteSummary.ts`): defined in W08, read by W09 after W08 merges.
- `listTicketsQuerySchema.siteId` (`packages/shared/src/validators/tickets.ts`, verified path): W13 only.
- The site hash key names are web-only and live in `lib/siteLinks.ts` (W01), extended by later waves.
- The alerts and software-inventory query schemas are API-local (`routes/alerts/schemas.ts`,
  `routes/softwareInventory.ts`, verified), so W05 and W06 need no shared change.

### Files other sessions own now

No wave edits these branches. A wave that needs one of these files waits for the PR to merge and rebases.

- **PR #14447** (old Devices list removal): `components/devices/DevicesPage.tsx`, `components/devices/list/DeviceListView.tsx`,
  `list/legacyHash.ts`, `components/devices/filterUrl.ts`, `deviceTypes.ts`, and about 150 device files and tests,
  plus `lib/__tests__/baselines/no-locale-date-time.txt`. Affects W02.
- **PR #14439** (automation triggers list): `components/configurationPolicies/featureTabs/AutomationTab.tsx`,
  `AutomationTriggerList.tsx`, `components/automations/AutomationRunHistory.tsx`, `runTriggers.tsx`,
  `useRunHistory.ts`, `automationRunData.ts`, `locales/*/policies.json`, `locales/*/scripts.json`,
  `packages/shared/src/constants/automationRunTriggers.ts`. No wave here touches them; W03 adds no `policies.json`
  keys (site strings go in `settings.json`).
- **Wave #13841** (flow editor triggers): the shared flow form and the flow host of `AutomationTriggerList`, after
  #14439. No overlap.

## CI map

| Job | Catches in this feature |
|---|---|
| Test API (8 shards) | route tests; whole-suite registry contracts; **site-scope coverage**: `pnpm --filter=@breeze/api test:site-scope-coverage` runs on shard 2 (`.github/workflows/ci.yml:811-813`, verified). It is a static scan of route handlers (`__tests__/helpers/routeScan.ts`) for a site-scope gate, and it is not in `pnpm test` |
| Integration Tests (16 jobs, 32 shards) | the RLS tests each API wave adds (`apps/api/src/__tests__/integration/*.integration.test.ts`): two partners, two sites in one organization, a site-restricted organization user, an empty allowlist. These never run in Test API or `pnpm test` |
| Test Web | component tests, guard tests (`lib/__tests__/no-*.test.ts`), `no-silent-mutations.test.ts`, `settingsPageRegistry.test.ts`, locale parity and coverage tests |
| Test Shared | `packages/shared` validators (W13) |
| Smoke / Playwright | `e2e-tests/tests/sites-reachability.spec.ts` (exists, verified), extended per wave |

Local runs of integration suites: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config
vitest.integration.config.ts src/__tests__/integration/<file>`, then `pnpm test-stack down`. Never
`pnpm --filter <pkg> test -- --run <path>`.

## Guard baselines per wave

| Wave | Effect |
|---|---|
| W01 | `SiteDetailPage.tsx` loses its hand-written vertical tab nav (not in `no-handwritten-tablist`, which matches only `role="tablist"`); nothing to remove. No new entries anywhere |
| W02 | `no-new-device-tables`: the Devices tab mounts `PinnedDeviceList`; no file joins. A file that still draws a `<table` must not gain a `/devices?` request string (the guard's lexical test, `no-new-device-tables.test.ts:22-48`, verified) |
| W03 | The hand-written policy `<table>` leaves `SiteDetailPage.tsx`; no baseline lists it |
| W14 | `no-orphan-pages.txt` and `settingsPageRegistry.test.ts` change: `/sites` in the nav, `/settings/sites` a redirect |
| all | `no-fixed-inset-overlay`, `no-window-confirm`, `no-locale-date-time`, `no-new-fetch-all-devices`: must not grow |

---

## W01 — Record skeleton

**Goal:** the site page is a Record with header, `OverflowTabs`, Overview first, Details, the five states plus
partial failure, one editor, and a tested link producer. Devices and Policies tabs render today's content, moved.

**Depends on:** nothing. Does not touch `DevicesPage.tsx`.

**Files:** create `apps/web/src/components/sites/record/` with `SiteRecordPage.tsx`, `siteRecordTabs.ts`,
`SiteRecordHeader.tsx`, `SiteOverviewTab.tsx`, `SiteDetailsTab.tsx`, `SiteDevicesTab.tsx` (today's count and link,
moved), `SitePoliciesTab.tsx` (today's table and form, moved), and a test beside each of the first five; create
`apps/web/src/lib/siteLinks.ts` (+ `siteLinks.test.ts`) and `apps/web/src/components/shared/RecordJumpOffs.tsx`
(+ test). Change `components/settings/SiteDetailPage.tsx` (thin wrapper; its test moves with it),
`components/settings/SitesPage.tsx`, `components/organizations/record/OrgSitesTab.tsx` (+ their tests),
`locales/*/settings.json`.

### Task 1: Tab registry

- [ ] Red, `siteRecordTabs.test.ts`: `declares overview, devices, policies, details in that order`;
  `every tab has a permission entry` (an empty array means `sites:read` only); `devices and policies need
  devices:read`; `tabFromHash('#devices&devices.filters=x') is devices`; `the old #details, #policies, #devices
  still select their tab`; `an unknown hash is undefined`.
- [ ] Implement in the shape of `organizations/record/orgRecordTabs.ts:13-133` (verified).

### Task 2: States

- [ ] Red, `SiteRecordPage.test.tsx`: `loading renders a skeleton with aria-busy`; `500 renders an error card
  whose Retry re-reads`; `403 renders the no-permission card with a link to Sites`; `404 and a non-uuid id render
  not-found`; `403 and 404 are told apart by status, not by message`; `an empty allowlist (403) renders
  no-permission`.
- [ ] Implement with `EmptyState`-style centred cards, as `OrganizationRecordPage.tsx` does.

### Task 3: Header

- [ ] Red, `SiteRecordHeader.test.tsx`: `renders ScopeBadge with the organization name from the org store`; `a
  partner user gets an EntityLink to the organization record`; `an organization user gets plain text`; `no status
  chip is drawn`; `the mismatch line appears when useOrgScope resolves to another organization or All, and not
  while loading or on error`; `Send message shows only with ENABLE_ENDPOINT_MESSAGING and endpoint_messages:send`;
  `"All contacts" renders only for partner scope`.
- [ ] Implement. The organization name comes from `useOrgStore().organizations` (the store reads
  `GET /orgs/organizations`, which admits organization scope for the own organization: `routes/orgs.ts:2027`,
  `stores/orgStore.ts:287`, verified), never from `GET /orgs/organizations/:id`.

### Task 4: Overview and Details

- [ ] Red, `SiteOverviewTab.test.tsx`: `shows address, timezone and primary contact read-only`; `renders the
  jump-offs W01 owns (Devices tab, Policies tab, tickets) and no network map entry`; `an entry whose permission is
  missing is absent, not disabled`.
- [ ] Red, `SiteDetailsTab.test.tsx`: `Save shows only with sites:write`; `Save goes through runAction and PATCHes
  /orgs/sites/:id`; `an MFA-required refusal surfaces through runAction` (the route has `requireMfa()`,
  `routes/orgs.ts:3725`, verified).
- [ ] Move the form from `SiteDetailPage.tsx:515-662`; keep the address and contact mapping comment.

### Task 5: `RecordJumpOffs`

- [ ] Red, `RecordJumpOffs.test.tsx`: `renders label and href`; `omits an entry without permission`; `renders a
  count only when given one`; `a failed count shows "Could not load" with its own Retry and keeps the link`.
- [ ] Implement in the `StatContainer` style (`OrgOverviewTab.tsx:141-171`, verified).

### Task 6: `lib/siteLinks.ts`

- [ ] Red, `siteLinks.test.ts`: each href is fed to the destination's real parser —
  `siteDevicesTab(site)` → `parseListHash(..., { hashPrefix: 'devices' })` yields the `siteId equals` preset
  (`shared/list/useListHashState.ts:72-83`); `orgPolicies(orgId)` → `parseListHash` in
  `configurationPolicies/policyListQuery.ts:84` yields `org`; `orgTickets(org, scope)` gives
  `/organizations/<id>#tickets` for partner scope (`tabFromHash` → `tickets`) and `/tickets` for organization
  scope; every function returns `null` for a non-uuid id.
- [ ] Implement. No network map, assets or changes link yet (W04).

### Task 7: One editor

- [ ] Red, `SitesPage.test.tsx` and `OrgSitesTab.test.tsx`: `Edit navigates to /settings/sites/<id>#details` and
  `does not open the edit modal`; `Add and Delete still open their modals`.
- [ ] Change `SitesPage.tsx:101` and `OrgSitesTab.tsx:62` (verified) to navigate.

### Task 8: Wire and ship

- [ ] `SiteDetailPage.tsx` renders `SiteRecordPage`; `pages/settings/sites/[id].astro` unchanged.
- [ ] Locale keys in `settings.json` × 8. Extend `e2e-tests/tests/sites-reachability.spec.ts`: open a site, see
  the tabs, reload on `#details`.

**Commands:** `cd apps/web && npx vitest run src/components/sites/record src/lib/siteLinks.test.ts
src/components/shared/RecordJumpOffs.test.tsx src/components/settings/SitesPage.test.tsx
src/components/settings/SiteDetailPage.test.tsx src/components/organizations/record/OrgSitesTab.test.tsx
src/lib/__tests__` (check the reported file count), then `pnpm pre-pr`.

**PR statement:** Record (rule 13); not a device group view because a record is the object's home (rule 7).
Shared parts: `OverflowTabs`, `ScopeBadge`, `EntityLink`, `EmptyState`, `RecordJumpOffs`, `runAction`.
Hand-written tables 0 added (the moved policy table is replaced in W03, issue: this feature), overlays 0, tab
strips 0 (one removed), search boxes 0, formatters 0. New nouns: none. **Settings rule 9:** no setting added; the
site's fields were edited in three places and are now edited in one (Details).

**Acceptance (spec §9):** check 9 (partly: Devices and Policies tabs gated), check 10 (no-permission card).

**Rigor: low.** Web-only; no API read or server access check changes; the server already refuses what the UI hides.

## W02 — Devices tab

**Goal:** the Devices tab mounts the shared device list pinned to the organization with a locked site preset,
all classes, and Add device opens on this site.

**Depends on:** W01; PR #14447 merged (it rewrites `DevicesPage.tsx`).

**Files:** change `components/devices/DevicesPage.tsx` (`PinnedDeviceListProps.list` gains `preset`),
`components/devices/AddDeviceModal.tsx` (`initialSiteId`), `components/sites/record/SiteDevicesTab.tsx`; tests
`DevicesPage.test.tsx` (or the pinned-list test that exists after #14447), `AddDeviceModal` test (create if
absent), `SiteDevicesTab.test.tsx`; `lib/siteLinks.ts` (+ test).

- [ ] Red, `SiteDevicesTab.test.tsx`: `mounts PinnedDeviceList with orgId = site.orgId and hashPrefix devices`;
  `passes preset siteId equals <site> labelled Site: <name>`; `no class is forced` (all classes: the site filter
  applies to agent, network and manual rows, `services/deviceListQuery/classes.ts:102,119,182-190`, verified);
  `the empty state offers Add device only with organizations:write` (`OrgDevicesTab.tsx:40`, verified).
- [ ] Red, pinned list test: `a pinned list forwards preset to DeviceListView` and `Open in Devices carries the
  preset`.
- [ ] Red, `AddDeviceModal` test: `initialSiteId selects that site instead of the first` (today it picks
  `orgSites[0]`, `AddDeviceModal.tsx:380`, verified).
- [ ] Implement. Add device: the tab switches to the site's organization if needed (`OrgDevicesTab.tsx:19-28`
  pattern) and opens `/devices#add-device&site=<id>`; confirm `DevicesPage`'s dialog token reader accepts the extra
  key (not checked; `DevicesPage.tsx:509`).
- [ ] Delete the count-and-link body moved in W01.

**Commands:** `cd apps/web && npx vitest run src/components/sites/record/SiteDevicesTab.test.tsx
src/components/devices/DevicesPage src/components/devices/AddDeviceModal src/lib/siteLinks.test.ts
src/lib/__tests__/no-new-device-tables.test.ts`, then `pnpm pre-pr`.

**PR statement:** Record tab mounting the device list (rule 5: act on the set where it is shown). Shared parts:
`PinnedDeviceList`/`DeviceListView` (list, filter preset, selection, bulk bar, row actions, paging, states).
Added: 0 tables, overlays, tab strips, search boxes, formatters. **Settings rule 9:** no setting.

**Acceptance:** check 1; with W01, check 9 for `devices:read`. D8's "run a script on this site's devices" ships
here (the bulk bar's Run script).

**Rigor: low.** Web-only; the device query already enforces organization and site scope server-side.

## W03 — Policies tab

**Goal:** "Assigned at this site" on `ObjectList` with linked names and a row menu, a picker pinned to the site's
organization, and the link to all of the organization's policies.

**Depends on:** W01.

**Files:** change `components/sites/record/SitePoliciesTab.tsx` (+ `SitePoliciesTab.test.tsx`),
`components/shared/EntityLink.tsx` (+ test: `policy` kind → `/configuration-policies`), `lib/siteLinks.ts`
(+ test), `locales/*/settings.json`.

- [ ] Red, `SitePoliciesTab.test.tsx`: `heading reads Assigned at this site`; `rows render through ObjectList
  with rowSelection false`; `each name is an EntityLink to /configuration-policies/<id>`; `each row has an
  ActionMenu with Remove`; `Assign and Remove show only with devices:write` (`assignments.ts:42`, verified); `the
  policy picker request carries orgIdOverride = site.orgId` (today it follows the switcher, `SiteDetailPage.tsx:224`,
  verified); `an MFA or ownership refusal surfaces through runAction` (`assignments.ts:69-87`, `:193-211`,
  verified); `"All policies for <organization>" links to /configuration-policies#org=<orgId>`.
- [ ] Before writing Remove: check whether the policy's own assignment list confirms removal, and match it
  (rule 9, same action asks the same way; not checked).
- [ ] Implement; delete the hand-written `<table>` moved in W01.

**Commands:** `cd apps/web && npx vitest run src/components/sites/record/SitePoliciesTab.test.tsx
src/components/shared/EntityLink src/lib/siteLinks.test.ts src/lib/__tests__`, then `pnpm pre-pr`.

**PR statement:** Record tab; a list of assignments, not a page (rule 7). Shared parts: `ObjectList` (table,
states; no selection, as there is no bulk action), `ActionMenu` via the list's row actions, `EntityLink`,
`runAction`. Added: 0 tables (one removed), overlays 0 (or `ConfirmDialog` if the home list confirms), tab strips
0, search boxes 0, formatters 0. New noun: none. **Settings rule 9:** no setting.

**Acceptance:** check 2.

**Rigor: low.** Web-only; the assignment routes keep their own checks; the picker read moves from the switcher's
organization to the site's (the server still filters by access).

## W04 — `useSiteFromHash` and the Discovery destinations

**Goal:** a site key resolves before any read or organization gate, switches the header to the site's
organization, blocks rows for an unreadable site, and the network map, discovered assets and network changes open
on one site.

**Depends on:** W01.

**Files:** create `apps/web/src/hooks/useSiteFromHash.ts` (+ test), `components/shared/SiteScopeChip.tsx`
(+ test); change `components/discovery/DiscoveryPage.tsx`, `DiscoveredAssetList.tsx`, `NetworkChangesPanel.tsx`
(+ their existing tests, verified present), `components/sites/record/SiteOverviewTab.tsx`, `lib/siteLinks.ts`
(+ test), `locales/*/common.json`, `locales/*/discovery.json`.

### Task 1: The hook

- [ ] Red, `useSiteFromHash.test.ts`: `returns pending, then resolved with orgId after GET /orgs/sites/:id`;
  `switches to the site's organization with the toast when the switcher shows another organization`; `switches
  from All organizations`; `does not switch when already on the site's organization`; `403 → forbidden, 404 or a
  non-uuid → notFound, network failure → error with retry; none switches`; `a manual switch during resolution
  cancels the pending switch`; `a manual switch after arrival to another organization → mismatch`; `site= wins
  over a conflicting orgId=`; `removing the site pushes a hash without it; Back restores it`.
- [ ] Implement, reusing `applyOrgSwitch` and the `useOrgIdParamSwitch` toast copy (`hooks/useOrgIdParamSwitch.ts:35-78`,
  verified). The hook takes the page's own parser so each grammar stays local.

### Task 2: The chip

- [ ] Red, `SiteScopeChip.test.tsx`: `shows Site: <name> with a remove button`; `forbidden shows You do not have
  access to this site`; `notFound shows This site was not found`; `mismatch shows Not in <organization>`; `error
  shows Retry`.

### Task 3: Discovery

- [ ] Red, `DiscoveryPage.test.tsx`: `with All organizations and #topology/site/<id>, resolves and switches before
  the organization prompt renders` (today the prompt renders first, `DiscoveryPage.tsx:772-773`, and
  `TopologyEntry` mounts inside the gate, `:823-825`, verified); `#assets/site/<id> selects assets and passes the
  site`; `#changes/site/<id> selects changes and passes the site`; `an unreadable site renders the chip state and
  no list`; `switching tab drops the site segment` (the tab writer sets a bare tab, `:715`, verified).
- [ ] Red, `DiscoveredAssetList.test.tsx`: `with siteId it requests /discovery/assets?siteId=` (API accepts it,
  `routes/discovery.ts:517-519`, `:1489-1493`, verified).
- [ ] Red, `NetworkChangesPanel.test.tsx`: `seeds the site dropdown from the hash`; `changing the dropdown writes
  the hash`.
- [ ] Implement: Discovery's parser keeps the tab before `/` (`:295`) and reads `site/<id>` after it for `assets`
  and `changes`, in the topology style (`topology/topologyHash.ts:9-30`, verified). The hook runs above the gate.

### Task 4: Links

- [ ] Red, `siteLinks.test.ts`: `networkMap(site)` → `parseTopologyHash` yields the site; `discoveredAssets(site)`
  and `networkChanges(site)` → the new Discovery parser yields tab and site; reload keeps the view.
- [ ] Add the three entries to `SiteOverviewTab`, gated: map on `topology:read` and `devices:read`
  (`services/topology/permissionPairs.ts:19-26`, verified); assets and changes on `devices:read`
  (`routes/discovery.ts:78-81`, verified).

**Commands:** `cd apps/web && npx vitest run src/hooks/useSiteFromHash.test.ts
src/components/shared/SiteScopeChip.test.tsx src/components/discovery/DiscoveryPage.test.tsx
src/components/discovery/DiscoveredAssetList.test.tsx src/components/discovery/NetworkChangesPanel.test.tsx
src/components/sites/record src/lib/siteLinks.test.ts`, then `pnpm pre-pr`. Extend `sites-reachability.spec.ts`:
map, assets and changes from All organizations.

**PR statement:** no new page; links to existing Discovery tabs filtered (rule 7). Shared parts: the chip (new,
shared), `useSiteFromHash` (new, shared), existing lists. Added: 0 tables, overlays, tab strips, search boxes,
formatters. New noun: none.

**Acceptance:** checks 3, 4, 10 (Discovery), 11.

**Rigor: high.** It decides which organization's data a page shows and whether rows render for a site the user
cannot read; a mistake shows another customer's rows.

## W05 — Alerts by site

**Goal:** `/alerts#status=active,acknowledged&site=<id>` lists open alerts owned by the site, and the summary strip
agrees.

**Depends on:** W04.

**Files:** change `apps/api/src/routes/alerts/schemas.ts`, `routes/alerts/alerts.ts` (list and `/summary`,
`:567`), `routes/alerts/helpers.ts` (if a predicate helper is added), `routes/alerts/alerts.test.ts`; create
`apps/api/src/__tests__/integration/alertsSiteFilter.integration.test.ts`; change web `components/alerts/alertsHash.ts`
(+ test), `AlertsPage.tsx` (+ test), `AlertsSummary.tsx`, `lib/siteLinks.ts` (+ test),
`components/sites/record/SiteOverviewTab.tsx`.

**API contract:**
- `GET /alerts?siteId=<uuid>` and `GET /alerts/summary?siteId=<uuid>`. Scopes `organization`, `partner`, `system`
  and `alerts:read`, unchanged. `siteId` optional.
- 400 for a non-uuid. 403 when `allowedSiteIds` is set and excludes the site, as `routes/discovery.ts:1489-1492`.
  A site the caller cannot see (no row under the request's RLS context) → 404 (not checked: the `sites` RLS policy
  shape; the task reads the site in the request context and asserts the 404).
- Membership: `coalesce(alerts.topology_site_id, devices.site_id) = :siteId` (`routes/alerts/helpers.ts:81-83`,
  verified), with devices joined on id **and** organization in rows, total and summary alike (rows do so at
  `alerts.ts:478`; the total joins on id only and only when restricted, `:436-438`, verified: the wave makes the
  total use the qualified join whenever `siteId` is set). Response shapes unchanged.
- `status` keeps accepting a comma list (`alerts.ts:340-344`, verified).

**Tasks:**
- [ ] Red, `alerts.test.ts`: `rejects a non-uuid siteId with 400`; `403 for a site outside allowedSiteIds`;
  `filters the list by owning site`; `summary honours siteId`.
- [ ] Red, integration: two partners, two sites in one organization, a topology-site alert and a device alert per
  site, a site-restricted user: `siteId=A returns only A's alerts, both kinds`; `total equals rows`; `summary
  counts equal the list for status active,acknowledged`; `partner-2 alerts never appear`; `a restricted user naming
  site B gets 403`; `an empty allowlist with siteId gets 403`.
- [ ] Implement API.
- [ ] Red, `alertsHash.test.ts`: `parses site`; `parses status=active,acknowledged as two statuses`.
- [ ] Red, `AlertsPage.test.tsx`: `sends every hash status, not the first` (today `hashState.status[0]`,
  `AlertsPage.tsx:223`, verified); `sends siteId once the site resolves and not before`; `the summary request
  carries siteId`; `an unreadable site shows the chip state and no rows`.
- [ ] Implement web; link and Overview entry (gate `alerts:read`); `siteLinks.test.ts` asserts against
  `parseAlertsHash`.
- [ ] Whole API unit suite; `pnpm --filter=@breeze/api test:site-scope-coverage`.

**Commands:** `cd apps/api && npx vitest run src/routes/alerts/alerts.test.ts`; `pnpm test-stack up && cd apps/api
&& npx vitest run --config vitest.integration.config.ts src/__tests__/integration/alertsSiteFilter.integration.test.ts;
pnpm test-stack down`; `cd apps/web && npx vitest run src/components/alerts/alertsHash.test.ts
src/components/alerts/AlertsPage src/lib/siteLinks.test.ts src/components/sites/record`; `pnpm pre-pr`.

**Tenancy notes:** the allowlist check on both routes; the integration file runs only under Integration Tests;
site-scope coverage runs on Test API shard 2.

**PR statement:** no new page; the Alerts list filtered (rule 7). Shared parts: existing list, the site chip.
Added: 0 of each. New noun: none.

**Acceptance:** check 5; check 10 for alerts.

**Rigor: high.** Changes an API read and a site access check.

## W06 — Software inventory by site

**Goal:** `/software-inventory#inventory&site=<id>` lists software on the site's devices, and the application
drawer agrees.

**Depends on:** W04.

**Files:** change `apps/api/src/routes/softwareInventory.ts` (`listQuerySchema` `:36-43`, drill-down
`:193-196`, verified), `services/softwareInventoryReads.ts` (+ their tests); create
`apps/api/src/__tests__/integration/softwareInventorySiteFilter.integration.test.ts`; change web
`components/software/SoftwareInventory.tsx` (+ test), `DeviceDrawer.tsx` (+ test; request at `:62`, verified), the
drawer hash helpers it uses, `lib/siteLinks.ts` (+ test), `components/sites/record/SiteOverviewTab.tsx`.

**API contract:** `GET /software-inventory?siteId=<uuid>` and `GET /software-inventory/:name/devices?siteId=<uuid>`.
Existing auth and permission unchanged (the router's own read gate, `requireSoftwareInventoryRead`,
`softwareInventory.ts:196`, verified). 400 non-uuid; 403 outside `allowedSiteIds`; 404 for a site not visible
(as W05). Membership by `devices.site_id` in the existing device join, beside the allowlist narrowing
(`softwareInventoryReads.ts:132`, reported). `deviceCount` per title counts only the site's devices. Response
shapes unchanged.

**Tasks:**
- [ ] Red, route tests: 400, 403, filters list and drill-down.
- [ ] Red, integration: two sites, two partners, a restricted user: `a title on both sites counts only site A's
  devices`; `drill-down lists only site A's devices`; `partner-2 rows never appear`; `restricted user naming B →
  403`.
- [ ] Implement API.
- [ ] Red, web: `SoftwareInventory reads site beside app and vendor`; `sends siteId after resolution`; `the drawer
  request carries siteId`; `opening the drawer keeps the site key`.
- [ ] Implement web; link and Overview entry (`devices:read`, not checked: confirm the router's read permission).
- [ ] Whole API unit suite; `test:site-scope-coverage`.

**Commands:** `cd apps/api && npx vitest run src/routes/softwareInventory.test.ts
src/services/softwareInventoryReads.test.ts` (check the names exist; add them if not); integration as in W05 with
the new file; `cd apps/web && npx vitest run src/components/software/SoftwareInventory
src/components/software/DeviceDrawer src/lib/siteLinks.test.ts src/components/sites/record`; `pnpm pre-pr`.

**Tenancy notes, PR statement:** as W05.

**Acceptance:** check 6.

**Rigor: high.** Changes an API read and a site access check.

## W07 — Printers and network baselines

**Goal:** Printers asks the API for the site instead of filtering in the browser, and Discovery's baselines tab
opens on one site.

**Depends on:** W04 (both edit `DiscoveryPage.tsx`; the hook).

**Files:** change `components/monitoring/printers/PrintersPage.tsx` (+ test), `components/discovery/DiscoveryPage.tsx`
(baselines: pass the hash site instead of `currentSiteId={null}`, `:853`, verified) (+ test), `lib/siteLinks.ts`
(+ test), `components/sites/record/SiteOverviewTab.tsx`; `NetworkBaselinesPanel.tsx` already sends `siteId` when
given one (reported `:114`).

- [ ] Red, `PrintersPage` test: `with #supplies&site=<id> both requests carry siteId` (the API takes it,
  `routes/monitoringPrinters.ts:40-41`, and checks the allowlist, `:65-67`, verified); `usage honours the site`;
  `an unreadable site shows the chip state and no rows`.
- [ ] Red, `DiscoveryPage.test.tsx`: `#baselines/site/<id> passes the site to NetworkBaselinesPanel` (the API
  takes it and checks ownership and the allowlist, `routes/networkBaselines.ts:54`, `:153`, `:200-208`, verified).
- [ ] Red, `siteLinks.test.ts` against `parsePrintersHash` (`printersHash.ts:47-54`) and the Discovery parser.
- [ ] Implement; Overview entries gated on `devices:read` (printers: not checked, confirm the route's gate).

**Commands:** `cd apps/web && npx vitest run src/components/monitoring/printers src/components/discovery/DiscoveryPage.test.tsx
src/lib/siteLinks.test.ts src/components/sites/record`; `pnpm pre-pr`.

**PR statement:** no new page; existing lists filtered. Added: 0 of each.

**Acceptance:** check 7.

**Rigor: low.** Web-only; both APIs already take `siteId` and enforce the allowlist.

## W08 — Site summary read

**Goal:** one read returns the Overview's counts, each section only with its permission and each equal to its
destination's row total.

**Depends on:** W05 (the alert owning-site predicate with the qualified join).

**Files:** create `apps/api/src/routes/siteSummary.ts` (+ test), `apps/api/src/services/siteSummary.ts` (+ test),
`packages/shared/src/types/siteSummary.ts` (exported from the types index),
`apps/api/src/__tests__/integration/siteSummary.integration.test.ts`; change `apps/api/src/index.ts` (mount beside
`orgSummaryRoutes`, `:970`, verified).

**API contract:** `GET /orgs/sites/:id/summary`. Scopes `organization`, `partner`, `system`; `sites:read`.
Non-uuid or missing → 404; outside organization access (`ensureOrgAccess`) or `allowedSiteIds` (`canAccessSite`)
→ 403, as `routes/orgs.ts:3691-3712` (verified). Request DB context under RLS. Response:

```ts
type SiteSummary = {
  siteId: string; orgId: string;
  devices?: { agent: number; network: number; manual: number };      // devices:read
  alerts?: { open: number; critical: number; high: number };          // alerts:read
  discoveredAssets?: { total: number };                               // devices:read
  policies?: { assignedHere: number };                                // devices:read
};
```

Populations (spec §4.7): agents not ephemeral, not parked, not decommissioned
(`services/deviceListQuery/scope.ts:44-48`, verified); network: approved, unlinked; manual: not retired, unlinked
(`classes.ts:180-191`, verified); alerts `status IN (active, acknowledged)` by owning site with the qualified join
(W05's helper); discovered assets with the same conditions as `GET /discovery/assets` with only `siteId` (extract
one helper both use); policies after the tab's legibility filter (`assignments.ts:36`, `:273-313`, reported).
Every aggregate is constrained to `org_id = site.orgId`. A section the caller lacks is absent, never zero.

- [ ] Red, route tests: 404 non-uuid; 404 missing; 403 another partner's site; 403 outside the allowlist;
  `omits alerts without alerts:read`; `omits devices, discoveredAssets and policies without devices:read`.
- [ ] Red, integration (two partners, two sites, restricted user, empty allowlist): `each section equals the row
  total of its destination with the same filter` (call `/devices/query`, `/alerts`, `/discovery/assets`,
  `/configuration-policies/assignments/target` in the test and compare); `no partner-2 row is counted`.
- [ ] Implement; whole API unit suite; `test:site-scope-coverage`.

**Commands:** `cd apps/api && npx vitest run src/routes/siteSummary.test.ts src/services/siteSummary.test.ts`;
`pnpm test-stack up && cd apps/api && npx vitest run --config vitest.integration.config.ts
src/__tests__/integration/siteSummary.integration.test.ts; pnpm test-stack down`; `pnpm pre-pr`.

**PR statement:** API only; no web change. **Rigor: high.** A new API read with organization and site access checks.

**Acceptance:** none alone (W09 shows the counts).

## W09 — Overview counts

**Goal:** the Overview shows the counts from W08, each a link to exactly its set, with a per-section retry.

**Depends on:** W08, W04, W05 (the links the counts open).

**Files:** change `components/sites/record/SiteOverviewTab.tsx` (+ test), `components/shared/RecordJumpOffs.tsx`
(+ test, only if a subcount slot is missing), `lib/siteLinks.ts` (+ test: per-class and per-severity hrefs).

- [ ] Red: `devices shows agent, network and manual counts, each linking to the Devices tab with devices.class=<cls>`;
  `alerts shows open, critical, high, each linking with status=active,acknowledged and severity`; `a missing
  section draws no count`; `a failed summary shows Could not load with Retry on each count, links intact`; `a
  zero reads in words, not a big 0`.
- [ ] Implement. Playwright: count parity for two sites in one organization (spec §9 check 8).

**Commands:** `cd apps/web && npx vitest run src/components/sites/record src/components/shared/RecordJumpOffs.test.tsx
src/lib/siteLinks.test.ts`; `pnpm pre-pr`.

**PR statement:** Overview tiles that click through to the list they count (rule 13, Overview type; rule 5).
Added: 0 of each. **Settings rule 9:** no setting.

**Acceptance:** check 8; check 9 (counts absent without permission).

**Rigor: low.** Web-only; reads an endpoint whose access checks shipped in W08.

## W10 — Organization record jump-offs

**Goal:** the organization record's Overview gains jump-offs to configuration policies, software inventory,
discovered assets and network map.

**Depends on:** W04 (the hook, which also accepts an organization-only arrival through the switch).

**Files:** change `components/organizations/record/OrgOverviewTab.tsx` (+ test); create `apps/web/src/lib/orgLinks.ts`
(+ test); `locales/*/organizations.json`.

- [ ] Red: `renders RecordJumpOffs entries for policies, software, assets, map, each with its gate`; `policies links
  to /configuration-policies#org=<id>`; `software, assets and map switch to this organization first when the
  switcher differs` (`OrgDevicesTab.tsx:19-28` pattern, verified); `the existing alerts ?orgId= link is
  unchanged`.
- [ ] Implement.

**Commands:** `cd apps/web && npx vitest run src/components/organizations/record/OrgOverviewTab.test.tsx
src/lib/orgLinks.test.ts`; `pnpm pre-pr`.

**PR statement:** Record Overview links (rule 10); no new page. Added: 0 of each.

**Acceptance:** epic #13118 "from a site or organization" for the organization half.

**Rigor: low.** Web-only links; no access check changes.

## W11 — Palette: sites

**Goal:** typing a site's name in the palette finds it, labelled with its organization, with its record's tabs as
sub-results.

**Depends on:** nothing.

**Files:** change `apps/api/src/routes/search.ts` (+ `search.test.ts`); create
`apps/api/src/__tests__/integration/searchSites.integration.test.ts`; change `components/layout/CommandPalette.tsx`
(+ test; `SearchCategory` at `:37`, verified); `locales/*/common.json` (or the palette's namespace; confirm).

**API contract:** `GET /search` (existing params unchanged) returns results of type `sites`:
`{ type: 'sites', id, title: <site name>, orgId, orgName, href: '/settings/sites/<id>' }`. Reads `sites` in the
request context under RLS with the same organization condition the other categories use, narrowed by
`allowedSiteIds` (an empty list → no site results), ranked by the selected organization first as devices are
(`routes/search.ts:194`, verified pattern). Labelled with the organization as #11803 does (`:290-305`, verified).

- [ ] Red, `search.test.ts`: `returns matching sites with orgName`; `a restricted user gets only allowed sites`;
  `an empty allowlist returns no sites`.
- [ ] Red, integration: two partners; `partner-2 sites never appear`.
- [ ] Red, `CommandPalette` test: `renders a Sites group`; `each site offers Devices, Policies, Details
  sub-results linking to the record's tabs`.
- [ ] Implement; whole API unit suite; `test:site-scope-coverage`.

**Commands:** `cd apps/api && npx vitest run src/routes/search.test.ts`; integration as above with
`searchSites.integration.test.ts`; `cd apps/web && npx vitest run src/components/layout/CommandPalette`; `pnpm pre-pr`.

**PR statement:** palette results (rule 11); no new page. Added: 0 of each. New noun: none.

**Acceptance:** rule 11 tab coverage for the site record (spec §4.8).

**Rigor: high.** Changes an API read with a site allowlist.

## W12 — Palette: organizations

**Goal:** typing an organization's name finds it, for callers who can open its record, with its tabs.

**Depends on:** W11 (same files).

**Files:** `apps/api/src/routes/search.ts` (+ test), a case in `searchSites.integration.test.ts` (or a sibling file),
`components/layout/CommandPalette.tsx` (+ test), locale keys if any.

**API contract:** `GET /search` returns `{ type: 'organizations', id, title, href: '/organizations/<id>' }` only
for partner and system scope (the record refuses organization scope, `OrganizationRecordPage.tsx:295`, verified);
organization access through `orgCondition`. Sub-results from `ORG_RECORD_TABS` filtered by `visibleTabs`.

- [ ] Red: `partner scope gets organizations`; `organization scope gets none`; `a partner user with restricted
  organization access sees only those`; `tabs follow visibleTabs`.
- [ ] Implement; whole API unit suite.

**Commands:** as W11.

**Rigor: high.** Changes an API read with organization access.

## W13 — Tickets on this site's devices

**Goal:** "Tickets on this site's devices" opens the ticket queue filtered by the device's current site, labelled
so.

**Depends on:** W04.

**Files:** change `packages/shared/src/validators/tickets.ts` (+ test), `apps/api/src/routes/tickets/tickets.ts`
(+ test), `routes/tickets/siteScope.ts` (if a helper is added); create
`apps/api/src/__tests__/integration/ticketsSiteFilter.integration.test.ts`; change web
`components/tickets/ticketsPageHash.ts` (+ test), `components/tickets/TicketsPage.tsx` (+ test), `lib/siteLinks.ts`
(+ test), `components/sites/record/SiteOverviewTab.tsx`, `locales/*/tickets.json`.

**API contract:** `GET /tickets?siteId=<uuid>` (`listTicketsQuerySchema` gains `siteId`). Existing scope and
`tickets:read` unchanged. 400 non-uuid; 403 outside `allowedSiteIds`; 404 for a site not visible. Membership:
`tickets.device_id IN (SELECT id FROM devices WHERE site_id = :siteId AND org_id = :siteOrgId)`; device-less tickets
are excluded **only** under this filter (the restricted-reader rule keeps them otherwise,
`routes/tickets/siteScope.ts:110-129`, verified). Response unchanged.

- [ ] Red, shared validator test: `accepts a uuid siteId`, `rejects a non-uuid`.
- [ ] Red, route and integration tests: membership; device-less tickets excluded under the filter and still visible
  without it; partner 2 never; restricted user naming another site → 403.
- [ ] Red, web: `parses site`; `the queue sends siteId after resolution`; `the heading reads Tickets on this site's
  devices`.
- [ ] Implement. The Overview keeps W01's organization tickets link and adds this one.

**Commands:** `cd packages/shared && npx vitest run src/validators/tickets.test.ts`; `cd apps/api && npx vitest run
src/routes/tickets/tickets.test.ts`; integration as W05 with the new file; `cd apps/web && npx vitest run
src/components/tickets/ticketsPageHash src/components/tickets/TicketsPage src/lib/siteLinks.test.ts`; `pnpm pre-pr`.

**PR statement:** no new page; the ticket queue filtered (rule 7). Added: 0 of each.

**Rigor: high.** Changes an API read and a site access check.

## W14 — URL move to `/sites`

**Goal:** the list and the record live at `/sites` and `/sites/[id]`; every old URL redirects with its hash.

**Depends on:** W01–W13 merged.

**Files:** create `apps/web/src/pages/sites/index.astro`, `pages/sites/[id].astro`; change
`pages/settings/sites/index.astro` and `[id].astro` to redirects; `components/shared/EntityLink.tsx`,
`components/layout/Sidebar.tsx` (`:402`), `lib/settingsCatalog.ts` (`:81`), `lib/paletteIndex.ts` (`:45`),
`stores/recentsStore.ts` (`:179`), `lib/routeScope.ts` (`:175-178`), `components/settings/SitesPage.tsx`,
`components/organizations/record/OrgSitesTab.tsx`, `components/sites/record/SiteRecordPage.tsx` (breadcrumb),
`lib/siteLinks.ts`, `apps/api/src/routes/search.ts` (W11's href), `apps/docs/src/content/docs/reference/organizations-and-sites.mdx`,
`apps/api/src/data/docsIndex.json`, `lib/__tests__/baselines/no-orphan-pages.txt` and `settingsPageRegistry.test.ts`
as the tests require (all paths verified by text search).

- [ ] Red: `a redirect from /settings/sites/<id>#policies lands on /sites/<id>#policies`; `recentsStore classifies
  /sites/<id> as site`; `EntityLink site → /sites/<id>`; `routeScope treats /sites and /sites/<id> as org-or-all`;
  `no-orphan-pages finds /sites in the nav`.
- [ ] Implement. How a redirect keeps the hash: the browser keeps a fragment across a 30x by default; assert it in
  Playwright (not checked for Astro's `Astro.redirect`).

**Commands:** `cd apps/web && npx vitest run src/lib/__tests__ src/stores/recentsStore src/components/shared/EntityLink
src/lib/routeScope`; `cd apps/api && npx vitest run src/routes/search.test.ts`; `pnpm pre-pr`.

**PR statement:** moves a page by the object (rule 11); old URLs redirect. Added: 0 of each. **Settings rule 9:**
no setting; the Sites page leaves Settings.

**Rigor: low.** Routing and links only; no read or access check changes.

## Not registered

- **Site custom field values (spec W10).** Blocked on #3843 (definitions have no record-kind column and values
  exist for devices only; reported `db/schema/customFields.ts:33-49`). When #3843 ships site values: a Custom
  fields tab or Overview section on the record and spec §9 check 12. Registration is Q1.

## Release notes (what a self-hoster sees)

Nothing ships behind a flag: each wave is a visible improvement on an existing page, and none changes data.

| Wave | Visible change |
|---|---|
| W01 | The site page has tabs across the top, an Overview, a clearer header with its organization, and "Edit" on the Sites list opens the site's Details tab |
| W02 | The site's Devices tab is the full device list with selection and bulk actions |
| W03 | Policies "Assigned at this site" with a row menu, and a link to all of the organization's policies |
| W04 | From a site: network map, discovered assets and network changes open on that site, from any organization selection |
| W05 | Alerts can be filtered to a site; the API accepts `siteId` on `GET /alerts` and `/alerts/summary` |
| W06 | Software inventory can be filtered to a site; the API accepts `siteId` on two routes |
| W07 | Printers and network baselines open on a site |
| W08 | New API read `GET /orgs/sites/:id/summary` |
| W09 | Counts on the site Overview |
| W10 | Jump-offs on the organization record |
| W11, W12 | The search palette finds sites and organizations by name |
| W13 | "Tickets on this site's devices"; the API accepts `siteId` on `GET /tickets` |
| W14 | Sites move to `/sites`; old links and bookmarks redirect |

## Plan questions

**Q1. Register the blocked custom-field wave now?**
- A. Register it as a wave labelled blocked on #3843. Cost: an open wave with nothing to do for an unknown time.
- B. Do not register; list it under "Not registered" and add it when #3843 has a plan. Cost: S2's last check has no
  tracked owner until then.
- **Recommend B.** A wave nobody can start skews the board; #3843 already tracks the work.

**Q2. Does W02 wait for PR #14447?**
- A. Wait (W01 and W03 do not touch `DevicesPage.tsx` and proceed). Cost: W02 starts later.
- B. Start now and rebase over #14447. Cost: a rebase across about 940 deleted lines of `DevicesPage.tsx`.
- **Recommend A.** Only W02 is blocked, and the rebase risk is the whole file.

**Q3. Counts (W08, W09) or the organization record (W10) first?**
- A. Counts first. Cost: partner users wait for organization-level jump-offs.
- B. W10 first. Cost: the site Overview stays count-free longer.
- C. Both in parallel once W05 merges. Cost: two workers at once.
- **Recommend C.** They share no files; W10 needs only W04.

**Q4. Run the palette waves (W11, W12) now, in parallel with W01?**
- A. Yes. Cost: one more worker from the start.
- B. After W04. Cost: the palette stays without sites longer.
- **Recommend A.** No dependency, no shared files, and it serves S1 and S2.

**Q5. When does the URL move (W14) run?**
- A. Right after W13 merges. Cost: one release carries the new record and the move together.
- B. One release after the last other wave ships. Cost: a release with the record still under Settings.
- **Recommend B.** A release between them lets the record settle before every site link changes.
