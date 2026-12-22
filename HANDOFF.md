# Handoff: third round on #15031 (integrations, PSA, catalog, with #15014 and #15015)

Branch `fix/settings-true-results-integrations`, base `main`, not merged. It contains `origin/main`, #15014 and #15015 (which contains #15012) through merge commits, and merges after them. Those branches were not changed.

## Verdict per point

| # | Verdict |
|---|---|
| 1 | Done. A deferral or a rejected claim that replaces the mark of a row that waited for Resume sets `deadlineAt` to 24 hours from now in the same update. Postgres test with two reasons (another ticketing setting, unusable credentials): one ticket. Red before. |
| 2 | Done. The select compares with the later of the tick's time and `now()` of the database. The tests pass the real time of the tick; the one for a new company link was red for the same reason and is covered too. |
| 3 | Done in both panels. The markup field of the catalog panel stays blank too, and the note "Cost in ..." now also shows while the price is blank. |
| 4 | Done in both panels. In the catalog panel the box is undecided until the setting was read, and a choice of the user is always sent. |
| 5 | Done, with the parts and the behaviour of #15014's EC Express panel. A read after a failed connection test keeps unsaved edits. |
| 6 | Done. A list price or cost of 0 (or below) counts as no price; the automatic fill uses `markupApplies` and still fills in the cost. `priceFromMarkup` is unchanged. |

The product catalog page of the docs says when the start price stays blank.

## How each conflict was solved

| File | Solution |
|---|---|
| `GoogleWorkspaceIntegration` | #15014's card, read, Retry and organization per request; own organization gate and "Needs attention" on top. The own error branch and its keys are dropped. |
| `PsaConnectionsPage` | Both: #15014's guard for the edit form, the own tickets error and Pause text. |
| `BillingRatesTab` | Both: #15014's archive dialog, the own note when work types were not read. |
| `TdSynnexEcExpressPanel` | #15014's error with Retry and saving of changed credentials only; the own start price. |
| `catalogService.ts`, catalog route and validator | Both: #15015's ranked search and `hasMore`, the own numbered pages, with one search condition. |
| `QuoteBlockCard`, `QuoteEditor` | #15015's catalog status with Retry; the own markup note. |
| `Pax8ProductLookup` | Both: #15015's failed prices with Retry, the own start price. |
| Tests | Both sides stay; #15014's failure tests for Google Workspace carry the stricter own assertions. |
| Locales (8) | Merged key by key; where both changed one text, #15014's or #15015's. One key that nothing uses any more is removed. |
| `next-release-draft.md` | As on `main`; the lines are below. |
| `docsIndex.json` | Regenerated. |

## Checks

| Check | Result |
|---|---|
| Integration suites on Postgres and Redis (ticketing, connection health, variables, catalog, and those of #15014 and #15015) | 204 passed (14 files) |
| API: ticketing, TD SYNNEX, Pax8, catalog, quotes, invoices, contracts, billing, variables, organizations | 7015 passed, 1 failed (266 files): the raster comparison in `quotePdf.classicRegression.test.ts`, which fails with the same difference on #15017, where no PDF file changes |
| Web: `src/lib/__tests__`, locales, settings, billing, integrations, PSA, catalog, `src/lib/api` | 8386 passed, 1 todo (553 files) |
| `npx vitest run contract` in `apps/api` | 9464 passed, 3 skipped (284 files) |
| `npx eslint` on every changed web and API file | no errors |
| `pnpm pre-pr` | 60 of 61 steps passed; `typecheck @breeze/api` was killed for lack of memory |

The API type check of all tests did not finish for lack of memory, so it is **not** claimed here. The API sources (`tsc --build tsconfig.src.json`) and the 63 API test files that differ from `main` were type checked on their own: no errors.

After these runs `main` was merged once more (#15011) and one test file got a missing prop. Then ran again: the web suites with reports and AI agents added (9340 passed, 1 todo, 651 files), the API contract and report suites (11248 passed, 3 skipped, 371 files), the type checks and `pnpm pre-pr`. The integration suites were not repeated after that merge.

`@strix-security review` was requested after the last push.

## Not verified

- `main` has moved by three commits since; they merge without a conflict and are not in the branch.
- No page was opened in a browser.
- The vendors were stand-ins in every test.
- The two cases in `queue.heldContext.test.ts` that load the whole module first can exceed their 5-second limit when that file runs alone here; with a longer limit all 6 pass. The file is not changed.
- The new tests were not run again on the sources of `main` after the merges; those counts in the pull request body are from before and say so.

## Decisions for the owner

- When the partner's currency could not be read and the feed names one, the start price stays blank, because the two cannot be compared.

## Release note

- **Google Workspace shows when its connection stopped working.** The page showed "Active" for every stored connection. It now shows **Needs attention** with the reason when the regular check of the connection failed. With all organizations selected, the page asks for an organization instead of offering a form that could not be saved. API: `GET /google/connection` also returns `lastProbeStatus`, `lastProbeError` and `lastProbeAt`.
- **The Pax8 page lists every subscription.** It showed the first 100 and, with an organization selected, only that organization's. It now has a search, pages and a count over all subscriptions of the partner, and says when they could not be loaded. API: `GET /pax8/subscriptions` accepts `search` and `page` and returns `pagination`.
- **Connection health says what it covers.** "All connections are healthy" now reads "No problems in the connections you can see".
- **Backup providers: one failed customer list no longer hides the others.** Each connection shows its own customers, or its own error with **Retry**.
- **Microsoft 365: Retest reports the result.** A retest of the read-only connection that ends with a connection that still needs attention says so, instead of "Connection retest completed."
- **EDR: every device can be linked to an endpoint.** The list for linking an endpoint held the first 200 devices of the organization. Linking now opens a picker that searches all of them.
- **PSA: Pause stops new alert tickets.** Pausing a PSA connection changed only its label. It now stops new alert tickets until **Resume**; tickets that already exist are still updated and closed, and the connection test and company import still work. After **Resume**, alerts from the pause that are still open and inside the look-back window get their tickets, and tickets that were already waiting are tried again with a new 24-hour window, also when something else delays them first. A chosen pause is not shown as a fault in Connection health. **Before you upgrade, check for partner-wide PSA connections that already read Paused:** they stop creating alert tickets with this release; choose **Resume** on those that should go on. The page also says when alert tickets could not be loaded, and when a passed test left alert tickets paused. API: the alert ticket status can answer the new reason `connection_paused`.
- **Access reviews say who reviews whom.** A review has one reviewer, so the form offers one choice, with yourself as the stated default. The choice "Scope", which changed nothing, is gone; the form says whose access the review covers. A failed message to the reviewer stays on screen, and a refused **Complete** shows the reason.
- **Billing settings name the field that is wrong.** On Payments every wrong value gave one message about days and a cap amount; each field now has its own. When the work types cannot be read, the table of rates says so, with **Retry**.
- **The product catalog searches all items, and imports follow the billing defaults.** Search, type filter, sorting and pages now cover the whole catalog; they covered its first 200 items. The import windows for TD SYNNEX and Pax8, and the same lookups in the quote editor, start from your cost plus the **Default markup**, or from the list price when the cost is 0 or missing. The price stays blank when the distributor sends no price or a price of 0, and when its currency does not match the one you sell in. Start prices are rounded to the currency's minor unit. The automatic fill of a quote line sets no price for an estimated cost of 0. A TD SYNNEX import, also from a quote, follows **Auto-tax hardware items**; The server decides when the page could not read that setting. API: `taxable` is optional in both TD SYNNEX imports. When the default markup cannot be read, the lookups in the quote editor and in the catalog windows say so. When the TD SYNNEX catalog settings cannot be read, the page shows the error with **Retry** instead of an empty form. When the prices per organization of an item cannot be read, the editor says so with **Retry** instead of "every organization is billed the base price". API: `GET /catalog` accepts `page`, `sort` and `dir` and then returns `pagination`, `search` also matches the SKU, and bundle components carry `componentName`.
- **Deleting a variable names the scripts that use it.** The question lists them before anything is deleted. When the variables cannot be read, the page shows only the error with **Retry**, and never the variables of the customer selected before. API: new `GET /tenant-variables/{id}/usage`.
- **The Users page says whose users it lists.** The heading reads "Partner staff" for a partner session, whichever customer is selected, and "Organization users" for an organization.
