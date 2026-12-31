---
tracking_issue: 13203
parent_issue: 13199
---

# BitLocker suspend: per-restart operator choice (W04) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An operator can send one Reboot, Safe Mode, Force reboot or bulk restart with `bitLockerChoice: 'none'`, so that restart goes out without suspending BitLocker even when the device's patch policy has the switch on; the choice is recorded in the restart's audit entry. Also folds in the maintainer follow-ups from the agent PR #13259.

**Architecture:** One optional request field, `bitLockerChoice: 'policy' | 'none'` (absent = `policy`), on the three console restart routes. It travels only through `DispatchDeviceCommandInput` into `prepareDeviceCommand` and `decideRestartBitLocker`, where `none` returns "unchanged" before the policy read. No queue option, no worker and no AI lane can pass it; a contract test pins who may name it. A raw-body pre-check refuses near-miss spellings and the field inside `payload`, because the non-strict schemas would otherwise drop them silently and the restart would suspend.

**Tech Stack:** Hono + Zod (API), Vitest, Postgres integration tests, Go (agent follow-ups).

**Spec:** `docs/superpowers/specs/devices/2026-12-04-bitlocker-suspend-before-restart-spec.md` (rule 3 at :42, decision at :198, delivery step 4 at :241), narrowed by the maintainer on #13203 (2026-12-10): `policy` (default) or `none`, anything else refused; `none` needs only the normal restart permission, no step-up, bulk may carry it; applies to Reboot, Safe Mode, Force reboot and bulk; patch and maintenance-window restarts follow the policy only; the operator's `none` is recorded in the restart's audit entry; no AI-tools switch. Research: `notes/bitlocker-suspend/w04-research.md` (outside the repo).

## Global Constraints

- Field name `bitLockerChoice`, values exactly `'policy' | 'none'`; anything else is a 400. Never a name that matches the fence's `suspendbitlocker` or the marker's `bitlockerSuspend` (`restartSuspendKey.contract.test.ts`).
- `none` adds no gate: same permission and MFA as the route has today; Force reboot keeps its existing step-up grant, and the grant digest (`forceRebootResourceDigest`) does not change.
- The choice never reaches `queueCommandForExecution` / `queueCommandForExecutionWithSystemPrecheck` options, `aiDispatchDeviceCommand`, `aiQueueCommand`, workers, fleet-finding remediation, AI Suggested Fixes or `schedule_reboot`.
- Audit: the route's own entry records `bitLockerChoice: 'none'` when the operator chose it (`device.command.queue` single and bulk, `agent.command.force_reboot`). Nothing is added when it is `policy` or absent, so existing audit rows keep their shape.
- No migration, no new table, no setting (settings rule 9 does not apply: this is a per-request option, not a setting).

## Rulings (proposed; the person approving the plan can overturn any)

1. **`none` also skips the delay and agent-version refusals.** It returns before the policy read, so a delayed Reboot or a too-old agent with `none` goes out as today. That is the point of "don't suspend": nothing to refuse. Stated in the PR.
2. **The mobile quick-action route (`POST /mobile/devices/:id/actions`) stays policy-only and refuses the field** (400). The current mobile app restarts through `POST /devices/:id/commands`, so it gets the choice there; the quick-action route has its own decision call and no known caller for a restart.
3. **Refused, not ignored:** the field on a non-restart type (400 `BITLOCKER_CHOICE_NOT_APPLICABLE`); a top-level key that case-folds to contain `bitlocker` other than exactly `bitLockerChoice` (400); a key folding to `bitlockerchoice` inside `payload` (400). On a non-Windows device `none` is accepted and is a no-op, still audited.
4. **Echo:** when the request carried `bitLockerChoice`, the success body carries it back (single, bulk, force reboot), so a client can tell an API that does not know the field (it would be absent) from one that applied it.
5. **Explicit `policy` is accepted** and behaves as absent.
6. **The patch restart hold is untouched by `none`** (it concerns `schedule_reboot` only).
7. **One pull request** for the API change and the agent follow-ups, as the maintainer suggested on #13259.

## Review Focus

1. A misspelt field (`bitlockerChoice`, `bitLocker: 'none'`) on the non-strict schemas: must be a 400, never a silent strip that suspends.
2. `{ payload: { bitLockerChoice: 'none' } }`: must be a 400, not a restart that follows the policy.
3. An AI lane passing `none` (type spread through `aiDispatchDeviceCommand`, or `aiOrigin` set): must be refused.
4. Bulk with `none` across mixed devices (Windows with the policy on, too old, macOS): every device restarts unsuspended and each per-device audit entry carries the choice.
5. Force reboot with `none` and no step-up grant: still refused for the missing grant.

---

### Task 1: Shared choice values

**Files:** Modify `packages/shared/src/utils/restartBitLocker.ts`; Test `packages/shared/src/utils/restartBitLocker.test.ts`.

**Interfaces:** Produces `RESTART_BITLOCKER_CHOICES = ['policy', 'none'] as const`, `type RestartBitLockerChoice`, `isRestartBitLockerChoice(value: unknown): value is RestartBitLockerChoice`.

- [ ] Failing test: `names the two per-restart choices` (`['none','policy']` sorted; `isRestartBitLockerChoice('none')` true; `'suspend'`, `'None'`, `''`, `undefined` false).
- [ ] Run `cd packages/shared && npx vitest run src/utils/restartBitLocker.test.ts`: FAIL (not exported).
- [ ] Implement; run again: PASS. Commit `feat(shared): the per-restart BitLocker choices (#13203)`.

### Task 2: The seam (dispatch + decision + AI lanes + contract)

**Files:** Modify `apps/api/src/services/restartBitLocker.ts:112`, `apps/api/src/services/dispatchDeviceCommand.ts:49-77` and its refusal union, `apps/api/src/services/aiDispatch.ts:207-219`, `apps/api/src/__tests__/restartSuspendKey.contract.test.ts`. Tests: `services/restartBitLocker.test.ts`, `services/dispatchDeviceCommand.test.ts`, `services/aiDispatch.test.ts`, `services/restartBitLocker.integration.test.ts`.

**Interfaces:**
- Consumes Task 1.
- `DispatchDeviceCommandInput.bitLockerChoice?: RestartBitLockerChoice`.
- `decideRestartBitLocker(device, type, payload, options?: { choice?: RestartBitLockerChoice })`: `none` → `{ kind: 'unchanged' }` immediately after the restart/Windows check (before the null-minimum check, the policy read, the delay and version refusals).
- New refusal code `bitlocker_choice_not_applicable` from `prepareDeviceCommand` when `bitLockerChoice` is set and the type is not a restart type, or when `aiOrigin` is set.
- `aiDispatchDeviceCommand` input type omits `bitLockerChoice` and the function drops it at runtime.

- [ ] Failing tests:
  - decision: `none skips the policy read and sends no key` (policy reader mock not called; Windows, policy on, too-old agent, `delay: 5` all → unchanged); `policy behaves as absent`.
  - dispatch: `none on a reboot reaches the decision`; `refuses the choice on a non-restart type`; `refuses the choice when an AI decided the command`.
  - aiDispatch: `drops bitLockerChoice` (runtime, cast through `unknown`).
  - contract: `only the console restart routes, their schemas, the dispatch seam and the decision name bitLockerChoice` (allowlist like `MARKER_ALLOWED`).
  - integration (real Postgres): partner policy on, `none` → row has no `suspendBitLocker` key and `bitlocker_suspend` false.
- [ ] Run each: FAIL for the missing behaviour.
- [ ] Implement; run: PASS. Commit `feat(api): bitLockerChoice none skips the BitLocker policy for one restart (#13203)`.

### Task 3: Console routes, single and bulk (`POST /devices/:id/commands`, `POST /devices/bulk/commands`)

**Files:** Modify `apps/api/src/routes/devices/schemas.ts:368-425`, `apps/api/src/routes/devices/commands.ts` (pre-check beside `refuseIsolationCommand` :61, dispatch calls :268 and :643, refusal maps :187-203 / :305-321 / :658-690, audits :350-362 / :693-705, success bodies). Tests: `routes/devices/commands.test.ts`, `routes/devices/schemas.test.ts`.

**Interfaces:** Consumes Task 2. Produces a reusable middleware `refuseBitLockerChoiceMisuse` (exported for Task 5) and response field `bitLockerChoice` (echo).

- [ ] Failing tests (single and bulk each): accepted with `none` on `reboot` and `reboot_safe_mode` and passed to `dispatchDeviceCommand`; 400 on `script` with the field; 400 on `bitLockerChoice: 'suspend'`; 400 on `bitlockerChoice: 'none'` and on `bitLocker: 'none'`; 400 on `payload.bitLockerChoice`; audit details carry `bitLockerChoice: 'none'` (bulk: every per-device entry) and nothing when absent; success body echoes the field; the new refusal code maps to 400 `BITLOCKER_CHOICE_NOT_APPLICABLE`.
- [ ] Run `cd apps/api && npx vitest run src/routes/devices/commands.test.ts src/routes/devices/schemas.test.ts`: FAIL.
- [ ] Implement; run: PASS. Commit `feat(api): Reboot, Safe Mode and bulk restarts take bitLockerChoice (#13203)`.

### Task 4: Force reboot (`POST /devices/:id/force-reboot`)

**Files:** Modify `apps/api/src/routes/devices/forceReboot.ts` (strict schema :52-57, dispatch :186-210, audit :246-261, success body). Test `routes/devices/forceReboot.test.ts`.

- [ ] Failing tests: `none` passed to dispatch and recorded in `agent.command.force_reboot`; echoed; 400 on another value; **still 403/step-up refusal without a grant when `none` is sent**; the grant digest is unchanged (same grant works with and without the field).
- [ ] Run, FAIL; implement; PASS. Commit `feat(api): Force reboot takes bitLockerChoice (#13203)`.

### Task 5: Mobile quick action refuses the field

**Files:** Modify `apps/api/src/routes/mobile.ts:1499-1503` (mount `refuseBitLockerChoiceMisuse` in its refuse-all mode). Test `routes/mobile.test.ts`.

- [ ] Failing test: `POST /mobile/devices/:id/actions` with `bitLockerChoice: 'none'` → 400 naming `POST /devices/:id/commands`; without it, behaviour unchanged.
- [ ] Run, FAIL; implement; PASS. Commit `fix(api): the mobile quick action refuses bitLockerChoice instead of dropping it (#13203)`.

### Task 6: OpenAPI and docs

**Files:** `apps/api/src/openapi.ts` (`/devices/{id}/commands` :3487-3505, add `bitLockerChoice`; fix the stale type enum to include `reboot_safe_mode`; `/devices/{id}/force-reboot` :2692-2740), `apps/docs/src/content/docs/agents/commands.mdx` (:320-322 stale caution; the field; :334 and :749 `schedule_reboot` timing: the suspend runs one minute before the restart, so at scheduling time with `delayMinutes: 1`), `apps/docs/src/content/docs/reference/api.mdx:82-83`, the spec (:123 soften "64 s", §D timing note, record rulings 2 and 4), `apps/api/src/services/restartBitLocker.ts:135-136` comment.

- [ ] `npx vitest run src/services/mcpGuidancePromptTools.test.ts` and any openapi test pass; docs build check if one exists (`pnpm --filter docs build` only if quick). Commit `docs: per-restart BitLocker choice; schedule_reboot suspend timing (#13203)`.

### Task 7: Agent follow-ups from #13259

**Files:** `agent/internal/restartsuspend/guard.go` (:379-384 suspend, :416-421 switch-back, :424-427 `closeWith`, :537-542 "64 s" comment), `agent/internal/remote/tools/types.go:799-835`, tests `agent/internal/remote/tools/system_bitlocker_test.go:104-125`, `agent/internal/restartsuspend/guard_test.go`.

- [ ] Failing test: `ParsePayloadTrue` errors name the received type (string `"true"` → message contains `string`; `1` → `float64`; `false` → `bool`).
- [ ] Implement: message `"%s must be the boolean true when present, got %T %v"`; move `ParsePayloadTrue` and its doc comment so `ParsePayloadInt` keeps its own.
- [ ] INFO lines: `BitLocker suspended for a restart` (operation, owner, source, restarts left); `BitLocker protection switched back on` (operation, outcome); `BitLocker suspension closed without the agent switching it back` (operation, outcome) in `closeWith`. A log test only if the package already captures logs; otherwise none (ledger ruling).
- [ ] Soften the comment to "seconds to about a minute after boot (8 s and 64 s seen on lab VMs)".
- [ ] Run `cd agent && umask 022 && CGO_ENABLED=0 go test ./internal/heartbeat/ -run 'RestartSuspend|RestartBitLocker' && go test -race ./internal/restartsuspend/... ./internal/remote/tools/... ` and `golangci-lint run --new-from-rev=refs/remotes/origin/main ./...`: PASS. Commit `fix(agent): BitLocker suspend log lines and a clearer payload error (#13203)`.

### Finish

- Full checks: shared suite; API unit suite in 4 shards; the restart integration files on a test stack; `test:rls-coverage` not needed (no schema change) but the contract tests run; eslint on changed files; API `tsc --build tsconfig.tests.json`; agent tests + lint.
- One independent review of the whole branch; fix Critical/Important.
- PR: `Closes #13203`, `Part of #12321`; mention rulings 1–7 and the mobile route.
