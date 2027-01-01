# Handoff: invoices, quotes and contracts use the shared list

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | Invoices | Rule 13: list drawn by hand | fixed | `ObjectList` + `FilterBar`; its line is out of `no-handwritten-list-search.txt` |
| 2 | Quotes | Rule 13: list drawn by hand | fixed | as above; Duplicate stays a visible row action |
| 3 | Contracts | Rule 13: list drawn by hand | fixed | as above; Delete still counts only the ticked drafts |

None was fixed already, none needs the API, none was left.

- Branch: `fix/billing-lists-shared`, pushed. Tip: `b52273699d`. Base: `origin/main` `03408eb975`, merged before the last push.
- Pull request: none opened, as asked. No comment and no review request.

## What was asked for, and where it stands

- The three lists on `ObjectList` with `FilterBar` and the shared search: done.
- Baseline lines taken out first and the guard seen red, for each of the three files: done.
- Requests, actions per permission, bulk with a mixed selection, address keys, columns and currencies written down as tests that were green on the old code: done. `billing/shared/billingListsBehaviour.test.tsx`, 64 tests, was green on the old pages. Its test bodies have not changed since; only the test ids of a list's table, rows and tick boxes in its table of pages did.
- Old links open the same rows: done. `#status=`, `#from=`, `#to=` and, inside an organization's record, `<list>.status`, `.from`, `.to`, `.q`, `.sort` are still read. New links use `filters`, `q`, `sort`, `page`, `size`.
- Only sorts and filters that the server applies are offered: done. Anything else is refused with a reason.
- Sums never cross currencies, shared formatters: done, unchanged figures from the server's totals.
- Inside an organization's record (`lockedOrgId`): no organization column, and the keys of the record and of the other lists stay.
- One commit for each page: done, after one commit with the tests of the old behaviour, and followed by three small ones (findings of the review, filter-field factories, a baseline that got shorter).
- Size without the locale files: 46 files, +2,055 and -2,075 lines, tests included. By added lines that is under 3,000, by added and removed together it is over. All three pages were kept, because the result is no larger than the code before.

## Deviations (what a person will notice)

1. Pages with numbers take the place of "Load more". Ticks stay while paging, and the question before an action names every ticked record.
2. The first click on a sortable header now sorts ascending, also for invoices and quotes, which began descending. This is how the shared list works.
3. A record opens by its link or with Enter on the row. A click elsewhere in the row no longer opens it.
4. The list's own page now keeps its search, order, page and page size in the address too. Order and page size are remembered for each person.
5. The list request now names `limit` (50, the server's default). No other parameter of it is new.
6. The texts for "nothing matches" and "could not be loaded" are the shared ones. On an empty list the search and filters stay visible.
7. An issue date that does not exist, in a link to the invoice page itself: the list now holds and says that the filter cannot be read. Before, the page sent it to the server and showed the refusal. Inside a record it is left out, as before.
8. After an invoice action whose result is not known, the ticks are taken away, as the old re-read did.
9. Docs: the invoice page named an organization filter that the page does not have; corrected. Paging and the 50-record limit added for all three.

Removed because nothing uses them any more: `billing/bulk/BulkActionBar`, `billing/shared/SortableTh` (a re-export), `billing/shared/useRecordListAddress`, the hook `usePagedBillingList`, `writeHashFilters`, and the locale keys of the old boxes in all 8 languages.

## Release note

Invoices, quotes and contracts now use the same list as the rest of Breeze: choose columns, page through everything, keep records ticked across pages, and share a link to exactly the view you see. Before you issue, void, send, cancel or delete several at once, Breeze lists each record it will act on.

## Decisions for the owner

1. **Should money columns sort descending on the first click?** Left ascending, as in every shared list. Changing it needs an option in the shared list.
2. **Should the billing endpoints take a page number?** They only read on from a row, so the page list is built on top of that (`billing/shared/useCursorPages.ts`). Next and Previous are one request each. A jump to a far page is several, one after the other. A page parameter in the API would remove this.
3. **Known limit of that:** if the last record of the page before moves down the order between two clicks (for example, it was paid while the list is sorted by balance), the next page can skip records until the end of the list is reached; there the count does not fit and the list is read again from the top. The old "Load more" had the same gap. Only a page parameter closes it fully.

## What to look at in a browser

Widths 390, 1024 and 1280 for each.

1. `/billing/invoices`: tick one invoice on page 1, go to page 2, tick another, press Void. The question names both, with state and amount. Cancel.
2. `/billing/invoices#status=overdue&from=2026-01-01`: the Overdue card and the chip are on, the date is shown as a filter, and the rows are the same as in the old version.
3. Press the Drafts card: only drafts, and the chip is on. Take the chip off: all invoices.
4. `/billing/quotes`: Duplicate is visible at rest in every row, also at 390. Tick a quote with a zero total and press Send: the amount is marked.
5. `/contracts`: tick an active contract: no Delete. Tick a draft too: "Delete draft" appears and its question says that the other one is left.
6. An organization's record, Billing tab: filter contracts, then invoices. Both stay in the address, the open tab too, and a reload shows the same.
7. Switch the organization in the header while rows are ticked: rows, totals, ticks and an open question are gone at once.
8. An account without permission for one of the lists: only the denial is shown.

## For the next waves

- A list over an endpoint that only reads on from a row can use `billing/shared/useCursorPages.ts`.
- `billing/shared/useAskedRows.ts` with `AskedRecords.tsx` freezes the records of a bulk question, closes it on a switch of the organization and unticks what was done.
- Filter fields must come from a factory listed in `components/devices/pageFilterFieldLabels.test.tsx`; a file without `useTranslation` must write its keys with `billing:`.
- In the shared list, a re-read asked for with `refreshToken` while the list is still loading is not repeated (`shared/list/useListData.ts`). These pages make up for it in `useCursorPages.forget()`. Other lists may want it solved in the shared hook.

## Review

Review run: in-session reviewer subagent

It found no blocker and six points:

| Point | Result |
|---|---|
| An action that ends after a switch of the organization took away the new one's totals | fixed, test seen red |
| A cursor record that moved down the order cut the list short | fixed where the count shows it, test seen red; the rest is decision 3 |
| Ticked records were not named when the organizations could not be read | fixed, test seen red |
| A question came back when switching back to its organization | fixed, test seen red |
| The re-read after an action was lost while the list was loading | fixed in the billing reader, test seen red |
| Smaller changes | `#status=a,b` narrows nothing again, and ticks go after an unknown result; the sort direction is decision 1 |

It also named two weak tests; both were tightened.

## Checks

| Check | Result |
|---|---|
| Named suites, final commit | 610 of 610 files, 10,180 tests passed, 1 todo, 0 failed |
| Of these, tests that read the source from disk | all passed |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped |
| Lint | `eslint` on the changed web files, inside `pre-pr`: passed |
| `astro check`, web and docs | inside `pre-pr`: passed |
| Contract, integration, API typecheck | not run: nothing under `apps/api` or `packages/` changed |
| Whole web suite (3,323 test files), whole API suite | left to CI |

## Seen red

- `no-handwritten-list-search` for each of the three pages, after its baseline line was taken out and before the page was changed.
- 14 tests for the review findings, before the fixes.
- The unknown result of an invoice action: fix and test were written together, so the fix was taken out afterwards to see the test red, then put back.
- `humanizedKeyRegression`, because 13 removed texts were still in its baseline; the 13 lines are gone.
- `pageFilterFieldLabels` and `i18n/keyUsage` on the new files; fixed in `ee31a0707f`.

## Not verified

- The lists against a real API, and in a browser with real data.
- Playwright: `quote-contract-proposal.spec.ts` was adapted to the new list and not run.
- The rest of the web suite and the whole API suite are left to CI. Nothing under `apps/api` or `packages/` changed, so no contract or integration suite was run.
- The layout at 390, 1024 and 1280 px was checked with the real components and made-up data only, before the commits for the review; those did not touch the layout.

Refused calls: none.

## Pull request text

Invoices, quotes and contracts use the shared list

```
## Summary

The lists of invoices, quotes and contracts were tables of their own. They now use the shared `ObjectList` with `FilterBar` (rule 13 of `docs/agents/ui-coherence.md`): columns to choose, numbered pages, search, filters, order and ticks as in the other lists, cards on a phone, and the view in the address.

- **Same requests and actions.** The address, body and organization of the page's requests and of each action are the same; the list request now also names `limit`. Each action is offered for the same permission, and a mixed selection is still sent whole, so the server decides and the message counts what was skipped.
- **Old links open the same rows.** `#status=`, `#from=` and `#to=`, and the keys of a list inside an organization's record, are still read.
- **Nothing is offered that the server does not do.** One status, one first and one last issue date, and the orders the endpoints take. Any other filter is refused with a reason.
- **The question before a bulk action names each record**, also those ticked on another page, and sends exactly those.
- **After a switch of the organization** rows, totals, ticks and an open question are gone at once, and a late answer is dropped.
- Totals stay per currency and come from the server, as before.

The endpoints only read on from a row, so `billing/shared/useCursorPages.ts` builds numbered pages on top of that. It remembers the places already read and starts again from the top when the count or the rows show that the list moved.

### What a person will notice

- Page numbers in place of "Load more".
- The first click on a column sorts ascending; invoices and quotes began descending before.
- A record opens by its link or with Enter, no longer by a click anywhere in the row.

Parts that only these pages used are removed, with their texts in all 8 languages. The docs pages of the three lists are updated.

## Linked Issues

Refs #14987, #14905

The part that ships here is the three lists of invoices, quotes and contracts.

## Merge Danger

**Door:** two-way. Revert the PR; nothing is stored in a new form except a person's columns, order and page size for these lists.

**Blast radius:** the three billing lists, also inside an organization's record, and the bulk actions started from them.

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [x] Other: three pages move to the shared list

## Testing

- [x] Added new tests
- [x] Manual testing (the pages drawn with made-up data, see below)

- Named suites in one run on the final commit: 610 test files of 610 passed, 10,180 tests passed, 1 todo (`src/components/billing`, `contracts`, `shared`, `flows`, `audit`, `logs`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every web test that reads the source from disk, and the tests of the record and settings pages that mount these lists).
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped. It includes `eslint` on the changed web files and `astro check` for web and docs.

- `billingListsBehaviour.test.tsx` (64 tests) was green on the old pages first. Its test bodies are unchanged; only the test ids of table, rows and tick boxes moved.
- Each page's line was taken out of `no-handwritten-list-search.txt` and the guard seen red before the page was changed.
- The three pages were drawn in Chromium with made-up data at 390, 1024 and 1280 px: nothing pushes the page sideways.

Review run: in-session reviewer subagent

### Not verified

- The lists against a real API, and in a browser with real data.
- Playwright: `quote-contract-proposal.spec.ts` was adapted to the new list and not run.
- The rest of the web suite and the whole API suite are left to CI. Nothing under `apps/api` or `packages/` changed, so no contract or integration suite was run.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: none added or moved.
- [x] UI coherence: page type "list". Shared parts: `ObjectList`, `FilterBar`, `PageHeader`, `ConfirmDialog`, `Dialog`, `EmptyState`, `AccessDenied`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 3 tables and 3 search boxes.
- [x] No table that tracks an operation on several devices.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuqnSeXc53hWRMp1Cv1
```

## Round 2

Branch `fix/billing-lists-shared`, new tip `75c40581dc`: one commit on top of the first round. `main` was not merged, no pull request was opened.

| Point | Result | What changed | Seen red |
|---|---|---|---|
| 1. List ends too early inside one jump | fixed | `useCursorPages.ts`: every answer that was read on from a cursor is checked, not only the first after a remembered place | a new test with 200 records got 190 |
| 2. Void with an unknown result | fixed | `InvoicesPage.tsx`: the question closes together with the ticks. Issue and Delete close theirs before they send; the push to accounting asks nothing | the void window stayed open |
| 3. Drafts without a number | fixed | tick box and question say "Draft invoice" or "Draft quote" and the first 8 characters of the id; the link in the table is as it was | both pages: the names were the same |
| 4. "Sent" for an invoice that was issued only | fixed | one function, `invoiceStateLabel`, for the column and the question | the question said "Sent" |
| 5. Two bulk bars on a phone | fixed | `ObjectList` has the optional `bulkBarInList`; passed where `lockedOrgId` is set. Without it the bar's classes are exactly the former ones | the bar was docked to the window on all three pages, and the property did nothing in `BulkBar` and `ObjectList` |
| 6. Duplicate after a switch or after leaving | fixed | `QuotesPage.tsx`: it stays where the person is and says "Draft quote created"; after a switch the list is read again | switched, switched there and back, and left: each went to the new draft |

**Tests that claimed more than they checked**

- `billingListsBehaviour.test.tsx` now asks for `limit=50`. Seen red by taking `limit` out of the request.
- `sharedBillingLists.test.tsx`, an action that ends after a switch: it now checks the rows, the tick, the totals, and that the next question names only the new organization's record. Seen red twice: with the list no longer telling organizations apart, and with the late action unticking the wrong record.

**Added, green from the start because the behaviour was right:** an error in the middle of a jump and then Retry (in the page and in the reader), and a page number in the address on load.

**One existing test changed its case.** "Keeps void dialog open and preserves reason when bulk-void fails" answered with a bare 500. By the app's own rule (`lib/unknownOutcome.ts`) that is a result not known, so point 2 now closes the window there. The test uses a refusal with a code (409) instead, and the window still stays open with the reason.

**Checks**

| Check | Result |
|---|---|
| Suites of the first round, `src/components/organizations`, every web test that reads the source from disk | 656 of 656 files, 11,103 tests passed, 1 todo, 0 failed |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped |
| Lint and `astro check` | inside `pre-pr`: passed |
| Chromium, the real Billing tab with made-up data, ticks in contracts and invoices, at 390, 1024 and 1280 px | bars never overlap, each stays inside its section and can be pressed, no sideways overflow |

Not verified: a real API, Playwright specs, the rest of the web suite (left to CI). No new reviewer subagent ran in this round.

**To look at in a browser:** an organization's record, Billing tab, 390 px: tick two contracts and two invoices and scroll. Each bar sticks to the top while its own list is in view.

**Left as it is, for the owner**

- The create dialogs for a quote and an invoice also open the new record when their answer comes late. Only Duplicate was asked for.
- The button Duplicate on a quote without a number still has no number in its name for a screen reader.
- `InvoiceDetail.tsx` and `InvoiceWorkspace.tsx` hold their own copies of the "Issued" rule; they could use `invoiceStateLabel`.
- An unknown result on the quote and contract lists still shows as an error and keeps the ticks, as on `main`.

### Corrected pull request text

Title: Invoices, quotes and contracts use the shared list

```
## Summary

The lists of invoices, quotes and contracts were tables of their own. They now use the shared `ObjectList` with `FilterBar` (rule 13 of `docs/agents/ui-coherence.md`): columns to choose, numbered pages, search, filters, order and ticks as in the other lists, cards on a phone, and the view in the address.

- **Same requests and actions.** The address, body and organization of the page's requests and of each action are the same; the list request now also names `limit`. Each action is offered for the same permission, and a mixed selection is still sent whole, so the server decides and the message counts what was skipped.
- **Old links open the same rows.** `#status=`, `#from=` and `#to=`, and the keys of a list inside an organization's record, are still read.
- **Nothing is offered that the server does not do.** One status, one first and one last issue date, and the orders the endpoints take. Any other filter is refused with a reason.
- **The question before a bulk action names each record**, also those ticked on another page, and sends exactly those. A draft without a number is named by the start of its id, there and in its tick box. When the result of an invoice action is not known, the question closes and the ticks go, so that it is not sent twice.
- **After a switch of the organization** rows, totals, ticks and an open question are gone at once, and a late answer is dropped. A duplicate that is answered after that no longer opens the new draft; a message says that it was created.
- Totals stay per currency and come from the server, as before.

The endpoints only read on from a row, so `billing/shared/useCursorPages.ts` builds numbered pages on top of that. It remembers the places already read and starts again from the top when the count or the rows show that the list moved.

`ObjectList` has one new optional property, `bulkBarInList`. It keeps the bulk bar inside its list at every width. The three lists pass it inside an organization's record, where they stand below each other. No other list changes.

### What a person will notice

- Page numbers in place of "Load more".
- The first click on a column sorts ascending; invoices and quotes began descending before.
- A record opens by its link or with Enter, no longer by a click anywhere in the row.

Parts that only these pages used are removed, with their texts in all 8 languages. The docs pages of the three lists are updated.

## Linked Issues

Refs #14987, #14905

The part that ships here is the three lists of invoices, quotes and contracts.

## Merge Danger

**Door:** two-way. Revert the PR; nothing is stored in a new form except a person's columns, order and page size for these lists.

**Blast radius:** the three billing lists, also inside an organization's record, and the bulk actions started from them.

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling
- [x] Other: three pages move to the shared list

## Testing

- [x] Added new tests
- [x] Manual testing (the pages drawn with made-up data, see below)

- Named suites in one run on the final commit: 656 test files of 656 passed, 11,103 tests passed, 1 todo (`src/components/billing`, `contracts`, `shared`, `organizations`, `flows`, `audit`, `logs`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, every web test that reads the source from disk, and the settings page that mounts the contract list).
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped. It includes `eslint` on the changed web files and `astro check` for web and docs.
- `billingListsBehaviour.test.tsx` (64 tests) was green on the old pages first. Since then only the test ids of table, rows and tick boxes changed, and one assertion, which now asks for the `limit` that the new list names.
- Each page's line was taken out of `no-handwritten-list-search.txt` and the guard seen red before the page was changed.
- The three pages were drawn in Chromium with made-up data at 390, 1024 and 1280 px: nothing pushes the page sideways. The Billing tab of a record was drawn the same way with ticks in two lists: each bar stays in its own list.

Review run: in-session reviewer subagent

### Not verified

- The lists against a real API, and in a browser with real data.
- Playwright: `quote-contract-proposal.spec.ts` was adapted to the new list and not run.
- The rest of the web suite and the whole API suite are left to CI. Nothing under `apps/api` or `packages/` changed, so no contract or integration suite was run.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: none added or moved.
- [x] UI coherence: page type "list". Shared parts: `ObjectList`, `FilterBar`, `PageHeader`, `ConfirmDialog`, `Dialog`, `EmptyState`, `AccessDenied`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. Removed: 3 tables and 3 search boxes.
- [x] No table that tracks an operation on several devices.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
