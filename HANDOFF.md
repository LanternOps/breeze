# Handoff: patches and configuration policies

Pull request: #15246, https://github.com/LanternOps/breeze/pull/15246
Branch: `fix/patches-and-policy-page-details`

**Release note:** A deferred patch now really waits: no update ring installs it before its date, and a deferral without a date waits until somebody decides. The patches and policy pages say why something is left out, held, approved by a ring or not accessible, and are readable in dark mode.

## Points

| # | Result | Notes |
|---|---|---|
| 1 Defer | done | Readers below. |
| 2 Held versions in a bulk install | done | Skipped rows `held_version` once per patch and device, also when the device then cannot be asked. The window names up to five and the number of the rest. For "all matching devices" it shows one general sentence. |
| 3 Unapprove message | done | |
| 4 `/patches` details | done | The green check beside "0% compliant" was in `DevicePatchStatusTab.tsx`; only the check was changed, not the layout. |
| 5 Ring list against All Rings | done | Follows the header's organization; the Devices column stays. |
| 6 Refusals | done | The Jobs tab was repaired on `main` in the meantime (its shared read states); that version is kept. The Patches tab of a policy is done here. |
| 7 Approved by the ring | done | Only when the ring approves it on every device that still needs it. |
| 8 Quiet period | done | Default unchanged. |
| 9 Unsaved changes | done | `useUnsavedGuard`, New policy, ticket status. |
| 10 Pickers | done | Software policies, peripheral policies, monitors. |
| 11 Buttons without permission | done | Hidden, not disabled. |
| 12 Keyboard | done | Compliance, and the same hidden inputs in the Automation and Patches tabs. |
| 13 Vendor not available | done | |
| 14 Effective Configuration | done | The branch `fix/device-record-organization-and-maintenance` holds no language work for this file, so it was done here. |
| 15 Spaces and messages | done | |
| 16 Short selects | done | One rule in `globals.css` for `h-7`, `h-8`, `h-9`. |
| 17 Dark mode chips | done | One set for all patches pages. `PatchComplianceView.tsx` was removed on `main` while this was in work; its successor is covered. |
| 18 New ring | done | |

The `configuration-policy` skill named in the brief does not exist in `.claude/skills`.

## Readers of patch decisions (point 1)

| Reader | Decision |
|---|---|
| `services/patchManualDecisions.ts` | The rule itself, in code and as SQL (`approvalNotDeferredSql`). Newest of approval, decline and running deferral; tie: decline, deferral, approval. |
| `services/patchEligibility.ts` (patch jobs, device view, AI plan, delivery check of jobs that name patches) | A deferred patch waits: reason `deferred_by_decision`, with the date. |
| `jobs/patchJobExecutor.ts` | Records requested patches that are deferred or held as skipped. |
| Frozen job snapshots | They freeze the ring's settings, not decisions. Decisions are read when the job runs, so nothing to change. |
| Technician's install on one device, `services/patchBulkInstall.ts`, `services/vulnerabilityRemediation.ts` | A deferral does not stop them; an approval is still needed. A bulk install then goes through eligibility, which keeps a deferred patch out and records it. |
| `routes/patches/list.ts` | Shows the running deferral and its date. One ring's deferral does not hide another decision in the list of all rings. |
| `routes/updateRings.ts` (list, summary, compliance) | Adapted. |
| `services/ringHeldIndefinitely.ts` | A deferred patch no longer counts as held by the ring's window. |
| `services/ringApprovedPatches.ts` (new) | Asks the eligibility gates; reads no decision itself. |
| `routes/patches/compliance.ts` | An approval that was deferred since does not count until the date. |
| `services/deviceListQuery/projections/patchRows.ts` | Same. |
| `services/aiAgents/patchEvidence.ts` | Same, per ring. |
| `services/aiToolsFleet.ts` | Counts a deferral that is over as pending; says "until somebody decides" without a date. |
| `routes/devices/patches.ts` | Adapted through eligibility. |
| Approvals list route, reports | Raw rows, or no approvals read: unchanged. |

**Deferral without a date:** before, every deferral was ignored, with or without a date. Now such a row waits until somebody decides, and the list says so.

## Checks

| Command (from `apps/api` or `apps/web`) | Result |
|---|---|
| `npx vitest run` on the 252 API files with patch, updateRing, compliance, oemUpdate, ringHeld or aiToolsFleet in the name | 5,573 passed, 2 timeouts in `aiPatchTestRunner.test.ts` (file unchanged; 11 passed with a longer test timeout); `routes/devices/oemUpdates.test.ts` repaired afterwards, 78 passed |
| `npx vitest run contract` | 9,486 passed, 5 failed. Four were real and are fixed (both files: 20 passed); the fifth, `aiModelRegistry.contract`, timed out under load and passes alone (39 passed) |
| Database suites `patch*`, `updateRing*` and three vendor update suites (58 files) | 522 passed, 5 failed on stale or wrong expectations in tests; after the correction the three files pass (43 tests) |
| Web: `patches`, `tickets`, `styles` | 2,235 passed |
| Web: `configurationPolicies`, `locales`, `lib/i18n` | 2,759 passed |
| Web: `devices` and the policy feature tabs | 7,456 passed, 1 timeout under load (16 passed alone) |
| Web: `settings`, `lib/__tests__` | 4,942 passed |
| `node --test .github/scripts/*.test.mjs` | 1,652 passed |
| `pnpm pre-pr` | 59 passed, 2 failed: API lint (one test file, repaired, lint of the changed files is clean) and the API typecheck, which ran out of memory |
| API typecheck in parts | `tsconfig.src.json` passes; the changed test files pass against it; the full test half is left to CI |

The new database suite `patchDeferralAndRingList` is matched by the `patch*` line of `.github/scripts/integration-suites.txt`, so no new line was needed. `main` was merged twice (merge commits); conflicts were in the jobs list, the patches address, two device tests and the policy texts. After the second merge (one web test file) only the settings and library batch ran again.

## Seen red first

- Point 1: 8 unit tests of the rule. Point 2: 3 tests of the job executor, later 1 more for a refused device. Points 5 and 7: 3 database tests.
- Patches pages (points 1 to 7): 23 tests, and 1 for the device tab. Point 8: 4 tests. Point 9: 4 tests. Points 9 to 13 and 15: 15 tests. Point 14: 7 tests.
- Point 16: 4 tests, and cut text in Chromium at 100 % and 125 %. Point 17: 27 contrast checks (1.8 to 4.3 to 1). Point 18: the button measured 225 px outside its row.
- Review findings: a test for each was red without its fix. The numbers of the compliance page and the AI evidence were checked by taking the rule out of both readers.

## Review

Review run: in-session reviewer subagent. One important and four minor findings, all fixed:
1. Devices that already have a patch kept it from showing as "Approved by the ring". Only devices that still need it count now.
2. One ring's deferral showed as a deferral for all rings.
3. Two SQL readers had no deferral test.
4. A linked sensitive data or security policy read as deleted, because its route has no read of one item.
5. Skipped rows were lost when the device could not be asked to install.

Contract tests then found two more mistakes, both fixed: the new read model was not classified, and an AI tool text was too long.

## Not verified

- Not clicked through in a running stack.
- The tests of the preview endpoint (point 2) were not seen red.
- The type check of the unchanged API test files ran out of memory twice. The production sources and the changed test files pass.
- Left to CI: the whole API and web unit suites, all other database suites, agent tests, E2E. CI results were not awaited.

## Refused calls

None. All GitHub writes went through.

## Decisions for the owner

1. After the date of a deferral an older approval counts again. The API still accepts a date in the past; the web refuses it.
2. A patch held by the ring's window or a version hold, or judged differently on the ring's devices, stays "Pending". So does one that no device needs any more.
3. The ring's held count follows the header's organization; the ring's device count stays for the whole partner. Changing the organization keeps the ring and drops the search text.
4. Rows approved by the ring offer "Change" and no Deploy. Job names are changed only where they are shown, not in the database.
5. The quiet period notice counts all schedules of an automation together and also shows for flows.
6. Leaving a ticket with a chosen but unsaved status warns with a message and does not block.
7. On New policy, a name, description or parent counts as unsaved; the choice of owner does not.
8. A navigation started by code, not by a link or Back, can still raise the browser's own question.
9. Actions without permission are hidden. While the permission list is unknown they stay visible.
10. Pickers keep an already stored item of another organization and name it. The parent pickers of Copy policy and New policy are not filtered.
11. A Dell policy whose own setting prevents runs keeps that reason.
12. Breeze Defaults for remote access and privileged access show neither as a card nor as "Not enforced". Some stored values (such as `if_required`) are still shown as stored.

One private note for the orchestrator: `apps/api/src/routes/patches/compliance.ts`.
