# Handoff: cloud-15407-offline-skip

- PR: #15426, https://github.com/LanternOps/breeze/pull/15426
- Branch: `fix/15407-automation-offline-skip`, head `f34c4bab2e0ae005a4c12f0029b8bd4c049552e2`
- Migration: none. Not merged; the issue was not closed by hand.

## Answers the brief asks for

1. **Shared helper.** `operatorChosenSkip` in `automationRuntime.ts` serves both `settleRunScriptDispatch` and `settleExecuteCommandDispatch`: outcome `skipped`, warning log entry, `details.reason` = the refusal code (`device_offline` or `maintenance_suppressed`).
2. **Queue flag off.** This part of the brief no longer matches the code. `automationOfflinePolicy` has no queue flag: `skip` gives a reject policy, anything else gives a queue policy. Only an old comment still mentioned the flag; it is removed. The dispatch core returns `device_offline` only under a reject policy, so a Queue action cannot get it today. If it ever does, it stays failed, as before (tested for Queue and for no setting, on both actions).
3. **Other action types.** Only `run_script` and `execute_command` have an offline option. `send_notification`, `create_alert`, `deploy_software` and `ai_triage` have none.
   **Run status and counts** needed no change: skipped devices count as neither succeeded nor failed; completed + skipped is Completed; all skipped is Completed with 0 and 0, as for maintenance windows. Later actions run and no on-failure notification is sent (covered by an integration test).
4. **Web run view.** Two gaps, both fixed. The device row showed only an icon for a skipped device (the reason was in the run log only). The run list's skipped count was hard-coded to 0; it is now derived for completed, partial and failed runs.
   **Texts.** Two were wrong and are corrected in 8 locales: the hint under "If the device is offline" ("Skip fails the step immediately") and the "what counts as failed" sentence of the automation form. The policy automation tab has no offline option, so its sentence is unchanged.
5. **Seen red** is listed below.

## Decisions for the owner

1. **Converted Flows now differ from Jobs (most important).** `run_script_on_targets` still counts an offline device under `skip` as failed. A Skip Job converted to a Flow therefore stops later steps for that device, and with "notify" sends failure notices. The conversion still rates such a Job "exact". I did not change the Flow engine, because its unit tests pin this on purpose and the brief names only the automation runtime. The parity suite pins the difference. Recommendation: a follow-up that gives the Flow step the same rule, or a conversion finding that states it.
2. **"Offline" means "not online".** The dispatch core uses `device_offline` for every status other than `online` (for example `maintenance` or `updating`), and for a device row that no longer exists. With Skip these are now all skipped; the message names the actual status. The brief asked for the code, so I did not split it.
3. **A device whose later action succeeds reads as succeeded.** With Skip on a script plus a later notification, the device row is green, and for `run_script` the skip reason is only in the run log. Maintenance skips already behave this way. Showing it would need a per-action field in the API.
4. **Monitor responses.** A response that was only skipped is recorded as "completed" on the monitor episode, as for a maintenance skip. There is no "skipped" value there.
5. **Wording.** In Spanish and Italian, the run view's word for "skipped" differs from the word on the Skip option. The difference was there before.

One private note for the orchestrator: look at `apps/api/src/services/scriptDispatch.ts` (the live status check) together with `apps/api/src/services/automationRuntime.ts`.

## Review summary

Review run: in-session reviewer subagent. 9 findings, none high.
- Fixed: two field-reference rows and one form step in the docs that still said Skip fails the device; the skipped count in the run list; stale comments in the shared validator and the parity suite header; the narrow "other refusals stay failed" test, which now covers 4 codes.
- Not changed, listed above: decisions 1 to 5.

## Checks

| Check | Result |
|---|---|
| Runtime, action results, flow built-ins, fleet dispatch, docs index unit suites | 52 files, 871 passed |
| Automation integration suites (43 files, real PostgreSQL and Redis) | 362 passed |
| API contract tests (`npx vitest run contract`) | 290 files, 9585 passed, 3 skipped |
| Web: automations, policy automation tab, i18n | 65 files, 1011 passed |
| Shared: automation action validators | 27 passed |
| `pnpm pre-pr`, on the branch after merging `main` | 61 of 62 steps passed. The `@breeze/api` typecheck was killed for lack of memory, so it did **not** pass here and is left to CI. Separately, the API source project and the 5 changed API test files typecheck clean |

The integration and contract runs were done before the last commit (web code, docs, comments, tests) and before the last merge of `main`.

## Seen red

- `automationRuntime.whenOffline.test.ts`: Skip on `run_script` and on `execute_command` (got `failed`).
- `automationRuntime.runScript.test.ts`: the existing offline case, changed to expect a skip.
- `automationRuntime.configPolicy.test.ts`: run status (got `failed`, 1 failed device).
- `automationFailureNotifyOnce.integration.test.ts`: the mixed online and offline run (got `failed`, then "Skipped after an earlier automation action failed").
- `AutomationRunHistory.test.tsx`: the reason in the device row.
- `automationRunData.test.ts`: 3 skipped-count cases.
- After the fix, `automationFlowParity.integration.test.ts` failed on "an offline device under skip"; that is decision 1, and the case now pins the difference.
- Never red, because they are guards: the Queue and no-setting cases, and the other refusal codes.

## Refused calls

None.

## NOT verified

- The full API typecheck (test half): it ran out of memory here. CI decides.
- The full API unit suite and the full web suite: left to CI.
- No browser check and no run with a real agent.
- The translations were not reviewed by native speakers.
- The docs index was regenerated only for the automations page. A full regeneration also changes pages this PR does not touch, so the committed index was already out of date for those.

## Release note

Automations: a script or command set to "When offline: Skip" now records an offline device as skipped instead of failed. The run can finish as Completed, later actions still run on that device, and no failure notification is sent for it.
