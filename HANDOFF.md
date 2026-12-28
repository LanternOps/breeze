# Handoff: network, Discovery, printers and OneDrive pages

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/monitoring`, `/discovery`, `/monitoring/printers`, `/devices/network/[id]` | SF3, names are plain text | fixed; one part needs the API | Site on the network asset page now opens its record. Already links on main: assets on Discovery (`DiscoveredAssetList.tsx`), sites of baselines (`NetworkBaselinesPanel.tsx`), organizations and sites on printers (`PrinterSuppliesTable.tsx`, `PrinterUsageTable.tsx`). The asset of a network change needs the API. |
| 2 | `/discovery` | F12, search and site of an asset | needs the API | The search was fixed already (`DiscoveredAssetList.tsx`, #15476). The list answer has no site. |
| 3 | `/onedrive` | F4, open in Devices or keep as a group | needs the API | No OneDrive value in the shared filter catalog. |
| 4 | `/devices/network/[id]`, `/discovery`, `/monitoring/printers` | SF7, an asset is called a device | fixed | 48 texts in 8 languages. Printers had none left. The map of Discovery is left as it was. |
| 5 | `/devices/network/[id]` | F10, chart range and values lost on reload | fixed | Kept in the address: `#monitoring&chart.range=7d&chart.oids=...` |
| 6 | `/devices/network/[id]` | F13, no way to make a threshold alert | needs the API | The routes that wrote SNMP thresholds answer 410, and no monitor kind reads a polled value. |
| 7 | `/devices/network/[id]` | F14, agents left out in silence | fixed | Online agents only, the count is said, the others are found by name or hostname. |
| 8 | `/onedrive` | F7, Known Folder Move sorts by number | needs the API | The server has no sort key for the share. |
| 9 | `/discovery`, `/monitoring`, `/monitoring/printers` | SF4, three hand-written tables | fixed in part: sorting; the rest left | Left: pages, column choice, one shared list. |
| 10 | `/discovery`, `/monitoring` | SF5, one organization only | left | Needs a page and routes for several organizations; no small step is right by itself. |

Found on the way and fixed: the first letter typed over the chosen agent in "Open Web UI" was lost.

## Round 2

Head 776b9f5b28. `main` had not moved, so there was nothing to merge. Every point held.

| point | result | test |
|---|---|---|
| 1, agent forgotten on close | fixed; also: closed on a text that names none, the last agent comes back | `ProxyConnectPopover.agents.test.tsx`: is still on the chosen agent…; goes back to the last agent… |
| 2, plain name of the suggested agent | fixed. Before, with a second agent of that name, the second one was chosen | same file: takes the plain name…; chooses none when a second agent… |
| 3, typed text added to the name | fixed for keyboard and click, seen in Chromium. A first try passed in jsdom and failed in Chromium | same file: is replaced by what is typed…; can still be corrected in the middle… |
| 4, no name, silent search | fixed; the short list (`select`) has the name too | same file: has the name of its label…; says that it is searching… |
| 5, cut answer of the search | fixed. A cut answer accepts a hostname only. The search asks for 200 agents, not 50 | same file: asks for the hostname…; `useNetworkAsset.test.ts`: says when more agents match… |
| 6, found agent gone after a new read | fixed, the found agent is kept; also when the search was still under way | `useNetworkAsset.test.ts`: keeps a found agent…; keeps the answer of a search… |
| 7, CSV not checked | test added, the code was right | `PrintersPage.test.tsx`: exports the rows in the order on the screen |
| 8, missing name and address first | fixed. Network and Printers did not have it | `DiscoveredAssetList.sort.test.tsx`: puts an asset without name and address last… |
| 9, two requests for a chart link | fixed, one request, seen in Chromium | `MetricHistoryCharts.test.tsx`: asks only for the values and the range… |
| 10, headers not alike | fixed: capitals, weight, size, spacing and height of the text measured in Chromium | writes every header of the row in capitals… (three files; class names only) |
| 11, order not shown on cards | fixed. `ListCards` has such a select: moved to `ListSortSelect` and used. In Discovery it is there up to 1400 px, where the last column appears | shows on the cards which order is on… (Network, Printers); shows which order is on where… (Discovery) |
| 12, German "Gerät" | fixed. Of the same four texts also es-419 ("recurso", one) and it-IT ("risorsa", two) | `networkAssetWords.test.ts`, 8 languages |
| 13, agent of another site | fixed | `useNetworkAsset.test.ts`: lists the agent that discovered the asset only when… |
| 14, lines without a test | tests added; each of the 12 lines was taken out once and a test went red | `NetworkDeviceDetailPage.test.tsx`, `NetworkAssetRowActions.test.tsx`, `DiscoveredAssetList.sort.test.tsx`, `printerFilters.test.ts`, `MonitoringAssetsDashboard.test.tsx` |

**Seen red first:** 25 new tests (points 1 to 6 and 8 to 13); two older tests got a new expectation. Points 7 and 14 were green on right code and were seen red with the line taken out.

**Checks:** scoped web tests 347 files, 5335 passed, 1 todo, 0 failed; `eslint` on the changed files clean; `pnpm pre-pr` complete after the last code change 61 passed, 0 failed, 0 skipped.

**Chromium, bare page, made-up answers:** the three lists at 390, 1024 and 1440 px (no sideways push), the agent panel, the requests of a chart link. Not looked at: the pages inside the real frame, a live stack, the list of suggestions that the browser draws under the agent field after a click.

**For the owner:**
- `ListSortSelect` is a second change in `components/shared`; `ListCards` draws the same as before and its tests pass.
- "No single online agent has this name" now also shows at a site whose agents are all listed: Connect was off there without a word.
- A click into the untouched agent field selects the whole name; the caret can be placed once something is typed.
- The second review comment has the footer of the tool below its text again.
- Round 2 was not read by a second reviewer.

## Every finding, one line

| finding | result |
|---|---|
| SF3 site on the network asset page | fixed |
| SF3 assets on Discovery, sites of baselines, organizations and sites on printers | was fixed already |
| SF3 asset of a network change | needs the API |
| F12 search | was fixed already |
| F12 site of an asset | needs the API |
| `/onedrive` F4 | needs the API |
| SF7 | fixed |
| `/devices/network/[id]` F10 | fixed |
| `/devices/network/[id]` F13 | needs the API |
| `/devices/network/[id]` F14 | fixed |
| `/onedrive` F7 | needs the API |
| SF4 sorting | fixed |
| SF4 pages, column choice, one list | left |
| SF5 | left |

## Pull request

#15570, https://github.com/LanternOps/breeze/pull/15570, to `main`, head 776b9f5b28 (round 1: 1918ccb573). Not merged. No issue was closed.

## Look at in a browser

- `/devices/network/<id>#monitoring`, an asset with at least two collected values: choose 7d and another value, reload, open and close Settings, open the map and come back.
- The same page, **Open Web UI**: at a site with more than 500 online agents the panel says how many are listed; type a name or hostname that is not listed. At a site with 9 to 500 agents: type over the chosen agent.
- The same page, header: the site is a link. Check a long site name at 390 px.
- `/discovery#assets`, `/monitoring#assets`, `/monitoring/printers`: press a heading three times (up, down, own order), reload in between. On Discovery check 1024 and 1280 px, where columns fold away with their sort button.
- `/monitoring/printers`: sort, then export the CSV: same order.
- `/discovery#baselines`, `/discovery#changes` and the alerting section of a profile: the new wording, also in German and French.

## Review

One in-session reviewer subagent read the diff: six findings, none blocking. All were fixed in 52482dd729 with tests, except that the two Italian catalogs still use two words ("asset", "risorsa"), as before. That commit was not reviewed again.

## Checks

| check | result |
|---|---|
| Scoped web tests in 2 shards (changed folders, `components/monitoring`, `components/onedrive`, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `lib/tableSort`) | 346 files, 5292 passed, 1 todo, 0 failed |
| `eslint` on the changed files | clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 61 passed, 0 failed, 0 skipped |
| Docs | searched; `discovery.mdx`, `snmp.mdx`, `printer-supplies.mdx` changed |
| Playwright specs | searched; none names a changed control or text; not run |

`pre-pr` has no `--help`: that call started a real run beside the scoped tests. It was stopped, and the complete run above was started alone later.

**Seen red first:** address of the charts (4 tests and 2 address forms), agents of a site (4 in the hook, 4 in the panel), sorting (8), hostname, typed text, double names, newer record, Back and Forward (6).
**Seen red with the fix taken out, since they were written or corrected after it:** the site link; the search field for a short list.
**Green from the start, cover only:** chart defaults for an address that is not valid, first render of the charts, late answer of an agent search, the panel that says nothing when every agent is listed.
**Not seen red:** the unit tests of `lib/tableSort.ts`, written together with it. Wording: the older tests that quote a text failed after the change and were adapted.

## Refused calls

None. The comment `@strix-security review` was posted, but the tool added its footer below the text, so the body is not only that text. If the review does not start, post it again by hand.

## Not verified

- No live stack. What was seen in a browser is under Round 2.
- The agent search against a real site with more than 500 online agents.
- The translations, by native speakers.
- The whole web suite, the API unit suite, integration and RLS suites, Playwright: left to CI. CI results of the PR were not awaited.

## Decisions for the owner

- `SortableTh` in `components/shared` got an optional `className`. The brief allows changes there only for a fault: without it a table whose columns fold away on a narrow page cannot use the shared header. It has a test.
- Sorting is done in the browser, since these three lists load all their rows; printers can be cut by the server, which the page already says.
- "New device", "Known devices" and "Rogue device" of Discovery became "asset" too. The docs of network baselines still explain them as devices on a subnet.
- "Unlink this device?" and "Linked device" stay: they mean the managed device.
- "Link manually" on the same page still loads one page of at most 500 devices without saying so. It is not in the findings and was left; `useDeviceOptions` would fix it.
- The panel without threshold alerts got no button to a network check: that would not make a threshold alert.

## Needs the API

- SF3: a network change event must carry the id of its asset.
- F12: `GET /discovery/assets` must return the site id and name of each asset.
- `/onedrive` F4: OneDrive values in the shared filter catalog, answered by the device query.
- `/onedrive` F7: a sort key for the share of folders moved.
- F13: a monitor kind that evaluates a polled SNMP value, or a replacement for the retired threshold routes.
- SF5: asset reads for several organizations.

## Release note

- **Network assets, Discovery and printers** (#15570): the history charts of a network asset keep their range and values after a reload; "Open Web UI" lists online agents only, says when a site has more than the list holds, and finds the others by name or hostname; the asset tables of Discovery, Network and Printers sort by a column, on phones too; an asset without an agent is called an asset, not a device.
