# Handoff: the customer mappings of accounting and Pax8 use the shared list

Branch `fix/customer-mapping-lists`, from `origin/fix/shared-parts-joined-5`. **No pull request was opened**, as the brief asks; its title and text are below.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Integrations, Accounting, "Import customers" | list 1: no search, no pages, no state in the address | fixed | Keeps its own table with the shared search, sort, pager and states. Why: see "Parts the shared list lacks", 1. Ticks stay over search, sort and page; the button says how many |
| 2 | Integrations, Accounting, "Customer and item mapping" | list 2: no search, filter, sort or pages | fixed | `ObjectList`. Filter "Still needs a decision". A record chosen and not yet confirmed stays over search, sort and page |
| 3 | the same | list 2: does leaving ask about an unsaved choice? | left | The page never asked, and the brief wants the question only "if it does today" |
| 4 | the same | "Sync now" offered on rows nobody decided | fixed | The server answers 409 to it. It is now switched off there and says "Confirm a match or choose Create new first." |
| 5 | the same | a refresh read before a decision put the old state back | fixed | from the review |
| 6 | the same | a name search that Breeze starts itself could replace a newer choice | fixed | from the review |
| 7 | the same | one long customer name pushed the record picker out of view at 1280 px | fixed | found in the browser; the same in the import list at 390 px |
| 8 | Integrations, Pax8, "Company mapping" | list 3: no search, filter, sort or pages | fixed | `ObjectList`. Filters: unmapped, with a suggestion, mapped |
| 9 | the same | saving one company unlocked another that was still being saved | fixed | from the review |
| 10 | Integrations, Pax8, subscriptions | list 3: server pages, own pager | fixed | `ObjectList` with the server as source: search and pages on the server, no column sort, because the server has none |
| 11 | the same | a quantity Pax8 did not report | fixed | A dash with its reason, never 0 |
| 12 | Organization settings, Pax8 | list 4: pages on the server, cards on a phone | fixed | `ObjectList`. "Stage change" beside the row, "Cancel" in its menu |
| 13 | the same | an answer for the organization before could open its question on the next one | fixed | from the review |
| 14 | links with the state of a list in them | `#pax8&...`, `#distributors&...`, `#accounting&...`, and the organization's `#pax8&...` opened the overview or the first tab | fixed | needed because the lists now write to the address |
| 15 | Integrations, Accounting, connection part | the row with "Disconnect" is 4 px wider than the page at 390 px | left | `AccountingConnectionPanel` belongs to another worker. `flex-wrap` on that button row would do it |
| 16 | Integrations, Accounting, "Import customers" | the toasts "N imported/skipped/failed" are English in every language | left | not part of a list |

## Look at this in a browser (390 and 1280 px)

I looked at all four lists at 390, 1024 and 1280 px in Chromium, with the real pages and **made-up answers in place of the API**. These steps need a real stack.

1. `/integrations#quickbooks`, "Import customers", "Load customers". Data: a connected QuickBooks or Xero with more than 50 customers. Tick two, search, change page, clear the search: both are still ticked and the button says 2.
2. `/integrations#quickbooks-customers`, "Load mappings". Data: suggested, confirmed and failed rows, one with a very long name. Choose a record without confirming, search for another row, come back: the choice is there. Nothing was sent.
3. The same, "Still needs a decision", then "Confirm match": the row stays and shows its new state; switch the filter off and on and it is gone.
4. The same: the menu of a suggested row has "Sync now" switched off, with the reason.
5. `/integrations#quickbooks-items`. Data: no default income account. "Create new" is switched off, with the reason.
6. `/integrations#pax8`. Data: more than 50 companies and some subscriptions. Filter "Unmapped" and map one: it stays in place and shows the organization.
7. The same page: page 2 of the subscriptions, reload: page 2 again. Back goes to the page before.
8. `/settings/organizations/<id>#pax8`. Data: a mapped company with more than 50 subscriptions, one whose quantity differs. Type a target, go to page 2 and back: the number is still there. At 390 px these are cards.
9. The same with "Cancel" from the row menu: the question names the product.

## Decisions for the owner

1. **"Sync now" on a row without a decision** is now switched off. The brief says both that no offered action changes and never to offer what the server refuses; I followed the second, because the button could only fail. Recommendation: keep.
2. **Sort of the two subscription lists.** The server has no sort, so the headings offer none. Recommendation: add `sort` to `GET /pax8/subscriptions` when somebody asks for it.
3. **Unsaved record choices are lost when the page is left**, as before. Recommendation: leave it; choosing again is one click and nothing was promised.
4. **At 1024 px the two Pax8 subscription lists and the accounting mapping scroll sideways inside their own frame**, with the row actions fixed at the right edge. The navigation beside them leaves about 450 px. Recommendation: accept, or let the shared table change to cards by the width of its frame instead of the window.

## Parts the shared list lacks

Nothing under `components/shared/**` was changed.

1. `ObjectList` drops the selection when the search changes: `resetKey` in `ObjectList.tsx` contains `hash.search` and `hash.filter`. The import must keep its ticks. The line I would add is an option `keepSelectionOverSearch` that leaves those two out of `resetKey`. With it, list 1 can use `ObjectList` too.
2. `EntityLink` always cuts its name to one line. I pass classes that let it wrap; a `wrap` option would be cleaner.

## Files changed outside "Yours"

- `IntegrationsPage.tsx` and `settings/OrgSettingsPage.tsx` with their tests: only the reading of the address (row 14).
- `lib/api/pax8Orders.ts`: page, size and search of the subscriptions. `organizations/pax8OrderUi.ts`: a quantity goes through the shared number formatter; the order editor uses it too.
- Mocks in the two `AccountingConnectionPanel*.test.tsx`.
- `devices/pageFilterFieldLabels.test.tsx`: the two new filter catalogs are listed, which that guard asks for.
- `lib/__tests__/baselines/no-handwritten-list-search.txt`: two entries less.
- Three pages of the docs: search, filter, row menu, "Target quantity", "Change link".

## Links that lead here

`/integrations#accounting`, `#quickbooks`, `#xero`, `#quickbooks-customers`, `#quickbooks-items`, `#xero-customers`, `#xero-items`, `#pax8`, `#distributors`, and `/settings/organizations/<id>#pax8` with and without `/<orderId>`. Each works as before and now also with the state of a list after `&`.

## Release note

The customer and item mappings of QuickBooks and Xero, the customers to import, and the Pax8 companies and subscriptions can now be searched, filtered and paged, and keep their place when you reload or go back. A filter shows the mappings that still need a decision, and a record you picked is kept while you search.

## Pull request text

Title: `feat(web): the customer mappings of accounting and Pax8 use the shared list`

```
## Summary

- The customer and item mappings of QuickBooks and Xero, the Pax8 companies and the two Pax8 subscription lists use the shared list: search, filters, pages and sort, kept in the address. "Customers to import" keeps its table and gets the shared search, sort, pager and states.
- Filters show what still needs a decision. A record that was picked but not confirmed, a typed target quantity and the ticks of the import stay over search, sort and page. A changed row stays where it is and shows its new state.
- "Sync now" of an accounting mapping waits for a decision and says so, as the server sends only what was decided. A quantity Pax8 did not report is shown as missing, not as 0.

The requests and ids each action sends were pinned by tests before the first page changed, and are the same.

## Linked Issues

Refs #14905

This is the part for the customer mappings of accounting and Pax8.

## Merge Danger

**Door:** two-way

**Blast radius:** the accounting and Pax8 mapping pages (a mapping decides who is billed)

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [ ] Other

## Testing

- [x] Existing tests pass (the affected ones, see below)
- [x] Added new tests
- [x] Manual testing (describe below)

- `npx vitest run <762 files>`: 762 of 762 files, 13726 tests passed, 1 todo. These are the changed folders, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/lib/api`, `src/locales`, and every web test that reads source from disk.
- `astro check`: 6765 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 67 passed, 0 failed, 0 skipped.
- Chromium at 390, 1024 and 1280 px, real pages with stubbed API answers: none of the lists pushes the page sideways, row actions stay visible.

### Not verified

- A real API, QuickBooks, Xero or Pax8.
- Dark theme and languages other than English in the browser.
- Playwright: no spec uses these controls, and none was run.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings: `OrgSettingsPage` only reads its address differently. No setting is added or moved; places configured before and after: the same.
- [x] UI coherence: lists on the integrations page and in the organization settings. Shared parts: `ObjectList`, `FilterBar`, `SearchBox`, `SortableTh`, `ListPager`, `EntityLink`, `MissingValue`, the shared states. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Two entries leave the baseline of hand-written searches. The import table stays, because the shared list drops ticks on a search.
- [x] No table for an operation on several devices is added.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MmU7ZXWeg1HdD5fy3e
```

## Review

Review run: in-session reviewer subagent. It read `git diff origin/fix/shared-parts-joined-5...HEAD` for correctness, silent failures and test adequacy, and ran nothing. It found no critical fault, and nothing wrong in the request bodies and ids.

- Fixed: `#distributors&...`; the late name search (row 6); the late refresh (row 5); "Sync now" (row 4); the answer for the organization before (row 13); rows kept in a filter came back when it was set again; "no companies yet" while they are still read; the lock for each company (row 9); two tests that claimed more than they checked.
- Not done: one small helper with a single caller stays as it is.
- The commits after the review (`cfaee1f6ef` and later) were not reviewed by a second reader.

## Checks

All on the final code of the branch (after the last code change only one sentence of the docs changed, before these `pre-pr` and wide runs ended).

| check | result |
|---|---|
| Web tests of the changed folders (`components/integrations`, `organizations`, `settings`, `lib/api`), `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads source from disk | 762 of 762 files, 13726 tests passed, 1 todo |
| Web files reading source from disk, in that number | 204 outside the named folders, all of them ran |
| eslint on the changed files | clean |
| `astro check` | 6765 files, 0 errors, 0 warnings, 511 hints |
| `pnpm pre-pr`, complete | 67 passed, 0 failed, 0 skipped |
| Docs search for the changed controls | three pages corrected |
| Chromium at 390, 1024, 1280 px with stubbed answers | no list pushes the page sideways; row actions stay in view |

## Seen red

- Characterization first: 29 tests of requests, offered actions and links, green on the old code. One expectation changed later on purpose: "Sync now" (row 4).
- List 1: 9 tests and 4 link tests. List 2: 11 of 12. List 3: 9 of 10. List 4: 6, and 1 link test. Each failed on the old page because the search, filter, pager, state or link was missing.
- After the review, the new tests ran against the sources before the fixes: 11 red. Nine for the reason they name; two only because the search box of the subscriptions has a new test id.
- The first wide run was red in 2 of 762 files: the filter catalogs were not listed, and the baseline had two entries too many. Both are fixed.
- The wrapping of long names (row 7) has no unit test: jsdom has no layout. It was seen wrong and then right in the browser.

## Refused calls

None that stopped the work. GitHub GraphQL is not available there, and nothing needed it.

## Not verified

- No run against a real API, a real QuickBooks, Xero or Pax8. The browser pass used made-up answers, English only, light theme only.
- No Playwright spec refers to these controls, so none was changed and none was run.
- The API checks and the whole web suite did not run; the API was not changed.
- The translations are mine; no native speaker read them.
