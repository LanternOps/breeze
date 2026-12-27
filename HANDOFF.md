# Handoff: wave A2, the evaluator (#15372)

**Pull request:** https://github.com/LanternOps/breeze/pull/15392
**Branch:** `feature/15370-report-builder-choices/wave-15372`

## Result

The evaluator (`evaluate.ts`), the apply step (`apply.ts`) and the three readers of the shared case table exist and are green. No route, worker or page uses them yet.

- The contract (#15388) was not on `main`, so `wave-15371` is merged in. A follow-up message corrected the branch name that the brief gave for it. No file of the contract was changed, and no change to it is needed. Merge #15388 first; its files show in this diff until then.
- The evaluator was compared with the SQL before anything was written about it. No case differed. Neither the SQL nor a case was changed.

## Where the plan and the code differ

- The plan's `throws for a field or operator the list does not have` is a table of refusals in `evaluate.test.ts` (unknown field, column-only field, wrong operator, `matches`, and values that cannot be read).
- An empty group is TRUE and an empty list is FALSE or TRUE in the Devices list's SQL. Here both throw. The validator refuses both, and the plan's global rule says they are errors.
- "Zero counts" for alerts is `{}`, which is what the generator gives for a report without alerts. Compliance gives three zeros.
- The enum columns are `text` in the parity test's temporary tables, because the report's `unknown` status is no member of the database's enum.

## For later waves

- **A4:** `applyReportSelection` throws plain errors for a damaged selection and `UnreadableReportRowError` for a damaged row. `parseReportSelection` belongs before it; map its refusal to `selection_invalid`. The row error is a server fault, not the user's.
- **A4:** `rowCountBeforeFilter` is the number of rows it was given, so a result cut by `rowLimit` must never reach it with a filter (the plan already refuses that).
- **W4:** the range editor (`ValueInput`, "between") writes `Date` objects, so JSON holds an ISO time. The contract refuses a time on a `date` field, so a range on "Installed" made in the editor would be refused until W4 writes a plain day. Found by reading; not run.

## Review

Review run: in-session reviewer subagent. No important finding, three minor ones, all handled:
1. A value outside a closed set was accepted when the validator was skipped. Now refused, with tests.
2. A selection with neither a filter nor columns, or with `filter: null`, read as "no filter". Now refused, with tests.
3. A finished row holds milliseconds, Postgres microseconds. It cannot be fixed from finished rows; stated in the header of `evaluate.ts`.

## Checks

| Check | Result |
|---|---|
| API unit, `src/services/reportSelection` | 2 files, 133 passed |
| Integration on real Postgres, `reportFilterParity` | 1 file, 3 passed; with one operator made wrong on purpose it fails and names the case |
| Contract tests, `npx vitest run contract` (two shards) | 290 files, 9,580 passed, 3 skipped |
| Web, `src/components/shared/filter src/lib/__tests__ src/lib/i18n src/locales` | 117 files, 1,977 passed, 1 todo |
| Shared, `src/reportSelection src/testing/reportFilterCases src/browserSafeBarrel` | 6 files, 88 passed |
| `pnpm pre-pr` | 59 passed, 1 failed. Lint, the web check (`astro check`) and the shared typecheck pass. The failure is the **complete API typecheck, which ran out of memory and gave no result**; it is left to CI |
| API typecheck of this wave's three API test files and all they import | no error |

## Seen red

- Both API unit files against stubs that let every row through: 127 of 130 tests failed on their assertions. The three that passed: the order of the returned rows, the source test of imports, and "keeps the rest of the result".
- The tests for findings 1 and 2: 3 failed before the fix.
- The parity suite and the web test were green on their first run. The plan expects that of the web test, which was not seen red. The parity suite was then seen red by making `greaterThan` take an equal number: it failed on `number greaterThan`, and the change was taken back.

## Refused calls

None.

## Not verified

- The complete API and web unit suites and the other integration suites: left to CI, whose result was not awaited.
- Nothing was seen in a browser; this wave has nothing to see.
- Letter folding on a database locale other than the test image's `en_US.utf8`. There, lower case was compared for 123,203 code points: 28 differ, all letters that the image's C library does not know yet.

## Release note line

None (the plan gives this wave no release note).

## Decisions for the owner

None.
