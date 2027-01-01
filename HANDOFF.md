# The lists of Network Discovery on the shared list

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | Network Discovery, Profiles | list 1: own table, no search or sort | fixed | Whole list: search by name and network, sort, filters and pages in the browser. |
| 2 | Network Discovery, Jobs | list 2: own table, no search or sort | fixed | Cancel only while a scan waits or runs. The quiet re-read moves neither page nor open menu. |
| 3 | Network Discovery, Baselines | list 3: own table, read in parts | fixed | "Shown of total" and "Load more" stay. No sort while a part is missing; the search says what it covers. The form below stays. |
| 4 | Network Discovery, Network changes | list 4: own table, own filter selects, note field always there | fixed | Filters in `FilterBar` and the address, bulk bar with one action, the note is asked for in the question. The site stays a select: see "Deviations" 1. |
| 5 | Network Discovery, Assets and Topology | not part of this work | left | Not touched, as asked. |

Branch `fix/discovery-shared-lists`, from `origin/fix/shared-parts-joined-3` at `b50b47a0bb`. No pull request was opened. `origin/main` was not merged.

## Release note

The Profiles, Jobs, Baselines and Network changes lists of Network Discovery now work like the other lists in Breeze: you can choose columns, search and sort profiles and jobs, and share a link that keeps your filters. Several network changes are acknowledged at once by ticking them, and Breeze asks for an optional note before it sends them.

## Decisions for the owner

1. **"Select all" on Network changes ticks the page on screen, no longer every loaded event.** That is how the shared list works; ticks stay while you turn pages. Taken: the shared behaviour.
2. **The site of Network changes stays a select above the filter bar.** It is the scope of the whole page (`#changes/site/<id>`), not a filter of the list. Taken: unchanged address. "Clear filters" clears the site too, as the former "Reset filters" did.
3. **A note typed in the bulk question is kept when the question is closed without an answer**, and is there when it is asked again. It is dropped when another organization is opened. Taken: keep it, as the text is the person's.
4. **Details closes after Acknowledge in the default view**, because the change leaves that list; in "all" it stays open. Taken: as before.
5. **"Edit" on a second baseline still replaces what is typed in the form**, without a question, as before. A guard would be a new behaviour of the form. Taken: unchanged.

## Pull request text

fix(web): the lists of Network Discovery use the shared list

```
Refs #15038, #14905

The four lists of Network Discovery (Profiles, Jobs, Baselines, Network changes) drew their own tables. They now use the shared list, its filter bar, its row menu, its states and its pager.

**What changes for a technician**
- Profiles and Jobs: search, sort, filters, pages and a choice of columns. Both lists arrive whole, so all of it covers every row.
- Baselines: search by subnet or site. The list is read in parts; while some are missing it offers no order, and it says that the search covers only the loaded ones. The form below the list stays.
- Network changes: the filters for profile, type, status and start time are in the filter bar and in the address. Ticking events brings up "Acknowledge", which names the events and asks for an optional note. The order stays the server's, newest first, and "Load more" stays.
- Acknowledging and linking now say when they worked, and a failure is said once.
- Retry works after a read that took too long, and a note in the details of a change outlives a list that is read again.

**What stays**
- The requests of the page and of every action, the questions before Delete and Cancel, and who is offered what. `discoveryLists.contract.test.tsx` was written against the old lists first and was green there.
- Addresses: `#profiles`, `#jobs`, `#baselines`, `#changes`, `/site/<id>` in them, and the former keys (`changes.profile`, `changes.type`, `changes.ack`, `changes.since`, `changes.baseline`, `jobs.profile`, `jobs.status`, `jobs.subnet`, `profiles.profile`) open the same rows.

**Shape (docs/agents/ui-coherence.md)**
- Page type: list page with tabs.
- Shared parts: `ObjectList`, `FilterBar`, `FilterSelect`, `SearchBox`, `RowActions`, `EntityLink`, `DeviceCell`, `HashLink`, `ConfirmDialog`, `Dialog`, `LoadErrorState`, `EmptyState`, `MissingValue`.
- Hand-written in these four lists: tables 4 → 0, overlays 0 → 0, search boxes 0 → 0, date formatters 0 → 0.
- New nouns: none.
- Web only: no change to the API, `packages/` or `components/shared/`.

**Evidence**
- 390 of 390 selected web test files pass (7,201 tests, 1 todo): the discovery folder, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads source files.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped (lint, and type checks for API, web, docs and shared)
- Looked at in Chromium at 390, 1024 and 1280 px with a made-up API: no sideways push on any of the four lists, row actions visible.

**Not verified**
- Against a real API or with real scans.
- The Playwright specs were not run. None of them uses a control that changed.
- Dark theme and a screen reader.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mks6QC2Y1iG2bVDyBs
```

## What was asked and where it stands

| asked | state |
|---|---|
| Requests, actions, questions and addresses pinned on the old code first | Done: 46 tests, 46 green on the old code, commit `7b68197344`. |
| Four lists on the shared list, one commit each | Done: `e2bb50e49c`, `de0c36247a`, `2e98afa2e0`, `b234135d2a`. Two more commits follow: the reviewer's findings, and the field factories that a guard test asks for. |
| Old addresses open the same rows | Done, one test per address and key. |
| Help pages | Changes tab corrected in `discovery.mdx`; the button is called "Run now", not "Scan Now", in `network-baselines.mdx` and `network-intelligence.mdx`. |
| Texts in the 8 locales | Done. 24 unused keys removed, 24 added. |
| No pull request, no merge of `origin/main` | Kept. |

## Deviations

1. Network changes: the site stays a select (decision 2).
2. Network changes: the state "unacknowledged" stands in the bar although the address does not hold it. Taking it off shows all; "Show acknowledged too" does the same.
3. Network changes: the pager counts the loaded events. A line says so, and "Load more" is beneath it.
4. Network changes: the former banner for one baseline is now a filter chip with its subnet.
5. Jobs: a row has either Cancel or Assets, never both, so there is no row menu. A waiting job has a neutral chip, a cancelled one another icon.
6. Names: a profile and a baseline have no page of their own, so their names are plain text as before. Jobs link to their profile.
7. Baselines: "Edit" now brings the form into view, as it stands below the list on a narrow screen. That is new.
8. Jobs, Baselines and Network changes start anew when the organization changes (`key` in `DiscoveryPage.tsx`).
9. Files outside the named ones: `DiscoveryPage.tsx` (the keys, the site handler), `networkTypes.ts` (chip colors from the shared set), `NetworkChangeDetailModal.tsx`, one line in `no-silent-mutations.test.ts`, three entries in `pageFilterFieldLabels.test.tsx`.
10. `networkChangeDetailModal.options.selectDevice` and `networkBaselinesPanel.errors.save` were unused before this work and were left.

### What the shared list lacks (nothing was changed there)

- **On a phone there is no "select all on this page".** The header box belongs to the table. To add in `ObjectList.tsx`, above the cards: `{rowSelection && <SelectPageBox … />}` with the props that the table head gives it.
- **`whole?: true` takes no `boolean`.** A source that is whole only sometimes has to write `...(cut ? {} : { whole: true as const })`. To change in `list/types.ts`: `whole?: boolean;`.
- **The "select page" box stays active when no row of the page can be ticked.** To add: `disabled={selectableIds.length === 0}`.

## What to look at in a browser

Data: one organization with two sites, at least three discovery profiles (one switched off), jobs in several states with one running, two baselines, more than 200 network changes.

1. Profiles: search a part of a name, then a part of a subnet such as `10.0.1`. Both find the profile. Sort by Status.
2. Profiles, row menu: Edit, View jobs, Delete; "Run now" beside it. As a person who may only read: only View jobs.
3. Jobs with a scan running: go to page 2 (more than 50 jobs), open "Columns" and wait for the quiet re-read. Page and open menu stay.
4. Jobs: cancel a running scan. The question names it, and the row shows Cancelled.
5. Baselines: Delete. The question names the network and the changes that go with it. Cancel, then Edit: the form below fills and comes into view.
6. Baselines with more than 200: no order is offered, a line says the list is not complete; search one that is not loaded.
7. Network changes: open `#changes&changes.type=rogue_device` and `#changes&changes.ack=all` by hand. The chips show it and the rows match.
8. Network changes: tick two, Acknowledge, write a note, Cancel, ask again. The note is still there. Confirm: a message says how many, and both leave the list.
9. Network changes: "Load more", then tick rows on two pages. The bar counts both.
10. Network changes: Details, write a note, link a device. The note stays.
11. Any list: switch the organization while it loads. No row of the former one appears.
12. All four at 390, 1024 and 1280 px: nothing pushes sideways, the row actions are visible. Once in dark theme.

## For the next waves

- `discoveryFilterFields.ts` holds the fields of the three filter bars. `pageFilterFieldLabels.test.tsx` wants every filter bar to take its fields from a listed factory, and reads the source for it.
- `discoveryListFilter.ts` (`flatFilterSupports`, `oldKeyOf`) serves any list whose server takes each filter once.
- `rowActionsTestKit.ts` finds an action of a row in the row or in its menu.
- `listId` must be a literal in the JSX, and `scrollIntoView` is not allowed: use `scrollWithinNearest`.

## Review

Review run: in-session reviewer subagent

It read the whole diff and found nothing severe. Seven findings, all fixed, each with a test:

1. Retry did nothing on Network changes after a read that took too long.
2. An ended session showed "No unacknowledged change events" until the sign-in came.
3. The details of a change closed, with the typed note, when a read no longer held the row; after Acknowledge they could open again by themselves.
4. The bulk question could still name events acknowledged meanwhile, and stayed open over another filter.
5. A kept note could carry over to another organization.
6. A search without a match in a part of the baselines read as complete.
7. Some contract cases had only one profile and could not tell whether the filter worked. A second one was added.

## Checks

All after the last code change unless it says otherwise.

| check | result |
|---|---|
| Web tests: discovery folder, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 204 files that read source from disk | 390 of 390 files, 7,201 passed, 1 todo |
| ESLint and type check, through `pnpm pre-pr` | 67 passed, 0 failed, 0 skipped (lint, and type checks for API, web, docs and shared) |
| Drawn without a browser (`discoveryLists.ssr.test.tsx`) | page and four lists, 5 of 5 |
| Chromium, made-up API, 390, 1024 and 1280 px | no sideways push. Done before the last two commits. |
| Help pages searched for the changed controls | three pages corrected |
| Playwright specs | not run. `sites-reachability.spec.ts` opens `#changes/site/<id>` and uses only the site chip of the page head, which did not change, so none was adapted. |
| API checks | not run: nothing there changed |

On an earlier run of the 355 files outside the discovery folder, five guard tests failed: fields not from a listed factory, `listId` not a literal, a direct `scrollIntoView`, and the German and Italian word "Baseline" counted as untranslated. All five were fixed in the code; no limit was raised.

### Seen red first

- Profiles: 5 of 7 new tests on the old list.
- Jobs: 14 tests on the old list, one of them the change of organization.
- Baselines: 6 tests on the old panel.
- Network changes: 59 of 128 tests on the old panel. Some of those are old tests whose way to a control changed.
- Reviewer's findings: the 8 tests for findings 1 to 6, on the code before the fix.
- `discoveryLists.ssr.test.tsx` was not seen red: it guards something that was already right.

## Refused calls

None.

## Not verified

- No real API, no real scan, no real agent.
- No Playwright spec was run.
- Dark theme, screen reader, other browsers than Chromium.
- The translations were not read by a native speaker.
- The checks ran on Node 22.24.0; `.nvmrc` names 22.23.4.
