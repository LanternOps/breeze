# Handoff: posture report, network map, charts with many lines, ticket import, page counts

Branch `fix/posture-map-charts-and-import`, from `origin/fix/shared-parts-joined-66`. Five repairs, one commit each, and four small commits after them (two from the browser, one from the review, one from the check of the translation keys). No change of the API, no migration, no pull request opened.

| Point | State |
|---|---|
| 1. Fleet posture report | fixed now |
| 2. Network map with 800 devices | fixed now; the total is as exact as the API allows, see decision 1 |
| 3. Chart with 30 lines | fixed now |
| 4. Ticket import, mappings | fixed now |
| 5. Page counts of printers | fixed now |

All five still stood in the state this branch starts from. Nothing was left out.

## What changed

1. **Posture report.** One line for each product ("ScreenConnect · 852 devices · 196 organizations"), closed at first, to be opened. The tables of the organizations stand in the order of their names, closed after the first ten, with a search. On paper everything is open. With ten or fewer organizations there is no search and nothing to close. The CSV is as it was. Files: `FleetPostureReport.tsx`, new `FleetPostureRemoteAccess.tsx`.
2. **Network map.** "4 networks · 492 of 800 devices", "Show the other 308", "Back to the first part". If the others do not fit into one part: "Show more of the other 900". A card of which a part is drawn says "No agents among the 77 shown" in place of "No Breeze agents". The search says "200 of 808 results. Type more to find the others."
3. **Charts.** With more than six lines the six busiest are drawn (by the average over the period). The legend lists all with that average and a checkbox each, and says "6 of 30 shown". No two that are on look alike: colour first, then a dash pattern. With up to six lines nothing changed. Files: `ChartWidget.tsx`, new `manyLines.ts` and `LineSwitches.tsx`. `MetricHistoryCharts.tsx` needed no change.
4. **Ticket import.** The switch "Only not mapped"; the choice is `OrgCombobox`, unchanged; names wrap. A row stays while its organization is being chosen. An organization that may not be chosen any more keeps its name.
5. **Page counts.** Pages of 50 with `ListPager`; the sum of all rows above ("In total: 1,672,759 pages, 378 printers, 76 supplies replaced") when there is more than one organization; all rows on paper. An organization that goes on over the end of a page stands on both, each time with its whole sum.

## Measured before and after

Production build, the made-up answers of the large company. The page was never wider than the screen, before or after.

| Point | | 1280 en | 1280 de | 360 en | 360 de |
|---|---|---|---|---|---|
| 1 | before | 857 lines, 200 tables, 104,289 px | 857, 200, 104,289 px | 857, 200, 202,245 px | 857, 200, 206,485 px |
| | after | 2 lines, 10 tables, 20,877 px | 2, 10, 23,493 px | 2, 10, 39,995 px | 2, 10, 44,379 px |
| | elements | 23,079 → 3,721 | same | same | same |
| | on paper | 857 lines and 200 tables before; the same, with 2 headings for the products, after | same | same | same |
| 2 | before | "492 devices", "More devices (308)"; then "308 devices", "Collapse group", 4 cards "No Breeze agents"; search: 200 hits, no word of more | the same in German | the same | the same in German |
| | after | "492 of 800 devices", "Show the other 308"; then "308 of 800 devices", "Back to the first part", "No agents among the 77 shown"; search: "200 of 808 results …" | "492 von 800 Geräten", "Die anderen 308 zeigen", "Zurück zum ersten Teil" | as 1280 | as 1280 |
| 3 | before | 30 lines, 6 looks, 0 switches, 624 px | same | 924 px | 924 px |
| | after | 6 lines, 6 looks, 30 switches, 624 px | same | 640 px | 640 px |
| 4 | before | 36,685 options, 37,465 elements, 8 names cut, 2,918 px | 8 cut, 3,092 px | 14 cut, 4,702 px | 13 cut, 4,832 px |
| | after | 505 options, 2,008 elements, 2,918 px; the names of the source wrap; "Only not mapped" lists 60 | 3,092 px | 4,742 px | 4,872 px |
| 5 | before | 378 rows, no sum, 27,370 px | 36,830 px | 119,340 px | 119,572 px |
| | after | 50 rows, sum, 4,471 px | 5,729 px | 16,975 px | 17,063 px |
| | on paper | 378 rows before and after | same | same | same |

Point 4: what is still cut is the **chosen** organization inside the button of `OrgCombobox` (5 at 1280, 18 at 360, where the list now fits the screen and was wider than it before). See "Lines for files of others".
Point 5 at 360: a printer is a card there, so 50 rows are still 17,000 px.

## Deviations

- Point 1: the search stays in the address (`q=`), which ones are open does not. The product lines are closed at first also with few organizations: the line says how many devices and organizations there are.
- Point 2: the two other ways on, "More connections in this projection" and "More boundary connections", keep the server's English names; the point names only "More devices".
- Point 3: the choice of lines is not in the address and is gone after a reload. The figure in the legend is the average over the period. Bars with many series get a dashed edge over a paler fill.
- Point 4: the choice of the **fallback organization** stays a plain list (one for the page, not 180). `OrgCombobox` lists 50 at a time and says so.
- Point 5: the page of this table has its own key in the address (`usage.page`), because `page` is the one of the supplies tab, which is kept during a visit to the page counts (an existing test holds that).
- Point 4: while the list of a row is open, the box of the rows is higher, by the height of that list, so it pushes down what stands below it. Scrolling the row up in place of that was tried and taken back: a second click then met an organization.
- Four small commits come after the five; they can be squashed into them.

## Checks

| Check | Result |
|---|---|
| Web tests: each changed folder (`devices`, `topology`, `analytics`, `ticketImport`, `monitoring`), `hooks`, `billing/shared`, `lib/i18n`, and every web test that reads the source from disk | 963 of the 3,878 test files of the web app ran: 962 passed, 1 failed (17,145 tests passed, 1 failed, 1 skipped, 1 todo). The failure was `keyUsage.test.ts`: two keys chosen inside `t()`. Repaired |
| The same again on the last commit: `lib/__tests__`, `lib/i18n`, `ticketImport`, `topology` | 145 of 145 files, 1,946 tests passed, 1 todo. The other folders were not changed after the long run |
| `npx astro check` in `apps/web`, on the last commit | 7,451 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | **79 passed, 1 failed: `golangci-lint`.** It cannot compile here: the C header `pcap.h` is not on this machine. The branch changes no Go file. Run before the last commit, whose file passed eslint after it |
| API, contract and integration tests | not run: no route, service or table was changed |
| Browser | production build, 1280 and 360 px, English and German, the table above. Points 2 and 4 were measured again after the review; the opening of the list in point 4 once more on the last commit |

**Seen red before the repair, for the right reason**
- Point 1: 6 of 7 new tests (the seventh, ten organizations or fewer, holds what must not change).
- Point 2: 4 of 9 (the others hold what must not change).
- Point 3: 6 of 7 (the seventh: a chart with six lines is as it was).
- Point 4: 18 in two files, after they asked for the new choice.
- Point 5: 3 of 4 (the fourth: a few printers of one organization get neither pages nor a second sum).
- After the review: 4 of 4 (the total and the way back, the focus, "Only not mapped" after other mappings, the chart whose chosen lines are gone).
- Not seen by a test, measured in the browser before and after: the rows of the ticket import past the edge at 360 px, the room for the open list, whole names in the posture report.

**Review.** One reviewer read the finished difference: 7 findings. 6 are fixed. The seventh is decision 1. The two commits after that round (the room for the list done in another way, and the translation keys) had no second reviewer.

## To look at in a browser

All with the made-up answers of the large company, at 1280 and 360 px.
1. `/devices/posture`, all organizations: open "ScreenConnect"; close and open an organization; search "bl"; print preview: everything is open. Data: more than ten organizations with a detected product.
2. `/discovery#topology` with a site of more than 500 nodes: "Show the other …", then "Back to the first part", by keyboard too: the focus stays in the bar. Search "10.0": the line under the field. A site that also has undeclared networks or more than 1,000 nodes was seen only in tests.
3. A network device with more than six interfaces, **Monitoring**, 30 days: switch lines by mouse, by Tab and Space; dark mode: are the dash patterns told apart.
4. `/tickets/import`, step Mappings, with more than ten source organizations: open the choice of a row in the middle, and of the last; a double click only opens and closes it; choose by keyboard; "Only not mapped" together with the search.
5. `/monitoring/printers#usage` with more than 50 printers: next page, reload, a filter (back to page 1), print preview: all rows.
6. A screen reader on the legend of a chart and on "6 of 30 shown", which is announced with each switch.

## Decisions for the owner

1. **The number of all devices on the map.** The API says how many *nodes* a part leaves out, and a node can be a network or a gateway. So "of 800 devices" can be a few too high, and the next part can draw fewer than "the other 308". Recommendation: a field that is added to the graph answer, `counts.totalDevices` (a count of the nodes of kind device in the same filter, in `apps/api/src/services/topology/graph.ts`), which `TopologyExplorer.tsx` then uses. Left out here because the point names no route.
2. **The choice of lines in the address?** Recommendation: no, until somebody asks: with 30 lines it makes long addresses.

## Lines for files of others

- `apps/web/src/components/billing/shared/OrgCombobox.tsx`, line 209: the chosen name is cut in the button. For a place that wraps, `min-w-0 flex-1 truncate text-left` would need a switch, for example a prop `wrap` that makes it `min-w-0 flex-1 wrap-anywhere text-left`, and the button a minimum height in place of a fixed one.
- `apps/docs/src/content/docs/features/management-posture.mdx`, line 108, after "so review each one.": `It has one line for each product with its number of devices and organizations; open it to see the organizations.` Line 107, at the end: `With more than ten organizations the first ten are open, and a search finds one by name. Printing opens all of them.`
- `apps/docs/src/content/docs/features/printer-supplies.mdx`, line 83, at the end: `The report shows 50 printers per page; the sum of all of them stands above it when there is more than one organization. Printing shows every row.`
- `apps/docs/src/content/docs/features/ticket-import.mdx`, line 49, after "by its name in either system.": `**Only not mapped** lists the organizations that have no mapping yet.`
- `apps/docs/src/content/docs/features/network-topology.mdx`, where the map of a large site is described: `A map draws up to 500 nodes. For a larger site the heading says how many of its devices are shown, **Show the other …** goes on to the next part, and **Back to the first part** returns.`
- `apps/docs/src/content/docs/features/snmp.mdx`, where the charts of a device are described: `A chart with more than six lines draws the six busiest at first. The legend lists all lines with their average; switch any of them on or off there.`

## Release note

Large fleets are easier to read. The fleet posture report groups remote-access tools by product and lets you search and close organizations. The network map says how many of a site's devices it shows and how to see the others. A chart with many lines draws the six busiest and lets you switch each line on or off. The ticket import can list only the organizations that are not mapped yet. Page counts of printers come in pages of 50 with a sum for all of them.

## Pull request text

fix(web): posture report, network map, charts, ticket import and page counts with the data of a large company

Five pages could not be used well with 200 organizations and thousands of devices. Web only; no change of the API, no migration.

- **Fleet posture report:** one line for each remote-access product in place of 857; the organizations by name, closed after the first ten, with a search; everything open on paper. The CSV is unchanged.
- **Network map:** "492 of 800 devices", "Show the other 308" and "Back to the first part"; a card of which only a part is drawn no longer says "No Breeze agents"; the search says when there are more results than it lists.
- **Charts with more than six lines:** the six busiest at first, a legend with the average and a switch for each line, no two alike. Charts with up to six lines are unchanged.
- **Ticket import, mappings:** "Only not mapped", and a choice with a search in place of 180 lists of 200 organizations (37,465 to 2,008 elements). Names wrap, and the step fits a phone.
- **Page counts of printers:** 50 per page with the shared pager, the sum of all rows above, every row on paper.

Measured at 360 and 1280 px in English and German, before and after. New words in all 8 languages.

Checks: 963 web test files, `astro check` without errors, `pnpm pre-pr` with all checks but `golangci-lint`, which could not compile on the machine used (a C header is missing; no Go file is changed).

Refs #14905
