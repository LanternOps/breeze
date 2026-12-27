# Handoff: spec for deployments in Configuration Policy windows, round 2

**PR:** #15383, https://github.com/LanternOps/breeze/pull/15383 (draft, base `main`, `Refs #14905`)
**Branch:** `spec/deployment-policy-windows`, one file:
`docs/superpowers/specs/vuln-patch/2026-12-27-deployment-policy-windows-spec.md`. No code. `main` was merged at
`ae2bae38a1`.

## The twelve points

Each was checked in the code first. Section numbers are those of the spec.

| Point | Holds? | What changed |
|---|---|---|
| 1. A start belongs to one attempt | Yes | The start locks only rows that still have the attempt number, next check and end of the wait that were read (2.3). The same guard for a new check time and the end of the wait (2.2). Every write of a command to its row, also a timeout, refusal or cancel, names command and attempt (2.4). |
| 2. Window asked again in the start | Yes | Step 4 of the start asks again for the locked devices; the deadline comes from that answer. The batch read only chooses candidates (2.3). |
| 3. The deadline is a point in time | Yes, with one correction: an install has **two** handovers, push and heartbeat claim. The second sending does not apply to it: `software_install` is a type that is left alone in `apps/api/src/services/commandReconcilePolicy.ts` (`COMMAND_RECONCILE_POLICY_REGISTRY`). | An absolute time from the start to `deliver_by`, checked with the database's clock in the update that hands over. The promise is "handed over in the window" (2.4). A test keeps installs out of the second sending. The agent checks too, right before its first change, in the new wave 6. |
| 4. Clock change | Yes | The deadline is the end of the part that is open now. The example 01:30 to 02:30 stands in 2.4 with its instants: open 05:30 to 06:00 UTC, closed until 06:30, open until 07:30. |
| 5. Cancel during a handover | Yes | A table of end states (2.6). The row stays open until the outcome is known: failed push gives cancelled, success gives completed, also a late one. New column `cancel_requested_at`. A command that was given back after a failed push still accepts a late success (2.5). |
| 6. Retry, cancel and start exclude each other | Yes | All three lock the deployment first. A retry while the first installer may still run waits for twice the install timeout from the handover (2.7). |
| 7. One lock order | Yes | The table in 2.8, with 17 paths. The changes to paths of today are in wave 1b. The device lock is `FOR KEY SHARE`, with skip; the text says why nothing on a second connection waits for it. |
| 8. Every wait ends | Yes | Three states, each with a clock, a rule for each way out of them, and a last limit one day after the wait. A deployment without devices reads as cancelled (2.9). |
| 9. A late success | Yes | A success of any attempt completes the row; a newer attempt that is not handed over is dropped (2.5). One case is left and named: the answer of a successful install never comes back, a person retries, and there is no detection rule. |
| 10. `latest` | Yes | 2.3 and the review step (5.1) say that the version is the one of the day of the install. |
| 11. Order of the waves | Yes | The create asks the running servers: a feature in the instance registry for API processes, a name on the reaper's worker for job processes. Else it answers 409 (9). |
| 12. Two facts | Both were to be corrected | The access rule of `deployment_results` follows the device (`apps/api/migrations/2026-04-11-bucket-c-phase-5-admin-cold-rls.sql`). The reaper knows the refusal (`result.deliveryRefusal` in `reapStaleDeviceCommands`), but `propagateTimedOutDeviceCommand` gets only the text; the spec passes it as a field. |

## Waves

| Wave | Size | Change |
|---|---|---|
| 1a storage, readers, marker of the servers | M | split off, migration |
| 1b locks, cancel, retry, reaper, late answers, deadline | L | new size |
| 2 scheduler | L | same |
| 3 API and assistant | M | plus the check of the servers |
| 4 web | M | same |
| 5 several organizations | S | same |
| 6 agent | S | new, optional in time |

## Decisions for the owner

D1 to D3 are unchanged; no point needed a new one.

| | Question | Recommendation |
|---|---|---|
| D1 | Devices without a window | They wait up to the limit and are shown in the review step |
| D2 | How long a device waits | 35 days, fixed |
| D3 | Does a window that suppresses patching open for deployments? | Yes, with a note in the review step |

Taken as defaults, to be overruled if wanted: a cancel leaves a handed-over install open until its outcome is known; the
hold after an unfinished install is twice the install timeout; while an old server runs, the create is refused and not
queued.

## Review

Review run: in-session reviewer subagent. It read the second version against the code: 24 findings, all handled. Among
them were the three paths that the lock table missed, the count of workers that would have refused every create on a
single server, and the third handover that does not exist. The corrected text had no second review.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` after the merge | done |
| `pnpm test:docs-automation` | passed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | passed |
| `pnpm --filter @breeze/docs build` | passed |
| `cd apps/api && npx vitest run contract` | 290 files passed; 9580 tests passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped |

All but `pnpm pre-pr` started on the first commit of this round; only the spec's text changed after that. `pnpm pre-pr`
ran on the final commit.

**Seen red:** nothing. **Refused calls:** none.

## Not verified

- The design is not built. The lock order was checked by reading only. Not traced: the order in which a merge of two
  organizations reaches `software_deployments`. The start does not depend on it, because it waits for no device.
- That BullMQ lists its workers with their names was read in the library, not tried. A Redis service that does not
  allow the list of clients keeps the create refused.
- The full API, web, shared and agent suites and the integration suites were left to CI. CI was not watched.
- The answer of the security review bot was not awaited.

## Notes

- One private note for the orchestrator: `apps/api/src/services/commandDispatch.ts`
- One private note for the orchestrator: `apps/api/src/services/softwareDeploymentLifecycle.ts`
- One private note for the orchestrator: `apps/api/src/services/deviceInstallBoundary/handlers/commands.ts`
- From round 1, one private note each: `apps/api/src/services/maintenanceWindowProjection.ts`,
  `apps/api/src/services/softwareDeploymentQueries.ts`, and
  `apps/docs/src/content/docs/features/mcp-server.mdx` with
  `apps/docs/src/content/docs/features/software-inventory.mdx`
