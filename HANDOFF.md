# Wave 3: one rule for scope (#15695)

PR: #15832, https://github.com/LanternOps/breeze/pull/15832 (open, ready, waits for the release). Branch
`feature/15691-one-network-asset-list/wave-15695`.

## Read first: what the other waves must know

No name, type or text of the contract changed. Waves 6, 8 and 9 build on this:

1. **One name added:** `ResolvedNetworkAssetScope`, the type that `resolveNetworkAssetScope` returns. The plan wrote it inline.
2. **`networkAssetScopeCondition` is on `discovered_assets` only.** A statement that also reads another table with its own organization
   (profile, enrollment, check) joins that table within the asset's organization too, as `networkPrinterFleet.ts` does.
3. **It throws** ("network asset read requires an org scope") when a scope names no organization. The resolver never gives such a
   scope for a system caller; it answers 400.
4. **The route answers `restrictedToNothing` itself,** before it reads. The condition for such a scope matches nothing as well.
5. **A named site outside the caller's organizations is no refusal** for a caller without a site limit: 200 with no rows. A named
   site outside the caller's site list is 403.
6. **Commands of the plan that find no files:** `site-scope-coverage` and `integration-suite-coverage` have their own configs. Use
   `pnpm test:site-scope-coverage` and `pnpm test:integration-suite-coverage` in `apps/api`.
7. **Site scan (wave 6):** the scan did not ask for a name, so `CANONICAL_GATE_NAMES` is unchanged. The two printer routes show no
   gate word in their file any more and are not flagged, because their handlers name no table with a site or device. If the scan flags
   `routes/networkAssets.ts`, list `networkAssetScopeCondition` as the plan says.

## What the plan asked for

| Item | State |
|---|---|
| `services/networkAssetScope.ts` with both functions | Done |
| `services/networkAssetScope.test.ts`: R1 to R4, R7, a site list that is no array, a malformed `orgId` | Done, 23 cases |
| `routes/monitoringPrinters.ts` uses it | Done, both routes |
| `routes/monitoringPrinters.test.ts` only where a mock names the old place | No change was needed |
| `networkPrinterRoutes.integration.test.ts` unchanged and green | Done: its five cases are untouched |
| R5 and R6 there, if missing | Added |
| `site-scope-coverage`, and a gate name if it asks | Green, no name needed |
| Files not to touch | Untouched |

## Deviations

- `networkAssetScope.integration.test.ts` is new and not in the plan: every caller on a real database. It reads with the condition on
  the request's connection and on the admin connection, and compares the rows with those of `loadPrinterFleet`.
- `networkPrinterRoutes.integration.test.ts` also got cases for some organizations, no sites and system.
- `.github/ci-timings/integration.json` has no entry for the new file; the plan leaves that to wave 9.

## Review

Review run: in-session reviewer subagent. One round, by reading. Nothing blocking; four low findings and one nit, all fixed: two
comments, the comparison with the printer fleet, missing cases (several sites, a site of another organization, a partner user without
organizations), a live API key in the R6 case.

## Checks

| Check | Result |
|---|---|
| `npx vitest run networkAssetScope.test monitoringPrinters.test` | 42 passed |
| Integration `networkAssetScope`, `networkPrinter*` | 6 files, 69 passed |
| `test:site-scope-coverage` | 15 passed |
| `test:integration-suite-coverage` | 5 passed |
| `test:rls-coverage` | 117 passed |
| `npx vitest run contract mcp-coverage routeScan` | 294 files, 9,712 passed, 3 skipped. Comments and tests of this wave were edited while it ran |
| `node --test` on `integration-suites` and `shard-partition` | 56 passed |
| `pnpm pre-pr` | 59 passed, 1 failed: the typecheck of `@breeze/api` was stopped for lack of memory and gave **no result** |
| Compiler diagnostics for the five changed files alone | 0 errors; a planted error was reported |

`origin/main` had not moved since the branch was made, so there was nothing to merge.

## Seen red

- Against a stub that lets everything through: 22 of 22 unit cases, 9 of 9 cases of the new integration file, each on its assertion.
- The two cases with several sites: red when only the first site of the list is kept.
- Not seen red: the partner user without organizations (added after the code), and the new printer route cases, which describe what the
  route already did. Those passed before the move, the API key case then with a made-up key.

## What a person should look at in a browser

1. Open `/monitoring/printers` with one organization chosen: the same printers and numbers as before.
2. Choose All organizations: the printers of all of them, with the Organization column.
3. Open a site's record and follow its link to the printers: that site only.
4. As a user limited to one site, open the page: that site only.
5. Usage tab in each of these: the same printers, and the total of pages as before.

## Refused calls

None.

## Not verified

- The full typecheck of `@breeze/api`: look at **Type Check** on the pull request before merging.
- CI had just started when this was written.
- No browser was opened.
- The whole API unit suite, the other integration files and all web suites were left to CI.

## Decisions for the owner

- Printers still builds its own predicates in `networkPrinterFleet.ts`, which this wave must not touch. A test holds the two together.
  Recommended: let the fleet use `networkAssetScopeCondition` for its asset statement in a later wave.
- The brief says `Closes #15695`; the plan says only `Refs` until wave 21. The brief was followed.

One private note for the orchestrator: `apps/api/src/services/discoveredAssetListConditions.ts`.

## Release note

None (internal).
