# Handoff: #15701, network asset list, waves 8 (filter), 9 (summary) and 7 (measuring)

**Pull request:** #15834, https://github.com/LanternOps/breeze/pull/15834 (ready for review, not merged)
**Work branch:** `feature/15691-one-network-asset-list/wave-15701`. It contains `wave-15699`. The PR comes after #15724 and the pull requests of #15695 and #15699.

## Round 2

| Point | Result | Test |
|---|---|---|
| 1. Scanned ranges once per statement | Done. They stand in front of the page and total statements once, and every `outside` reads from there. Repeated values of `network in` count once. | Unit: "reads the scanned ranges once, before the statement". Integration: `outside` 300 times in one list and in nested groups, for a caller with 300 organizations; on the old code it failed with `MAX_PARAMETERS_EXCEEDED`. |
| 2. A site in the filter narrows the ranges | Done, for `site` with `equals` or `in` at the top of an AND. The comment in `scannedNetworks.ts` and the pull request text are changed. | Integration: "with a site: the ranges of the profiles…", seen red first |
| 3a. `outside` in a nested OR | Test added | Integration: "finds a row that nothing else of a nested OR fits"; red when OR is compiled as AND |
| 3b. Two enrollments and three checks | Test added | Integration: "counts an asset with two enrollments and three checks once"; red when either join gives a row for each |
| 4. The benchmark's confirmation | Test added, for `--keep-data` and `--cleanup` | `network-asset-list-benchmark.lib.test.ts`, "refuses to run without its confirmation"; red with the guard removed |

**Checks:** affected unit tests 305 passed; the five network asset integration files 133 passed; `pnpm pre-pr` 62 passed, 1 failed. The failure is the API typecheck, which ran out of memory. The source project and the files of this branch pass on their own; the whole test project is left to CI. Not run again: `vitest run contract`, `test:rls-coverage`, `networkPrinterRoutes`.

**One small change of shape:** `compileNetworkAssetFilter` also returns `with`, the text to put in front of a statement that uses its `where`. A later wave that calls it has to put it there; it is empty unless the filter names `outside`.

**Decided, so no longer open below:** decision 2 (now done), 3, 4 and 5 (stay as they are). `main` and `wave-15699` had not moved. No second review round. Everything below is round 1.

## Needs attention first

1. **34 of the 51 measured cases miss their limit.** All 17 miss for "all organizations" and all 17 miss for "one organization"; all 17 meet it for "some sites". Two full runs gave the same result. Nothing was changed because of it, as the plan asks. The pull request names each case and the indexes its plans use.
2. One private note for the orchestrator.
   One private note for the orchestrator (file: `apps/api/src/routes/discovery.ts`).
3. No contract name, type or text was changed.

## What the plan asked, and where it stands

| Asked | State |
|---|---|
| Wave 8: every field and operator of the filter, nested groups, 400 with the field's name | done |
| Wave 8: "outside the scanned networks", against the ranges of the asset's own organization | done |
| Wave 8: R1 to R7 on a real database, rows and total | done |
| Wave 9: `GET /network/assets/summary` | done |
| Wave 9: each number equals the total of its list | done, tested on a real database |
| Wave 9: `.github/ci-timings/integration.json` | done, because a repo test asked for it (see below) |
| Wave 7: script, limits fixed before the first run, 100,000 assets | done |
| Wave 7: result per case | reported; 34 missed |
| Wave 7b: an index | not done, not part of this pull request |

## Deviations

- **The summary has no limit in the plan.** I held it to the limit of a filtered page.
- **More cases than the plan lists.** Monitored with active, paused and attention come from spec §8.4.
- **Extra commits.** There are three wave commits, then small ones after the review and the type check, and merge commits.
- **Files outside the plan:**
  - `.github/ci-timings/integration.json`. The new suites took the share of files with a recorded timing below the 90% floor that `shard-partition.test.mjs` checks. I added `networkAssetFilter`, `networkAssetList`, `networkAssetOrder`, `networkAssetScope` and `networkAssetSummary`, with durations from a local run. The next refresh replaces them. The branches of the earlier waves may add the same lines, which would be a small merge conflict.
  - `apps/api/package.json`, for the script `network-asset-list:benchmark`.
- `mcpCoverage.ts`, `sort.ts`, `search.ts` and `search.test.ts` were not touched here; what the diff shows of them comes from the earlier waves.

## Differences from the web's stand-in servers (wave 15716)

The contract decided each time; the web files were not changed.

| Subject | Stand-in | API |
|---|---|---|
| `pendingByType` | always empty | one entry for each type that has pending assets |
| `profiles`, `networks` | fixed lists, whatever site or profile is asked for | follow the scope, the site and (networks) `profileId` |
| `sites` | in the order of the rows | by organization, then name |
| Filter fields | site, approval, type, monitoring and collection | all fields of the contract |
| Negative operators | treated like the positive ones | exclude, and keep assets without a value |
| Search | name and IP | also host name, MAC, manufacturer and model |
| Sort | name; every other key sorts by last seen | each key of the contract; an unknown one is 400 |
| Refusals | no `details` | `details` as well |
| Scope | none | 403 or 400 for an organization or site the caller may not name |
| Asset ids | short words | UUIDs |

## In a browser

There is no page yet, so there is nothing to click. To try the routes while signed in to a test stack:

1. Open `/api/v1/network/assets?limit=10`. Expect rows and a total.
2. Open `/api/v1/network/assets/summary`. Expect `data.total` to equal the total of step 1.
3. Take `approval.pending` from step 2 and call the list with the filter `{"operator":"AND","conditions":[{"field":"approval","operator":"equals","value":"pending"}]}`, URL-encoded. Expect the same total.
4. Use the field `colour` in that filter. Expect a 400 that names it.

## Release note

None. Nothing calls the routes yet.

## Review

One in-session reviewer subagent read the diff. It found no leak between organizations or sites, and eight points:

| Finding | Outcome |
|---|---|
| The benchmark's `ANALYZE` ran as a role that does not own the tables | fixed; it runs as the owner and checks that statistics exist |
| Half-written benchmark data could be measured | fixed; the enrollments, written last, are counted too |
| A `site` condition in the filter does not narrow the ranges of "outside" | kept, because the plan words it so; now held by a test; see "Decisions" |
| One more point | one private note for the orchestrator |
| The index list could miss statements of a case that met its limit | fixed |
| CI timings missing | added |
| No filter test for an organization user who names another organization, nor without row security | both added |
| Two comments and one message were misleading | fixed |

## Checks

| Check | Result |
|---|---|
| `npx vitest run networkAsset network-asset-list-benchmark assetReachability orgSettingsWriters parkedFanout mcp-coverage mcpCoverage` | 301 passed |
| Integration: `networkAssetFilter`, `networkAssetSummary`, `networkAssetList`, `networkAssetOrder`, `networkAssetScope`, `networkPrinterRoutes` | 139 passed |
| `pnpm test:rls-coverage` with `DB_CONTEXTLESS_WRITE_STRICT=true` | 117 passed |
| `pnpm test:integration-suite-coverage` | 5 passed |
| `npx vitest run contract` | 9650 passed, 3 skipped, 1 failed; fixed since, and that suite then passed (8) |
| `pnpm pre-pr` | 61 passed, 2 failed: `shard-partition` and the API typecheck. The first is fixed and passes (30) |
| API typecheck, run in parts | the source project passes, and so do the test and script files of this branch. The whole test project ran out of memory and is left to CI |
| `network-asset-list:benchmark` | exit 1: 17 cases met, 34 missed; two runs with the same result |

**Seen red first:** the unit tests of filter (48 failed), summary, route and benchmark library before their code existed. Ten deliberate breaks of the code each made a test here fail: profile narrowing, the scope of the ranges, null with negative operators, own organization, the site and profile rules of the summary, `configured`, repeated ranges, and the list's own scope condition. An eleventh break, counting retired checks, was not caught by these suites; that rule is in the shared base of the earlier wave.

**Found by the checks and fixed:** type errors in the routes, the summary and the tests; the timing floor; and a contract test that objected to a marker the benchmark wrote on its partner, which is gone.

**Refused calls:** none.

## Not verified

- The whole API test project was not typechecked: it ran out of memory, twice. The source project and the files of this branch pass.
- The benchmark ran before the last commit of `wave-15699` (reachability loader) was merged in.
- `--cleanup` was run to the end once and removed everything, but it takes minutes. Throwing the test database away is quicker. The last version of the script was run with `--keep-data`, not with `--cleanup`.
- The whole API and web suites and the other integration suites are left to CI.

## Decisions for the owner

1. **The missed cases.** What to do about them. No index was tried.
2. **`site` inside the filter and "outside".** `siteId` narrows the ranges, a `site` condition does not. The plan says this, while spec §5.3 speaks of the "site and profile filter". If the filter bar sends the site as a condition, the two give different answers. My advice is to narrow for both; it is a small change in `scannedNetworks.ts`.
3. **The limit of the summary.** 600 ms is my choice, in the benchmark's library file.
4. **`linked`** follows the device the row shows, which must be of the asset's organization and site, not the stored id.
5. **Timeout log.** Reads of sites, profiles and networks are all logged as `references`; the existing names have nothing closer.

## Left running

Nothing. The test stack was taken down and its data removed.
