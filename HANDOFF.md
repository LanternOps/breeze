| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/devices/time` | F4, a device is named by its hostname only | fixed | `/time-status` rows carry `displayName`; the display name is the link, the hostname stands under it. Also in the result of a command and for the PDC of a domain. |
| 2 | `/devices/time` | removed devices are in the list and it does not say so | fixed | As in the Devices list: left out until **Show removed devices** (`removed=1` in the address). Then marked **Removed**, with a tick box that is disabled and says why. List, count, domains, domain numbers, PDC and both exports follow the same rule. |
| 3 | `/devices/time` | F2, no search and no sorting | fixed | Both on the server. Search: display name and hostname. Sorting: device, organization (then site), health, role, source, last received. Findings are a set and have no order. |
| 4 | `/devices/time` | SF4, organization and site are plain text | was fixed already | `TimeRows` in `components/devices/time/DomainGroupView.tsx` draws both with `EntityLink` (#15515, commit `36beab0640`); the test "links the device, its organization and its site" covers it. |
| 5 | `/discovery`, Network changes | SF3, a change does not carry the id of its asset | fixed | `GET /network/changes` rows carry `assetId`; the tab, its cards and the detail dialog link it. |
| 6 | `/devices/time` | the CSV export and the search and sorting of the page | fixed | Both files follow the search, the filters and the order of the list, from both views; the text beside the buttons says so. The columns are unchanged, see "Left". |

# Handoff: time status and network changes

## Round 2

| point | result |
|---|---|
| 1 removed devices in the files | fixed: one sentence in `timeFleet.evidence` (8 locales, with the label of the choice) and in the docs |
| 2 old rows while the list is read | fixed: the rows of both views fade (`opacity-60`) and the table carries `aria-busy`, as in `ListTable` |
| 3 Previous and Next lose the focus | fixed: `aria-disabled` and a guard in the handler, as in `ListPager`; also at the first and the last page |
| 4 health sort with a finding reads twice | fixed: the finding is passed on in `idsByHealth` without the sort, so it cannot call itself; every `sort=health` takes that path in the list, and only the page is completed. Exports still read each selected device again for its columns |
| 5 Back steps while typing | fixed: a search replaces the address (`replaceUrl`); filters, sorting and pages keep their step |
| 6 "or removed" for the PDC | fixed: `timeFleet.pdcMissing` (8 locales) and the docs |
| 7 `sortDir` without `sort` | fixed: said in the comment of the schema, no refusal |
| 8 focus of the detail dialog | fixed: Close, set in an effect as for "link a device". Not `autoFocus`: the dialog would then not give the focus back to the button that opened it |
| test: health order | fixed: written-out order in both directions, one device with a blank display name, ids the other way round |
| test: paging | fixed: written-out list for each of the six columns and three filters |
| test: `sort=health` with `health` and `finding` | fixed: devices and totals written out, also both together and page 2 |
| test: "with Back" | fixed: `history.back()` from one order to the former one |

Seen red first: the four page tests for points 1, 2 (both views), 3 and 5; the dialog test for point 8; the label test in all 8 locales and the docs test (points 1 and 6); the count of view reads for point 4 (10 reads, now 7). Point 7 is a comment. The new wording of `pdcMissing` in the locales has no test of its own.

The health order, paging and filter tests passed on the code as it was. To show that they notice, five lines were broken one at a time and put back: the name order, the blank name, the finding passed on, and the two health filters. Each turned at least one of them red.

Checks of round 2:

| check | result |
|---|---|
| Web `devices/time`, `discovery`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, `usePageHistory` | 4003 passed, 1 todo |
| API integration, real database: `timeSync/fleet*`, `networkChangesAsset` | 26 passed |
| API unit: time sync, `timeStatus`, `networkChanges*`, `parkedFanout` | 205 passed |
| `pnpm pre-pr` on the last commit | 62 passed, 1 did not finish: **`typecheck @breeze/api` was stopped for lack of memory**. Read the job "Type Check" in the CI |
| typecheck of the changed API files and all they import | 0 errors |

A first `pre-pr` of this round also found a type error in `samePageLinks.test.tsx` (a new required property); fixed, and the run above came after it. Of the contract and scope tests, those that read the source tree or the time sync files were repeated: 105 files, 2489 passed. No browser check in this round, so the fading and the focus are shown by unit tests only. Playwright was not run. `main` had not moved at the last push; it did afterwards, without a file of this PR, and merges without a conflict. The PR body was corrected. No second reviewer, as asked.

PR: #15592, https://github.com/LanternOps/breeze/pull/15592 (branch `fix/time-status-and-network-changes-name-their-rows`, to `main`, `Refs #14998, #15038, #14905`). Not merged, no issue closed.

## Findings in one line each

| finding | state |
|---|---|
| 1 display name | fixed |
| 2 removed devices | fixed |
| 3 search and sorting | fixed |
| 4 links of organization and site | was fixed already |
| 5 asset of a network change | fixed |
| 6 export follows the page | fixed |

## Left

- **CSV columns (needs the API):** the files have `hostname` only, no display name, and do not mark a removed device when removed devices are included. That is `services/timeSync/exports.ts`, which the brief did not open.
- **Health sort and `health`/`finding` filters:** where a policy can change the health of a report, the canonical view is read once for that device, and once for every candidate when a finding is looked for, as before. The CSV exports read the view of each exported device once more, for its columns. So the rule "no query per row" does not hold for these; a batched policy read needs `services/timeSync/view.ts` or `settings.ts`.
- `TimeRows` is still a table of its own and not `DeviceListView`; it was one before.
- Network changes at 1024 px: the table scrolls inside its frame, so the last column (actions) needs a scroll there. It was so before; this PR does not make the table wider.

## Which test was seen red first

- `routes/timeStatus.test.ts`: 2 of 17 red (new parameters gave 400, search on the domains gave 400). "Refuses an unknown order" and "hands on as before" were green from the start.
- `services/timeSync/fleetListing.integration.test.ts` (real database; organization, site limit, sort, search and paging together): 10 of 10 red. In the first of them the part about the default order and total passed on the old code: that is the proof for existing callers. Of the 3 added after the review, "blank display name" was red; "same in every column" and "unknown role last" were green, the code was right already.
- `routes/networkChanges_list_detail.test.ts`: 1 red (`assetId` undefined). `networkChangesAsset.integration.test.ts`: 2 of 2 red.
- Web: 12 red in `FleetTimeSyncReport.test.tsx` (10, two of them older tests with an exact request), `NetworkChangeDetailModal.test.tsx` (1) and `NetworkChangesPanel.test.tsx` (1). After the review 3 more red: search left after a switch of the organization, a file saved for the former organization, the list and the focus lost while a new order is read.
- The server render test (`FleetTimeSyncReport.server.test.tsx`) was red only for its set-up, not because of a fault on the page.

## Plan of the new queries (real database, 5,000 devices and 5,000 assets)

- List with search and sort: count and page each do one filtered scan of `devices` (1,111 of 5,000 matched), `device_time_status` is joined through its primary key, the page is a top-N heapsort. Only the rows of the page are completed.
- Health sort: candidates are read in batches of 1000 in the order of the id, then the rows of the page through the primary key.
- Assets of 200 changes: one bitmap index scan on `discovered_assets_org_ip_unique` (`org_id`, `ip_address`), one read for a page.

## Review

One in-session reviewer subagent, five findings and two test gaps. Fixed: the search of a former organization stayed after a switch; the id tie-break had no test; sorting took the list and the focus away while it was read; a blank display name was sorted last instead of by its hostname; an export that ends after a switch is dropped; the unknown role has a test. Left: the health sort, see above. An export longer than one batch has no test of its own.

## Checks

| Check | Result |
|---|---|
| Web `src/components/devices/time` + `src/components/discovery` | 566 passed, then `devices/time` again after the review fixes: 79 passed |
| Web `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `usePageHistory` | 3419 passed, 1 todo |
| API unit: time sync services and `routes/timeStatus`; `networkChanges_*` | 154 passed; 43 passed |
| API integration, real database: `timeSync/fleet*`, `networkChangesAsset` | 23 passed |
| API contract tests (`vitest run contract`) | 9683 passed, 3 skipped, 1 failed: a registry line for `fleetDomains.ts` that this change made stale. Line removed, that file again: 9 passed |
| `astro check` | 0 errors |
| `pnpm pre-pr` | 62 passed, 1 did not finish: `typecheck @breeze/api` was stopped for lack of memory and is left to CI. A typecheck of the changed API files, their tests and all they import: 0 errors |

After `main` was merged (2 commits, none in these files): web `devices/time`, Network changes, locales and i18n 1138 passed; API time sync, `timeStatus`, `networkChanges*` and `parkedFanout` 205 passed. `pre-pr` and `astro check` ran before that merge and were not repeated.

The full API typecheck did not pass here: it was stopped for lack of memory. Please read its result in the CI.

Not run: Playwright. No spec uses a control that changed. The whole API and web suites and the other integration suites were left to CI. No refused calls.

## Not verified

- A live API with real agents. The browser check used canned answers.
- Tables with far more than 5,000 devices.

## Pages to look at in a browser

| page | state |
|---|---|
| `/devices/time` | a device with a display name: name, hostname under it, status dot |
| `/devices/time#removed=1` | with a removed device: mark, disabled tick box with its reason |
| `/devices/time#q=…&sort=device.asc` | sorted heading, both exports, Back; 390 px and 1024 px |
| `/devices/time#view=domain&q=…` | a number opens the same devices, the search stays |
| `/discovery#changes` | a change with a known asset (link by name), one without a name (link by address), one whose address another asset has now (plain text); also the detail dialog |

## Decisions for the owner

1. Removed devices are hidden by default on the page only. The API default is unchanged (they are included), because other callers read it, the AI tool `list_time_sync_issues` among them.
2. The AI tool's rows now also carry `displayName` and `status`; its input is unchanged.
3. Unknown health, unknown role, no source and never received count as missing and stand last in both directions.
4. The domains keep "worst health first"; the search applies, a sort does not (400 on that route).
5. A switch of the organization clears the search, site, domain and page; health, finding, role, sort and "Show removed devices" stay.
6. A change or an asset without a MAC address is still linked by its address; two different MAC addresses give no link.
7. `assetId` is on the list route only, not on `GET /network/changes/:id`, which the page does not read.
8. The line for `fleetDomains.ts` in `parkedFanout.contract.test.ts` was removed: that file no longer reads devices itself, the read moved to `fleet.ts` with its guard.

## Release note

Time synchronization report: search by device name, sort by any column, devices shown by display name, removed devices hidden unless asked for, and CSV exports that follow the list. Network changes link to the network asset they are about.
