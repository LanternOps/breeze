# Handoff: #15527, AI agents follow configuration policy windows

- PR: #15528, https://github.com/LanternOps/breeze/pull/15528
- Branch: `fix/15527-agent-policy-windows`. Not merged, issue not closed.
- Premise: confirmed on `main`. Agent run admission read only standalone windows.

## What changed

- `apps/api/src/services/aiAgents/runService.ts`, step 4: skip with `maintenance_window` when `isDeviceInMaintenanceWindow` or `checkDeviceMaintenanceWindow(...).active` is true. One after the other, in the existing `inSystemDbContext`. No catch. `isDeviceInMaintenanceWindow` is unchanged.
- `features/maintenance-windows.mdx`: new section "AI Agents". `features/ai-agents.mdx`: new `maintenance_window` row in the skip reason table. Docs index rebuilt; it also refreshes text of unrelated pages that the committed index lagged behind.
- No locale string and no AI tool note changed. The strings ("Respect maintenance windows", "Waits out maintenance windows.") name no kind of window. The tool notes on `main` do not say which windows hold an agent run.

## Release note

AI agents with "Respect maintenance windows" on now also wait for windows from configuration policies.

## To correct for PR #15513

Its text was not on `main` at the last merge. On branch `fix/15483-standalone-windows-status`, in `apps/docs/src/content/docs/features/maintenance-windows.mdx`:

1. Line 150, end of the bullet "AI agents that respect maintenance windows.": "This check reads only standalone windows." is now false. Suggested: "A window of the device's configuration policy holds it too; see [AI Agents](#ai-agents)."
2. Line 169, step 6: "Cancel or delete the standalone window, unless a software deployment uses it as its schedule or it holds AI agents. A policy window does not hold AI agent runs, so keep the standalone window for that." Now false. Suggested: "Cancel or delete the standalone window, unless a software deployment uses it as its schedule. A policy window holds AI agent runs too."
3. `apps/api/src/data/docsIndex.json` holds a copy of both: rebuild it with `npx tsx scripts/build-docs-index.ts`. Expect a merge conflict in this file.

Still true there: `usedFor` with `ai_agent_run_hold` (it describes the standalone window), and the note in `aiToolsFleet.ts` that such agents start no run in a standalone window.

## Review

Review run: in-session reviewer subagent. No high or medium findings, four low:

1. Docs: a failed check ends one attempt, but event triggers may be delivered again. Fixed.
2. No test for a failed standalone check. Fixed.
3. An AI Operator task skipped for a window is handed off, not kept waiting. Not changed, see decisions.
4. Existing resolver rules for unusable policy data. Not changed.

## Checks

| Check | Result |
|---|---|
| `runService` suites, `analysisProfile.admission`, `docsIndex` (after the last merge) | 7 files, 495 passed |
| Agents, flows, automation runtime, Wisp launchers, operator limits, `deploymentEngine` unit suites | 121 files, 2902 passed; before the last test and docs commits |
| `npx vitest run contract` | 291 files, 9650 passed, 3 skipped; before the last test and docs commits |
| Integration: `agentRunAdmission`, `aiAgentPatchReactive`, `ticketWorkAdmission`, `metricAnomalySubscriberAdmission`, `maintenanceWindowsPartnerRls`, `fixMemoryTriageShortCircuit`, `fixMemoryTxSafety` | 7 files, 83 passed; before the last test and docs commits and the merges of `main` |
| `pnpm pre-pr` | 58 passed, 1 failed: API typecheck, out of memory |
| API source typecheck (`tsc -b tsconfig.src.json`) | passed; before the last merge of `main` |
| API test typecheck (`tsc -b tsconfig.tests.json`) | out of memory on a second try, alone; left to CI |
| Scoped `tsc` on the two changed test files | passed; before the last merge of `main` |

The sibling suites that mock `../deploymentEngine` (`analysisProfile.admission`, `runService.ticketWork`, `.grantAdmission`, `.assessment`, `.troubleshoot`) pass unchanged.

## Seen red on the old code

- Unit: only a policy window open; neither open (the policy check was not called); the policy check throws.
- Integration: a run was created during an open policy window.
- Not seen red, because they pin behaviour that was already there: standalone only, setting off, no device, the standalone check throws.

## Refused calls

None.

## Not verified

- The full API test typecheck, the whole API and web unit suites and the other integration suites: left to CI. CI results were not awaited.
- `pnpm pre-pr` was not repeated after the last docs wording change and the last merge of `main`.
- No check in a running app.

## Decisions for the owner

1. Any open policy window holds the run, whatever its suppress options are. The setting speaks of windows, and the standalone check ignores options too.
2. An AI Operator task whose run is skipped for a window is handed off. That was already so for standalone windows and now applies to policy windows too. Should such a task wait instead?
3. "Waits out maintenance windows." in the agent summary was left as it is. A held trigger is skipped, not started later, for both kinds of window. Should the text say "Skips devices in a maintenance window."? That changes all locales.
