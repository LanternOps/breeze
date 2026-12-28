# Wave A0 (15692): shared contract of device facts and the API's empty places

## Read this first: what the other waves should know

No name, type or text of "The contract" changed. Four things the plan left open:

1. **`reported` is `alwaysKnown: true`** in both families, like `recoveryKeyEscrowed`. It has an answer on a device without a report ("reported is no"), and A1's note "a device that sent no report does not match" would be wrong for it. The field table names only the recovery key as always known.
2. **`readFactValues(projection, names, deviceId)`** takes the projection's own names (`signedIn`) and returns values by fact key (`onedrive.signedIn`), so `changedFactFields` gives keys that can go into `changedFields` unchanged. It always reads `reported` too. A device the caller cannot see gives `{}`, which names no change.
3. **A first report names every fact it holds, a value it left out included.** Without a report "is unknown" does not match; with a report without the value it does. A removed report is treated the same. `recoveryKeyEscrowed` is named only when its own value changed. `onedrive.lastReportedAt` is named on every new report: A4 has to leave it out except on a first one (its step 3).
4. **`ready/index.ts` also exports `DEVICE_FACTS_READY`** (family to yes/no), for A1 and A2.

For A3 and A4: a fact file that names the `devices` table in its SQL needs one entry in `apps/api/src/__tests__/parkedFanout.contract.test.ts`. That test asked for one for `services/deviceFacts/changes.ts` here, and the plan does not give it to a wave. Family objects are named `securityFacts`, `onedriveFacts`, `timeFacts`, `baselineFacts`, `cisFacts`; the switches `SECURITY_FACTS_READY` and so on.

## PR

PR #15734: https://github.com/LanternOps/breeze/pull/15734 (ready, targets `main`, head `39845ed7de`, `origin/main` merged before the last push). Not merged, issue not closed.

## What the plan asked for

| Step | State |
|---|---|
| 1. Shared files from the contract | done |
| 2. Sort keys: same order and content, OneDrive keys moved, empty lists for the later families | done |
| 3. `deviceListSortKeyAllowed(cls, key, { factSorts })` | done, default as before |
| 4. API registry, `ready` files (all `false`), `open.ts` | done |
| 5. `changes.ts` | done |
| 6. Export from the shared root; `browserSafeBarrel` | done |
| Tests named by the plan | all written first |
| Compare every fact with the column and the code that writes it | done: by a test against both projections (value, filter field, typed sort, every operator not marked new, every enum value, provider ids against `providerCatalog`), by a read of the writers, and on real rows |

## Deviations

- One more shared file, `deviceFacts/operators.ts`: the operator sets the families share. Not exported from the root.
- One more test file, `deviceFactValues.integration.test.ts`: the reads around the real security writer and around stored OneDrive states, equal to what the list answers.
- Two registry entries that repository contract tests ask for: `parkedFanout.contract.test.ts`, `processLocalState.registry.ts`.
- `SECURITY_FACTS` leaves its sort keys in `deviceListSecurityStatus.ts`, as the plan says; that file is unchanged.
- The projection names of the three empty families are their family names (`time`, `baseline`, `cis`); the plan does not name them. Baseline has `groupUse: false` and no permission yet, because A2 says no family has one in stage 1.

## Review

Review run: in-session reviewer subagent. Three findings:

1. Medium: a test pinned both switches of `open.ts` to off, so A6's one-file change would have turned it red. Fixed: removed, A1 and A2 test the closed behaviour.
2. Low: the integration test was not committed when the review started. It was committed.
3. Low: if A3's measurement removes a fact, two API tests would have failed for an unrelated reason. Fixed. The shared table of keys goes red in that case on purpose.

Clean: facts against plan and code, sort key order, import cycles, SQL safety, names in the shared root.

## Checks

| Check | Result |
|---|---|
| shared, whole suite | 431 files, 9,894 passed, 1 skipped |
| API `src/services/deviceFacts` and the two contract tests with a new entry | 4 files, 42 passed |
| API `src/services/deviceListQuery` and `src/services/deviceFacts` | 24 files, 401 passed |
| API contract tests (`vitest run contract`, two shards) | 291 files, 9,684 passed, 3 skipped |
| Integration `deviceFactValues` on real Postgres | 3 passed |
| web: device list, OneDrive page, column visibility, bulk actions of the security pages | 37 files, 970 passed |
| `pnpm pre-pr` | 61 passed, 1 failed: the API typecheck, see below |
| Typecheck shared, web; ESLint API | passed |
| Typecheck API, source half | passed, no diagnostics |
| Typecheck API, test half | the five test files added or changed here pass; the whole half ran out of memory locally |

## Seen red

- Before the code: all new tests, because the modules did not exist (4 files).
- Contract tests asking for registration: `parkedFanout` ("classifies every discovered file exactly once") and `processLocalState` ("every binding is classified").
- Seven deliberate breaks, one at a time, each caught by the test meant for it: a missing "is unknown" on an account count; class All taking a fact sort without the option; a dropped OneDrive sort key; a family switched on without compilers; a read built twice; a first report that skips unknown values; a read without `reported`.

## In a browser

Nothing to see: no web file changed and nothing reads the new API files yet.

## Not verified

- The API typecheck over all test files: it ran out of memory locally and is left to CI.
- The whole API and web unit suites and the other integration suites: left to CI.
- The plan names no reader for the API files yet, so `deviceFactCompiler` and `deviceFactRead` are tested with a test family, not with real facts.

## Refused calls

None. Every GitHub write went through at the first try.

## Decisions for the owner

None. The defaults taken are listed at the top.

## Release note

None.
