# Handoff: what the shared list still lacks, and the lists that waited for it

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | every shared list | 1, a list that is not in the address (`inAddress={false}`) | fixed | `useListHashState.ts`, `usePageOfSet.ts`, `ObjectList.tsx`. Used by the portal access requests. |
| 2 | every shared list | 2, ticks that stay over a search (`keepSelectionOverSearch`) | fixed | Static source only. The bar says "Selected, not shown here: n". Used by the customer import. |
| 3 | Settings, organization, Portal: access requests | 3, moves to the shared list | fixed | Uses `inAddress={false}`, `selectAllRows` (the box in the head over all pages) and `pageRowIds` in the toolbar. |
| 4 | Integrations, accounting: Import customers | 3, moves to the shared list | fixed | Uses `keepSelectionOverSearch` and `selectAllRows`. |
| 5 | row menus | 4, `href`, `hint`, rows as second argument | fixed | Lists with links: flows, scripts, jobs, organizations, sites (two places), backup health, session history, patch compliance, vendor updates. `hint`: deploy keys. |
| 6 | lists with sums | 5, a `footer` | left | See "Point 5" below: no list on this branch would be better with it. |
| 7 | filter bar | 6, no "Add filter" and no "Filters" without a field | was fixed already | `components/shared/filter/FilterBar.tsx:54` (`fieldless`), used at lines 217 and 285; tests in `FilterBar.hostParts.test.tsx` from line 244 ("a list without any field to filter on"). Nothing changed. |
| 8 | row menus | 6, `noTitle` | fixed | `ActionMenu` `noTitle`; the list passes it on as `noMenuTitle`. Used by the trust center access requests. |
| 9 | every `DeviceCell` | 6, organization as text for a person who may not open it | fixed | Through `useOpensRecords`. The log search had its own way around this and lost it. |
| 10 | histories and logs | 7, `HistoryTable` to `components/shared/history/`, one fixed order | fixed | A column says `fixedOrder: 'desc'`; used by audit log, log search, DNS events, device changes, device IP history. |
| 11 | every shared list with a server | 8, the head says what the rows are | fixed | Table head and the choice on a phone. |
| 12 | `docs/agents/ui-coherence.md` | the new options and the lines that were no longer true | fixed | Rule 13 (lists), section 7 (row 1 and "missing parts"), section 9. |

## Release note

Row menu entries that open a page are now real links, so you can open them in a new tab. In the accounting customer import your ticks stay while you search, and a list shows its new order only when its rows have it.

## Point 5, why it is left out

The tables with sums (`settings/aiModels/AiUsageBreakdown.tsx`, `settings/aiModels/AiQualityTable.tsx`, `clientAi/UsageTab.tsx`, `billing/quotes/QuoteOrderBreakdown.tsx`, `billing/quotes/QuoteBlockCard.tsx`) are no shared lists and each has a `<tfoot>` already. The shared lists that show sums (invoices, quotes, contracts) show the server's totals of the whole book as tiles above the list, one amount for each currency: a row under one page of rows would be easier to misread. The organizations page has one line under its list that is not a sum of a column. So no list needs the option today, and an option without a list is not built.

## Decisions for the owner

1. **A phone: an order that is still being read cannot be taken back by choosing the order on screen.** The select shows the order of the rows, as asked, and choosing the value it already shows is no change for a browser. Recommendation: keep it; the next choice works, and the wait is short.
2. **The moved lists remember column choice, order and page size** for each person, as every shared list does. That is a save of list settings that they did not send before. Their own requests did not change. Recommendation: keep.
3. **The customer import shares those settings between accounting products** (one `listId`). Recommendation: keep, the columns are the same.
4. **The buttons of both moved lists are in the shared bar now** and say "Approve", "Deny", "Import" beside "n selected"; before they said "Approve selected (n)" and "Import n selected". They are drawn only while something is ticked. The three help pages that named them were changed. Recommendation: keep.

## What was asked and where it stands

1. `inAddress={false}`: done, default unchanged.
2. `keepSelectionOverSearch`: done, static source only; a change of the class or of the groups still ends the ticks.
3. Two lists moved: done.
4. `href`, `hint`, rows: done.
5. `footer`: left out, see above.
6. Filter bar: was fixed. `noTitle` and `DeviceCell`: done.
7. `HistoryTable` moved, fixed order: done.
8. Head and rows: done.

## Deviations

- **`href` and `run`:** `run` also runs as the link is followed (as `RecordAction` has it). The flow list needs it: a record that is still being read for another entry must open no dialog then. `opensPage(href)` gives both for an entry that only opens a page.
- **`hint` is drawn with `ActionMenuItem.hint`**, not `description`. It is the same muted line, but a screen reader reads it as what the entry does and not as a part of its name. The reason why an entry does not apply still uses `description` and takes the place of the hint.
- **`noTitle` is called `noMenuTitle` on the list**, because the list has other titles.
- **Trust center access requests:** the row menu is now named after the person ("Actions for ..."), without a tooltip. Before it was named by state and time, only because the name would have become a tooltip.
- **Deploy keys:** the menu lost the line between "Rotate" and "Revoke" (the shared row menu draws none); "Revoke" is still red and last. The test ids of the menu follow the shared list (`deploy-keys-menu-<id>`, `deploy-keys-action-rotate-<id>`).
- **Organizations:** "Contact" is a real `mailto:` or `tel:` link now.
- **Sites, jobs, scripts:** `SiteList` takes `editHref` in place of `onEdit` and no `onSiteClick`; `AutomationList` takes `editHref`; `ScriptList` has no `onEdit`. The configuration policies list draws its own table and menu and was left.
- **Portal access requests:** the ids of a decision go out in the order of the list, not in the order of the ticks. With more than one batch the batches can hold other requests than before; all of them are sent.
- **Customer import:** the ticks go when the import has ended, and the bar with them; the list is read again after that. Before, the button stayed there, disabled, until that read ended.
- **Both moved lists** have the column choice and the pager at all times, and the customer import has cards on a phone.
- **Two options more than points 1 and 2 name:** `selectAllRows` and `pageRowIds`, as point 3 asks for the box over all pages and the rows on the page.
- **Files that no point names, changed because a test or a text was no longer true:** three help pages (`integrations.mdx`, `accounting-integrations.mdx`, `portal.mdx`), `shared/record/types.ts` and `recordAction.ts` (the header has its own `href` and `hint`, which are texts and not functions), one entry less in the baseline `no-new-handwritten-selection.txt`.

## What to look at in a browser

1. **Portal access requests** (an organization with more than 50 open requests): tick on page 1, turn the page, tick, read the line "Selected on other pages", deny, and check that the question counts all of them. The address must not change. Tick the box in the head: all pages are ticked.
2. **Import customers** (a connected accounting product with more than 50 customers, one of them imported already): load, tick two, search for a third, read "Selected, not shown here", tick it, import, and read the summary. An imported customer cannot be ticked. Repeat at 390 px: cards, and nothing pushes the page sideways.
3. **Row menus with links** (flows, scripts, jobs, organizations, sites, backup health, session history, patch compliance, vendor updates): middle click opens a new tab; a plain click opens the same page as before without loading the whole console anew; Enter on the entry works.
4. **A managed job** (maintained by its AI agent): "Edit" in its menu is disabled, says why, and is no link.
5. **Deploy keys** (one active, one revoked with devices still waiting, and once with enrollment switched off): "Rotate" has its line; with enrollment off the reason stands there instead.
6. **Sort on a slow connection** (devices or alerts, network slowed down in the browser tools): press another column. The arrow stays with the old column until the rows change, and the pressed head is dimmed. The same with the select at 390 px.
7. **Audit log, log search, DNS events, device changes, IP history:** look as before. A saved log search ordered by level says so in the head for a screen reader.
8. **All organizations, as a person who may read devices but not organizations:** the organization under a device name is text.
9. **Trust center access requests:** no tooltip on the row menu.

## What the next waves must know

- Actions that only open a page: spread `opensPage((row) => address)` from `components/shared/list/opensPage.ts`. A test reads the `href`; `navigateTo` is not called.
- `run` has the rows as its second argument; for "all matching" it is undefined.
- A link inside something that calls `stopPropagation` on a click loads the whole page: the router of the page listens on the document. `SessionHistory` was changed for this. `DeviceCell` still stops the click around its `rowActions`; no action given to it is a link today.
- The head of a list can be behind the asked order: a test that presses a head must wait for the rows, or for `aria-sort`.
- Import `HistoryTable` and `tableScreen` from `components/shared/history/`.
- `DeviceCell` needs a reader who may open organizations for a link: tests mock `@/hooks/useOpensRecords`.

## Shared parts: gaps, with the line to add

- `components/shared/list/DeviceCell.tsx`: before an action with `href` is given to `rowActions`, the click must go on to the document: `<span data-row-menu="">` in place of the `stopPropagation` span, and the row's own handler leaves `[data-row-menu], [role="menu"]` alone (as `SessionHistory.tsx` does).
- `components/shared/list/ObjectList.tsx`: `ListTable` has `variant="flat"`, the list does not pass it on. In a card (portal access requests) it draws a card in a card. Line: `variant={props.variant}` on `<ListTable>`.
- `components/shared/list/usePageOfSet.ts`: with `inAddress={false}` a change of the organization alone does not go back to page 1; the list must have the organization in `sourceKey` or be mounted anew. The one list with this option does.

## Review summary

Review run: in-session reviewer subagent

It read the whole diff once, without running anything. Ten findings:

| Finding | Outcome |
|---|---|
| The baseline `no-new-handwritten-selection.txt` still named the portal list | fixed |
| `jobsList.contract.test.tsx` still expected the old navigation | fixed, it reads the link |
| "Open device" in the session history loaded the whole page, because a click was stopped on its way | fixed, test seen red |
| The log search named "newest first" while the order of a saved search is not known | fixed, test seen red |
| The moved lists save list settings | intended, see "Decisions for the owner" 2 and 3 |
| On a phone a waiting order cannot be taken back | follows from point 8, see "Decisions for the owner" 1 |
| Customer import: less sign of the read after an import | left, see "Deviations" |
| Portal decisions go out in the order of the list | left, see "Deviations" |
| `usePageOfSet` and a change of the organization with `inAddress={false}` | no list is affected, see "Shared parts" |
| `VendorUpdatesView` kept rows nobody read | removed |

After the review the guard `no-bare-hash-anchor` found one more: a link in a row (not in the menu) did not claim a click that stays on the same page. Fixed in `RowActions.tsx` and `AutomationList.tsx`, test seen red. These last corrections were not reviewed a second time.

## Checks

All on the branch, in `apps/web` unless it says otherwise.

| Check | Result |
|---|---|
| Tests of the changed folders whole (audit, automations, backup, configurationPolicies, devices, dnsSecurity, flows, integrations, logs, organizations, patches, remote, scripts, settings, trustCenter), `components/shared`, `questionsCloseAfterTheChange`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the 206 tests that read the source from disk | 1690 files, 1688 passed at first; 31,488 tests, 31,485 passed, 1 todo, 2 failed: one guard (fixed, see above) and one timeout of five seconds in `CustomFieldValueImportStep.selection.test.tsx`, which passed alone (22 tests) |
| Tests of other folders that can reach the changed parts and look at links, heads or menus | 435 files more. Seven tests in six files expected the former behaviour (a link for a person without the permission in the test, a call without rows) and were adapted; all passed after that |
| Together | 2125 of 3486 web test files |
| Rerun after the corrections | `RowActions`, the guard and `automations`: 45 files, 696 tests; log search, session history, vendor updates, jobs: 15 files, 258 tests; the adapted ones: 5 files, 163 tests and 12 files, 105 tests. All passed |
| `pnpm pre-pr` (root), after the last code change | 68 passed, 0 failed, 0 skipped; among them eslint of the changed files and the typecheck of web, API, docs and shared (the branch underneath changes API files too) |
| `npx eslint src`, after the last code change | no error, no warning |
| `npx astro check`, after the last code change | 0 errors, 0 warnings, 516 hints. A few of the hints are unused names in test files that this branch changes |

The complete run was made before the last corrections; the files that they touch were run again after them, as the table says.

## What was seen red

- Point 1: the address changed, and two lists followed each other.
- Point 2: a search took the ticks away, and nothing said how many were not shown.
- Point 3: the lists had no shared head, pager and bar.
- Point 4: the entry was no link, had no line, and `run` got no rows.
- Point 6: the tooltip was there, and the organization was a link.
- Point 7: no `aria-sort` on the fixed column.
- Point 8: the head turned before the rows.
- After the review: the click that did not reach the document, the order that was guessed, the link in a row that did not claim its click.

## Refused calls

None. No call to GitHub except `git fetch` and `git push`.

## Not verified

- Nothing was looked at in a browser: no layout at 390, 1024 and 1280 px, no middle click, no soft navigation, no screen reader.
- No Playwright spec was run. `e2e-tests/tests/organizations-board.spec.ts` clicks "Open" in the row menu by its test id, which is the same and is a link now. No spec uses the other changed test ids.
- Imports of customers and decisions about access requests were tested against mocked answers only.

## Left to CI

The other 1361 web test files, the API unit suite, the integration and RLS suites, the agent, portal and mobile tests and the Playwright suite. Nothing outside `apps/web/src`, `apps/docs/src/content/docs` and `docs/agents` was changed.

## Pull request

No number and no URL: the brief says to open none. The branch is `fix/shared-list-further-options`, made from `fix/shared-parts-joined-17`.

## Pull request text

Title: `feat(web): further options of the shared list, and the lists that waited for them`

```markdown
## Summary

- The shared list gets the options that lists need now: state outside the address (`inAddress={false}`), ticks that stay over a search (`keepSelectionOverSearch`), a box in the head over all pages (`selectAllRows`), row actions that are links (`href`) or have one explaining line (`hint`), menus without a tooltip (`noMenuTitle`), and a column that names the one order of a list (`fixedOrder`).
- Portal access requests and the accounting customer import use the shared list. Their own requests are the same; like every shared list they remember a person's columns, order and page size.
- Entries of row menus that open a page are real links: flows, scripts, jobs, organizations, sites, backup health, session history, patch compliance, vendor updates.
- While another order is read, the head of a list (and the choice on a phone) keeps the order of the rows on screen and is marked as busy.
- `HistoryTable` is a shared part (`components/shared/history/`).
- `DeviceCell` shows the organization as text for a person who may not open organizations.

Built on `fix/shared-parts-joined-17`.

## Linked Issues

Refs #14905, #13119

## Merge Danger

**Door:** two-way (revert the PR; no migration, no API change)

**Blast radius:** the lists of the web console

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- 2125 of 3486 web test files: the changed folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every test that reads the source from disk, and the tests of other folders that reach the changed parts and look at links, heads or menus. All pass; the files that the last corrections touch were run again after them.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped. `npx eslint src`: clean. `npx astro check`: 0 errors, 0 warnings.
- New behaviour was written test first and seen red.

Left to CI: the other web tests, the API unit suite, the integration and RLS suites, the agent, portal and mobile tests, and Playwright.

**Not verified:** nothing was looked at in a browser; no Playwright spec was run.

- [ ] Existing tests pass (`pnpm test` / `make test`) (the part named above)
- [x] Added new tests
- [ ] Manual testing (describe below)

## UI coherence

- Page type: list. Shared parts used: `ObjectList`, `RowActions`, `ActionMenu`, `BulkBar`, `HistoryTable`, `DeviceCell`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: two tables with their own ticks, one row menu.
- No setting was added or moved; the portal access requests keep their home.
- `docs/agents/ui-coherence.md` names the new options and no longer says that the list component is missing.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] If this PR touches `pages/settings/**` or a `*Settings*` component: no setting is added or moved
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: see "UI coherence"
- [x] If this PR adds a table that tracks an operation on several devices: it adds none

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkVsT5vp55G9qYTwrx
```
