# Handoff: spec for deployments in Configuration Policy windows

**PR:** #15383, https://github.com/LanternOps/breeze/pull/15383 (draft, base `main`, `Refs #14905`)
**Branch:** `spec/deployment-policy-windows`, one new file:
`docs/superpowers/specs/vuln-patch/2026-12-27-deployment-policy-windows-spec.md`. No code.

## Premise

It holds. A deployment stores `maintenance_window_id`, a row of `maintenance_windows` with one absolute start and
end. The wizard lists those rows. No page in `apps/web` creates one. Configuration Policy windows are recurring,
have a time zone and are resolved per device.

## The design in short

- New schedule type `policy_window`. Each device's `deployment_results` row waits; the scheduler reads the waiting
  rows that are due through a partial index, reads their windows in a batch, and starts each device with a
  conditional claim under the deployment's lock.
- The command expires 5 minutes before the window closes. A device it did not reach waits for the next window.
- The alternative (queue at once, hold at the claim) is compared in section 7 and not recommended.
- Five waves: storage and readers (M, migration), scheduler (L), API and assistant (M), web (M), several
  organizations (S). Wave 1 must run everywhere before wave 3.

## Decisions for the owner

| | Question | Recommendation |
|---|---|---|
| D1 | Devices without a window | They wait up to the limit and are shown in the review step |
| D2 | How long a device waits | 35 days, fixed |
| D3 | Does a window that suppresses patching open for deployments? | Yes, with a note in the review step |

Taken as defaults inside the spec: old windows stay for stored deployments and for API callers, and leave the
wizard; a retry waits for a window too; a running install is not stopped when the window closes.

## Review

Review run: in-session reviewer subagent. It read the spec against the code: 8 wrong facts or contradictions, 14
design gaps, 7 minor points. All were handled in the spec, except two notes on product docs outside this PR. The
recommendation of D3 changed because of it. There was no second review of the corrected text.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | done |
| `pnpm test:docs-automation` | 6 passed, 0 failed |
| `bash scripts/security/check-customer-pii.sh` | OK |
| `pnpm --filter @breeze/docs check` | 0 errors, 0 warnings, 0 hints |
| `pnpm --filter @breeze/docs build` | passed |
| `cd apps/api && npx vitest run contract` | 290 files passed; 9574 tests passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 0 failed, 0 skipped |

The contract run started on the first version of the spec; only the spec's text changed after that. `pnpm pre-pr`
ran on the final commit.

**Seen red:** nothing. **Refused calls:** none.

## Not verified

- The design is not built or measured: batch sizes, starts per minute, locking under load.
- The full API, web, shared and agent suites and the integration suites were left to CI. CI was not watched.
- The answer of the security review bot was not awaited.

## Notes

- One private note for the orchestrator: `apps/api/src/services/maintenanceWindowProjection.ts`
- One private note for the orchestrator: `apps/api/src/services/softwareDeploymentQueries.ts`
- One private note for the orchestrator: `apps/docs/src/content/docs/features/mcp-server.mdx` and
  `apps/docs/src/content/docs/features/software-inventory.mdx`
