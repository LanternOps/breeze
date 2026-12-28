# Handoff: one network asset list, waves 10 and 12 (columns and requests)

Pull request: #15740, https://github.com/LanternOps/breeze/pull/15740 (ready, to `main`; `Closes #15703`, `Refs #15691`). Comes after #15724 and after #15728; both are merged into the branch.

## Read this first: for the waves that build on this

Four additions to the contract. All are optional or additions, so code written against the plan compiles.

1. **`onChanged(outcome: 'done' | 'unknown')`** in `networkAssetBulkActions` (plan: `onChanged()`). `ObjectList` does not clear the ticks after an action by itself, and `run` also resolves when the person says no in the question. Wave 14: read list and numbers again on both; raise `selectionKey` on `'done'` only.
2. **`networkAssetColumns(t, page, { allOrgs })`**: new optional value. Wave 14: pass it, as for `assetRowLabel`. A phone card draws only the first subtitle column; without `allOrgs`, a person who puts Site before Organization gets cards without the customer.
3. **`networkAssetRowFacts(row)`**: new export of `networkAssetBulkActions.ts`. Wave 14: pass it as `getRowFacts`. Without it the bar cannot tell the customer of a row, and both actions are off for more than one row.
4. **Approve has `sameOrg: true` for now.** Once the server takes several customers (wave 4), delete that one line and turn the gate test for approve around. The question, the counts by name and the request without an organization are built and tested.

Also for wave 14: pass no `onMatchingPreflight`. `confirm` is asked only by approve and only for several customers.

**A text is missing in the contract.** There is no reason for "this list cannot be filtered by that". `monitoring:monitorFilters.notHere` names the Monitors list, so `networkAssetSupports` uses the general `common:filterBar.unreadable.chip` ("Filter cannot be read"). A key such as `networkAssets:filters.notHere` in the eight languages would be better.

## What the plan asked for

| Wave | Asked | State |
|---|---|---|
| 10 | `networkAssetColumns`, `DEFAULT_ASSET_COLUMNS`, `assetRowLabel` | Done |
| 10 | Every cell of the contract, also null, unknown and never seen | Done |
| 10 | Reachability cannot be sorted and says why | Done |
| 10 | Printers: cells of today, sorts in the browser, order of `sortPrinters` | Done |
| 10 | Phone card with "Organization · Site" | Done |
| 12 | `networkAssetSource`: request, errors, wrong bodies | Done |
| 12 | `networkAssetSupports`: every refusal with its place, bounds, 8,000 characters | Done, with the general reason above |
| 12 | `useNetworkAssetSummary`: read again on a new token, old numbers kept | Done |
| 12 | Approve and dismiss | Done; approve for several customers waits for wave 4 |
| 12 | Line in `no-silent-mutations.test.ts` | Done |

## Other deviations and choices

- The five printer columns are in a file of their own, `networkAssetPrinterColumns.tsx`.
- Columns a page does not have are left out, not marked unavailable. Printers offers IP address, manufacturer and model besides its starting columns.
- A `null` summary part, or one that is not a list, makes the summary an error, never zeros.
- A search is cut at 200 characters and a page at 10,000, as the server takes them.
- "Runs out" gives the hint about 7 days of readings only where some supply has a level. The table of today also gives it where no date can ever come.
- An SNMP enrollment without a version or interval reads "SNMP Not reported, every Not reported". The fixed text has no shorter form.

## What was seen red

- Wave 10: 56 tests failed against an empty column set (missing columns, wrong starting columns, wrong row label).
- Wave 12: 64 tests failed against empty stubs (no URL, no refusals, no requests, no toasts).
- After the review: 8 tests failed before the fixes (outcome of `onChanged`, customer on the card, wrong hint).
- `no-window-confirm.test.ts` failed once: it read the option `confirm(…)` as the browser's own. The option keeps its name and is now typed as a property.

## Checks

| Check | Result |
|---|---|
| `npx vitest run src/lib/__tests__` (web) | 870 passed, 1 todo |
| `npx vitest run src/lib/i18n src/locales src/components/networkAssets` (web) | 1123 passed, 132 of them new |
| ESLint on the changed files | Clean |
| `pnpm pre-pr` | 61 passed, 1 failed |
| - lint, script contracts | Passed |
| - type check `@breeze/web`, `@breeze/shared` | Passed |
| - type check `@breeze/api` | **No result**: out of memory. Left to CI. No API file is changed |

## Review

Review run: in-session reviewer subagent. Two important findings and one minor; all three fixed with tests:

1. After a success the page could not tell that the ticks should go: `onChanged` now says the outcome.
2. With Site before Organization a phone card lost the customer: `allOrgs`.
3. "Runs out" promised a date for supplies that never get one: hint removed there.

## What a person should look at once wave 14 mounts this

1. All organizations, 1280 to 1440 px, Monitoring with its starting columns: is "Reachability" readable on two lines, and does a long organization name leave room for the rest?
2. The same at 390 px: each card shows "Organization · Site" below the address, both as links. Then move Site before Organization under Columns: the customer must still be there.
3. One organization: no Organization column; the card shows the site alone.
4. Collection: Failing is red, No agent / No template / Partial are amber, everything else is plain text. Also in dark mode.
5. Printers: click the Supplies header: critical first, then low. A printer that stopped reporting shows "As of" with a date.
6. Tick two assets of one customer and approve: the message carries the number, the ticks go. Tick assets of two customers: both buttons are off and say why.
7. Cut the connection and approve: a warning, not "failed"; the ticks stay.
8. Open a link with a filter on `printerState` on Discovery: no rows until the filter is cleared.

A look at the columns alone, in a throwaway page with made-up rows (not committed), was done at 390, 1280, 1440 and 2400 px, and at 390 px in dark mode: no page overflow, no script error.

## Not verified

- Against a running API; the two routes are built in other waves.
- The bulk bar with these actions in a browser. The gate is tested through `gateBulkAction`, the requests through `run`.
- Languages other than English in a browser.
- The whole web suite, API and integration suites, E2E: left to CI.

## Refused calls

None. One was changed on the way: the comment `@strix-security review` was posted after the last push, but the tooling added its footer below it, so it is not the whole body. If the security review did not start, post the comment again by hand.

## Decisions for the owner

- Accept the four additions to the contract above, and amend the plan for waves 4, 14 and 18.
- Add a text for a refused filter condition, or keep the general one.

## Release note

None. Nothing mounts this code yet.
