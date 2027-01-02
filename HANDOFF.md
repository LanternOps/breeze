## State

Finished. Branch `fix/large-groups-and-long-lists`, from `origin/fix/shared-parts-joined-65`. No pull request is open.
`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `D/` = `apps/docs/src/content/docs/`.

| Point | State | What a person sees |
|---|---|---|
| 1. A large group on the page of the device groups | fixed now | A group made by hand shows its members after "Show members (640)", 50 at a time; up to 5 at once. "Create group" answers in 0.3 s instead of 2.3 s. What is not shown is neither drawn nor read. |
| 2. 200 rows on a page | fixed now | Ticking a page and searching are two to six times faster, on a phone too. Sorting 200 organizations still takes 1.2 to 1.4 s (before 1.8 to 2.8): see decision 1. |
| 3. Long names of customers | fixed now | Devices: Status stands before the customer. Scripts: Language is in sight. Sites: the address has room. Alerts: two lines. On a phone the whole name, in every list that uses the shared cards. |
| 4. Numbers in two forms | fixed now, except `DeviceGroupsPage.tsx` (left: somebody else works in it, lines below) | "3,000" everywhere on the pages named. The name of a dashboard tile wraps. |

## Measured

The made-up answers of the large company (not committed here), built application, CPU four times slower, press to picture in ms. Single runs with nothing else running; repeats differ by some hundred ms. Before → after:

| Press | 1280 px, English | 1280 px, German | 360 px, English | 360 px, German |
|---|---|---|---|---|
| Groups: select all | 2096 → 328 | 2752 → 336 | 2080 → 344 | 2840 → 336 |
| Groups: create group | 2280 → 344 | 2920 → 432 | 2128 → 336 | 2880 → 392 |
| Devices, 200 rows: tick the page | 1776 → 688 | 1848 → 680 | 1912 → 760 | 2200 → 592 |
| Organizations, 200 rows: sort | 1840 → 1328 | 1992 → 1264 | 2666 → 1363 | 2844 → 1303 |
| Organizations, 200 rows: a key in the search | 856 → 240 | 984 → 264 | 776 → 152 | 992 → 160 |
| Scripts, 200 rows: tick the page | 1352 → 544 | 1408 → 568 | 1632 → 536 | 2352 → 496 |

At 360 px "sort" is the choice in the list "Sort", timed in the page until the next picture, not by the browser's own event time. Opening a group of 640 took 56 ms (1280 px, English). Changing a list to 200 rows is not slower than before.

| List, with the name "Association of Independent Municipal Waterworks, Northern Region" | 1280 px, before → after (English; German in brackets if different) | 360 px, both languages |
|---|---|---|
| Devices | Status 0 % in sight → 100 %; Site is 81 % (71 %) in sight | name cut → whole |
| Scripts | customer 444 → 306 px; Language 20 % (0 %) in sight → 100 % (98 %) | name cut → whole |
| Sites | customer 500 → 344 px; address 90 → 200 px; row 97 → 57 px high | name cut → whole |
| Alerts | one line of 116 px → two lines; the row stays 65 px high | name cut → whole |
| Dashboard, tile "Patch compliance" | not cut | name cut → whole |
| Numbers of four or more digits without separator on the page | found on dashboard, alerts, patches, tickets, policies, groups → only groups | dashboard: found → none |

No page is wider than its window.

## Why every row was drawn again (point 2)

1. The columns and the row actions of the organizations, and two small functions of the scripts, were new on each drawing. They stay the same now.
2. A tick or another order drew every cell of the row, in the table and in the cards (both are always in the page, one is hidden). The list keeps what a column drew for a row, until the row, the columns, the language, the time format or the minute changes.
3. The larger part was not React: the browser styled the whole table anew whenever a `class` changed on the list or on many rows, or something was put in before the table. Ticks are a `data-ticked` attribute now, and the places for "page selected" and the bar always exist.

A page that gives the list new columns on each drawing works as before, only without the gain. How the lists are used did not change.

## Deviations

- `W/settings/OrganizationsPage.tsx` does not exist any more. Its successor is `W/organizations/board/{OrganizationsBoardPage,boardColumns}.tsx`; the change is there.
- `W/devices/DevicesPage.tsx` is not changed: it was not the cause.
- `W/shared/list/{ListTable,ObjectList}.tsx`: kept small, but `ObjectList.tsx` got the store of drawn cells and two wrappers that are always there. Expect a small conflict with the other pull request.
- `W/shared/list/ListCards.tsx` is changed too, though not named: the whole name on a phone "in every list" and the tick of a card are drawn there.
- The columns of the sites are in `W/settings/SiteList.tsx`; "1284 devices" of the policies comes from `W/configurationPolicies/appliesTo/ReachCount.tsx` and `page/ReachLine.tsx`.
- Numbers in short messages after an action and in questions before one (patches, alerts, devices) are as they were; they seldom reach a thousand.
- Point 1 and point 2 have further commits after the review and after the measuring at 360 px.

## Checks

The web application has 3851 test files. These are the last runs; some files ran in more than one.

| What | Result |
|---|---|
| Folders `dashboard`, `alerts`, `patches`, `configurationPolicies` (before the review fixes) | 311 of 311 files, 4,947 tests passed |
| Folders `shared`, `tickets`, `scripts`, `organizations`, `devices/list`, `software`; the device groups and sites | 523 files, 10,194 of 10,196 tests passed. 2 failed: an old expectation of the third column of the devices, and the guard for whole names in `AlertList.tsx`. Both corrected, then green |
| After the last change: `shared/list`, `scripts`, `organizations`, `devices/list`, `alerts` | 294 of 294 files, 5,650 tests passed |
| After the last change: the web tests that read the source from disk, the other tests that use the shared lists, `locales`, `lib/i18n`, the device groups | 320 of 320 files, 7,111 tests passed (1 todo). In the run before, the guard for language keys failed on `StaticGroupMembers.tsx`; corrected |
| `npx astro check`, after the last change | 7,396 files, 0 errors |
| ESLint on all changed files, after the last change | clean |
| `e2e-tests/playwright.narrow-windows.config.ts`, on the final build | 146 of 146 passed |
| `pnpm pre-pr`, before the last commit (the ring of a card) | 80 passed, **1 failed: `golangci-lint`**. This machine has no `pcap.h`, so the Go package cannot be read. No Go file is changed here; those it looks at came with the base branch. CI has to run it |
| API tests, contract and integration tests | not run: no route or service is changed |

One reviewer read the difference: 6 findings. Five are repaired: the white end cell of a ticked row, devices that changed places when an answer came, a device that came back, the focus after a failed read, and the number on "Show 50 more". Of the sixth, `aria-controls` is repaired; the button still changes its words between "Show members" and "Hide members" beside `aria-expanded`, as in the groups with a rule. The ring of a card was changed after the review and was not read by the reviewer.

## Seen red on the old code

- Point 1: 7 tests in `DeviceGroupsPage.staticMembers.test.tsx`; after the review 3 more there.
- Point 2: 10 tests (`ObjectList.rows`, `ListTable`, `ObjectList.additions`, `DeviceListView.rows`, `OrganizationsBoardPage.drawn`). After the review `variantClasses.build.test.ts`, which compiles the classes: the class in question had no rule at all. The new expectation for the ring of a card was not run on the old code; the gain there was measured.
- Point 3: 7 tests in the devices, sites, scripts, alerts and shared lists.
- Point 4: 11 tests in the dashboard, alerts, patches, policies, shared parts and the tabs of the tickets. The name of the tile was measured in the browser.

## To look at in a browser

Data: the large answers of `handoff/cloud-look-a-large-company`, or a partner with a group of several hundred devices and a customer with a very long name.

1. Device groups, a group made by hand with more than 50 devices: "Show members", "Show 50 more". Drag a device to another group, then use its menu "Move". The group stays open, and the device is gone from it.
2. The same with the keyboard only: after "Show 50 more" the focus is on the first new device.
3. Devices with 200 rows: tick the page, move the pointer over ticked rows, open a record. The tint goes to the end of the row; the open record has the stronger one. In the dark theme as well.
4. Organizations with 200 rows: sort, search, archive one, change the language while rows are ticked.
5. Devices at 1280 px: Status is the third column. As a person who saved another order: nothing moved.
6. Alerts at 1280 px with two customers whose names differ only at the end: see decision 2.
7. Phone: the cards of devices, scripts, sites and alerts with a long name; the ring of a ticked card.
8. Dashboard on a phone in German: the names of all tiles.

## Decisions for the owner

1. **Sorting 200 organizations still takes 1.2 to 1.4 s on a slow computer.** No cell is drawn again; the rest is the browser moving and styling 200 rows. Less is possible only by drawing just the rows in sight, which changes how the lists are used (search in the page, printing). Recommendation: leave it; 50 rows are the standard.
2. **Two lines in the alerts do not tell "… Northern Region" from "… Southern Region"** at 1280 px: both are cut before the last words. The whole name is in the tooltip and on the phone. Recommendation: leave it; a wider column pushes out the time.
3. **A device list whose settings were saved in the old form keeps its old order**, as every saved order does. Recommendation: leave it.

## Lines for files of others

- `W/devices/DeviceGroupsPage.tsx` (about 826, 982, 990, 1071, 1196) still shows "1284". In each call of `deviceGroupsPage.{groupsSelected,deviceCount,matchesDevices,deleteConfirm}` beside `count: n` add `formatted: formatNumber(n)` (`import { formatNumber } from "@/lib/i18n/format";`), and in `devices.json` of all 8 languages write `{{formatted}}` in place of `{{count}}` in the `_one` and `_other` (and `_many`) texts of these four keys. `count` stays in the call, it chooses the word.
- `L/lib/permissions.ts` (about 41): `can` is a new function on each drawing. `useCallback(…, [permissions])` would spare the lists that take it as a dependency.
- `D/features/devices.mdx:28`, the standard columns: "hostname, class, status, organization, site, OS, role, **Attention** …" (status moves from after "role" to after "class").
- `D/features/device-groups.mdx`, under "Static groups": "On the **Device Groups** page a static group with more than five devices shows them after you select **Show members**, 50 at a time."

## Release note

Large fleets: the Device Groups page stays quick with hundreds of devices in a group, and lists with 200 rows answer two to six times faster when you select or search. The device list shows Status before the organization by default; a column order you saved stays. Long organization names no longer hide other columns, and are shown whole on phones. Large numbers have a thousands separator on the dashboard, alerts, patches, tickets and policies.

## Pull request text

**fix(web): large groups, 200 rows, long names and numbers in lists**

Refs #14905

- A device group made by hand shows its members after "Show members", 50 at a time; up to five at once. What is not shown is not read.
- A row of a list that did not change is not drawn again. Ticks are an attribute instead of a class, so the browser does not style the whole table anew. With 200 rows and a CPU four times slower, ticking a page of devices takes 0.7 s instead of 1.8, a key in the search of the organizations 0.2 s instead of 0.9.
- Status stands before the organization in the first columns of the device list; saved orders stay. Long names leave Language (scripts) and the address (sites) in sight, take two lines in alerts, and are whole on phone cards.
- Numbers on the dashboard, alerts, patches, tickets and policies use `formatNumber`, in all eight languages. Plural texts still choose the word by `count`.

No change of the API, of permissions or of the database.

Tests: see the commits; each point has tests that fail on the old code. A test compiles the list's state classes with Tailwind, because a class it does not know gives no rule and no error.
