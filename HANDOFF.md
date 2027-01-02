| Point | Result | Where |
|---|---|---|
| 1 Two customers whose names begin the same | fixed now | `layout/OrgSwitcher.tsx`, `layout/OrgSwitcherPane.tsx`, `shared/titleWhileCut.ts` |
| 2 The search window shows 5 of 200 and says nothing | fixed now | `apps/api/src/routes/search.ts`, `layout/CommandPalette.tsx`, new `lib/paletteMore.ts` |
| 3 Pages of a customer only when one customer matches | fixed now | `layout/CommandPalette.tsx` |
| 4a Wisp item picker | fixed now | `wisp/wispEntitySources.ts`, `wisp/WispEntityPicker.tsx` |
| 4b First 100 contracts | fixed now in `ApplyTemplateModal`; **half left** for the two other lists, whose files are not mine: lines below | `deliverables/useContractOptions.ts`, `deliverables/ApplyTemplateModal.tsx` |
| 4c First 500 devices of a site | fixed now, with `DeviceOptionPicker` | `devices/networkDevice/LinkManuallyControl.tsx` |
| 4d 50 programs in the filter | fixed now | `devices/FilterValueEditor.tsx` |

Branch `fix/find-among-many-customers`, from `origin/fix/shared-parts-joined-65`. No point was fixed before. No pull request was opened.

## Measured before and after

200 customers, 5,000 devices, 200 of them `FRONTDESK-01`. Chromium, built pages, made-up answers. English and German gave the same numbers, so one column stands for both; every cell was measured in both languages.

| Point | 1280 px before | 1280 px after | 360 px before | 360 px after |
|---|---|---|---|---|
| 1 The two "Association of …" names in the switcher list, cut | 2 of 2 | 0 of 2 | 2 of 2 | 0 of 2 |
| 1 Name in the pane, cut | 1 of 1 | 0 of 1 | no pane at this width | no pane |
| 1 Top-bar button: height / title while cut | 36 px / none | 36 px / whole name | 30 px / the name is not shown there | the same |
| 2 "frontdesk": rows, and the last one | 5, a device | 6, `All devices matching "frontdesk"` / `Alle Geräte zu „frontdesk“` | 5, a device | 6, the same row |
| 2 Cut names of devices / cut customer names, of 5 | 0 / 0 | 0 / 0 | 5 / 3 | 0 / 0 |
| 2 What the last row opens | – | Devices with the search, "1–50 of 200" | – | the same |
| 3 "association": rows under Organizations / second customer in sight | 22 / no | 2 / yes | 22 / no | 2 / yes |
| 4a Quote no. 291 of 300 found by its number | no | yes | no | yes |
| 4a Rows name the customer / the picker says its limit | no / no | yes / yes | no / no | yes / yes |
| 4b 130 contracts: choices / says so | 100 / no | 100 / yes | 100 / no | 100 / yes |
| 4c 700 devices at one site: device no. 691 can be chosen | no (500 listed) | yes, by search | no | yes, by search |
| 4d "example" in the program filter: names / says so | 50 / no | 50 / yes | 50 / no | 50 / yes |

With one customer chosen in the header, the last row was also pressed for devices, tickets and scripts (from the same page and from another one), and for sites, alerts and organizations from their own page. Each opened its list with the search in its field. All but organizations switched to all organizations and said so.

## Deviations

- **Point 1:** `titleWhileCut` got an optional second argument. The button has a title of its own (the shortcut), and the helper gives no title inside such an element. Other callers are unchanged.
- **Point 2, tickets:** the ticket list has no tab for all tickets, so the row says `Open tickets matching "…"`.
- **Point 2, one customer in the header:** the search covers all customers and the list only the one in the header. The row then switches to all organizations first. Its second line says "All organizations", and the usual message follows.
- **Point 2, same scope:** the search also finds removed devices and dismissed alerts. The row opens those two lists with them included.
- **Point 2, one character:** the device list does not search for one character, so there the window says "Showing the first 5" instead.
- **Point 2, no list:** flows and devices found by a serial number or address have the sentence "Showing the first 5". It is a note under the group and not a row, as there is nothing to open.
- **Point 2, field:** `more` names the kinds, such as `["devices"]`, in the style of `incomplete`, and is left out when there is no more.
- **Point 4a:** AI tasks are searched on the server as well. Only agent runs take no search, and there the picker says "Searched in the newest 50."
- **Point 4a, loss:** the server looks in number, title and customer separately. Pasting the whole label "Q-0007 Firewall" finds nothing, as it already did for tickets.
- **Point 4c:** three texts of the former list were not used any more and were removed in all eight languages.
- **Commits:** one for each point and each part of point 4, two more after the review, and one that removes a line of a test list. The handoff branch has more than one commit, as it was pushed while working; its only file is this one.

## Checks

| Check | Result |
|---|---|
| Web: the changed folders and every test that reads source from disk (252 files) | 1,163 of 3848 test files ran, 19,810 tests. One was red: a removed text still stood in `humanizedKeyBaseline.json`. Line removed, then `src/locales` again: 40 files, 1,150 tests, all green |
| API: `routes/search*` and all contract tests | 299 of 6448 unit test files, 9,842 tests green, 3 skipped |
| API integration: the 7 files of the search and `topologyAlertSiteOwnershipPaths` | 8 of 2562 files, 65 tests green, on Postgres 16 and Redis without Docker |
| `npx astro check` | 0 errors |
| `pnpm --filter @breeze/api typecheck` | no errors |
| `pnpm pre-pr` | 80 of 81 green. `golangci-lint` was red because `pcap.h` was missing on the machine; with it, run alone: 0 issues. No Go file was changed here |

The integration tests ran before the two commits after the review, which touch no file of the API. The window of point 2 was measured again after them, in English at 1280 px and in German at 360 px; the other numbers are from the build before. Not run: the remaining web, API and integration tests, and the browser suite `playwright.narrow-windows.config.ts`.

## Seen red

- Point 1: both new tests (the class `truncate`; no title).
- Point 2, API: 7 tests (one row too few was read; `more` was missing). Web: 9 tests of `paletteMore`, 7 of the window.
- Point 3: 2 tests (20 and 11 rows instead of 2).
- Point 4a: 6 tests. 4b: 3. 4c: 3. 4d: 2.
- After the review: 7 tests (removed devices, dismissed alerts, one character, AI tasks).
- "Does not say it under the names when only the devices found later are cut" was written with its repair and not seen red.

## Review

One reviewer read the difference. Fixed: AI tasks searched on the server; removed devices and dismissed alerts; one character. Not changed: the two contract lists in files of others, the whole label of a quote, and this one:

- On the page of the list itself, the last row takes the place that a page uses to keep its address through a switch. If somebody has unsaved work and chooses to stay, the next switch in the header loses that page's search. The repair belongs into `lib/orgSwitch.ts`: on release, put back the provider that was there before.

## To look at in a browser

Not done here: a screen reader, a real phone, and the real API behind the pages.

1. Search window, `frontdesk`, with more than five devices of that name: arrow down to the last row, Enter. A screen reader says the row as an option.
2. The same with one customer in the header, on the Devices page with unsaved work open (a run dialog): choose to stay. The customer stays.
3. Search for the beginning of an IP address that more than five devices have: "Showing the first 5" stands under "Devices by address or serial number" and is read with the group.
4. Top bar at 1280 px with a customer whose name is cut: the pointer on the name shows the whole name, beside it the shortcut.
5. Wisp, "Link an item", with more than 50 quotes: search for an old number; link it.
6. Network asset without a link, at a site with more than 50 devices: "Link manually", search, choose, save. Also with a user who may not see that site.
7. Apply a template set for a customer with more than 100 contracts.

Seen beside the points, also before this work: on Devices & Assets at 1280 px the menu "Add filter" opens to the left and lies under the side menu, so that its words cannot be read. Steps: all organizations, Devices, "Add filter". The cause was not looked for.

## Decisions for the owner

1. **Last row with one customer in the header.** It switches to all organizations, as the search did. Recommendation: keep it. The other way, a list of one customer behind a row that counted all, would miss what was just found.
2. **Tickets.** Recommendation: keep "Open tickets …" until the ticket list has a tab for all tickets.
3. **Pages under a site.** Each site found still brings three rows. Recommendation: the same rule as for customers, in a change of its own.

## Lines for files of others

**`apps/web/src/components/deliverables/MoveDeliverablesDialogs.tsx`**

Line 70: `const { options: allOptions, state, limited } = useContractOptions(props.fetcher, props.orgId);`
In the `<select id="move-target">`: `aria-describedby={limited ? 'move-target-limit' : undefined}`
After that `</select>`:

```tsx
{limited && (
  <p id="move-target-limit" className="mt-1 text-xs text-muted-foreground">{t('form.contractsLimit', { limit: CONTRACT_OPTIONS_LIMIT })}</p>
)}
```

Import: `import { CONTRACT_OPTIONS_LIMIT, useContractOptions } from './useContractOptions';`

**`apps/web/src/components/deliverables/DeliverableTable.tsx`**, after line 385: `contractsLimited={contractChoices.limited}`

**`apps/web/src/components/deliverables/DeliverableForm.tsx`**: a prop `contractsLimited?: boolean`; on the contract `<select>` `aria-describedby={contractsCut || contractsLimited ? id('contracts-cut') : undefined}`; after the `contractsCut` paragraph:

```tsx
{!contractsCut && contractsLimited && (
  <p id={id('contracts-cut')} className="mt-1 text-xs text-muted-foreground">{t('form.contractsLimit', { limit: CONTRACT_OPTIONS_LIMIT })}</p>
)}
```

The text `form.contractsLimit` is there in all eight languages.

**`apps/docs/src/content/docs/reference/filters-and-search.mdx`**, after the paragraph about `incomplete` (line 191):

> When there are more matches than the answer holds, `more` names their kinds, for example `"more": ["devices"]`. The kinds are `devices`, `organizations`, `sites`, `scripts`, `alerts`, `tickets`, `flows`, and `identifiers` for devices found by a serial number or address. The field is left out when the answer holds everything.

**The same page, or the one about the search window:**

> When there are more matches than the window shows, the last row of the group opens the list with the same search, for example **All devices matching "frontdesk"**. If one organization is selected, this switches to all organizations. The pages of an organization are offered only when it is the only one found.

## Release note

**Finding a customer or a device among many.** The search window now says when it has found more than it shows, and its last row opens the whole list. Results name their organization in full, also on a phone. Two customers whose names begin the same can be told apart in the customer menu. The Wisp item picker searches all quotes, invoices, contracts, sites, alerts and AI tasks. A network asset can be linked to any device of its site. Lists that show only part of what there is now say so.

## Pull request text

**Title:** fix(web,api): find a customer and a device among many

**Body:**

With 200 customers and 5,000 devices, 200 of them called `FRONTDESK-01`, the search window showed five and said nothing about the others. Several pickers searched only their first 50, 100 or 500 entries.

- `GET /search` reads one row more per kind and names the kinds of which there is more in a new optional field, `more`. Nothing else of the answer changes.
- The search window ends such a kind with a row that opens its list with the same search (`lib/paletteMore.ts`). Names wrap, and the customer is the second line. With one customer in the header the row switches to all organizations first, because the search covered them all.
- The pages of an organization are offered only when one organization is found.
- The customer menu shows whole names.
- The Wisp item picker hands its search to the server. The link of a network asset uses the shared device picker. Contracts and the program filter say their limit.

No migration. Nothing about who may see or do what has changed.

**Tests:** new ones for every point, seen red first but for one. Measured in a browser before and after, at 360 and 1280 px, in English and German.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutC8yj11HmuEWbxVAn

## Round 2

Same branch, `fix/find-among-many-customers`, now at `c9ae5f6d08`. One commit for each point. No other branch was merged and no pull request was opened.

| Point | State | Commit |
|---|---|---|
| F1 Search of one letter | fixed, as given | `5b8c1df15e` |
| F2 Kept address after "stay" | fixed in `lib/orgSwitch.ts`, as given | `e4de8331fe` |
| F3 Closed tickets that are not shown | fixed: the note stands beside the row | `b4b71c90c4` |
| F4 Last row for devices found by serial number or IP address | fixed | `57c39a3049` |
| F5 `limited` outlives its answer | fixed, as given | `8c239fc3f0` |
| F6 Late answer and failed read of the program names | fixed | `c9ae5f6d08` |

### How F4 and F6 work

- **F4:** the row has the words of the devices, `All devices matching "…"`. Devices found later than the names have it in their own group. When there are more by the name and by the identifier in one answer, one row stands for both. With a MAC address among the matches on screen there is no row, and the note stays.
- **F6:** a failed read empties the names and shows "The programs could not be loaded. Change the name to try again." in place of "No matches", in all eight languages. To show it, one property goes through `DevicesPage.tsx`, `DeviceListView.tsx`, `DeviceFilterToolbar.tsx`, `FilterValueEditor.tsx` and `AlertFilterBar.tsx`, one to four lines each outside the editor. The field for a program's version (`SoftwareNameInput.tsx`) only offers names while typing and shows no failure, as before.

### Left as it is

- **F4, MAC addresses that are not shown:** the window knows only the matches on screen. If those are all IP addresses or serial numbers and one that was cut is a MAC address, the row is there and its list lacks that device. It needs a text that can be both, such as `1a:2b`. To repair it the API would have to say which matches it cut.
- **F4, names and MAC addresses together:** if more devices match by the name and more by a MAC address, the row for the names is there and nothing says that devices found by the MAC address were cut too.

### Seen red

- F1: 1 test (no note).
- F2: 2 tests (the page's address was gone; also with a refused switch through the real `applyOrgSwitch`). The third, "never gives it back to a page that has gone", was green before too. It guards against the repair that I had suggested.
- F3: 1 test.
- F4: 3 tests. "Has one such row when there are more by the name and by the serial number" and the one for the MAC address were green before as well; they hold the limits of the repair.
- F5: 1 test (`limited` still true while the next organization loads). Its second half, the failed read, was not reached before the repair.
- F6: 5 tests of the hook and the editor, and 2 that the failure reaches the field on the Devices filter bar and on the Alerts filter bar. That `DevicesPage.tsx` hands it on is checked by no test.

### Checks

| Check | Result |
|---|---|
| Web tests: `components/{layout,deliverables,alerts,devices,filters}`, `components/software/titles`, `src/lib`, `src/locales`, and every test that reads source from disk (252 files) | 1,212 of 3,849 files ran, 20,873 tests, all green |
| `npx astro check` | 7,396 files, 0 errors, 0 warnings |
| ESLint on the changed files | no findings |

Not run in this round: the other web tests, `pnpm pre-pr`, and the tests of the API, of which no file changed. Nothing was looked at in a browser.

### To look at in a browser

1. Search window, `f`, with more than five devices that contain it: "Showing the first 5" under Devices, no last row.
2. One customer in the header, `/tickets` with a search, a ticket open with a half-typed due date. Search, press "Open tickets matching …", choose to stay. Clear the date, change the customer in the header: the search of the page is still there.
3. A word in more than five closed tickets: the row, and under it "Showing the first 5".
4. The beginning of an IP address that more than five devices have: the last row under "Devices by address or serial number" opens Devices with that text in its search. This replaces step 3 of the first list.
5. Filter "Software installed" with the network off: the sentence of the failed read stands in place of the list, and a changed name reads again.

### Corrected sentences

**This report, first part.** "Point 2, no list" under Deviations is wrong: the Devices list does search serial numbers and IP addresses. Right is:

> Flows, a search of one character for devices, and devices of which one on screen was found by its MAC address have only the sentence "Showing the first 5". Tickets have it beside their row.

The last item under "Review" (the kept address) is done with F2, in another way than suggested there.

**Release note**, in place of its second sentence:

> The search window now says when it has found more than it shows, and for most kinds its last row opens the list with the same search.

**Pull request text**, in place of the second item:

> - The search window ends such a kind with a row that opens its list with the same search (`lib/paletteMore.ts`), also for devices found by a serial number or an IP address. Where no list can show the rest, it says "Showing the first 5": flows, devices found by a MAC address, and a search of one character for devices. Tickets have both, as their row opens only the open ones. Names wrap, and the customer is the second line. With one customer in the header the row switches to all organizations first, because the search covered them all.

And two items more, after the last one:

> - A claim on the address that is kept through a switch of the organization no longer takes the page's own claim away (`lib/orgSwitch.ts`).
> - The program filter leaves out an answer that comes after the field was cleared, and says when the names could not be read.

**`reference/filters-and-search.mdx`**, the sentence about the last row:

> When there are more matches than the palette shows, the last row of the group opens the list with the same search, for example **All devices matching "frontdesk"**: this is so for devices (from two characters, also by serial number or IP address), organizations, sites, scripts, alerts and open tickets, while flows, closed tickets and devices found by a MAC address have only the note **Showing the first 5**.
