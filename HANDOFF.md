# Handoff: #15699, the read, its order and its search (plan waves 6 and 6b)

## Round 2

| Point | Result | Test |
|---|---|---|
| 1. Same enrollment | The loader takes active, then newest, then highest id | `assetReachabilityLoader.test.ts`, "takes the active enrollment, then the newest, then the highest id"; `networkAssetList.integration.test.ts`, "two equal enrollments and a retired check". Seen red; the integration case also with only the id rule taken out |
| 2. Same organization | An enrollment and a check are joined to the asset by id and organization | `assetReachabilityLoader.test.ts`, "counts a row of … only in the organization of the asset" (both tables); integration, "an enrollment of another organization counts for neither". Seen red |
| 3. Same checks | Condition added: a retired check does not count. The code that retires a check also switches it off, but no constraint holds the two columns together, so it cannot be proven for every row | `assetReachabilityLoader.test.ts`, "leaves out a retired check"; the first integration case. Seen red |
| 4. The total joins only what it needs | No change to the code | `networkAssetList/run.test.ts`, "counts without what only the order by … reads" (six keys) and "counts with what monitored reads". Seen red with a count that joined what the order needs |

- Changed outside the plan's list: `services/assetReachabilityLoader.ts` and its test.
- The 15 test files that name the loader pass with no expectation changed (556 tests, with the list's own).
- Integration: 17 files, 281 passed.
- `pnpm pre-pr`: 62 passed, 1 failed: the API typecheck was stopped for lack of memory. In parts, `tsconfig.src.json` (all runtime code) and the 22 test files of the list and the loader have no errors; the other API test files are left to CI.
- No second review round, as asked. CI was neither started by hand nor waited for.
- The private note of round 1: about cost.

Pull request: #15833, https://github.com/LanternOps/breeze/pull/15833. It comes after #15724 and the pull request of #15695; both branches are merged in, at their state of the last push.

No name, type or text of the contract was changed, and `networkAssetScope.ts` was not touched.

**One private note for the orchestrator.**

## State

| Asked for | Stands |
|---|---|
| Wave 6: route with schema, middleware, scope | Done |
| Wave 6: `assetBase.ts`, `rows.ts`, `run.ts`; `sort.ts`, `search.ts`, `filter.ts` | Done; signatures as in the plan |
| Wave 6: mounted in `index.ts`, registered in `mcpCoverage.ts` | Done |
| Wave 6: R1 to R7, rows and total, on a real database | Done, plain and sorted by name |
| Wave 6b: every sort key, search | Done |
| Wave 6b: R1 to R7 with a search that matches everything, and with `sortBy=organization` | Done |
| `filter.ts` refuses every condition | Done; wave 8 fills it. `checkNetworkAssetFilter(group, 'api')` already runs first there |

## Answers the brief asks for

- **`INVALID_LIST_QUERY` on refusals by the schema:** the route adds it. The contract names that code for both reads.
  Refusals of an organization, a site, or a system caller without an organization carry no code.
- **Unknown sort:** refused by the read, by name, before any statement and for every caller alike.

## Where the answer differs from the stand-in `networkAssetTestServer.ts` (the contract decided)

| | Stand-in | This read |
|---|---|---|
| Unknown `sortBy` | Takes it, orders by last seen | 400, names it |
| Any `filter` condition | Applies it | 400, names it, until wave 8 |
| Search | Shown name and address | The six columns of the contract |
| `sortBy=name` | `localeCompare` | Natural order (`sw-2` before `sw-10`), case ignored |
| Ties | Order of the list | Asset id, in the direction of the sort |
| `orgId`, a site that is not the caller's | Not looked at | 403 without `code` |
| Text of a schema refusal | The raw message of the schema | `field: reason`, plus `details` |
| Times | Without milliseconds | With them: `2026-12-02T08:00:00.000Z` |
| `reachability.lastKnown` | May be missing | Always there, or null |

## Deviations and choices

- The reachability is a bounded read of its own (its own statement limit, same deadline), as the device list does it.
- `restrictedToNothing` is answered in `run.ts`, not in the route: a bad request gets the same 400 for every caller.
  With `includeTotal=false` its total is null, like any other.
- The shown name skips a label or host name that is only spaces.
- A model that is an SNMP object id sorts as empty and is not found by search, because it is not shown.
- An asset without a check sorts last under `checks` both ways. `monitoring=none` and `collection=not_configured` are
  states of the contract, not empty values: they are last ascending and first descending.
- `type` orders by the stored word, not by the order of the enum.
- Outside the list of files of the plan: one line in `parkedFanout.contract.test.ts`, which asks for it, and
  `__tests__/integration/networkAssetListFixtures.ts`. Waves 8 and 9 can reuse its `describeNetworkAssetCallers(title, query)`:
  R1 to R7 with their own part of the request.
- The plan's command for `site-scope-coverage` and `integration-suite-coverage` finds no file, because the integration
  config leaves them out. They have configs of their own: `vitest.config.site-scope-coverage.ts` and
  `vitest.config.integration-suite-coverage.ts`.

## Review

Run by an in-session reviewer subagent over the two feature commits. No wrong SQL and no tenancy finding. Five points:

1. `reachability` carried a field beyond the contract. Fixed, test seen red first.
2. A comment said more than the code does about the scope condition. Reworded, test renamed.
3. R6 used a key that does not exist. It now uses an active key with `devices:read`.
4. Two enrollments of the same state and the same creation time: this read takes the highest id, the reachability
   loader named no third rule. Done in round 2.
5. The route's comment did not mention `details`. Fixed.

## Checks

| Check | Result |
|---|---|
| Unit: `networkAsset monitoringPrinters mcp-coverage mcpCoverage validation.imports` | 155 passed |
| Integration: `networkAssetList networkAssetOrder networkAssetScope networkPrinterRoutes`, on the merged state | 85 passed |
| `vitest.config.site-scope-coverage.ts` | 15 passed |
| `vitest.config.integration-suite-coverage.ts` | 5 passed |
| `test:rls-coverage`, strict | 117 passed |
| `test:rls` | 26 passed, 5 skipped |
| `integration-suites.test.mjs` | 26 passed |
| `npx vitest run contract` | 290 of 291 files passed (9,650 tests, 3 skipped). `parkedFanout.contract` failed and asked for one line; with it, 9 passed. The run began before the review fixes, and was not repeated as a whole |
| `pnpm pre-pr` | 62 passed, 1 failed: the API typecheck was stopped for lack of memory |
| API typecheck in parts | `tsconfig.src.json` (all runtime code) and the test files of this change: no errors. All other API test files: left to CI |

**Seen red:** 15 unit and 31 integration cases for the read, 17 and 22 for order and search, all against stubs; then the
reachability case of the review, and `parkedFanout.contract` before its line was added. **Not seen red:** the unit
tests of the route, because the route was written together with them.

## Not verified

- Speed on a large number of assets: plan wave 7 measures it.
- The route on a seeded stack; it was called through the app in the integration tests.
- The whole API unit suite and the web suites: left to CI.

## In a browser

Nothing to look at: no page calls the route yet.

## Decisions for the owner

None open.

## Refused calls

None. The pull request and its two comments were accepted.

## Release note

None.
