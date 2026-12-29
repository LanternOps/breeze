# Handoff: Discovery and Monitoring with All organizations (plan waves 18 and 19)

PR: #15805, https://github.com/LanternOps/breeze/pull/15805 (ready, to `main`, closes #15715, refs #15691).
**Not to be merged before the API of plan waves 4, 6, 6b, 8 and 9.** It comes after #15797 and #15791.

## First: what did not fit as written

1. **Approve for several organizations.** `components/networkAssets/networkAssetBulkActions.ts` (earlier part) still says `sameOrg: true` for approve, and waves 18 and 19 may not touch it. `DiscoveredAssetList.tsx` sets `sameOrg: false` for approve by itself. Take that out when the shared line goes with wave 4.
2. **`MonitoringAssetsDashboard.tsx` had to change**, though wave 19 does not list it: the organization gate and the filter choices are there. The same holds for `DiscoveredAssetList.tsx` in wave 18.
3. **"New scan" does not exist as a button.** Discovery has New Profile in its header, and Run on a profile row. New Profile is disabled with the contract's text "Choose an organization to start a scan".
4. No name, type or text of the contract changed.

## What the plan asked, and where it stands

Wave 18, Discovery:
- Assets lists every organization, with the organization filter and no profile filter: done.
- Every other tab asks for an organization inside the tab and reads nothing: done.
- Approve for several organizations, after a question: done against mocked answers. Dismiss takes one organization at a time and says why: done.
- `/discovery` works with All organizations in `routeScope`: done.

Wave 19, Monitoring:
- Assets with tiles for every organization: done.
- Results asks for an organization, except for one asset; clearing the asset asks again: done.
- Templates without `/snmp/dashboard`, use unknown, Delete held with its reason: done.
- The template editor works without an organization (the plan had this as inferred): confirmed in its code, its test and the browser.
- Add network asset disabled with its reason, and `#add-network-asset` says the same: done.
- `/monitoring` in `routeScope`; `/monitoring/printers` stays as it was: done.

Small points, a commit each:
- "Open Web UI" on one line: done in `NetworkAssetWebUiButton.tsx`.
- The list says that a re-read after an action failed, with Retry: done in `useListData.ts` and `ObjectList.tsx`, for lists that pass `refreshToken` (today the network asset lists). Nothing changes on a normal day.

## Other deviations

- Choosing an organization now keeps the open tab of both pages (`keepWithoutSite`). Without it the prompt "Choose an organization to see this tab" led to Assets. Filters do not come along, except on Monitoring when the address names a site, as before.
- `?assetId=` leaves the address when the asset is cleared, and when another organization is chosen.
- New `hooks/useLive.ts`, used in six components of these pages: what follows an action reads nothing once the page of its organization is gone.
- A profile form or delete question that is open closes on a switch to All organizations.
- New test helper `components/monitoring/allOrgsTestServer.ts`, for both pages.
- Replaced tests: three in `DiscoveryPage.test.tsx`, one in `MonitoringAssetsDashboard.test.tsx`; their new form is in the `*.allOrgs.test.tsx` files. In `ContextScopeLine.test.tsx` two cases use `/backup` as their example in place of `/monitoring`.

## What each person sees

- **One organization only:** the page of that organization, as before: no Organization column, no prompt.
- **Limited to some sites:** the web page adds no limit of its own. It shows the rows and numbers that the two reads answer. Not checked against a real API, since the reads do not exist yet.
- **May only read:** the assets of every organization, the tiles, the filters and the settings link. No checkboxes, approve, dismiss, pause, disable or New Profile. Add network asset is drawn for this person too, as before; with All organizations it is disabled.
- **Without any organization:** Discovery asks for an organization in place of the page. On Monitoring, Assets and Results ask inside the tab, and Templates lists the templates. Discovery, Assets and Results read nothing.

## Look at this in a browser

1. Choose All organizations and open Network Discovery. Filter by organization, tick assets of two customers, press Approve: the question names both with their counts.
2. Tick assets of two customers: Dismiss is disabled and says why.
3. Open Profiles: New Profile is disabled with its reason. Choose an organization in the prompt: you stay on Profiles.
4. Open Network. Press each tile, sort by Collection, open the settings of a row of the second customer.
5. Open Results: it asks. Open `/monitoring?assetId=<asset>#checks`: its checks are listed. Press Clear: it asks again.
6. Open SNMP Templates: point at "Unknown" and at Delete to read the reasons, then open a template.
7. Open `/monitoring#add-network-asset`: the words stand above the list. Choose an organization: the form opens.
8. At 1366 px turn every column on: "Open Web UI" stays on one line on both pages.
9. Make the network fail after an approve: the notice stands above the rows. Press Retry.
10. On a phone, see "Found beside this work" below.

## Review

Review run: in-session reviewer subagent. Nine points; seven fixed, with tests seen failing first. Two left:
- A link with a profile filter names the profile as unknown with All organizations. The plan offers no profiles there.
- Delete on a template is natively disabled, so its reason is not reached with Tab. It was so before, and the plan keeps it disabled.

## Checks

| Check | Result |
|---|---|
| Web suites: discovery, monitoring, monitors, snmp, networkAssets, shared/list, devices/networkDevice, layout, lib, hooks, locales | 587 files, 9463 passed, 1 todo |
| `pnpm pre-pr` | 61 passed, 1 failed: the typecheck of `@breeze/api` ran out of memory. ESLint, the contract checks and the typechecks of web and shared pass |
| Chromium with mocked answers, 1366 px and 390 px | looked at, see below |

Seen failing first: 24 tests for Discovery; 28 for Monitoring, `routeScope` and the header line; 6 for the two small points; 10 for the review. Each failed for the missing behaviour, except for a few whose own query was wrong and was put right.

In Chromium: the requests of each tab; the label with the new class (one line) and without it (two lines); the notice and its Retry; the read-only person; the person without an organization; the prompt of Results and of Jobs leading back to its tab.

Refused calls: none.

## Not verified

- Anything against a real API: the two reads and approve for several do not exist yet.
- The typecheck of `apps/api` (left to CI; this PR adds no change of its own there).
- The whole web suite, the API unit suite, the integration suites, Playwright E2E.
- Firefox, Safari, a screen reader, languages other than English on screen.
- `main` got two commits after the last merge into this branch. They touch none of these files and merge cleanly; they are not merged in, to save a CI run.
- CI had not finished when this was written.

## Found beside this work

On a phone (390 px) the tab strip of `/monitoring` was empty in the dev server, with one organization as well as with all. The strip of `/discovery` is fine. The part is `components/shared/OverflowTabs.tsx`, which this PR does not change; its first drawing on the server and in the browser seem to differ (inferred, not proved). Not tried on `main` or in a production build.

## Decisions for the owner

- Is it right that choosing an organization keeps the tab but drops its filters? The filters can name sites, networks and profiles of another customer.
- Should the empty tab strip on a phone get its own issue?

## Release note

- Discovery works with All organizations: search and filter the network assets of every customer in one list, and approve assets of several customers at once. The other tabs ask for an organization.
- Monitoring works with All organizations: see where SNMP collection needs attention at every customer. Results and adding an asset ask for an organization.
