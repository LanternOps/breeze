# Handoff: spec and plan for deployments in Configuration Policy windows, round 3

**PR:** #15383, https://github.com/LanternOps/breeze/pull/15383 (draft, base `main`, `Refs #14905`)
**Branch:** `spec/deployment-policy-windows`, two files, no code. `main` was merged at `29007a9cde`.

- Spec: `docs/superpowers/specs/vuln-patch/2026-12-27-deployment-policy-windows-spec.md`, approved 2026-12-27
- Plan: `docs/superpowers/plans/vuln-patch/2026-12-27-deployment-policy-windows.md`

## What changed in the spec

"Ruled: a" stands at D1, D2 and D3, and the text that argued for them is gone. Facts that were wrong or that changed:

| Fact | Correction |
|---|---|
| A failed push locks the row first | Not when the answer to a heartbeat gives a command back in the transaction that claimed it: that one holds the command already and touches only the command |
| A command goes back after a failed push | Also when a relay to an API process that ended is withdrawn. It gets the note "sent once" too |
| `markCommandsSent` has no caller | Two test files call it. They change with it |
| A second read returns the devices behind a count | The shared device list reads `POST /devices/query`, so it is a projection of that list |
| Permission of the preview | `devices:execute` and MFA, like the preview for several organizations |
| The server learns `window_passed` with the agent | It learns it one release before (wave 1b-5) |
| The reaper takes the row first | Its transaction holds commands of all types and waits. Installs get a transaction of their own |
| Rules for `policy_window` read the schedule type | A device can answer after it moved, and its deployment stays in the old organization. The row says it itself (`window_wait_until` is never emptied) |
| Not in the spec before | A person who started the deployment and loses the permission during the wait: the devices that are left end as cancelled at their handover and say why |

## Waves

Release N changes how every install takes its locks and creates nothing new. N+1 is the feature. N+2 is the agent.

| Wave | Release | Content | Needs | Size |
|---|---|---|---|---|
| 1a | N | Columns, status, counts, shared check of the running servers (migration) | – | M |
| 1b-1 | N | Row before command: paths that never wait (claim, reaper) | 1a | S |
| 1b-2 | N | Row before command: paths that wait (answers, failed push, a person's action) | 1b-1 | M |
| 1b-3 | N | Row before command: move, delete, decommission, new agent | 1b-2 | M |
| 1b-4 | N | The deadline as a time, checked at the handover | 1b-2 | M |
| 1c | N | The fan-out for a part of the devices | 1b-4 | S |
| 2a | N | The windows of many devices in one read | – | M |
| 1b-5 | N+1 | Back to waiting; which answer counts | 1b-3, 1b-4 | M |
| 1b-6 | N+1 | Every wait ends | 1b-5 | M |
| 1b-7 | N+1 | Cancel and retry | 1b-5 | M |
| 2b | N+1 | The scheduler's step and the start | 1b-6, 1b-7, 1c, 2a | M |
| 3a | N+1 | Preview and device projection | 2a | M |
| 3b | N+1 | Create, reads, API docs | 2b, 3a | M |
| 3c | N+1 | The assistant | 3b | S |
| 4a | N+1 | Web: wizard | 3b | M |
| 4b | N+1 | Web: list, page, cancel, docs | 3b | M |
| 5 | N+1 | Several organizations | 3b, 4a | M |
| 6 | N+2 | The agent looks at the time | 1b-5 released, 2b | S |

Side by side: 2a with 1a to 1c; 1b-3 with 1b-4 and 1c; 1b-6 with 1b-7; 3a with 1b-5 to 2b; 3c, 4a and 4b. Fixed rules: 1b-2 and
1b-3 ship in one release; 4a and 4b ship in one release; 6 never ships in the release of 1b-5.

**The shared check** is `services/serverFeatures.ts`, wave 1a. The feature for approved and denied titles adds its name to
`SERVER_FEATURES` and asks `isServerFeatureReady(name)`.

## Still open

| Question | Recommendation |
|---|---|
| A person who started a deployment leaves during the 35 days: the devices that still wait are cancelled one by one as their windows open. Is that enough? | Yes. The check at the handover stays as it is, the page says why, and another person deploys again |

The feature issue and its wave issues are not registered yet; the plan says to do it before wave 1a.

## Review

Review run: in-session reviewer subagent. It read the plan against the code: 19 findings, all handled. The two most important:
the reaper could wait while it held a row, and an answer after a device moved could not read its deployment. The corrected text
had no second review.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | done |
| `pnpm test:docs-automation` | 6 passed, 0 failed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors |
| `pnpm --filter @breeze/docs build` | passed |
| `cd apps/api && npx vitest run contract` | 290 files passed; 9585 tests passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 0 failed, 0 skipped |

All but `pnpm pre-pr` started on the first commit of the plan. While the contract tests ran, `main` was merged (four commits) and
the two documents were corrected. `pnpm pre-pr` ran on the final commit.

**Seen red:** nothing; no test was written. **Refused calls:** none. The footer under the `@strix-security review` comment was added by the tool, not by the file that was sent.

## Not verified

- Nothing is built, and every statement about locks comes from reading. Each wave names its tests with a real database.
- Wave 1b-2 first has to confirm how each transport treats an error in the transaction that stores an answer.
- That the preview's device list fits the time limit of the shared list with 10,000 devices. Wave 3a measures it and stops if not.
- The full API, web, shared and agent suites and the integration suites were left to CI. CI was not watched.
- The answer of the security review bot was not awaited.

## Notes

One private note for the orchestrator each, unchanged from rounds 1 and 2:

- `apps/api/src/services/commandDispatch.ts`
- `apps/api/src/services/softwareDeploymentLifecycle.ts`
- `apps/api/src/services/deviceInstallBoundary/handlers/commands.ts`
- `apps/api/src/services/maintenanceWindowProjection.ts`
- `apps/api/src/services/softwareDeploymentQueries.ts`
- `apps/docs/src/content/docs/features/mcp-server.mdx` and `apps/docs/src/content/docs/features/software-inventory.mdx`
