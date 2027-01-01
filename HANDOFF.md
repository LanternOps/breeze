| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Settings > Catalog items | CatalogItemsTab: own table, filters and pager | fixed | Server list: search, type, archived items, order and page in the address. Prices were already from the shared formatter (`formatMoney`) and still are. |
| 2 | Partner settings > Known guests | KnownGuestsSettings: every row at once, no search | fixed | Search, sort, pages, cards on a phone. The form and Remove only for a person who may write. |
| 3 | Organization settings > Customer domains | CustomerDomainsCard: table pushes sideways on a phone | fixed | `useSortedPages`, `SortableTh`, `ListPager`, cards, shared states. |
| 4 | Contracts > Currency mismatches | CurrencyMismatchesTab: read by cursor, no count | fixed | "Load more" stays; cards; says how many are shown and that there are more. No sort, since it would cover only what is loaded. |
| 5 | Organization > Service, and a contract | DeliverableTable: every row at once | fixed | Search, status filter, sort, pages in the browser. Both mounts checked: the Service tab and `ContractDeliverablesSection` (contract detail and editor). |
| 6 | Organization > Trust center > Access requests | TrustAccessSection: stops at 100 and says nothing | fixed, API and page | The route gets `limit`, `offset`, `total`, `search`, `sort`, `order`. See decision 1. |
| 7 | Device > Connections | DeviceNetworkConnections: every row in a 500 px box | fixed | Search by process, address and port; filters for protocol and state; "Reported ..." stays above the list. |

No finding was fixed already, and none was left out.

Branch: `fix/catalog-and-service-lists`, from `origin/fix/shared-parts-joined-5`. No pull request was opened, by instruction.

## What to look at in a browser (390 and 1280 px)

1. **Catalog items** (`/settings/catalog`). Data: more than 50 items, one bundle with components, one archived item, one item with prices in two currencies, one whose cost is in another currency. Open the bundle under its name. Archive an item on page 2: page, search and order stay. Press the Archived chip and restore it. Sign in with `catalog:read` only: no row menu, no Add item.
2. **Known guests** (Partner settings). Data: more than 50 guests. Search by part of an address or label. Remove one from a card at 390 px. With read permission only: no form, no Remove.
3. **Customer domains** (organization settings). Data: one verified and one unverified domain. At 390 px each domain is a card with its actions in view.
4. **Currency mismatches** (`/contracts#tab=currency-mismatches`). Data: more contracts than one page in a currency their organization no longer uses. The count text, "Load more", and the card links.
5. **Deliverables**. Data: one organization with more than 50 deliverables, on two contracts and on none. On the Service tab: the Contract column, search, a status filter, tick rows and reschedule. Deactivate from the row menu asks first. Then the same list on a contract's page and in its editor.
6. **Trust access requests** (organization > Trust center). Data: more than 50 requests in several states, one with a long purpose. Open requests come first. Approve is beside the menu; Deny, Resend and Revoke are in it. Search for a name: the address must not contain it.
7. **Device connections** (a device, Connections tab). Data: more than 50 connections. Search for a port, filter by state, sort by PID, press Refresh: the search stays. Open `#connections&connections.q=443` as a link.

Most worth viewing first: Catalog items with an open bundle at 390 px, the trust requests with a long purpose at 390 px, and the Service tab at 1024 px (most columns).

## Release note

Catalog items, service deliverables, trust page access requests and the network connections of a device can now be searched, filtered, sorted and paged, and every list in this group shows cards on a phone. Access requests to a trust page are no longer cut off at 100.

## Decisions for the owner

1. **Order of the access requests.** The brief says "open requests first, as today", but the order was newest first. The page now asks for open requests first (awaiting a decision, then awaiting mail confirmation, then the rest), newest first within each. A call without the new parameters answers as before. Recommend: keep.
2. **The search of the access requests is not in the address**, because people search by name and mail address. A link can therefore not carry that search; status, sort and page can. Recommend: keep.
3. **Row menus of the access requests are named by status and time**, not by the person, because the shared menu button repeats its label in a `title`. A screen reader hears the status and time. Recommend: add the line under "Shared parts" below, then name the person again.
4. **Deliverables: a Contract column in place of the headings per contract.** The list starts in the order of the contracts, those without one last. Ticking "all" now ticks the page (up to 200 rows), no longer every row. Recommend: keep.
5. **Deactivate a deliverable** asks in the shared window with the same text, no longer inside the row. Recommend: keep.
6. **Catalog: archived items are a filter chip** in place of the Active/Archived switch. Without the chip the list shows active items. Recommend: keep.
7. **Catalog: the contents of a bundle open under its name.** The shared list has one row per record and no second row below it. Recommend: keep.
8. **Known guests is not in the address.** The address of Partner settings names the open tab only, by an exact match, so a search there would close the tab. Recommend: keep until that page reads the address in parts.
9. **The "under agreement" mark on a contract replaces the whole address part after `#`**, so the search and filter of the deliverables on that page are reset by it. The reader of that mark is in `components/agreements`, which another worker has. Recommend: a follow-up that keeps the other keys. An open editor is not affected.

## Shared parts: what they lack

Nothing under `components/shared/**` was changed.

- `ActionMenu` (the row menu of `ObjectList`) puts its accessible label in `title` too. Line to add: a prop `noTitle?: boolean` that leaves `title` off the trigger, passed through by `ObjectList`. Used instead: a label without a name.
- `RowLayout` has no place for a full-width part below a row. Used instead: the bundle contents inside the name cell.

## Lists that are not `ObjectList`, and why

- Customer domains: short list in a card, as the brief allows.
- Known guests: decision 8. It uses the shared search box, sort heads, pager, cards and states.
- Currency mismatches: read by cursor, no total. It uses the shared cards and states.

## Links that lead here

- Catalog: the side bar, the settings search, the quote editor, billing connections, the invoice editor. All without keys.
- Connections: `#connections`, now also with `connections.q`, tested in `deviceConnectionsLink.test.ts`.
- Trust requests and deliverables: the tab of the organization record (`#trust`, `#service`), whose keys stand beside the new ones.
- Mails and the command palette name none of these lists with keys.

## Private note

None.

## Review

Review run: in-session reviewer subagent

It found no high-severity defect. Nine findings and five notes on tests:

| finding | what was done |
|---|---|
| The changed Playwright spec for gated trust access matched two elements (table and card) | fixed, scoped to the table; not run |
| A late save of a deliverable closed another open editor and lost typed text | fixed, tested |
| Search on a contract's page matched the contract's own name | fixed, tested |
| Retry on Known guests showed nothing while it ran | fixed, tested |
| A filter on a connection state no row has read as an unreadable filter | fixed, tested |
| The "under agreement" mark resets the list's keys | the editor no longer closes on Forward (fixed, tested); the reset itself is decision 9 |
| Currency report: an ended session read as "no mismatches" | fixed, tested |
| A trust request that is gone kept its row | fixed, tested |
| Known guests kept its form after a refused read | fixed, tested |
| Tests: late answer, search kept on re-read, state after Approve, page past the end, overlay of a saved row | the first four strengthened or added; the saved-row overlay with a read that began before the save has no test of its own |

## Checks

| check | result |
|---|---|
| `pnpm pre-pr`, after the last code change | 67 passed, 0 failed, 0 skipped (ESLint, the script contracts, type checks of api, web, shared and docs; web by `astro check`) |
| API type check in two halves | `tsconfig.src.json` passed by itself; `tsconfig.tests.json` passed inside `pre-pr` |
| API: `vitest run contract` | 296 files, 9716 passed, 3 skipped |
| API: `src/db/` | 201 files, 5551 passed |
| API: `src/routes/trustPage*`, `src/services/trustPage`, `src/utils/listSort` | 37 files, 546 passed |
| API with the test database: `trustAccessRequestPages.integration.test.ts` (new) | 5 passed |
| API with the test database: `trustAccessRequests.integration.test.ts` (calls the same service and route) | passed |
| Web: every test that reads source from disk, before the last push | 204 of 204 files, 4585 passed, 1 todo |
| Web: `components/devices` | 442 of 442 files, 7677 passed |
| Web: `components/settings` | 284 of 284 files, 4997 passed |
| Web: `components/{contracts,trustCenter,deliverables}`, `organizations/record` | 95 of 95 files, 1301 passed |
| Web: `components/shared` | 123 files, 1878 passed |
| Web: `src/lib/__tests__` | 61 files, 967 passed, 1 todo |
| Web: `src/lib/i18n` and `src/locales` | 56 files, 1143 passed |
| Web, after the last change of the filter fields | 11 files of the changed lists, 440 passed |

The groups settings, contracts, shared, `lib` and locales ran before the last two commits (filter fields from named factories, one type fix). The tests of the changed lists and the source-reading tests ran after the first of them; the source-reading tests and `components/devices` also after the second.

## Seen red on the old code

- Customer domains: 6 tests. Currency mismatches: 3. Known guests: 6 of 12. Deliverables: 6 new tests. Catalog items: 3 new tests. Trust access requests: 5 new tests. Device connections: 4.
- Several of these fail because the part they look for (a search box, a pager, a row by its new test id) did not exist.
- Not run against the old code: the tests added with the review fixes, and the API tests (the parameters did not exist).

## Refused calls

None. No GitHub write other than the pushes of the two branches was tried.

## Not verified

- Nothing was looked at in a browser. Layout at 390, 1024 and 1280 px follows from the shared parts and was read in code only.
- The two changed Playwright specs (`partner-settings-save-model.spec.ts`, `trust-center-gated.spec.ts`) were not run. The first lacked the press on the confirm button before this branch too.
- The whole web suite and the whole API unit suite were not run; CI does that.
- The translations were written by the author of the change and not read by native speakers.

## Pull request text

```
Catalog items, known guests, customer domains, deliverables and trust requests use the shared list

## Summary

- **Catalog items, service deliverables, trust page access requests and the network connections of a device** use the shared list: search, filters, sort and pages, kept in the address, cards on a phone, one row menu.
- **Known guests, customer domains and currency mismatches** keep their table and get the shared sort heads, pager, cards and states where they apply. Known guests can be searched. The currency report says how many contracts are shown and that there are more.
- `GET /:orgId/trust-page/access-requests` takes `limit`, `offset`, `search`, `sort` and `order` and answers with a `total`. A call without them answers as before. The page no longer stops at 100 requests and shows the open ones first.

Details:

- A bundle in the catalog opens its contents under its name. Archived items are a filter.
- The Service tab names the contract of a deliverable in a column, and the list starts in that order. Deactivate asks in the shared window.
- Names and mail addresses of people who ask for access stand neither in the address nor in a `title`.
- An action is offered only with the permission its route asks for.

## Linked Issues

Refs #15009, #14987, #14905

## Merge Danger

**Door:** two-way (no migration; the new parameters of the endpoint are optional)

**Blast radius:** seven lists in the web app, and one read endpoint of the trust page editor

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## UI statement (ui-coherence, section 6)

- **Page type:** list pages, and lists in a tab or card of a record. No new page.
- **Shared parts:** `ObjectList`, `FilterBar`, `SearchBox`, `ListPager`, `SortableTh`, `useSortedPages`, `ResponsiveTable` and its cards, `EntityLink`, `ConfirmDialog`, `StateRegion` with the shared states.
- **Hand-written tables, overlays, tab strips, search boxes or local formatters added:** 0.
- **New nouns in copy:** none.
- **Settings (rule 9):** no setting is added or moved. Places each concept is configured: unchanged.

## Testing

- [x] Existing tests pass (the suites below)
- [x] Added new tests
- [ ] Manual testing

| check | result |
|---|---|
| `pnpm pre-pr`, after the last code change | 67 passed, 0 failed, 0 skipped (ESLint, the script contracts, type checks of api, web, shared and docs; web by `astro check`) |
| API type check in two halves | `tsconfig.src.json` passed by itself; `tsconfig.tests.json` passed inside `pre-pr` |
| API: `vitest run contract` | 296 files, 9716 passed, 3 skipped |
| API: `src/db/` | 201 files, 5551 passed |
| API: `src/routes/trustPage*`, `src/services/trustPage`, `src/utils/listSort` | 37 files, 546 passed |
| API with the test database: `trustAccessRequestPages.integration.test.ts` (new) | 5 passed |
| API with the test database: `trustAccessRequests.integration.test.ts` (calls the same service and route) | passed |
| Web: every test that reads source from disk, before the last push | 204 of 204 files, 4585 passed, 1 todo |
| Web: `components/devices` | 442 of 442 files, 7677 passed |
| Web: `components/settings` | 284 of 284 files, 4997 passed |
| Web: `components/{contracts,trustCenter,deliverables}`, `organizations/record` | 95 of 95 files, 1301 passed |
| Web: `components/shared` | 123 files, 1878 passed |
| Web: `src/lib/__tests__` | 61 files, 967 passed, 1 todo |
| Web: `src/lib/i18n` and `src/locales` | 56 files, 1143 passed |
| Web, after the last change of the filter fields | 11 files of the changed lists, 440 passed |

### Not verified

- Not looked at in a browser.
- The changed Playwright specs `partner-settings-save-model.spec.ts` and `trust-center-gated.spec.ts` were not run.
- The whole web suite and the whole API unit suite are left to CI.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings statement above
- [x] UI statement above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbur3VH15w8zE1vy5U13
```
