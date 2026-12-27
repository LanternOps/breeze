# Handoff: generic deployments refuse to start (#15469)

- **PR:** #15488, https://github.com/LanternOps/breeze/pull/15488 (branch `fix/15469-deployments-refuse-start`, `Refs #15469`)
- **State:** open, not merged. CI had just started when this was written.
- **Premise:** holds in the code. The integration test on the old code got `200` from initialize on real Postgres.

## Answers the brief asks for

- **Message:** used as suggested. Software deployments (**Fleet Management → Software**), running a script on devices, and the automation `run_script` action all exist.
- **Check before a person approves:** one exists, `precheckBeforeFiling` in `services/aiTools.ts`, and it is used. Only Breeze AI chat calls it. MCP approval requests (`services/mcpIntentCreation.ts`) and background agent runs (`services/aiAgents/runLoop.ts`) do not, so a person can still approve `start` there and then see it refused. As told, nothing was built for those.
- **Code in the pre-approval answer:** that hook returns only a string, so the code is a prefix: `DEPLOYMENT_SENDING_NOT_AVAILABLE: This deployment was not started: ...`. The tool's own answer has separate `error` and `code` fields.
- **Old tests that expected success or a status error (removed):**
  - `routes/deployments_actions.test.ts`: four initialize tests, two start tests.
  - `routes/deployments_devices_multitenant.test.ts`: four retry tests.
  - Their 404 cases are covered again in `routes/deployments_sending_not_available.test.ts`.
- **`docsIndex.json`:** regenerated with `scripts/build-docs-index.ts`. `aiToolsDocs.test.ts` reads that file.

## Review

Review run: in-session reviewer subagent. Nothing serious found. Fixed: two doc claims (pause, "stays in draft"), two stale comments, leftover test mocks. Not changed: the items under "Decisions for the owner".

## Checks

| Check | Result |
|---|---|
| Unit suites that name the touched code, plus the tool description and schema budget suites (163 files, 9077 tests) | First run: 17 failures, all from this change (old expectations and one device-scope contract). After the fixes, the three failing files pass in the re-runs below. |
| All contract tests, `npx vitest run contract` (290 files) | 9585 passed, 3 skipped |
| Re-run of the affected unit files after review fixes (10 files) | 294 passed |
| Integration suites on real Postgres that name the touched code (32 files) | 665 passed |
| `pnpm test:docs-automation` | 6 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: the API typecheck ran out of memory, so CI must confirm it |
| Typecheck of only the changed API source and test files and their imports | passed |

## Seen red first

- **Route tests:** 16 cases answered `500` or `400` instead of `501`. The `500`s came from mocked engine calls that returned nothing.
- **AI tool tests:** every start and resume case, the description, and all pre-approval cases.
- **Reaper unit test:** the old "no response from agent" text.
- **Integration, real Postgres:** two of three tests (initialize answered `200`; old reaper text). The third checks MFA and permission and passed before and after, as intended.

## Refused calls

None.

## Not verified

- The full API typecheck: it ran out of memory. Only the changed files and their imports were checked, and that passed.
- The whole API unit suite, the web suite and the other integration shards: left to CI.
- A build of the docs site, and a manual run against a live stack or a real agent.

## Decisions for the owner

1. **Status errors are gone on the four calls.** They answer `501` for every deployment or device status, where some statuses used to get `400`. "Initialize first" would point to a call that is not available either.
2. **Pause has no effect over the API.** `POST /deployments/:id/pause` accepts `downloading` and `installing`, but `pauseDeployment` only updates `running`. It answers `200`, writes an audit entry and leaves the status as it is. The brief keeps pause as is, so only the docs changed. Fix it or retire it with the rest?
3. **Cancel differs between the API and the AI tool.** The tool can cancel a draft and leaves `pending` device rows alone. The API refuses a draft and marks those rows `skipped`. Not changed.
4. **Web text still lists start and resume:** `components/ai-risk/tierConfig.ts` and the action labels in `locales/*/settings.json`. Outside the brief, not changed.
5. **Approval outside chat:** should MCP and background agent runs also call `precheckBeforeFiling`?
6. `reference/api.mdx` listed `PATCH /deployments/:id`. The route is `PUT`, so the row was corrected.

One private note for the orchestrator: look at `apps/api/src/services/aiToolsFleet.ts`.

## Release note

Generic deployments (the `/deployments` API and the `manage_deployments` AI tool) no longer report success for initialize, start, resume and retry, which never sent work to a device. The API calls answer `501` with `DEPLOYMENT_SENDING_NOT_AVAILABLE`, and the AI tool gives the same message for start and resume. Software deployments are not affected.
