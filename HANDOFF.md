# Handoff: Wave F2, Alerts on the shared filter bar (#14888)

PR: #15136, https://github.com/LanternOps/breeze/pull/15136
Branch: `feature/14884-shared-ui-parts/wave-14888`, base `main`. Not merged, issue not closed.

## Release note

Alerts uses the same filter bar as Devices. Search, status, severity, time range and device filters stay in the link. You can filter alerts by a device group and save device conditions as a group. Old links still open.

## The page, before and after

| | Before | After |
|---|---|---|
| Fields offered | status, severity, device, date range (four fixed ones); device conditions in a second bar, collapsed | status, severity, triggered (any "within last" range), AI noise, device; every device field, as "Device: …" |
| Quick filters | five severity chips, a "hide AI-flagged noise" switch | Active, Acknowledged, Critical, High, Hide AI-flagged noise |
| Chips | severity only | one for each condition; a device, site or group by its name |
| Groups | none | choose a group; "Save device conditions as group" |
| No status chosen | dismissed alerts left out, not said | the same alerts, and the bar says so |
| Cannot be read | ignored, all alerts opened | the list is held, and shown with a Clear button |

## Every link form, with its test

| Link | Test |
|---|---|
| `#status=active&severity=critical,high`, `#status=active&severity=medium` | `alertsHash.test.ts`: `translates status and severity` |
| `#status=active,acknowledged&site=<id>`, also with severity | `AlertsPage.siteFilter.test.tsx`: `keeps site beside the translated filter` |
| `#hideAiNoise=1`, `#hideAiNoise` | `alertsHash.test.ts`: `translates both AI noise forms` |
| `?severity=<v>` | `AlertsPage.hash.test.tsx`: `translates the query form` |
| `?orgId=<id>` | `AlertsPage.orgIdParam.test.tsx` |
| `#<alert id>` | `AlertsPage.drawerDetails.test.tsx`: `opens the alert, with and without a filter` |
| known key, unknown value | `alertsHash.test.ts`: `is unreadable, not ignored` |
| new links from the dashboard and the site record | `dashboardLinks.test.ts`, `siteLinks.alerts.test.ts`: `builds the new keys` |
| `/alerts/<id>` | a page of its own, not touched |

## Review

One in-session reviewer subagent read the diff. One important finding and seven minor ones, all fixed; the six that changed behaviour have a test that was red first.

1. Important: the buttons on a row still worked while a new filter was loading. They are disabled now, and a press on a disabled one does not open the row.
2. A group save that answers late no longer replaces a newer filter.
3. A device link whose permissions cannot be read says so and can be tried again.
4. What is typed in the bar stays when the permissions arrive.
5. A linked alert is not read before the organization is known.
6. A search over 200 characters says so and is not sent.
7. The Turkish text about dismissed alerts used a wrong word.
8. A comment about the old bar is removed.

## Checks

| Check | Result |
|---|---|
| Section run line, all of `alerts` and `shared`, the guards, `src/lib/i18n`, `src/locales`, `src/hooks`, related device suites | 359 files, 5,090 passed, 1 todo |
| `cd apps/api && npx vitest run contract` | 285 files, 9,480 passed, 3 skipped. Run before the review fixes, which are web only |
| `eslint src` (web) | passes |
| `astro check` | 0 errors |
| `pnpm pre-pr`, after the last code change | 57 passed, 0 failed, 0 skipped (typecheck of the web package included) |
| Type check of `e2e-tests` | three errors, none in a file of this PR |

## Seen red

- Before the code: the tests of the codec, `alertsHash`, `alertFilterQuery`, `useListFilterHash`, and those of review findings 1 to 6.
- By taking the behaviour out again: rows of an older filter counted as current; an older answer drawn; no permission rule; an action's question and a bulk question left open; the selection kept; the whole filter saved as a group; the default group applied; the hash kept only with a site; `?severity=` not moved; the filter lost on closing the drawer; the list read while held.
- Written after the code and not seen red one by one: the rest of the page tests.

## Not verified

- Nothing was seen in a browser: the bar's layout beside the summary strip, the drawer below `sm`, Advanced, and the device picker inside an editor.
- `e2e-tests/tests/alerts-filter.spec.ts` and the changed `dashboard-clickthrough.spec.ts` were not run. No stack ran here.
- The whole web and API unit suites and the integration suites: left to CI.
- The translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- `deviceId` counts as a device condition: without `devices.read` a link with it holds the list.
- Device conditions side by side are accepted as the one device part; they need no group of their own.
- The default group of the Devices list is not applied on Alerts, and it cannot be set there.
- Quick filters are Active, Acknowledged, Critical, High and Hide AI-flagged noise. Medium, Low and Info are under Add filter.
- When the organization changes, the search text is dropped with the device conditions. A filter that cannot be read is kept, so the list goes on holding.
- Add filter on Alerts has no "New group…" entry; a group is saved from the Groups menu.
- A click on a severity in the summary strip replaces the entry in the browser history; it adds none.
- Turkish names the status "dismissed" with a word that means "removed from office", in several places from before. Only the new text was corrected.

## For the next wave

- A page that also keeps a site in the hash has one place to say what it keeps when the organization changes: `useSiteFromHash`. Give it `keepWithoutSite` when the page keeps more than the site.
- `useListFilterHash` returns `unreadableFilter`; hand it to the bar in `state`.
- The filter codec takes fields under a prefix (`device.custom.<key>`), so a list about something else can carry device conditions.
- `useSoftwareNameOptions`, `deviceCatalogFields` and `DeviceGroupMenu`'s `saveAsGroupText` are ready for other lists that filter by device.
- Name strings with their namespace in a file that gets `t` as an argument, or the key guard looks in `common`. Removing a string can also need its line in `humanizedKeyBaseline.json` removed.
- `DeviceFilterBar` is gone, and `no-legacy-device-filter-bar.test.ts` keeps it so.
- A person updates the "today" column of scenarios S2 and S4 in `docs/agents/ui-coherence.md`.
