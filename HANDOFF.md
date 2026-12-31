# Handoff: wave A4, a finding names its rule, and only that rule removes

PR: none, by instruction. The title and text are under "Pull request text".
Branch: `feature/15430-software-approve-and-deny/wave-15434`, tip `5250cb22e3`. It starts from wave A2 (`feature/15430-software-approve-and-deny/wave-15432`) and has its accepted head `d2feda06a1` merged in. Compare with that commit, not with `main`.

## Contract: what differs

1. **The command's `rule` holds the list and the fields of the rule, not a list and an identity text.** `softwareRuleIdentity` texts may only be compared with each other, never with a stored one. So the command stores `list`, `name`, `vendor`, `minVersion`, `maxVersion`, `catalogId` and `literalName`, and the identity is made on both sides at delivery.
2. **`software.catalogId` is always in a finding, null when there is none.** A finding without the key is from before this wave and removes nothing until the next pass, in every mode. This also covers a title that a strict allowlist does not name, whose finding has no rule by design.
3. **An unnamed title on a strict allowlist** needs automatic uninstall for the whole policy, and a list that is still strict and still does not name the title, both when the job runs and at delivery.
4. **An uninstall is judged on the copy it was made for** (name, vendor, catalog item; the version when a rule limits versions). If a publisher's name changes in the inventory, the waiting command is cancelled and the next pass queues it again.
5. `PolicyRemovals` in `services/commandClaimEligibility.ts` now has one function, `stillRemoves({ name, version, vendor, catalogId, rule })`. Nothing else changed there, except the import of its type.

## For the next waves

- A5 to A9: pass `isArmed: isArmedDenial(policy)` to `evaluateSoftwareInventoryDetailed` or `evaluateSoftwarePolicyAgainstInventory` wherever findings are stored or lead to an uninstall. Without it the first matching denial is named, not the latest armed one.
- More exports of `services/softwarePolicyService.ts`: `isArmedDenial`, `RemovalRule`, `readRemovalRule`, `removalRuleOfFinding` (a rule, null for an unnamed title, undefined for a finding that does not say), `armedRemovalCheck`. Of `services/softwarePolicyServiceRules.ts`: `requiredRuleMatched`.
- `evaluateSoftwareInventoryDetailed` returns `matchedRules` (the rule objects), and `applyServiceRules` takes `inventoryMatchedRules`.
- A3: the header and the comment above `matcher` in `services/softwarePolicyUninstallCancel.ts` say that the command has no vendor. It has one now. I did not touch the file.
- A3: a save keeps a waiting command when some armed rule still covers the title. Delivery cancels it when the rule that made it is gone, and the next pass queues it again for the other rule.
- A title that is denied while a command for it waits as "unnamed" is not sent. The denial makes its own finding.
- Audit findings name no list.

## What the plan asked for

1. Evaluator: done. The recorded table (30 cases, written on the untouched code) is unchanged.
2. Matched per rule: done.
3. The stored rule: done, one test per point of "Findings".
4. Delivery: done, every named case against a real database.
5. Harmless Approve, part one: done, 4000 generated worlds.

A finding from before this wave removes nothing until the next pass, and no software is removed between the two: both are tested.

## Does the agent ignore unknown payload keys?

Yes, read in the code, not run.

- The uninstall takes a generic map and reads only `name` and `version`: `agent/internal/remote/tools/software.go:142-146`, through `GetPayloadString` (`agent/internal/remote/tools/types.go:810`). Handler: `agent/internal/heartbeat/handlers.go:366`.
- The payload field is a map: `agent/internal/heartbeat/heartbeat.go:502-505`, `agent/internal/websocket/client.go:82-85`. It is decoded without `DisallowUnknownFields`: `heartbeat.go:6658`, `client.go:1021`.
- Oldest version: I found no minimum agent version that the server enforces. In the first tag that has the command, `v0.9.0`, it is the same: `software.go:83-87`, `types.go:509`, `heartbeat.go:72-75`, `client.go:41-44`, and `agent/` has no `DisallowUnknownFields`. `v0.98.0` and `v0.99.0` are the same too.

## Other deviations

- The test "the count of install attempts is not reset by a permitted rule of the same name" is in `softwareComplianceWorker.serviceBridge.test.ts`, not in `.install.test.ts`. Only that suite has service observations.
- Two required rules of one name and catalog item that differ by version are both held until each has matched or the service has been seen. Before, one match settled both. This also applies without an Approve.
- One uninstall per name and version is now chosen after the arming check, so an unarmed copy cannot hide an armed one.
- The harmless test accepts a finding that gets milder: an Approve with a vendor can take a denial without a vendor off a strict list, and another vendor's copy then goes from critical to medium. It refuses new and worse findings.
- The harmless test repeats the worker's condition for resetting install attempts. The worker itself is covered by the case in the serviceBridge suite.
- Files beyond the plan's list: `softwareRuleReaders.contract.test.ts` (four entries, which that test asks for), the recorded table with its snapshot, and `softwareUninstallPathSettlement.integration.test.ts`.

## Review

Review run: in-session reviewer subagent. It ran before the merge of `d2feda06a1` and before the change in point 1 of "Contract", which no reviewer has read.

Three findings fixed, each with a test: an uninstall is judged on its own copy (vendor, catalog item); an unnamed title is checked against the lists of now; all indistinguishable required rules must have matched. The rest is recorded under "Other deviations" and "For the next waves".

## Checks

On the merged state:

| Check | Result |
|---|---|
| Unit: `services/software*`, `commandClaim*`, `deviceActionCommandRevalidation`, `jobs/software*`, `routes/software*`, three AI tool suites | 110 files, 2947 passed |
| Integration: `software*`, `securityAgent*`, `reviewedGroupSoftwarePolicy`, `executionRemainingReaders`, `executionUpgradeSnapshot` | 67 files, 725 passed |
| API, all contract tests | 293 files, 9668 passed, 3 skipped |
| `pnpm pre-pr` | 62 passed, 1 failed: API typecheck, out of memory in its test half |
| API typecheck, source half | no errors |
| API typecheck, 127 test files: the changed ones and those that use the changed modules | no errors, after two type errors in one new test were fixed |

After the first three rows only types in `softwarePolicyServiceRules.test.ts` changed. That file ran again: 44 passed.

Seen red: the new unit tests on the old code, 69 failed; the two integration suites on the old code, 9 failed and 32 passed; the tests of the review fixes before the fixes, 2 unit and 2 integration. Ten guards were broken one at a time, and each turned at least one test red. That was before the merge and was not repeated.

## Refused calls

None.

## Not verified

- The full API typecheck of the test files did not pass here. Left to CI, with the whole API and web unit suites and the remaining integration suites.
- CI was not started or read.
- Nothing was looked at in a browser, and no agent ran an uninstall.
- Servers of two versions side by side: read and covered by cases with old findings and old commands, not run.

## What a person should look at in a browser

Nothing new is visible in this wave. To see that only the rule of the finding removes:

1. On a local stack, make a blocklist policy in enforce mode, automatic uninstall off and a waiting time of 0, with two rules for one installed title: one for its name with "keep removing", one with a wildcard that also matches it.
2. Take the device offline after it has sent its inventory. Let a compliance pass run. The title is a violation, and one uninstall is queued.
3. Delete the rule with "keep removing" and switch "keep removing" on for the wildcard rule.
4. Bring the device back online. The first uninstall is not sent. After the next pass a new one is queued for the wildcard rule.

## Decisions for the owner

- Should a finding from before this wave wait for the next pass on a strict allowlist too? Taken: yes.
- Should a changed publisher's name cancel a waiting uninstall? Taken: yes, the next pass queues it again.
- Should two required rules that differ only by version settle one by one? Taken: yes.

## Release note

None. The plan names none for this wave.

## Pull request text

Title: `feat(software): a finding names its rule, and only that rule removes`

Base: `feature/15430-software-approve-and-deny/wave-15432`, or `main` once that wave is in it.

```markdown
Closes #15434
Refs #15430

A software finding now names the rule that made it, and an automatic uninstall goes out only while that rule is still in the policy, armed, and matches what is installed.

## What changes

- **Evaluator:** `denied` on an allowlist gives a critical finding and wins over permitted and required rules. `approved` on a blocklist changes nothing. A policy without these arrays gives the same findings as before.
- **Finding:** stores the rule's list, vendor, version limits, catalog item and `since`, and the installed catalog item. If several denials match, it names the latest armed one.
- **Uninstall command:** gains `vendor`, `catalogId` and `rule`. The agent reads only `name` and `version`.
- **Delivery:** the command is not sent if its rule is gone, changed or disarmed, also when another armed rule covers the title. That rule makes its own finding.
- **Required software:** a permitted rule no longer settles a required rule of the same name, and does not reset its install attempts.

## Upgrade

A finding stored before this change removes nothing until the next compliance pass has written it again. A command queued before it is judged on the current inventory. No migration, no setting.

## Behaviour to know

- A changed publisher's name in the inventory cancels a waiting uninstall. The next pass queues it again.
- Two required rules of one name and catalog item that differ by version now settle one by one.

## Files beyond the plan

`softwareRuleReaders.contract.test.ts` (that test asks for the entries), a recorded table of the evaluator with its snapshot, `softwareUninstallPathSettlement.integration.test.ts`.

## Evidence

- `npx vitest run src/services/software src/services/commandClaim src/services/deviceActionCommandRevalidation src/jobs/software src/routes/software src/services/aiToolsCompliance src/services/aiToolsPolicyPrereqs src/services/aiToolsSoftware`: 110 files, 2947 passed
- `npx vitest run -c vitest.integration.config.ts` on `software*`, `securityAgent*`, `reviewedGroupSoftwarePolicy`, `executionRemainingReaders`, `executionUpgradeSnapshot`: 67 files, 725 passed
- `npx vitest run contract`: 293 files, 9668 passed, 3 skipped
- `pnpm pre-pr`: 62 passed, 1 failed (API typecheck, out of memory in its test half). The source half and 127 test files around this change have no type errors
- New tests on the old code: 69 unit and 9 integration cases failed
- The evaluator table was recorded on the old code (30 cases) and is unchanged
- 4000 generated policies and inventories: an Approve never adds a finding or makes one worse

Review run: in-session reviewer subagent. It ran before the last merge and before commands stored the rule's fields.

## Not verified

- Full API typecheck of the test files, whole API and web unit suites, remaining integration suites: left to CI
- No browser check, no uninstall on a real agent
- Two server versions side by side: covered by cases with old findings and commands, not run

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuucK4SQMRZxUkVFvtx
```
