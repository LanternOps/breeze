# Handoff: the limit on event runs counts per organization for policy automations

PR: #15390, https://github.com/LanternOps/breeze/pull/15390 (branch `fix/policy-event-limit-per-org`, base `main`, `Refs #14905`). Not merged.

## Premise

Held. `takeAutomationEventRunSlot` built its key from policy, item and minute; its one production caller is `queueEventTriggers` in `apps/api/src/jobs/automationWorker.ts`; `takeFlowEventRunSlot` has the organization in its key.

## Where the caller takes the organization from

- From `deviceOrgId`, a new field of what `resolveAutomationsForDeviceWithPolicy(deviceId)` returns (`apps/api/src/services/featureConfigResolver.ts`). `loadDeviceHierarchy` reads it from `devices.org_id` at the start of that resolution, the same read that decides which policy wins. No extra query.
- It is not `event.orgId`: that is the organization when the event was published, and a device can have moved since.
- Every path to the call:
  - There is one call, and it is reached only when `resolved` is not null, so the device row was read in this same fan-out.
  - A first delivery, a delivery retried by the dispatcher and a redelivered event all enter `queueEventTriggers` again and read the row again. No job or cache carries the organization.
  - A redelivery whose run exists, or that already holds the device's claim, does not reach the call.
  - Schedule runs never reach it.
- What remains: a move that commits between that read and the call, within one fan-out, counts in the organization the policy was resolved for.
- Proof: a worker unit test (event names one organization, the device is in another) and an integration test that moves a real device row before delivery.

New key: `automation-event-rate:<configPolicyId>:<itemKey>:<orgId>:<epochMinute>`, still with a life of 120 seconds.

## Counters and texts

- Covered and dropped counters stay per trigger. The words about them in the docs ("per trigger and day") are still right and did not change.
- Changed: `features/automations.mdx`, `features/configuration-policies.mdx`, their two sections in `apps/api/src/data/docsIndex.json`, and the comments in `automationQuietPeriod.ts` and `automationWorker.ts`.
- Not changed: the interface notes (`automationRunHistory.rateLimitNote`, `rateLimitWarning`). They say that a limit exists, not how it counts. The flow texts already say "in each organization". So no locale file changed.

## Release note line

- Automations in a partner-wide Configuration Policy now count the limit of 60 event runs a minute for each organization on its own, so a burst of events in one organization no longer uses up another's runs. (Not seen in a browser; no interface change.)

## Seen red

- Integration, old code: partner-wide policy, 60 runs instead of 62; moved device, no count under its current organization.
- Worker unit test, old code: called with policy and item only.
- Function unit tests: first on the old signature, then with the new argument but the old key: the second organization was refused.
- Resolver unit tests: `deviceOrgId` undefined.
- "One organization, two items and two policies stay separate" and the release, held and covered tests guard behaviour that did not change; they passed with the old key too.

## Checks

| Check | Result |
|---|---|
| Unit: automation worker, quiet period, trigger, policy automation, resolver, flow limit | 72 files, 1364 passed |
| Unit again after the review fixes | 30 files, 525 passed |
| Unit after merging main (adds flow limit and docs index suites) | 32 files, 584 passed |
| Integration: automation, policy automation, configuration policy, trigger suites | 70 files, 927 passed |
| All contract tests | 289 of 290 files, 9573 tests passed, 3 skipped, 1 failed: `aiModelRegistry.contract` "no violations in the repo" reached its 60 s limit |
| That contract file alone | 9 passed |
| `pnpm pre-pr` (complete, after the last code change) | 57 passed, 1 failed: API typecheck, killed for lack of memory |
| API typecheck, source half | passed |
| API typecheck, test half | did NOT pass or fail: out of memory in `pre-pr` and in two runs alone. Left to CI |
| API typecheck, 22 test files that use the changed type or functions | passed; control with the field removed failed as expected |
| Docs `astro check`, `astro build`, `test:docs-automation`, PII guard | 0 errors; 220 pages; 6 passed; OK |

## Review

In-session reviewer subagent. Fixed: three fixtures without `deviceOrgId`. Added: a covered event takes no slot. No finding on the runtime change.

## Not verified

- The complete test half of the API typecheck, the whole API unit suite and the web suites: left to CI. CI results were not awaited.
- Integration and contract suites were not run again after the merges from main. The last merge (one commit, web and end-to-end tests only) came after `pre-pr`.
- Nothing was opened in a browser.

## Refused calls

None.

## Decisions for the owner

1. `docs/superpowers/specs/devices/2026-12-06-reviewed-group-membership-and-multiple-triggers-spec.md` (4.B.5) and its plan still describe the limit per item without the organization. Left as the record of the original design. Say if the spec should get a note of the ruling.
2. Rebuilding the docs index also pulled in pages that other merged PRs changed without a rebuild. Only this PR's two sections are committed, so the index on main is behind for those pages.
