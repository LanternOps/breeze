# Handoff: #15483 standalone maintenance windows

- PR: #15513, https://github.com/LanternOps/breeze/pull/15513
- Branch: `fix/15483-standalone-windows-status`

## Answers

- **What still reads standalone windows** (behavior not changed):
  - `jobs/softwareDeploymentScheduler.ts`: the window linked to a software deployment. The deployment's own organization, status `scheduled`, stored start and end. A partner-wide window never matches.
  - `services/deploymentEngine.ts` `isDeviceInMaintenanceWindow`: status `scheduled`, matched by device, site or stored group ids. `targetType: "all"` without ids does not match. Its only live caller is AI agent admission (`services/aiAgents/runService.ts`); `filterEligibleDevices` and `getNextMaintenanceWindow` have no caller.
  - `services/maintenanceWindowProjection.ts`: the fallback when no policy window resolves within 30 days. Used for the AI patch agent's reboot plans.
- **Device status:** `active` and `source` as before; the four suppress flags are `false` for `standalone`; new `standaloneWindows` with name and `usedFor`. Policy answers are unchanged.
- **Analytics:** only devices in a policy window are excluded. `excludedDevices` goes down by the devices that are only in a standalone window; `liveUptime` can move either way.
- **API warnings:** `warnings: string[]`, only when there is one, as in the assignment and update ring routes.
- **Web:** no page creates, edits or shows suppress options of standalone windows. Two SLA strings were corrected in 8 locales.
- **AI tools:** description, inputs and notes of `manage_maintenance_windows`; the `mcp-server` and `ai-agents` docs pages.

## Overlap with open PRs

- #15488 (same tool file and docs pages, other lines) merged during the work and is merged into this branch. The only conflict was the generated `docsIndex.json`, which was built again.
- At the time of the check, 19 open PRs changed the generated `docsIndex.json`. Whoever merges second runs `npx tsx scripts/build-docs-index.ts`.

## Review summary

In-session reviewer subagent, one round: no critical or high findings; 2 medium, 4 low.
- Fixed: the move guide now keeps windows that hold AI agents; window ids and names in the status follow the read rules of `GET /maintenance/windows/:id`; `usedFor` is computed per device; the docs and the AI note name the patch agent; the SLA card text.
- Not changed: the status matches windows by execution groups, the AI agent check by stored groups. A window that targets only a group refused for execution can hold an agent run while the status says `none`. This was so before.

## Seen red first

- 11 new or changed tests before the implementation, 4 more before the review fixes.
- `aiTools.descriptionBudget.contract.test.ts` (tool description too long) and `aiToolsFleet.test.ts` (#10409 wording) caught my own wording; the text was fixed, not the tests.

## Checks

| Command | Result |
|---|---|
| `vitest run` on the changed API suites and the AI tool suites (final tree) | 28 files, 1008 tests passed |
| `vitest run src/locales src/components/analytics` in `apps/web` (final tree) | 40 files, 759 tests passed |
| `vitest run contract` in `apps/api` (before the last merge of `main`) | 290 files, 9590 passed, 3 skipped |
| AI, MCP and tool contract suites again, after the last wording change | 61 files, 4638 passed |
| Integration: `maintenanceWindowsPartnerRls`, `executionPathsIgnoreAdmissions`, `executionReviewedMatrix` (real Postgres, before the merges of `main`) | 3 files, 177 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: the API typecheck ran out of memory |
| API typecheck, source project plus the 8 changed test files (final tree) | passed |

The test database stack and dockerd were stopped before `pre-pr`.

## Not verified

- The full API test-project typecheck: it ran out of memory locally and is left to CI.
- The whole API and web unit suites, the other integration suites and the RLS coverage suite: left to CI.
- The contract and integration suites were not run again after the last merge of `main`.
- No manual check in a browser and no docs site build.
- The translations were not checked by native speakers.
- CI on the PR had not finished when this file was written.

## Refused calls

None.

## Decisions for the owner

1. "Respect maintenance windows" on an AI agent reads only standalone windows, so a policy window does not hold its runs. Documented, not changed. Should it read policy windows?
2. The Fleet page's "Maintenance" number counts standalone windows with status `active`, and I found no code that sets that status on a window. Left alone.
3. `suppressAlerts` and `suppressPatches` still default to `true` on create, so a create that leaves them out returns a warning. Changing the default would change stored values.
4. `active` stays `true` for a device that is only in a standalone window, so current clients do not break. A client that reads `active` alone still sees "in maintenance".

## Release note

Standalone maintenance windows are now reported as what they are: schedules that suppress nothing. The device maintenance status shows them by name with every suppress flag off, saving one with a suppress option on returns a warning, and SLA definitions that exclude maintenance leave out only devices in a configuration policy maintenance window. To suppress alerts, patching, automations or scripts, use a configuration policy maintenance window.
