# The device record after the walk

Branch `fix/device-record-after-the-walk`, from `origin/fix/shared-parts-joined-43`. No pull request is open.

| Point | Result | Where / why |
|---|---|---|
| DV1 date field shows the day before | fixed now | `DeviceInfoTab.tsx`, `formatDateOnly` |
| DV4 Escape leaves a custom field and the role | fixed now | `DeviceInfoTab.tsx` |
| DV6 "N more" off the screen | fixed now | `DeviceHeaderFacts.tsx` |
| DV8 focus on the Backup tab after Stop, or when the question closes itself | fixed now | `DeviceBackupTab.tsx`, `DeviceBackupActiveJobs.tsx`, shared `useListFocus` |
| DV9 focus in the IP history | fixed now | `DeviceIpHistoryTab.tsx`, shared `useListFocus` |
| DV11 names of Level and Category, cut date fields | fixed now | `DeviceLogsTab.tsx` |
| DV13 search of Activities finds the shown words | fixed now, for the English names | `deviceEventFeed.ts`; other languages: see "Lines for files of others" |
| DV15 cores / threads, "Triggered by" | fixed now | `DeviceInfoTab.tsx`, `DevicePlaybookHistory.tsx` |
| DV17 chips below the title on a phone | fixed now | `DeviceEventLogViewer.tsx`, `DeviceLogsTab.tsx` |
| DV24 "Run backup now" and column Started | fixed now | `DeviceBackupTab.tsx` |
| DV24 "Auto-detected" in dark mode, Details tab | was fixed already | the chip uses `CHIP_TONE.neutral` since `d1ef4fb01e` |
| R1 anomaly card, replacement banner, restore points, asset record, header facts, overview state, monitoring tab, Backup tab, documentation | fixed now | one commit, plus one after the review |
| R1 site name in `effectiveConfigSources` | was fixed already | `useSourceNames` reads site names only with `sites:read`, and the link is drawn only for a name that was read |
| SB18 labels of the overview cut at 1280 px | fixed now | `DeviceDetails.tsx`, `DeviceUserIdleStat.tsx` |

## Deviations

1. **SB18** arrived during the work. Its two files are in neither list of the brief ("yours" and "not yours"); the repair is not possible without them. At 1280 px a label has about 50 px beside the activity list, less than the word "Angemeldeter" needs, so wrapping alone was not enough. The strip has 3 columns from 1280 px (was 6), 2 from 1024 px (was 3) and 6 from 1536 px. English changes too; its labels were cut there as well.
2. **Four points have more than one commit:** DV13 and R1 (what the review found; DV13 also a type error that `pnpm pre-pr` found), DV11 (one line less in a list of known places) and DV6 (see 3, and one sentence in the documentation). The branch was pushed already, and I did not rewrite it.
3. **DV6:** with `min-h-7 flex-wrap` alone the row was two lines for a moment while it loaded; the page then scrolled to its tab, and at 360 × 740 the title left the screen by 5 px. So the row wraps only after its facts have loaded, and the gap is smaller on a phone. In English it stays on one line.
4. **DV8:** while another backup runs, the focus goes to the Stop of that one (the rule of `useListFocus`). When none is left, the card is gone, and the heading "Job History" gets it. Stop is `aria-disabled` and no longer `disabled` while a stop is on its way, because `disabled` drops the focus. An existing test was changed for this.
5. **DV13:** a word is read from its start, so "moved device" does not find "Removed device". The text of the whole row ("Ran script — Cleanup") still finds nothing; each half does.
6. **R1, monitoring tab:** the name of the monitor is also a link only with `alerts:read`, because `GET /monitor-definitions/:id` asks for it. The brief named only the alert.
7. **R1, restore points:** the words "Script run" stay. The command "View script run" is not shown as plain text.
8. **DV11:** the event log filters have 3 columns from 1024 px and 5 from 1536 px.
9. **Translation counts:** the new words equal to English ("thread", "core") stay within the counts already in `translationCoverage.test.ts`, so no count was raised.

## Numbers from a browser

Built web app, made-up answers, before → after. "Same" means that nothing changed.

| What | Language | 360 | 768 | 1024 | 1280 |
|---|---|---|---|---|---|
| DV6 right edge of "N more" (row ends at 327 at 360 px) | en | 335 → 325 | same | same | same |
| | de | 382 → 110 | same | same | same |
| DV6 height of the facts row | en | 28, same | 28 | 28 | 28 |
| | de | 28 → 48 | 28 | 28 | 28 |
| DV11 width of a date field (needs 209) | en, de | 294, same | 305, same | 127 → 220 | 178 → 306 |
| DV17 width of an activity's title | en | 48 → 274 | 376, same | 440, same | 696, same |
| | de | 4 → 274 | 332, same | 396, same | 652, same |
| DV17 width of a log message | en | 92 → 266 | same | same | same |
| | de | 81 → 266 | same | same | same |
| DV24 height of "Run backup now" | en | 60 → 28 | 28 | 28 | 28 |
| | de | 60 → 28 | 44 → 28 | 44 → 28 | 28 |
| DV24 lines of the start time | en | 5 → 1 | 2, same | 1 | 1 |
| | de | 3 → 1 | 2, same | 2, same | 1 |
| SB18 labels and numbers cut or outside (without the long user name, which is cut on purpose and has a title) | en | 0 | 0 | 2 → 0 | 2 → 0 |
| | de | 1 → 0 | 0 | 4 → 0 | 5 → 0 |
| SB18 height of the strip | en | 210 | 146 | 146 → 210 | 82 → 146 |
| | de | 210 → 226 | 146 | 146 → 226 | 82 → 146 |

The page itself was wider than a 360 px screen by 28 px in German and 45 px in French because of the facts row; now 0. SB18 was measured in all 8 languages, also at 1440 and 1600 px: nothing is cut but the user name.

## Checks

All on this branch, with a local Postgres 16 and Redis for the integration tests.

| Check | Result |
|---|---|
| Web tests of `components/devices` and `components/backup` | 558 of 558 files, 10,701 tests passed (before the review repairs; the changed files again after them) |
| Web tests that read the source or the language files, with `src/lib/i18n` and `src/locales` | 217 of 217 files, 4,850 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings, 7,209 files |
| API tests of the feed, its route and the documentation index | 4 of 4 files, 81 tests passed |
| Integration tests of the feed and the device history | 7 of 7 files, 61 tests passed; after the last change of the query 5 of 5 files, 26 tests |
| Site-scope contract | 1 of 1 file, 15 tests passed |
| `pnpm pre-pr` | 80 passed, 0 failed, 0 skipped |
| Narrow-window suite of the repository | 135 passed, 2 failed. The same 2 fail on the base: both say that the organization's `#overview` fits now |

Not run: the whole web and API test suites, and the other integration tests. An `npx tsc` over `apps/api` ran out of memory; the type check of the package itself passed.

## Seen red

- Before the code: 34 web tests in 14 files and 8 tests of the search failed. The tests of the cores and threads failed at first for a wrong reason (an import); they were seen red again against the old line: "Unable to find … 8 Kerne / 16 Threads".
- DV1: the old code showed "Mar 3, 2027, 07:00 PM" for 4 March in New York.
- Review repairs: 3 tests of the search and 1 of the monitoring tab failed against the first version.
- DV6, while loading: 1 test failed against the first version, and 10 pages of the narrow-window suite.
- SB18: 2 tests of the strip failed against the old classes.
- DV17 and DV24 are layout only; their proof is the numbers above.

## To look at in a browser

The layout was measured with made-up answers. These steps need real data or a person:

1. **DV1.** A device with a custom field of the type date, and a browser in a time zone west of UTC. Choose 4 March: the field shows 4 March, without a time.
2. **DV4.** The same device, a person who may write devices. Open a custom field, then the role, and press Escape: nothing is saved, and the focus is on the pencil.
3. **DV8.** A device with a running backup. Press Stop and confirm with the keyboard; then the same with a backup that ends while the question is open. The focus is on "Job History", or on the other Stop if a second backup runs.
4. **DV9.** A device with more IP history than one page. Load more until the end, then set and clear a filter, with the keyboard only.
5. **DV13.** A device that was changed, with a queued command and a remote session. Search Activities for "Updated device", "Restart service" and "Session initiated".
6. **R1.** A person with `devices:read` only. Open a device with a promoted anomaly, a possible replacement, a restore point with a script run, a monitor and an open alert: words stay, no link leads to a refused page, and nothing flashes while the page loads.
7. **DV24.** The Details tab in dark mode, a role that was detected: the chip is readable.
8. **SB18.** The overview at 1280 px in German with the activity list open, then folded.

## Decisions for the owner

1. **Search of Activities in other languages.** Recommendation: the page sends the action codes whose shown name matches, and the route takes them. The page has all the names already, and the API would need no second list.
2. **Names of actions in two places** (web and API). The new test compares them and fails when one changes. Recommendation: move the English names to `packages/shared` when point 1 is done.

## Lines for files of others

- `apps/web/src/components/devices/DeviceFunctionField.tsx`: has no Escape. The same repair as for the role: on the element around the open field, `onKeyDown={(e) => { if (e.key === 'Escape' && editing && !saving) setEditing(false); }}` with that file's own names.
- `apps/web/src/lib/deviceFunctions.ts`, `getDeviceFunctionSourceColor`: amber and purple by hand; use `CHIP_TONE`.
- `apps/web/src/locales/fr-FR/devices.json` and `fr-CA/devices.json`, `deviceInfoTab.coresThreads`: "Cœurs / Fils de fil" is a wrong translation; write `"coresThreads": "Cœurs / Threads"`.
- `apps/api/src/routes/devices/events.ts`: for decision 1, an optional parameter with action codes, passed on to `queryDeviceEventFeed`.
- `apps/api/src/services/aiToolsDeviceInventory.ts`, the description of the search: "Text in the action or resource name" → "Text in the action, its English name or the resource name".

- `e2e-tests/narrow-windows/knownTooWide.ts`: the two lines of the organization's `#overview` (360 px: 58, 1280 px: 63) can go; the page fits. The suite fails for them on the base too.

## Release note

The device record: a date field shows the day that was chosen, and Escape leaves a field without saving. The search in Activities finds the (English) words that the list shows. On a phone and at 1280 px, titles, buttons, date fields and labels are no longer cut. People see links and actions only for what their role may open.

## Pull request text

fix: the device record shows the right day, keeps the focus and offers only what the person may open

Refs #14905

- A custom date field shows the chosen day in every time zone; Escape leaves a custom field and the role.
- The Backup tab and the IP history keep the focus when a button or a running backup goes away.
- The search of Activities finds the English words that the list shows, queued commands and remote sessions included. The organization and device filters are unchanged.
- Event log filters have names; cores, threads and the source of a playbook run are in the language of the page.
- On a narrow screen the facts row, Activities, the event log and the Backup tab no longer cut or overflow. The labels of the overview are readable in full at 1280 px.
- Links to alerts, monitors, scripts, organizations and the old device are there only with the permission that the API route asks for. The documentation names these permissions.

No migration. No new setting.
