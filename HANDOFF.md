# Handoff: the shared list, small gaps that the pages work around

Branch `fix/shared-list-small-gaps`, from `origin/fix/shared-parts-joined-6`. PR number: none opened.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | five pages with a search only | 1, a filter bar without any field drew a button | fixed | The five pages use the shared bar |
| 2 | every list with a choice held by its page | 2, a page number in the address was lost | fixed | One case stays as it was, see "Decisions" 3 |
| 3 | Discovery baselines and changes | 3, a list may say that its rows are not whole | fixed | `whole?: boolean` |
| 4 | every list with ticks | 4, the box for the whole page while no row can be ticked | fixed | Off, with the reason |
| 5 | Update rings | 5, a column that explains itself | fixed | `ListColumn.hint` |
| 6 | SNMP templates | 6, the open record is marked | fixed | `isCurrentRow` |
| 7 | agreements, AI for Office, network checks, SNMP templates, peripheral policies, Discovery | 7, old rows say so | fixed | `staleError`; one notice |
| 8 | network checks, SNMP templates, network changes, peripheral policies and activity | 8, own text for a read that took too long | fixed | All five had lost it in the move |
| 9 | Peripherals, Network | 9, `knownTabs` on `ObjectList` | left | It does not do what the point expects, see below |
| 10 | AI for Office sessions | 10, a second read kept by the page | fixed | `forget()` in billing stays, see "Decisions" 5 |

## Each point

| Point | State | What was done, or why not |
|---|---|---|
| 1 | done | With no field, no quick filter and no end part, the bar draws only its search. |
| 2 | done | `usePageOfSet.ts`. A change of `sourceKey` or `narrowKey` goes to page 1 when a person made it, or when the organization in the header changed. One that came with an address keeps the page of that address. Tests: reload, server-drawn page, link in the page, Back, Forward, a choice by hand (in the address and not), another organization, an organization that becomes known after a reload; each for both keys. The DR page no longer mounts its lists anew for this. |
| 3 | done | A list cut by the server passes `whole: false`. |
| 4 | done | New text `list.selection.noneSelectable` in 8 locales. |
| 5 | done | A help mark at the column head, and the text in the column chooser. New text `list.columns.about` in 8 locales. Only the update rings head had lost its `title`. |
| 6 | done | `aria-current="true"` and a tint on the row and on the card. Muted text on the tint was computed at 4.1:1 in the light theme, so it takes the normal text colour there (13:1 and more in both themes). |
| 7 | done | `staleError` on a static source. After a refusal the rows go, as from a list that the server pages. The words of the pages said less than the shared ones, so the shared ones stay. The notice stays until the rows were read again. |
| 8 | done | `states.timeout`. |
| 9 | **left** | The premise does not hold. `knownTabs` only tells the parser where the tab name stands in the address. It does not tell a list which tab is its own, and the writer keeps the tab name with or without it. Tried out: `PeripheralPage` without its waiting, opened at `#activity`, leaves `#activity&policies.size=50` in the address, with and without `knownTabs` on the list. With the waiting, the address stays `#activity`. So the waiting in `PeripheralPage` stays. `MonitoringPage` waits for `?assetId=`, which a tab list cannot replace. What would help: an option that names the list's own tab. That is another design. |
| 10 | done | The list keeps an owed read itself. |

## What to look at in a browser

Nothing of this was looked at in a browser. Steps, with what each needs:

1. Discovery, Assets or Changes, more than one page: choose a site, go to page 2, reload. Page 2 stays. Take the site off: page 1.
2. DR, Executions, more than 50 runs of one status: open a copied link with status and `runs.page=2`; then Back and Forward. Then choose another status by hand: page 1.
3. Any of these lists on page 2: choose another organization in the header. Page 1, and no row of the former one.
4. SNMP templates: open one. Its row is marked, in both themes, at 1280 px and as a card at 390 px. Text stays readable.
5. Network checks: load them, cut the connection, press Refresh. The rows stay under one notice. Retry with the connection back: the notice goes.
6. The same on agreements, AI for Office organizations and templates, peripheral policies, Discovery jobs, profiles, baselines and changes.
7. Agreements, with the search only: no "Add filter" button; at 390, 1024 and 1280 px the search does not push the page sideways.
8. Update rings: the help mark at the column of the updates on hold, with the mouse and the keyboard, and in the column chooser.
9. A list where no row of the page can be ticked: the box at the head is off and says why.

## Release note

Lists keep the page you were on after a reload, with Back and Forward, and in a copied link, also when a filter is set. When a list could not be refreshed, it keeps its rows and says that they may be out of date, with a Retry button.

## Decisions for the owner

1. **Point 9 is left.** To take the waiting out, the list needs to know its own tab. Worth it only if more pages need it.
2. **"By a person" is read from the page's events.** After an address arrives, changes count as part of reading it until the first click, key press or input. A person who presses a key while a slow part of the address is still being read gets page 1, as before.
3. **Printers, a link to a site of another organization with a page:** the header switches by itself, and the list goes to page 1, as before. Left, as the rule for the header is clear.
4. **A page that changes the address itself through `location.hash` must take `page` out**, as most did. The software inventory and Discovery now do so when a site is taken off.
5. **`forget()` in `components/billing/shared/useCursorPages.ts` stays.** It is not only for the quiet read: it drops remembered places in the list, since a change may put rows in another order.
6. **Peripheral policies mark the open policy at its name**, as the SNMP templates did. The brief names only the templates; `isCurrentRow` would fit there too.
7. **On a phone** the explanation of a column is in the column chooser, not on the card.
8. **A refusal takes old rows away** in lists with `staleError`, as in lists that the server pages.

## For the next waves

- `ObjectList` takes `isCurrentRow`, `states.timeout`; a static source takes `whole` and `staleError`, and its `onRetry` may return the read's promise (Retry then takes one press); a column takes `hint`.
- `useWholeList` has no `testId` parameter and no `staleNotice` any more.
- A page whose key changes without the person's doing, and that needs page 1, writes `page: ''` itself (see `BackupHealthOverview.tsx`).
- Tests that mock `useOrgScope` keep working: the list needs no new export of it.

## Deviations

- Point 9 left. All others within about 150 changed lines each without tests.
- Two follow-ups from point 2 in pages that the brief does not name: the backup health list and the sites of the software inventory and Discovery. They relied on the old reset.
- The guard `components/devices/pageFilterFieldLabels.test.tsx` lets a bar with an empty list of fields pass. It is in a folder to be left alone, but the guard covers every filter bar.

## Review

Review run: in-session reviewer subagent, one round, reading only. Six findings:

- two important (the page number stayed when a site was taken off, in the software inventory and on Discovery): fixed, tests seen red first;
- one minor (the network checks keep no rows after a refusal): done, test seen red first;
- one minor about missing tests for these: tests added for both pages;
- two minor left: decisions 2 and 3 above.

## Seen red first

Each behaviour point had tests that failed for the right reason before the change: point 1 four, point 4 four, point 5 six, point 6 two, point 7 ten, point 8 six, point 2 twelve, its follow-ups one and three. Point 3 failed in the type check. Point 10: the strengthened test was seen red by breaking the list's own second read for a moment. The test of point 2 for a page that the server drew was added after the fix and not seen red.

## Checks

- `pnpm pre-pr`, complete, on the last commit: 67 passed, 0 failed (lint, `astro check`, type checks, contract scripts).
- `npx vitest run src/components/shared`: 124 of 124 files, 1,927 tests.
- `devices/list`, `monitoring`, `networkAssets`, `sensitiveData`, `scripts`, `security/threats`: 208 of 208 files, 4,264 tests.
- `patches`, `software`, `contracts`, `billing`, `psa`, `organizations`, `backup`: 495 of 495 files, 8,752 tests.
- `discovery`, `monitors`, `snmp`, `peripherals`, `agreements`, `clientAi`, `dr`: 90 of 90 files, 1,570 tests.
- `src/lib`, `src/hooks`, `src/locales` and every web test that reads the source from disk: 480 of 481 files passed. The one that failed (`pageFilterFieldLabels.test.tsx`, a guard that refused an empty list of fields) was adapted and then passed, 257 tests.
- Left to CI: the rest of the web suite, and the API, integration, agent and Playwright suites.
- The web folders `shared`, `devices/list` and the others of that line ran before the three small fixes from the review; the folders of those fixes ran after them.
- The first complete `pnpm pre-pr` failed on two type errors in a new test. They were fixed, and it ran again as a whole.
- Once, in an early parallel run, `agreements/TemplatesPage.test.tsx` failed in one test ("never shows the use of the template that was asked about before"). It passed in every run after that; the cause was not found.

## Refused calls

None that mattered. No API file was changed, so no API check was run.

## Not verified

- Nothing was looked at in a browser; no screenshot; layout at 390, 1024 and 1280 px is not measured.
- Real browser events of Back and Forward: tested in jsdom only.
- Playwright specs were not run. None uses a control that changed (searched by test id and name).
- The docs text was searched for the changed controls: nothing to correct.

## Pull request text

Title:

```
fix(web): close the small gaps of the shared list that pages worked around
```

Body:

```
## Summary

- A page number in the address stays after a reload, in a copied link, and with Back and Forward, also when a filter of the page came with it. A choice by hand, or another organization in the header, still starts at page 1.
- Lists whose rows could not be read again keep them under one notice with Retry, drawn by the list itself. The pages' own notices are gone.
- The open record is marked in the row and on the card, a column can explain itself, the box for a whole page is off when no row can be ticked, a filter bar without fields draws only its search, and a read that took too long is named in the words of the page.

Every option is optional. Apart from the kept page number and the box for a whole page, a list that uses none of them looks and acts as before.

Left out: telling a list the tabs of its page. Trying it showed that it does not keep a list from writing its keys beside another tab, so the Peripherals page still waits for the address.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** every list in the web app that uses the shared list (paging and notices)

## Type of Change

- [x] Bug fix
- [ ] New feature
- [x] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (the changed folders; see below)
- [x] Added new tests
- [ ] Manual testing

- `pnpm pre-pr`, complete, on the last commit: 67 passed, 0 failed (lint, `astro check`, type checks, contract scripts).
- `npx vitest run src/components/shared`: 124 of 124 files, 1,927 tests.
- `devices/list`, `monitoring`, `networkAssets`, `sensitiveData`, `scripts`, `security/threats`: 208 of 208 files, 4,264 tests.
- `patches`, `software`, `contracts`, `billing`, `psa`, `organizations`, `backup`: 495 of 495 files, 8,752 tests.
- `discovery`, `monitors`, `snmp`, `peripherals`, `agreements`, `clientAi`, `dr`: 90 of 90 files, 1,570 tests.
- `src/lib`, `src/hooks`, `src/locales` and every web test that reads the source from disk: 480 of 481 files passed. The one that failed (`pageFilterFieldLabels.test.tsx`, a guard that refused an empty list of fields) was adapted and then passed, 257 tests.
- Left to CI: the rest of the web suite, and the API, integration, agent and Playwright suites.

Not verified:

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- Back and Forward were tested in jsdom only.
- Playwright specs were not run; none uses a changed control.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: page type: no new page, existing list pages only. Shared parts used: `ObjectList`, `FilterBar`, `ReadFailed`, `LoadErrorState`, `HelpTooltip`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. No new noun in the copy.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MjAYpyUSwMSpRjA7HT
```
