# Handoff: A6, series and Combine (#15376)

- **Pull request:** #15389, https://github.com/LanternOps/breeze/pull/15389, branch `feature/15370-report-builder-choices/wave-15376`, base `main`. Not merged, no issue closed.
- **Order:** it contains the commits of #15388 (contract A1), which was not on main. Merge #15388 first. If #15388 changes, merge it into this branch again.
- The brief named this wave's own branch as the source of A1. An automated message in the session corrected it to `wave-15371`, which matches the branches on the remote, so that one was merged.

## Release note line

"Reports that hold a filter that was never applied are not offered for Combine until you decide about it." Nothing of this was seen in a browser.

## Answers the brief asks for

- **Does the new reason `filter_not_applied` break the page?** No. The exclusion reason is in no API answer at all: only `combinePlan.ts` and its tests use it. `GET /reports/series/combine-candidates` returns groups only, and `CombineBanner.tsx` and `CombineDialog.tsx` read no reason. So no web file and no locale changed. (Searched, not seen in a browser.)
- **What could be combined still can.** `combineUnchanged.test.ts` was written first and green on the old code: all nine types that a series takes, seven stored configs each, with the exact series config. A one-off comparison of the planner on main with the new one over generated configs saw 1544 old groups, 183 of them with an unapplied rule. Members without one always stayed together, and the same rows gave the same series config. For the four types without a `selection` the groups were identical. The script was not committed.
- **An old key never matches a new one.** The test writes out the version 1 key; it was red before `COMBINE_KEY_VERSION` became 2.
- **No file of `packages/shared/src/reportSelection/` was changed.**

## Where the code differs from the plan

- `saveTemplate` and `templateName` were already left out of the key for every type, so the per-type list does not repeat them.
- The key compares the parsed `selection`, not the typed text: `2026-09-01` and `2026-09-01T02:00:00+02:00` are one instant.
- A `selection` on a type that takes none is `config_invalid` too, and so is `selection: null`.
- `routes/reports/seriesCombine.test.ts` got no new line: it mocks the whole Combine service. The integration suite covers the behaviour.
- The proof table asks that children of two organizations each hold only their own rows. This branch proves that each child holds the same `selection`; what a run contains needs A4.
- Groups can grow: reports that differ only in dead keys are now one group, as the spec asks. Two such reports of one organization count as duplicates, and one is archived.

## Seen red

22 tests before the change: key (9), plan (5), series check (8). The Combine integration fixtures and one planner test used "severity is critical" as a builder rule; that is an unapplied rule, so they now hold a rule without a value. The two new integration checks were not run against the old code.

## Checks

| Check | Result |
|---|---|
| `src/services/reportSeries src/routes/reports/series` | 14 files, 326 passed |
| Integration `reportSeries`, real Postgres | 6 files, 91 passed |
| All contract tests of the API | 290 files, 9580 passed, 3 skipped. Run before the last edit, which changed one comment and one test case |
| `packages/shared` `src/reportSelection src/browserSafeBarrel` | 5 files, 81 passed |
| ESLint on the changed files | clean |
| `pnpm pre-pr` | 58 passed, 1 failed: the test half of the API typecheck (`tsconfig.tests.json`) ran out of memory and is left to CI. Its source half passed, and so did a typecheck of only the test files that this wave changes. The web (`astro check`) and shared typechecks passed |

## Review

One in-session reviewer subagent, reading only. No blocking finding. Fixed: a comment that promised too much, and a test case that compared two filters with the same meaning. Kept: the dialog does not say that a report was left out.

## Not verified

- No browser. The whole API and web unit suites are left to CI, and so are the web folders: no web file of this wave changed.
- The whole API typecheck did not finish here: its test half ran out of memory. CI decides.

## Refused calls

None.

## Decisions for the owner

1. The Combine dialog does not say that a report was left out because of an unapplied rule. A person may think that every customer is covered. The conservative choice was to keep it silent, as the plan says. A count in the candidates' answer would be a small later change.
2. `unappliedReportRules` (A1) does not count a rule whose value is a list, or a `legacyFilters.severity` stored as a text. The builder never writes either; a script could. Such a report is now offered and grouped as one without a rule. Its output does not change. If it should count, A1 has to change.
