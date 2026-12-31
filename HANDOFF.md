# Handoff: Pax8 whole lists

- Branch: `fix/pax8-whole-lists` (from `origin/main`). **No pull request opened**, as the brief asks; the text is below.
- Refs #15009, #14920. No migration.

## What the brief asked for, and where it stands

| Asked | State |
|---|---|
| Orders: `page`, `limit` with a bound, `total` with the same conditions, order by time and id | Done. `limit` 1 to 100, `page` 1 to 100000, anything else is a 400 |
| Orders without the new parameters answer as before | Done (tested) |
| Products: `search` over name, product name and SKU, wildcards escaped, `page`, `limit`, `total` | Done, with `escapeLike` from `utils/sql.ts`. Both SKUs are searched: the catalog's and the vendor's |
| The product picker asks the server with the text and does not load everything | Done: `Pax8ProductPicker` on the shared `OrgCombobox` |
| A chosen item that is not on the first page shows its name | Done, in the picker and on the lines of an order (`productIds`, see deviations) |
| Subscriptions: use the pages and total that exist | `ContractPax8Drawer`, the organization tab and `Pax8Integration` did this on `main` already |
| Who may call each route, and the limit to the caller's organizations | Unchanged, and tested for the new parameters |
| A later page that cannot be read says so and keeps what is there | Done for orders, products and `Pax8Integration`. The other two subscription lists did it already |
| A changed search starts at page one; a late answer does not replace a newer one | Done, tested in each place |
| The sentences that say a list is cut | Removed (`pax8.orders.shown`, `pax8.products.shown`) |
| Texts in all eight locales | Done: three new texts, the others are shared ones that existed |

## Deviations

1. `LinkSubscriptionPicker.tsx` is not changed: it reads none of the three lists. It reads contracts (see "Decisions").
2. `ContractPax8Drawer.tsx` is not changed: `main` already has its pages, its failed page and its late answer, with tests.
3. The paged reads are new functions (`listPax8OrdersPage`, `listPax8ProductsPage`) beside the old ones, so that the callers without a page keep their answer.
4. `GET /pax8/products` also takes `productIds` (at most 100). The brief does not name it; without it a line of an order whose product is not on the first page would show an id.
5. The shared `OrgCombobox` got an optional "Load more" (`onMore`), and now scrolls the option that the arrow keys reach into view. The second also helps its other users.
6. Orders have numbered pages of 50 with the shared `ListPager`, without a choice of page size, as the subscriptions in `Pax8Integration` have. The page number is not in the URL: the hash of this tab holds the open order.
7. Two lines of the API reference in `apps/docs` now name the new parameters.

## Checks

| Check | Result |
|---|---|
| API unit: `pax8OrderService`, `routes/pax8*`, `aiToolsPax8*` | 6 files, 326 tests passed |
| Integration, real Postgres as `breeze_app`: `pax8WholeLists` (new: 130 orders, 230 products), `pax8OrdersPartnerRls` | 2 files, 12 tests passed |
| API contract tests (`npx vitest run contract`) | 292 files, 9651 passed, 3 skipped. Run before the last commit, which changes only `apps/web` |
| Web: the changed parts, `Pax8*`, `ContractPax8Drawer`, `OrgCombobox`, `PreviewFeaturesAdmin` | 11 files, 170 tests passed |
| Web: other tests that use `OrgCombobox`, the quote pages or the organization page | 33 files, 621 tests passed |
| Web guards: `src/lib/__tests__`, `src/lib/i18n`, `components/shared/list` | 97 files, 1660 passed, 1 todo |
| `pnpm pre-pr` | 63 passed, **1 failed**: `typecheck @breeze/api` ran out of memory. ESLint (API, web) and the typechecks of web and docs passed |
| API typecheck, source half (`tsconfig.src.json`) | passed |
| API typecheck, test half | **not completed**, out of memory twice; left to CI. The three changed test files alone, against the built source half: passed |

## Seen red

- Before the server change: 14 new route and service tests failed (no such function, no `pagination`, 200 instead of 400).
- Before the web change: 13 new or changed web tests failed (no such element or parameter), and the test file of the picker could not load its component.
- Integration: with the wildcard escape removed and the order count made without its conditions, both new tests failed (135 instead of 130 orders; `%` found every product). Restored afterwards.
- Late answers: with each guard removed, 4 tests failed (orders, subscriptions of the organization tab, product picker, `Pax8Integration`). Restored afterwards.
- Reviewer findings: 4 new tests failed before their fixes.
- Green from the start, because the behaviour was right already: the test that a 403 keeps no rows, and the test of a late order after another one was opened. The second was not seen red.

## Review summary

Review run: in-session reviewer subagent. No high finding, three medium, four low.

- Fixed: Enter right after opening the picker took the choice away; the arrow keys left the visible part of the list; after a failed page of subscriptions a row action read the failed page, not the shown one; focus was lost after a Retry in the organization tab.
- Not changed: Enter in the picker before an answer closes it with the present choice (as in the quote picker); the page number is not in the URL (deviation 6); the order waits for the names of its products (the tab waited for the product list before, too).

## Not verified

- Not opened in a browser, and not tried against a real Pax8 account.
- The whole API and web unit suites and the full integration run: left to CI.
- The translations were written by the agent, not checked by a native speaker.

## Refused calls

None.

## Decisions for the owner

1. The contract list in `LinkSubscriptionPicker` reads one page of contracts. `lib/listAllContracts.ts` reads them all. Should that be changed too? Left alone: it is not one of the three lists, and another pull request is open in that folder.
2. The assistant's `search_pax8_products` still filters the first 200 products, and its order list is the newest 100. `listPax8ProductsPage` could serve it. Left alone: the brief names the web only.

## Pull request text

Title: `fix(pax8): every order, product and subscription can be reached`

```markdown
Refs #15009, #14920

The Pax8 part of an organization stopped at 100 orders and 200 products, and the rest could not be opened. Now every one can be.

**Server**
- `GET /pax8/orders` takes `page` and `limit` (at most 100) and then answers with `pagination.total`, counted with the same conditions. Order: time, then id.
- `GET /pax8/products` takes `search` (name, Pax8 product name, both SKUs; `%` and `_` are taken as typed), `productIds`, `page` and `limit`, with the same total.
- Without these parameters both answers are what they were. Permissions, scope and the limit to the caller's organizations are the same for a page.

**Web**
- Orders of an organization have numbered pages (`ListPager`).
- The product of an order is chosen in a picker that searches on the server and reads more on request (`OrgCombobox`, which got an optional "Load more"). The choice keeps its name when it is not among the products read, and so do the lines of an order.
- A page that cannot be read says so, with Retry, and what is shown stays. This now also holds for the subscriptions on the integration page. A late answer never replaces a newer one.
- The sentences that said the lists are cut are gone.

**UI coherence:** no new page. Shared parts: `ListPager`, `OrgCombobox`, `ReadFailed`, `StateRegion`. Hand-written lists, search boxes and overlays: none added, one native select removed.

**Settings:** none added.

## Evidence
| Check | Result |
|---|---|
| API unit: `pax8OrderService`, `routes/pax8*`, `aiToolsPax8*` | 6 files, 326 tests passed |
| Integration, real Postgres as `breeze_app`: `pax8WholeLists` (new: 130 orders, 230 products), `pax8OrdersPartnerRls` | 2 files, 12 tests passed |
| API contract tests (`npx vitest run contract`) | 292 files, 9651 passed, 3 skipped. Run before the last commit, which changes only `apps/web` |
| Web: the changed parts, `Pax8*`, `ContractPax8Drawer`, `OrgCombobox`, `PreviewFeaturesAdmin` | 11 files, 170 tests passed |
| Web: other tests that use `OrgCombobox`, the quote pages or the organization page | 33 files, 621 tests passed |
| Web guards: `src/lib/__tests__`, `src/lib/i18n`, `components/shared/list` | 97 files, 1660 passed, 1 todo |
| `pnpm pre-pr` | 63 passed, **1 failed**: `typecheck @breeze/api` ran out of memory. ESLint (API, web) and the typechecks of web and docs passed |
| API typecheck, source half (`tsconfig.src.json`) | passed |
| API typecheck, test half | **not completed**, out of memory twice; left to CI. The three changed test files alone, against the built source half: passed |

New tests were seen failing first. The integration tests also fail when the wildcard escape or the conditions of the count are removed, and the web tests fail when a guard against late answers is removed.

## Not verified
- Not opened in a browser, and not tried against a real Pax8 account.
- The whole API and web unit suites and the full integration run are left to CI, and so is the typecheck of the API tests as a whole.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Release note

Pax8: all orders of an organization can be opened, page by page, and the product for an order is found with a search over the whole mapped catalog instead of the first 200 products.
