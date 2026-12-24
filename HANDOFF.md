# Handoff: automations in a configuration policy keep their rhythm after the upgrade

PR: #15209, https://github.com/LanternOps/breeze/pull/15209 (branch `fix/automation-quiet-period`, base `main`, Refs #13824). Not merged; the issue is open.

## Release note

- Automations your configuration policies already have run as often as before the upgrade: their quiet period is 0, unless somebody set another value than 60.
- The quiet period counts from the scheduled time, or from the event, so an hourly schedule with 60 minutes runs every hour; new automations start with 60.

## Does counting from the trigger work without changing the worker?

Yes. The worker already passes the occurrence key, and a schedule's key ends in its slot. `automationWorker.ts` is unchanged.

One difference from the flows scheme: the value holds a list of claims, not only the last one. A slot can be processed after a later one, and a replay must find its own claim after another run.

| Case | What happens |
|---|---|
| Late or out-of-order slot | Judged by its own time, up to the 6 hours the worker accepts |
| Clocks that differ | A claim covers a period before and after its time and no more; one dated far ahead is dropped |
| Change of clocks | Slots are UTC minutes, so an hourly schedule runs every hour. A daily schedule with 1440 is covered on the 23-hour day (docs and a test say so) |
| v0.133.0 replica | Neither reads nor writes these keys |
| Old-form value (`<run id>`) | Covers the rest of its period by its expiry; without an expiry, nothing |
| Build of `main` between the two forms | Reads a new value as another run's claim until the key expires (period plus 6 hours). Only matters where such a build runs beside this one |
| Many processes on one device | Tried again up to 33 times, then the claim throws; never recorded as covered |

**Where 10:00 and 11:00 do not both run:** when the 10:00 run is still executing as the 11:00 slot is processed. The brief keeps that rule ("a run an execute job still runs keeps its devices"). It holds all devices of the run until the last one has finished, at most 6 hours. It applies only with a period above 0. The docs now say so.

## The migration

- **Retired items:** also set to 0, because reverting a conversion makes the same row live again.
- **Partner-wide policies:** the same as organization-owned ones.
- **Inherited links:** have no rows of their own and follow the parent. A child's own link is judged by its own rows.
- **Archived and inactive policies:** the same, so an item keeps its rhythm when the policy is activated.
- **A second run:** right away, nothing changes. Later, it would set items made after the upgrade with one trigger and 60 to 0. The header and the test show it. This is an exception to "re-applying is a no-op" in the migrations README.

### Who stores or compares something that depends on the value

| Place | Effect |
|---|---|
| Effect digest of `manage_policy_feature_link:update` (`actionIntents/effectDigest.ts`) | An AI approval requested before the upgrade and still open is refused at release with `content_changed` and must be requested again |
| Monitor conversion preview (`previewFreshness`) | A preview open across the upgrade is stale and must be made again |
| Partner export | No stored hash. The watermark of the owning organizations moves, so the next incremental export reads their configuration policies once more. The value did change |
| Fleet design | Pins only monitor links; not affected |
| Saved policies and their assignments | No approval or review is needed |

So only an approval or preview already open at the moment of the upgrade has to be made again.

### Readers and writers of the mirror

Rows are written by the save (`decomposeInlineSettings`) and read by the assembly, the schedule scan and the event fan-out. The mirror is read by the effective-links view and resolver, the assistant tool, the conversion preview and the effect digest. Copies and overrides carry the value over.

## The limit of 60 event-started device runs a minute (unchanged)

**Who can reach it:** an existing automation with an event trigger, on a policy that reaches more than 60 devices, when more than 60 of their events arrive in one minute. Likely cases are `device.online` or `device.offline` after an outage at a site or an upgrade of the server, `device.enrolled` in a mass rollout, and `alert.triggered` in an alert storm. The count is per assigned policy and item, so all organizations of a partner-wide policy share it.

**What is lost:** the item's run on that device for that event. It is not queued, not tried again and not a run row; it is counted as dropped for the trigger for 7 days. An existing automation has one trigger, so an event automation has no schedule slot that would catch the device later.

**With the period 0:** every event of a device counts, so a few devices that reconnect often use up the limit sooner than with 60.

## Decisions for the owner

1. **A 60 that somebody chose** on an existing automation with one trigger cannot be told from the default. It is set to 0 too.
2. **The 60-a-minute limit** can now drop runs of existing event automations (above). Raise it, queue the excess, or accept it for this release?
3. **A run still executing** holds all its devices from the next slot, also those that have finished. Hold only the unfinished ones? That is a change in `configPolicyAutomationTriggerReads.ts`, left out here.
4. **A form opened in v0.133.0 and saved after the upgrade** puts 60 back, and an item created by a v0.133.0 replica after the migration ran keeps 60. Both show in the form.

## Review

One in-session reviewer subagent read the whole diff; it ran nothing.

| Finding | Severity | Result |
|---|---|---|
| "Runs every hour" is not true while the last run executes | medium | Comment and docs corrected, test added; decision 3 |
| Losing the write five times was recorded as covered | low | Fixed, two tests |
| A claim whose reply is lost and which the client sends again counts as already held, so a failure right after it leaves the device covered for one period | low | Not changed: it takes two failures in a row, was so before, and counting it as claimed could give back another process's claim |
| Daily schedule on the 23-hour day | low | Docs and test |
| Docs: an event counts from when it is processed | low | Fixed |
| Docs: "have 0" only for those with the default | low | Fixed |
| A later replay of the migration is not a no-op | low | As the brief asks; stated in the header |

## Checks

| Check | Result |
|---|---|
| Unit: `automationQuietPeriod`, `configPolicyAutomation*`, `configurationPolicy*`, `automationWorker*`, policy routes, `aiToolsConfigPolicy` | 1998 passed (106 files) |
| `src/db/autoMigrate*`, `src/db/migration*` | 3525 passed (26 files) |
| Integration: every file with `automation` and `config` or `quiet` in name or text | 903 passed, 1 skipped (64 files) |
| Integration, 4 files on this change, after the last change to the claim code | 54 passed. Integration ran before merging `main`, which touched none of these files |
| RLS coverage | 117 passed |
| `npx vitest run contract` | 9480 passed, 3 skipped (285 files), after merging `main`. An earlier run had 1 failure (a Redis connection of the new test without `commandTimeout`), fixed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| Web `src/components/configurationPolicies` | 1726 passed (105 files) |
| `pnpm db:check-drift` | no drift |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | FAIL on one item: the API typecheck ran out of memory in its test half. Everything else passed. Run apart: the API source half passes, and the 7 changed API test files typecheck. The full test half is left to CI. Run before merging `main` |

Two tests in `configurationPolicy.codeInEffect.test.ts` fail by the 5-second limit when that file runs alone from cold, on `main` as well. They pass with a longer limit and in the full unit run above.

`docsIndex.json` also picks up changes of other docs pages that `main` had not indexed yet.

### Seen red

- Claim: 19 unit tests on the old code, each by its assertion. All 6 tests through the worker on the old code.
- Occurrence parser: 5 tests before it existed.
- Write check: 1 test before the change. Contention: 2 tests before the fix.
- Form help text: 1 test before the texts.
- The migration test was written after the migration; the six faults below show that it can fail.

### Single faults (27)

| Where | Faults | Red |
|---|---|---|
| Claim, unit | processing time for slots; one direction only; exactly one period covers; only the newest claim; expiry without the late slots; expiry of a slot ahead of the clock; old form without expiry covers; old form not floored to its minute; replay misses its claim; pruning forgets late slots; lost race taken as covered; failed write not given back | 12 of 12 |
| Occurrence parser | local time; legacy key shape | 2 of 2 |
| Write check and matching | value not filled in; override revert filled in; name not unique; live item taken twice | 4 of 4 |
| Redis scripts, real Redis | write without compare; release deletes the key; release resets the expiry | 3 of 3 |
| Migration, real Postgres | two triggers too; any value; live rows only; mirror not written; every mirror item; no system scope | 6 of 6 |

Four were green at first: the expiry of a slot ahead of the clock, the override revert, the name that is not unique, and the live item taken twice. Each has a test now. None is green at the end.

## Not verified

- The whole API unit suite, the whole web suite and the rest of the integration suite (left to CI).
- The full API typecheck of the test files (out of memory).
- CI on the PR had not finished when this was written.
- Two real releases side by side.
- The form in a browser.
- The translations by native speakers.

## Refused calls

None.
