# Handoff: tests that fail without a fault in the pull request

Work branch: `fix/unstable-integration-tests`. **No pull request was opened** (as the brief asks). Its text is below.

## What the brief asked for

| # | Test | State |
|---|---|---|
| 1 | `deviceListPatchComplianceBudget` | Done. Its queries get a minute per statement and a clock that stands still, through a mock of `services/filterEngine` inside the test file and the existing `clock` option. A new case proves that the product's own limit still ends a request. No product file changed. |
| 2 | `auditBaselineActiveSwitch` | Done. The index is read before each test, created or dropped as the case needs, and put back as it was. The test asserts that it is back. |
| 3 | `eventRepeats` | Done. Each sync waits until every event it stored is settled in the database. No fixed waits. |
| 4 | `mcpServer.creatorAuthz`, `redisConnectionTimeout.contract` | Done. The slow work moved to `beforeAll` with its own limit. |
| 5 | `ApiKeysPage.keyWindows` | Done. **The page is right:** it shows a moment as the reader's own day. The fixture was midnight UTC, which is the day before in Denver. |

`commandOlderInFlight.integration.test.ts` was not touched. No fault in the product was found.

### What took the time in point 4
- MCP: the first import of `./mcpServer`, which transforms everything the route reaches. `vi.resetModules()` also made every test evaluate it again. It is now imported once and the mocked key is data.
- Redis contract: reading about 14,700 source files and parsing the 31 that mention `duplicate`. Neither file waits for real time, so fake timers would not help.

## Deviations

- Point 1: the brief suggested a seam in `run.ts`. None was needed: the statement limit is replaced by a mock in the test file only, so nothing outside tests can raise it. The page is no longer proved to finish inside the time limit, only to do a bounded amount of work, as the brief wants.
- Point 1: the first group of cases was renamed to "the plan work of the Compliance list", because it no longer measures the budget.
- Point 3: "are two events when they differ, and one when they are the same" had the same gap and gets the same wait. Both Huntress tests have a limit of two minutes.
- Point 2: the wait for the second request in "two activations at once" went from 5 to 30 seconds, and both requests now end before the index is put back.
- All contract tests were not run (`npx vitest run contract`): nothing they read was changed, apart from the Redis contract test itself, which was run.

## Checks

Results and counts, with what was seen red, are under "Evidence" in the pull request text. In addition:

- The runs of the three integration groups went side by side, each on its own database.
- After the ten runs no test file changed. `origin/main` had not moved since the branch was made, unless the branch shows a merge commit.
- `pnpm pre-pr`: 62 passed, 1 failed. The failure is the API typecheck, killed for lack of memory. It did **not** pass; CI has to run it.

## Review

Review run: in-session reviewer subagent. It read the code and ran nothing. No blocking finding, three low ones, all handled:

1. `auditBaselineActiveSwitch`: the 5 second wait still depended on the machine. Fixed.
2. `deviceListPatchComplianceBudget`: the title claimed the budget. Renamed.
3. `eventRepeats`: the waits did not fit into the default test limit. Fixed.

It also noted that the wait in `auditBaselineActiveSwitch` counts any lock wait in the database, so an unrelated one could let the first request go on early. Unlikely and not new; left as it is.

## Refused calls

None.

## Not verified

- Full API typecheck, full API unit, web and integration suites, Postgres 17 and 18.
- That the merge queue is stable now. Only CI over time can show that.

## Decisions for the owner

1. **Should `historyRetentionReportOnly` also pass on a database that has the unique index?** It seeds two active baselines for one organization and system, so it fails wherever `audit_baselines_one_active_per_org_os` exists. Nothing leaves the index behind any more, so it was left alone. Recommendation: seed the second one inactive in a later change.
2. **Should every database have that index?** Migration 0047 creates it, but a database built from `0001-baseline.sql` does not have it. The Active switch passes its tests both ways. This was so before and is not touched here.

## Release note

None needed: tests only, no change for users.

## Pull request text

Title: `test: make six unstable tests independent of machine, order and time zone`

---

## Summary

Six test files could fail on a pull request that had nothing wrong with it. Each one is now independent of how fast the machine is, of the order of the files and of the time zone. Only tests change.

- **`deviceListPatchComplianceBudget`** counts scans, parses and lookups in the query plan. Its requests now get a minute per statement, through a module mock in the test file and the `clock` option that `runDeviceListQuery` already has. A new case holds a lock that the page needs and asserts that the request ends with `LIST_QUERY_TIMEOUT` and that Postgres was given `500ms`.
- **`auditBaselineActiveSwitch`** reads whether `audit_baselines_one_active_per_org_os` exists before each case, creates or drops it as the case needs, and puts back what was there. On a fresh database the "with the unique index" cases used to run without it. They now run with it.
- **`eventRepeats`**: each Huntress sync waits until the events it stored are settled, so the next sync cannot overtake it. The second Huntress test uses the same helper and had the same gap.
- **`mcpServer.creatorAuthz`**: the route is imported once, in `beforeAll` with its own limit. The mocked key is data and no longer a new module per test.
- **`redisConnectionTimeout.contract`**: the scan of all source files moved to `beforeAll` with its own limit.
- **`ApiKeysPage.keyWindows`**: the key is created at noon where the test runs. The page correctly shows the reader's own day.

## Linked Issues

Refs #14489 (tests only)

## Merge Danger

**Door:** two-way (revert the PR)

**Blast radius:** six test files

## Type of Change

- [x] CI / build / tooling (test stability)

## Testing

- [ ] Existing tests pass (`pnpm test` / `make test`): the affected files only, the rest is left to CI
- [x] Added new tests

### Evidence

Seen red first:

| Test | How | Result before |
|---|---|---|
| Patch compliance budget | database slowed down | 2 of 8 failed, "The list query exceeded its time budget" |
| History retention, after the audit file on the same database | run in that order | 4 of 16 failed, duplicate key |
| Event repeats | first event's handler delayed | 2 of 6 failed, wrong order |
| MCP creator authorization | as it is, and on a busy core | 1 and 3 of 8 failed, timed out |
| Redis timeout contract | on a busy core | 1 of 10 failed, timed out |
| API key windows | `TZ=America/Denver` | 1 of 10 failed |

The new time limit case fails when the product's limit is raised and when it is taken away. The two scope tests of the MCP file fail when the live scope check is switched off.

After the change, ten runs in a row, all green:

- `deviceListPatchComplianceBudget`: 9 passed, 10 times. Also 9 passed with the database slowed down as above.
- `eventRepeats`: 6 passed, 10 times. Also with the delayed handler.
- `auditBaselineActiveSwitch` (11) then `historyRetentionReportOnly` (16), alternating on one database, 10 times. The index was absent after every run, as at the start.
- `mcpServer.creatorAuthz` and `redisConnectionTimeout.contract`: 18 passed, 10 times.
- `ApiKeysPage.keyWindows`: 10 passed, 10 times in each of `America/Denver`, `UTC` and `Asia/Tokyo`.
- `auditBaselineActiveSwitch` also on a database that already has the index: 11 passed, and the index was unchanged afterwards.
- `pnpm pre-pr`: 62 checks passed, among them ESLint for API and web and the web typecheck. The API typecheck ran out of memory and is left to CI. The compiler's diagnostics for the five changed API files alone: 0 errors.

### Not verified

- The full API typecheck (see above).
- The full API unit, web and integration suites, and the other contract tests: left to CI. No product code changed.
- Postgres 17 and 18: run on 16 only.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms: Linux only
- [x] No secrets, credentials, or personal data included
- [x] Touches `pages/settings/**` or a `*Settings*` component: no setting is added or changed

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFPPrj49qsJMfYEw9H
