# Handoff: a queued patch install follows a later decision

- PR: #15252, https://github.com/LanternOps/breeze/pull/15252
- Branch: `fix/queued-installs-follow-decisions`, head `fe92851827`
- No migration. Not merged, no issue closed.

## The way taken: the claim narrows the stored payload

The preferred way, not cancel-and-replace. `partitionClaimable` stores the narrower payload in the claim's own transaction, under the claim's row lock and only while the row is `pending`; the revalidation itself still writes nothing. What reads the payload later was checked:

| Reader | Finding |
|---|---|
| Digest or signature | None covers an `install_patches` payload |
| Agent | Reads `patches[]` and `patchIds`; ignores other keys |
| Result ingest, outcomes | Read the stored row, so they must see what was delivered |
| Job results | `patchJobFinalizer.ts` takes the command's payload (a required argument now) and gives a patch left out its own `skipped` row and reason |
| Held versions | Judged on the narrowed payload: a held version of a declined patch cancels nothing |
| Retries | A claim given back after a failed push is claimed again with the narrowed payload; `install_patches` is never re-sent after delivery |
| Audit, erasure | A cancel keeps the reasons in `result.detail`; the terminal erasure keeps non-secret keys |

What was left out stands on the payload under `leftOutByDecision` (server side only). A replacement command would have needed its own exactly-once rule for two concurrent legs, and a second row for one install in **Queued actions**. With one row and its lock, the second leg finds the row claimed.

A patch once left out does not come back when somebody approves it again before the delivery ends; the next run of the job installs it. The other refusal reasons keep their behaviour; the header of `installPatchesRevalidation.ts` says why.

Reads: one per command (organization joined to the partner's decisions about the command's patches), none without a patch id. The brief says "one read per command". The ring the device is in NOW needs the policy resolver, so it is resolved in addition, but only when one of the patches is declined or deferred and a ring's decision is among the rows.

Plan of the decision read with 10,000 queued installs, 5,000 patches and 150,000 decisions: index scan on `organizations_pkey`, then bitmap index scan on `patch_approvals_partner_patch_ring_unique` with `(partner_id, patch_id = ANY (…))`; 60 rows for a command of 20 patches, 82 buffers.

## What a customer notices

- Declining or deferring a patch now also counts for computers that are switched off: they come back without that patch and still get the others.
- The job lists the patch as skipped with a sentence: declined, or deferred. A device whose patches were all left out says that, not "none are approved".
- Approving ticked rows warns when some are deferred, and until when at most.
- The question before **Install patches** names deferred patches beside held versions.
- Compliance and device list count a patch as approved only until a newer decline. The number can go down once after the update.

## Release note

> When you decline or defer a patch, computers that are offline with an install already queued now follow that decision: they skip the patch when they reconnect and still install the others. The patch job shows each skipped patch and why.

## Short test on a real Windows computer

1. Put a Windows test device in an update ring with at least two pending, approved patches A and B. Set the policy's offline behaviour to queue.
2. Disconnect the device and wait until it shows offline.
3. Run the ring's or the policy's patch job. The device page lists the install under **Queued actions**.
4. Decline patch A for all rings (second round: defer it without a date; third round: decline it for the ring only).
5. Connect the device and wait for its check-in.
6. Expect: B installs; A is not in the agent's log as an install and stays pending in Windows Update. The job shows A as skipped, "somebody declined this patch", and ends completed.
7. Repeat with both patches declined: the queued action ends cancelled, nothing installs, and the job ends with both skipped and is not failed.
8. Control: defer A with a date a few minutes ahead, connect after that date: A and B both install.

## Seen red first

- `installPatchesDeliveryRevalidation`: 22 failed, 21 passed before the change (patches delivered whole, or delivered instead of held), 43 passed after.
- `patchDeferralAndRingList` + `deviceListPatchProjection`: 4 failed with declines switched off in the SQL rule (rule parity, compliance and AI evidence, ring against all rings in both directions), green after.
- Web: 5 failed (`PatchList`, `PatchComplianceDeviceList`), green after.
- Reviewer follow-ups: the hand-off test "does not list a patch the claim left out as waiting" failed, green after.
- Written after the code they cover, so not seen red first: the unit tests of the claim, the finalizer, the revalidation module, the push frame, the executor's skip reasons, `whyNoPendingPatchInstalls`, the preview's deferred list and the new sentences of `PatchJobDetail`. Proved afterwards by breaking the code: with the stored narrowing, the decision check, the record on the job, the pushed payload, the skip reasons, the preview and the two page reasons switched off, 23 API unit tests, 1 test of `commandDispatch`, 1 web test and 1 database test failed, each for the switched-off behaviour.
- Not covered by a test: that the hand-off's read really locks the command row.

## Review

One in-session reviewer subagent read the diff. No correctness bug in the delivery path. Fixed: tests now compare the pushed frame with the payload as queued; tests for the late doors (agent answer, expiry, supersession); the 30-minute hand-off no longer lists a patch left out as waiting and locks the command while it writes its rows. Not changed: see the decisions below.

## Checks

| Check | Result |
|---|---|
| Database suites with `patch` or `commandClaim` in the name | 81 files, 802 passed |
| `npx vitest run contract` (apps/api) | 286 files, 9491 passed, 3 skipped |
| Web `src/components/patches` | 39 files, 736 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 59 passed, 1 failed: `typecheck @breeze/api`, killed for lack of memory |
| API typecheck, production half (`tsc -b tsconfig.src.json`) | clean |
| API typecheck, the 15 API test files this branch changes | clean, after one type error in the delivery suite was fixed |
| API typecheck, whole test half | NOT completed, out of memory twice: left to CI |

`main` was merged twice, both times without conflicts and with changes outside patches. The suites ran before those merges; `pre-pr` ran after the first. The last commit after the database run only adds a return type to a test helper.

The query plan test in `aiAgentPatchChase.integration.test.ts` (not touched here) failed once in an early, aborted run and passed in the full run.

## Refused calls

None.

## Not verified

- No real Windows device, no running agent.
- The whole API and web unit suites: left to the CI of the pull request.
- Translations other than English were not read by native speakers.
- The state of the CI on the pull request: not looked at after the last push.

## Decisions for the owner

1. **The install preview does not name patches the device's own ring declined** while another ring approved them. The job skips them and records `declined`. The brief asked for deferred patches only.
2. **A patch approved again before the delivery** does not come back into a command that a claim narrowed and gave back. The next run installs it.
3. **Compliance and device list without a ring** count a decline of any ring against an older approval, as a technician's install does; a deferral counts there only when it was made for all rings, as before.
4. The preview resolves each device's ring one after the other (at most 100 devices), only when a ring's decision matters.
