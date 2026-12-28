# Handoff: dashboard, partner overview and device time

PR: #15643, https://github.com/LanternOps/breeze/pull/15643
Branch: `fix/dashboard-partner-and-time-pages`

## Round 2

All six points hold and are fixed. Tests are in `components/devices/time/FleetTimeSyncReport.test.tsx`, block "a device that changes while it is ticked", unless another place is named.

| point | result | where and which test |
|---|---|---|
| 1. A moved device can stay ticked | fixed | `FleetTimeSyncReport.tsx`: the page keeps what the newest answer says of each device (`known`) and unticks at once when the organization differs, before the list is read or the page corrected. `TimeSyncActions.tsx` asks again just before each command (`mayReceive`); a device left out gets a line in the results. Tests: "moved from its menu, alone on page 2: no command goes to it, although the page is corrected"; "moved from its menu, and only the list / the list and the device cannot be read afterwards: it is unticked and cannot be ticked again"; "moved while the commands are being sent"; "sends nothing more once the header names another organization"; "takes the tick from a device that the next answer of the list shows in another organization". |
| 2. The old row can stay after a move that worked | fixed | `useDeviceRecordActions.tsx` and `DeviceMenu.tsx`: `onChanged` tells the list about a move, a removal or a restore before the device is read again. Tests: "moved from its menu, and only the device cannot be read afterwards: the list shows where it is"; the same for "moved to another site from its menu". |
| 3. A device on another page loses its tick | fixed | `FleetTimeSyncReport.tsx`, `checkGone`: asks for each ticked device that left the page, with the filters of the list and `deviceId`. Tests: "keeps the tick of a device that is on another page now, and sends the command to it"; "unticks a device that left the page when nobody can say whether it is still in the list, and says so". |
| 4. No page box on a phone, "Default order" while the order stays | fixed | `TimeDeviceList.tsx`: a box and the choice of the order above the cards, with the orders of all columns. `components/shared` is unchanged. Tests, block "the order and the page above the cards": "ticks every device of the page with one box, and unticks them"; "has no such box for a reader who may not run commands"; "names the order also when its column is hidden, and offers every order". |
| 5. The online mark stays | fixed | `FleetTimeSyncReport.tsx`, `withStatus`: the row shows the status that the menu read. Test: "shows at once that it is offline when its menu says so". |
| 6. Docs | fixed | `time-sync.mdx`: Remote Tools and Deploy software open their own pages; a moved device is unticked and gets no command. |

Missing tests: a real move from the menu, through its dialog; a failed read of the device, of the list and of both; the order over two pages; and the exact device ids that got a command are all in the tests above. `FleetPostureReport.list.test.tsx`, "a reload keeps the page and the sort of the opened list", now asks for page 2 of 120 devices and checks the request, the address and the pager.

**Seen red:** the 13 new tests of `FleetTimeSyncReport.test.tsx` fail on the source of round 1 (13 failed, 54 passed). Most were written before the change; the one on the header naming another organization came after it and was then run on the old source with the others. The page check in the posture test fails when the reader of the address drops the page (expected 1 to be 2).

**Worth knowing**

- The filter for device ids takes one id, so each ticked device that left the page is one request, at most five at a time. The commands wait until the answers are here.
- When such an answer cannot be had, the device is unticked and a message says so.
- Commands that are still being sent stop when the header changes to another organization; the devices left out are named in the results.
- A move whose answer never came (the dialog says that it may still finish) is not known to the list until the next read.
- The fixes of this round were not reviewed by a subagent.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/partner` | F4: no count opens its list | was fixed already | `PartnerDashboard.tsx`: the device counts, the alert counts and the totals link to their lists. |
| 2 | `/partner` | F10: repeats the Organizations list | left | Owner decision, see below. Nothing changed for it. |
| 3 | `/devices/time` | F2: a device table of its own, no row menu, no columns | fixed | Row menu, choice of columns, phone cards. Still not `DeviceListView`: that part needs the API. |
| 4 | `/` | F6: numbers that open no list | needs the API | Devices at risk, devices with a known exploited vulnerability, images not checked. The patches without a rating link already (`dashboardLinks.ts`). |
| 5 | shared | SF2: a row does not name its organization | needs the API | `RecentActivity.tsx` left: other work. |
| 6 | shared | SF3: filters, sorting, tab lost on reload | fixed | `/devices/posture` window and opened list; `/partner` search and sorting. `/partner` has no health filter any more. `/reports` left: other work. |
| 7 | shared | SF4: names are plain text | was fixed already | `/devices/time` in the list on `main` (#15592), and still so in `TimeDeviceList.tsx`; the cards of `/`, `/partner` and `/devices/posture` link their names. `RecentActivity.tsx` and reports left: other work. `/logs` is not one of these pages. |
| 8 | shared | SF5: header written by hand | fixed | `/` was the only one of the four; the others use `PageHeader` on `main`. |
| 9 | shared | SF6: English words and names from the code | was fixed already | `/devices/posture`: categories, statuses and file headers are translated in all 8 locales (`FleetPostureReport.tsx`, with a test on the file). `/analytics` and reports left: other work. `/logs` is not one of these pages. |

## Needs the API

- **Round 2, point 3:** `GET /time-status` with several device ids, so that all ticked devices can be asked about in one request.

- **F2:** `POST /devices/query` returns no time status, so `DeviceListView` cannot show this list or its health, finding and role filters.
- **F6:** a list, or a filter on Devices, for devices at risk, for devices with a known exploited vulnerability, and for container images not checked.
- **SF2:** the organization on entries of the audit trail and of recent activity.

## Where to look in a browser

| page | state that shows the change |
|---|---|
| `/devices/time` | Open the menu at the end of a row. Hide a column with **Columns** and reload. At 390 px: cards with tick box and menu. Move a ticked device to another site or organization from its menu: the row follows, and a device that left the list is unticked. |
| `/partner` | Type a search, choose an order, reload. |
| `/devices/posture` | Choose 30 days, open a product, reload; then choose another category and press Back. |
| `/` | The header, at 390 px and wide. The refresh control stands below the greeting on a phone. |

## Decisions for the owner

1. **`/partner` F10.** What the page has and the Organizations board has not: open alerts, security score and monthly revenue for each organization, the totals of the whole portfolio (revenue for each currency, with an approximate sum), and a list of all devices with their security score. The board has setup, account, integrations and tickets, and a device count as an optional column.
   *What I would do:* add open alerts, security score and monthly revenue to the board as optional columns, revenue only for people who may see billing; put the totals into the band above the board; drop the device list, because Devices is that list; then send `/partner` to the board. The columns need values from the API first.
2. **Resync of one device** from its row menu on `/devices/time`: not added. Today: tick the one device and use the button above.
3. **Branch:** the environment proposed another branch name; I used the one in the brief.
4. **Site column:** the site was a second line under the organization and is now a column of its own, so that it can be hidden. The API does not sort by it.

## Noticed, not changed

- `/devices/time`: while the next page is read, the tick box in the head of the table takes no tick but does not look disabled (`ListTable` has no such state). The box above the cards does.
- `/devices/time`: when a device was deleted for good, opening its menu shows a message and the row stays until the next read. That is how `DeviceMenuOnDemand` behaves on every page.
- `/devices/posture`: a product row opens by mouse only; it has no keyboard access. The cards for all, detected and none detected open no list.
- `components/dashboard/DashboardCustomizer.tsx` is imported nowhere and has English text only. It can probably be deleted.

## Review of round 1

Review run: in-session reviewer subagent, once, on the four page commits. It ran nothing. Findings and what became of them:

| finding | result |
|---|---|
| A device moved to another organization, or renamed out of the search, stayed ticked after it left the list | fixed, test |
| A failed second read of the time list replaced all rows with an error | fixed, test |
| A move to another site did not show in the row | fixed, test |
| Removing the last device of the last page left an empty page | fixed, test |
| The first read of a menu did not notice a rename or a move | fixed, test |
| Fleet posture: Back after a switch of the organization could open the scans with the filters of the former one | fixed, test |
| Tick box in the table head while busy | left, see above |
| A partner test named for Back only changes the address | left; it covers `hashchange` |

The fixes after the review were not reviewed again.

## Checks of round 2

| check | result |
|---|---|
| `vitest run`: `components/dashboard`, `components/partner`, `components/devices` (with `pageFilterFieldLabels.test.tsx`), `components/shared`, `components/incidents`, `components/configurationPolicies`, `components/security`, `lib/__tests__`, `lib/i18n`, `locales` | 835 files, 13894 passed, 1 todo |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped. Includes eslint on the changed files and `astro check` for web and docs. |
| merge of `main` | nothing new on `main` since the merge of round 1 |
| browser, made-up API answers, `/devices/time` at 390, 1024 and 1280 px | nothing pushes the page sideways, the row menu opens. The new box above the cards was not looked at closely, and no move was made there. |
| CI on the pull request | not finished when this was written; the run of round 1 was cancelled when this round was pushed |

## Checks of round 1

| check | result |
|---|---|
| `vitest run`: `components/dashboard`, `components/partner`, `components/devices`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales` | 649 files, 10693 passed, 1 todo. Before the last merge of `main`; no code of this branch changed after it. |
| after the last merge: `lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels`, `components/devices/time`, `FleetPosture*`, `components/dashboard`, `components/partner` | 148 files, 2525 passed, 1 todo |
| `pnpm pre-pr`, after the last merge | 61 passed, 0 failed, 0 skipped. Includes eslint on the changed files and `astro check` for web and docs. |
| eslint on all of `apps/web/src` | not run on its own; CI runs it |
| browser, made-up API answers, 390, 1024 and 1280 px (`/` at 390 and 1280) | nothing pushes the page sideways, the row menu is on screen and opens, addresses restore the page, no page errors |
| API contract tests | not run: nothing they read was changed |
| docs | `time-sync.mdx`: a paragraph on **Columns** and the row menu; no other text was wrong |
| CI on the pull request | not finished when this was written |

## Seen red first in round 1

- Fleet posture: 7 new tests failed (window and opened list not in the address), then the one on the former organization.
- Partner: 5 new tests failed.
- Device time: 12 failed before the new list (new tests, and existing ones with new ids), then 5 for the review findings.
- Dashboard: the header test failed on the old header.

## Not verified

- Nothing was tried against a running API or a real agent; the browser check used made-up answers, and no action of the row menu was run there.
- Playwright specs were not run. None uses a control that changed.
- The whole web suite and the API suites were left to CI.

## Refused calls

None.

## Release note

Device time has a menu for each device and a choice of columns. Partner overview and Fleet posture keep their search, order, freshness window and opened list on reload and in a shared link.
