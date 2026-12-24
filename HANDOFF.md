# Handoff, round 2: automations in a configuration policy keep their rhythm after the upgrade

PR: #15209, https://github.com/LanternOps/breeze/pull/15209 (branch `fix/automation-quiet-period`, base `main`, Refs #13824). Not merged; the issue is open. `apps/api/src/jobs/automationWorker.ts` is unchanged.

## Release note

- Automations your configuration policies already have run as often as before the upgrade, on schedules and on events: their quiet period is 0, unless somebody set another value than 60.
- The quiet period counts from the scheduled time, or from the event, so an hourly schedule with 60 minutes runs every hour; new automations start with 60.
- The limit of 60 event-started device runs a minute applies to automations with a quiet period.

## Points

| Point | State |
|---|---|
| 1. Event runs without a quiet period have no limit | Done in `services/automationQuietPeriod.ts`: with a period of 0 the claim returns the devices in `held` too. `automationWorker.ts` is the only reader of the claim's `held` |
| 2. A save in flight while the migration runs | Done: rows and links are read again after the locks, limited to the locked owners |
| 3. Texts | Done: `automations.mdx`, `configuration-policies.mdx`, `docsIndex.json`, the module's header, the PR text |
| 4. Tests a to e | Done, each seen red with its fault |
| "Leave as is" items | Left as they are |

This replaces the section on the 60-a-minute limit and decision 2 of the first handoff.

### Beyond the list

- **Form:** the note "Event triggers are rate limited" was shown for an item with period 0, where it is not true. It is shown now only with a period above 0. No text changed.
- **Design spec:** one line on the event limit names the same condition.
- **Shared test mock** of the claim (`automationWorkerModules.ts`, period off): returns `held` like the real function.
- **Integration suites:** no entry in `integration-suites.txt` was needed. No file is new in this round, and the files of this change belong to `core`, which always runs.

## Seen red before the change

- Claim with period 0: 1 unit test (`held` was empty).
- Through `handleAutomationEvent`, 62 devices in one minute: 2 tests, an organization's policy and a partner-wide policy with devices of two organizations (60 runs in place of 62).
- Save in flight: 2 tests, organization and partner-wide (the migration counted 0 items).
- Form note: 1 test.
- The tests of point 4 were green from the start; the faults below show that they can fail.

## Single faults (13, all red)

| Fault | Red |
|---|---|
| Period 0 returns nothing in `held` | 1 unit, 2 integration |
| The event limit is never reached | 3 integration |
| 4a: one failed reply of several is not given back | 1 unit |
| 4b: the check on a save compares with 0 | 1 unit |
| Form note also with period 0 | 1 web |
| Rows not read again | 2 integration |
| Read again for organization-owned policies only | 3 integration |
| Read again also takes items with several triggers | 3 integration |
| 4c: the retired item wins in the mirror | 1 integration |
| 4d: `updated_at` of the row changes | 1 integration |
| 4d: `updated_at` of the link changes | 1 integration |
| 4e: the partner of a partner-wide policy is not locked | 1 integration |

The first row is one fault run against two suites, so the table has 12 rows for 13 runs.

## Review

One in-session reviewer subagent read the main round 2 commit; it ran nothing. No behaviour bug found. Fixed: promises left running when the in-flight test fails, the spec line, a migration comment that was too absolute, a comment on the form's note. Left: the new test for a failed reply overlaps an older one. The follow-up commit with these fixes was not reviewed again.

## Checks

| Check | Result |
|---|---|
| Unit suites of the brief | 2000 passed (106 files) |
| `src/db/autoMigrate*`, `src/db/migration*` | 3525 passed (26 files) |
| Integration: every file with `automation` and `config` or `quiet` | 909 passed, 1 skipped (64 files), on a fresh database |
| RLS coverage | 117 passed |
| `pnpm db:check-drift` | no drift |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `npx vitest run contract` | 9481 passed, 3 skipped (285 files) |
| Web `configurationPolicies`, `automations` | 2238 passed (142 files) |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | FAIL on one item: the API typecheck ran out of memory in its test half. Everything else passed. Run apart: the API source half passes, and the changed API test files typecheck. The full test half is left to CI |

`main` was merged twice more after the integration, RLS and drift runs, and once more after contract, web, `astro check` and `pre-pr`. Neither merge touched the automation code or added a migration. `flowMultiTrigger` ran between the two. On the merged tip: the unit suites of the automation code and the policy routes (1133 passed) and the node tests. One viewer-only commit of `main` was merged after that.

## Decisions for the owner

1. **A 60 that somebody chose** on an existing automation with one trigger cannot be told from the default. It is set to 0 too.
2. **A run still executing** holds all its devices from the next slot, also those that have finished. Hold only the unfinished ones? Left out here.
3. **A form opened in v0.133.0 and saved after the upgrade** puts 60 back, and an item created by a v0.133.0 replica after the migration read the rows keeps 60. Both show in the form.

## Not verified

- The whole API unit suite, the whole web suite and the rest of the integration suite (left to CI).
- The full API typecheck of the test files (out of memory).
- CI on the PR had not finished when this was written.
- Two real releases side by side.
- The form in a browser.

## Refused calls

None.
