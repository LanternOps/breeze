# HANDOFF: order, totals and names that only the server can give

Branch `fix/settings-lists-from-the-server`, from `origin/fix/shared-parts-joined-13`. `origin/main` was not merged.
PR number and URL: none, as the brief asks. The finished text is under "Pull request text".

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Integrations → Distributors → Pax8, subscriptions | the server had one order only | fixed | product, company, quantity; the order covers every page |
| 1 | same | Pax8 status and last seen were not shown, so they could not be sorted | fixed | two optional columns, off at first, in the column menu |
| 1 | same | unit cost, organization, observation have no order | left | see "Decisions for the owner" |
| 1 | Organization → Pax8, subscriptions (`organizations/Pax8OrgSubscriptionList.tsx`) | reads the same route | left: changed elsewhere | may send `sort` and `order` now |
| 1 | contract drawer (`contracts/ContractPax8Drawer.tsx`) | reads the same route, all pages of one organization | left | not one of the named pages; its request is unchanged |
| 2 | Integrations → Distributors → Pax8, subscriptions | leaves subscriptions of unmapped companies out without a word | fixed | a line with the number, **Show them**, and an "Unmapped" filter |
| 2 | same | "No subscriptions yet" although only unmapped ones exist | fixed | the empty list has its own words then |
| 3 | Catalog → items | no order by type, SKU, cost | fixed | |
| 4 | Partner settings, list behind a count (panel and drawer) | does not say how many of all it shows | fixed | "n of m organizations"; the total comes from the server |
| 4 | same | cannot be searched | fixed | the box shows only when the list has more than one page |
| 5 | Integrations, connection health | the recently resolved list is cut without a word | fixed | same words as the open problems; visible while the section is closed |
| 6 | Pax8 order from a quote, server | the answer has no quote number | fixed | `sourceQuoteNumber` in the list, the page and the detail |
| 6 | Organization → Pax8 → order (`organizations/Pax8OrderBuilder.tsx:259`) | does not show the number | left: changed elsewhere | lines to add are below |
| 7 | Settings → AI agents, the editor | "Edit agent" and "Cancel" for a person who may only read | fixed | "View agent" and "Close" |
| 7 | Settings → AI agents, the row | button says "Edit" to a reader | was fixed already | `settings/AiAgentsPage.tsx:988` |
| 7 | Organization settings, General | the read-only note stands under the first locked cards | fixed | once, above the first card |
| 7 | every form in `PermissionFieldset`, and the AI agent editor | a locked text field looks like an open one | fixed | one rule, `locked-fields` in `globals.css` |
| – | `HuntressIntegration`, webhooks, EDR, TD SYNNEX, `routes/orgs.ts`, `routes/psa.ts`, `components/shared/**` | | left: changed elsewhere | not touched |

Per point: 1 **closed** · 2 **closed** · 3 **closed** · 4 **closed** · 5 **closed** · 6 **open** (the page that shows the order is changed elsewhere) · 7 **closed**.

### Lines to add for point 6

In `apps/web/src/lib/api/pax8Orders.ts`, interface `Pax8Order`, after `sourceQuoteId`:

```ts
  /** Absent from an older server; null when the quote is gone. */
  sourceQuoteNumber?: string | null;
```

In `apps/web/src/components/organizations/Pax8OrderBuilder.tsx:259`, after the words of `quoteSource`:

```tsx
{order.source === 'quote' && order.sourceQuoteId && order.sourceQuoteNumber && (
  <> <EntityLink kind="quote" id={can('quotes', 'read') ? order.sourceQuoteId : ''} name={order.sourceQuoteNumber} /></>
)}
```

`can` is from `usePermissions()`. With an empty `id` the part shows the number without a link.

## Deviations from the brief

1. The brief says both "web only, nothing under `apps/api` or `packages`" and names server points with their files. I followed the list of files.
2. The name of the branch in the brief was used, not the default one of the session.
3. The quote number has no page yet (point 6).
4. Two columns were added to the subscription list, off at first. Without a column, status and last seen would have had no header to press.
5. One sentence was added to `apps/docs/.../distributor-integrations.mdx` and one to `apps/web/DESIGN.md`.
6. `components/devices/pageFilterFieldLabels.test.tsx` was changed by two lines, although that folder is off limits. It is the register that every filter field must stand in.
7. The contract tests ran before the last edit of `routes/pax8.ts`, which names the order also when there is no connection. The tests of that route, unit and integration, and the typecheck ran after it.

## How cost is decided

Cost is compared only between items whose cost is in the partner's own currency, as the margin is. An item without a cost, or with one in another currency, comes last in both directions. So "no comparable cost" and "no cost" stand together at the end. The list still shows each cost in its own currency. An empty SKU counts as no SKU. Type is ordered by its stored name, not by its translated label.

## With an older server

- **Pax8 subscriptions:** it ignores `sort`. The new server names the order it used. When that is missing, the list says that the order was refused, shows the server's own order, and offers no header to press from then on. Without `unmappedTotal` there is no line about what is left out. The "Unmapped" filter works, because the older server knows it.
- **Catalog:** it refuses the three new orders with 400. The list says so, goes back to the order by name and stops offering the three. Name, price and margin stay.
- **List behind a setting:** without `total` there is no "n of m" and no search. Paging works as before.
- **Connection health:** it has answered `truncated` all along.
- **Pax8 order:** the field is missing; no page reads it yet.

## Look at in a browser

Most worth a look: items 1, 3 and 7.

1. **Pax8 subscriptions, order.** Needs a connection with more than 50 subscriptions. Integrations → Distributors → Pax8. Press "Pax8 reported" twice, go to page 2. The order goes on over the pages; rows without a quantity are last both times. Turn on the columns "Pax8 status" and "Last seen".
2. **Pax8 subscriptions, left out.** Needs companies with and without an organization. Read the line above the list and press **Show them**. The pager names the same number. Search first, then press: the search stays. Look at the filter bar at 390, 1024 and 1280 pixels.
3. **Catalog.** Needs items with a cost in two currencies, one without a cost and one without an SKU. Sort by type, SKU and cost both ways.
4. **Partner settings, a count.** Needs more than 50 organizations that override one setting. Press the count: "50 of n organizations". Search for a name, clear it, press **Load more**. Also on a narrow window, where the list opens in a drawer.
5. **Connection health.** Needs more than 500 recently resolved incidents, or an answer with `truncated: true`.
6. **AI agents** as a person with `ai_agents:read` only. Open an agent: the title is "View agent", the button "Close".
7. **Organization settings → General** as a person without `organizations:write`, light and dark: one note at the top, muted fields under it. Then any other settings form as the same person.

## What the next waves must know

- `locked-fields` marks text fields, selects and text areas that are disabled inside it. Use `lockedFields(allowed)` from `settings/PermissionFieldset.tsx` where a form locks its fields without that part. It wins over a field's own `disabled:opacity-*`.
- A list whose server may ignore a sort can reject with `{ kind: 'invalid', refused: 'sort' }`. Turn `sortAllowed` off only after the list has fallen back, or the message is skipped.
- `GET /pax8/subscriptions` echoes `sort` and `order`. `unmappedTotal` is absent with `orgId`, with `unmappedOnly`, and where nothing is left out.
- No shared part under `components/shared` was missing anything.

## Decisions for the owner

1. **Unit cost of Pax8 subscriptions has no order.** One list can hold several currencies. Recommendation: leave it, or order within the partner's currency as the catalog does.
2. **The organization of a subscription has no order.** Its name is known to the page, not to that route's answer. Recommendation: leave it; the company, which has an order, stands beside it.
3. **Pax8 status and last seen are off at first.** Recommendation: keep it so; the table is wide already.
4. **The type of a catalog item is ordered by its stored name.** With translated labels the order can look odd. Recommendation: accept; the groups stay together.

## Release note

Technicians can sort Pax8 subscriptions and catalog items by more columns over all pages, and see how many Pax8 subscriptions belong to companies that are not mapped yet. Settings that you may only read now look locked and say so once.

One private note for the orchestrator: `apps/api/src/routes/pax8.ts`

## Checks

See the table in the pull request text. Also:

- **Integration tests:** all 11 files passed on the finished server code but for the last edit of `routes/pax8.ts`. The 8 Pax8 files ran again after it: 58 passed.
- **Web tests that read source from disk:** 205 files, all in both runs.
- **The one failure in the web run:** the filter field of the Pax8 subscriptions was not built by a listed factory. Fixed, and the test is green.
- **Docs:** searched for the changed controls. Nothing was wrong; one sentence was added.
- **Playwright specs:** searched. `partner-settings-save-model.spec.ts` uses the list behind a setting; its test ids are the same. Nothing was adapted and nothing was run.

### Seen red first

- Server: 9 integration tests. The order was not applied, an unknown name got 200, and `unmappedTotal`, `total`, the search and `sourceQuoteNumber` were missing.
- Web: 31 tests before the change, some of them only because an earlier test in the same file had failed. Headers, count line, "n of m", search, truncation note, "View agent", the single note and the locked look were missing.
- After the review: 7 tests, some of them again only because of an earlier one in the file: for an unknown order in the address, the message of the fallback, the space in the search box, the announcement of an empty search, and the locked look of the two fields in the first card.
- Not seen red: the unit tests of the API, which were adapted after the code. The new orders behind them were seen red on the real database. "An older server" for the Pax8 list passed before the change too, because no order was sent then; its part about the message was seen red.

Review run: in-session reviewer subagent. One medium and six low points. Fixed: an unknown order in a link left the Pax8 list on an error; the search box dropped a space while typing; the answer without a connection did not name the order; the fallback with an older server said nothing; the filter bar had lost its width rule; two locked fields on General had another look; an empty search was not announced. Left: with an older server the pressed header goes away, and the keyboard focus with it.

### Refused calls

None.

### Not verified

- Nothing was looked at in a running app, and no layout at 390, 1024 or 1280 pixels. The locked look was checked in Chromium on a page with the compiled stylesheet, light and dark.
- No Playwright spec was run.
- Left to CI: the whole API unit suite, the whole web suite, the other integration tests, E2E.
- The translations were written by me and read by nobody else.

## Pull request text

```
fix: order, totals and names that only the server can give, for the Pax8, catalog and partner-setting lists

## Summary

- **Pax8 subscriptions:** sorting by product, company, quantity, Pax8 status or last seen covers every page. The list also says how many subscriptions belong to companies without a Breeze organization. **Show them** lists exactly those.
- **Product catalog:** items can be sorted by type, SKU and cost. Costs are compared in the partner's currency only. An item without a value comes last in both directions.
- **Organizations behind a partner-setting count:** the list says "50 of 120 organizations" and can be searched by name when it has more than one page.
- **Connection health:** the recently resolved list says "Showing the first 500" when there are more, as the open problems do.
- **Pax8 orders from a quote:** the server's answer now has the number of the quote.
- **Forms that a person may only read:** an AI agent opens as "View agent" with "Close". The General tab of the organization settings says once, above the first card, that nothing can be changed. Locked text fields have a muted background.

## Linked Issues

Refs #15009, #14905

Shipped: the points above. Not shipped: showing the quote number on the Pax8 order page (`components/organizations/Pax8OrderBuilder.tsx`), which is being changed elsewhere.

## Merge Danger

**Door:** two-way. There is no migration; new query parameters and answer fields are optional.

**Blast radius:** four lists, the order read of Pax8, and the look of locked text fields on settings pages.

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## How it works

- `GET /pax8/subscriptions` takes `sort` and `order` through `utils/listSort.ts`, with the id last. An unknown name is refused with 400. Without them the order is as before. The answer names the order it used, and has `unmappedTotal` where it leaves subscriptions of unmapped companies out. The count uses the same search as the list it opens.
- `GET /catalog` takes three more names for `sort`: `type`, `sku`, `cost`.
- `GET /orgs/partners/me/settings-inheritance/orgs` takes `search` and answers `total`. The cursor is unchanged.
- The Pax8 order reads give `sourceQuoteNumber`, from one join on the quote of the order's own partner and organization.
- **Older server:** the web claims no order and no total that the answer does not show. Pax8 and the catalog say that the order was refused, fall back to their own order and stop offering it. The setting list shows neither a total nor a search.

## Settings (rule 9)

This adds no setting. The number of places where a setting is configured is the same before and after.

## UI coherence

The pages are existing lists and forms. Shared parts used: `ObjectList`, `FilterBar`, `SearchBox`, `ReadOnlyNote`, `PermissionFieldset`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Testing

- [x] Added new tests
- [ ] Existing tests pass: the sets below, not the whole suites
- [ ] Manual testing

| Command | Result |
|---|---|
| API tests beside the changed files | 30 files, 827 passed |
| `cd apps/api && npx vitest run contract` | 296 files, 9,716 passed, 3 skipped |
| Integration tests of the same routes, real database | 11 files, 117 passed |
| `npx tsc --build tsconfig.src.json`, then `tsconfig.tests.json` | both pass |
| `packages/shared`: catalog validators and setting catalog | 2 files, 62 passed |
| Web: integrations, settings, shared, `lib/api`, `lib/i18n`, `lib/__tests__`, `locales`, `styles`, and every test that reads source files | 737 files, 13,270 passed, 1 todo, 1 failed; the failure is fixed |
| Web, after that fix: integrations and every test that reads source files | 266 of 266 files, 5,841 passed, 1 todo |
| `pnpm pre-pr` (lint, all typechecks, `astro check`) | 68 passed, 0 failed |

Each new order has a test in both directions, with equal values over two pages, without a value, and with an unknown name. The orders are tested on a real database; the unknown catalog name is a unit test.

Review run: in-session reviewer subagent. It found one medium and six low points. Six are fixed; of the last one, the silent fallback is fixed and the lost keyboard focus with an older server is left.

## Not verified

- Nothing was looked at in a running app. The look of locked fields was checked in Chromium on a page with the compiled stylesheet, light and dark.
- No Playwright spec was run. None uses a control that was renamed.
- Layout at 390, 1024 and 1280 pixels.

Left to CI: the whole API unit suite, the whole web suite, the other integration tests, and E2E.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Settings rule 9: see above
- [x] UI coherence: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiSGrizk2TidHGy1w4
```

## Round 2

On `fix/settings-lists-from-the-server`, commit `14df223813`. No other branch was merged and no pull request was opened. This handoff branch holds the code of round 1; the code of round 2 is on the work branch only.

### Per point

1. **Pax8, the line about what is left out: closed.** It shows only while the rows are of the present search and filter (`rowsCurrent` of the list). It is gone from the first key of a new search until its answer, and after that search failed. I did not use `rowsSettled`: it is also false while another page or order of the same search loads, the number is right then, and the table would jump at every press on a header. Seen red: the line stood beside the new search.
2. **The search in the list behind a setting: closed.** It is kept beside what is chosen. A save reads the list again for the same search and the box keeps the focus; the change between panel and drawer keeps it both ways. Another setting, and another count of the same setting, starts with an empty one. Seen red: after a save and after the change of width the list was read without the search. Not seen red: "another setting starts empty" was true before as well; the test guards it.
3. **"51 of 50": closed.** After each further page the rows are compared with the newest total. When there are more rows than that, a row twice, or a row missing at the end, the list is read again from its first page. A first page is never read again for this, so it cannot go round; if it does not fit to its own total, the line is left out. Seen red: no second read, and "2 of 1".
4. **An answer to a search without `total`: closed.** Its rows are not shown. The list says "The organizations could not be searched." with Retry. When this happens on a later page, the rows found before stay and Retry asks for that page. The sentence is new in all 8 languages. Seen red: the rows of the whole list stood as the result.
5. **Tests: closed.**
   - Catalog: type, SKU and cost in both directions; the answer comes in the asked order and the rows on screen stand in it. The code was right already, so I saw all six red with a deliberate fault (the page put the rows in order by name), which was taken out again.
   - Pax8 order with a quote of another organization of the same partner: the constraints allow such a row, because the foreign key of `source_quote_id` is on the id alone. The number is null in the list, the page and the detail, for a caller who may read both organizations. The code was right already; seen red with the organization taken out of the join, which was put back.

Left, as asked: the header that shows the new order over the former rows (`components/shared/list/ObjectList.tsx`).

### Checks

| What | Result |
|---|---|
| Web: `components/integrations`, `components/settings`, `components/shared`, `locales`, `lib/i18n`, and the 205 test files that read source from disk | 687 of 687 files passed; 12,726 tests passed, 1 todo |
| Integration tests with Pax8 or catalog in the name, real database | 33 of 33 files passed; 345 tests |
| `pnpm pre-pr` | 68 passed, 0 failed, 0 skipped |

All three ran on the commit above. No reviewer ran in this round. Not verified: as in round 1, nothing was looked at in a running app and no Playwright spec was run. The new sentence in the other 7 languages was read by nobody else.

Worth a look in a browser: search in the list behind a setting, then save that setting; and make the window wider and narrower across 1920 pixels with the list open.

### Corrected sentences of the pull request text

Under "How it works", the end of "Older server" becomes:

> The setting list shows neither a total nor a search; if a search is answered by a server that does not know it, the list says that it could not be searched and offers Retry.

Under "Summary", the point about the partner-setting count becomes:

> - **Organizations behind a partner-setting count:** the list says "50 of 120 organizations" and can be searched by name when it has more than one page. The search stays when the setting is saved and when the list moves between panel and drawer.

Under "Testing", add these rows:

> | Web, last commit: integrations, settings, shared, `locales`, `lib/i18n`, and every test that reads source files | 687 of 687 files, 12,726 passed, 1 todo |
> | Integration tests with Pax8 or catalog in the name, real database, last commit | 33 of 33 files, 345 passed |

and the sentence about the review begins: "Review run, before the last commit: in-session reviewer subagent."
