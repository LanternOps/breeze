# Suspend BitLocker before a restart: API side (#13202) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server reads a new patch-policy switch, `rebootSuspendBitLocker`, and adds `suspendBitLocker: true` to every restart it sends to a Windows PC whose agent supports it; it records what the agent reports back.

**Architecture:** Two pull requests under wave #13202. **3a (events)** receives the agent's `restartBitLockerEvents` on the heartbeat, writes one receipt and one audit row per event in its own transaction, and acknowledges them. It changes no restart. **3b (policy)** adds the setting with its people and AI gates, one decision inside `prepareDeviceCommand` that adds the key and a server-only marker column, a delivery check in `partitionClaimable` that lets only marked rows through to supported agents, and the patch-job result for restarts not sent.

**Tech Stack:** Hono + Drizzle + Zod (Vitest); hand-written SQL migrations; `packages/shared` utilities.

**Spec:** `docs/superpowers/specs/devices/2026-12-04-bitlocker-suspend-before-restart-spec.md` (section "Server"), the maintainer's scope reply on #12321 (comment of 2026-12-10), and the #13259 review. Research with file:line references: kept with the contributor's notes, summarised per task below.

**Code state:** `main` at `ec444503e` (2026-12-15).

## Global Constraints

- Windows only, system drive only, switch off by default. Payload without the key = today's behaviour.
- No client may send `suspendBitLocker`; the fence (`restartSuspendFence.ts`) stays at every write lane. Only the decision adds the key, after the fence.
- Restart types: `reboot`, `reboot_safe_mode`, `force_reboot`, `schedule_reboot`.
- Policy read: `resolvePatchConfigPolicyForDevice` inside `withDbTransaction`, catch outside. A failed read restarts as today (no key) and writes an audit entry.
- The minimum agent version comes from the maintainers (`BITLOCKER_SUSPEND_MIN_AGENT_VERSION`); fails closed like `agentSupportsForceReboot`.
- Policy on + Windows + agent too old: the restart is **not sent**. Console 409 `AGENT_UPGRADE_REQUIRED`; automatic lanes treat it as an expected skip (no Sentry warning per sweep).
- No per-restart choice in this wave (that is #13203).
- Every catch around a query wraps it in `withDbTransaction`; no `withDbTransaction` beside siblings in `Promise.all`.
- New `org_id` table: RLS enabled + forced + policies in the creating migration; registered in `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts`, `CORE_TENANT_EXPORT_POLICY`, `CORE_DEVICE_CASCADE_DELETE_TABLES`, `CORE_DEVICE_ORG_DENORMALIZED_TABLES`, install-boundary classification. Composite FK to `devices(id, org_id)` is `DEFERRABLE INITIALLY DEFERRED` (tenancy-rls.md :43).
- Migrations: sort after the newest committed file (today `2027-02-19-130000-msrc-month-revisions.sql`; re-check when writing), idempotent, no inner `BEGIN`/`COMMIT`, scope line only if writing rows; then `pnpm db:check-drift`.
- Audit actions (activity labels in `deviceEventFeed.ts`): `device.reboot.bitlocker_suspended`, `…_not_needed`, `…_suspend_failed`, `…_resumed`, `…_released`, `…_resume_failed`, `…_other`, `…_policy_unavailable`, `…_agent_too_old`.
- Agent follow-ups from the #13259 review are **not** in this wave (they go with #13203).

## Review Focus

1. **A heartbeat with a mix of good, duplicate and malformed events** → each handled in its own transaction; duplicates acknowledged with no second audit row; a malformed event with a readable id gets a rejection receipt and is acknowledged; one failing event does not lose the others. (Task 3a.2)
2. **Redis or the policy read is down** → restarts go out as today, nothing throws, one audit entry. (Task 3b.3)
3. **A row marked by the server reaches an agent downgraded since** → cancelled at claim (reads the current agent version). (Task 3b.4)
4. **A patch job whose device has no summary row** → the row is created with the hold reason; a second finalize does not write a second audit entry. (Task 3b.5)
5. **A policy turned on through inheritance** (override delete, assignment, activate, child create, copy) by a person without MFA, or by an AI tool → refused. (Tasks 3b.2)

---

# PR 3a: events (`feat(api): receive the agent's BitLocker restart events`) — Refs #13202

### Task 3a.1: Receipts table

**Files:** migration `apps/api/migrations/<sorts last>-restart-bitlocker-event-receipts.sql`; schema `apps/api/src/db/schema/restartBitLocker.ts` (exported from `schema/index.ts`); registrations in `services/tenantCascade.ts`, `services/orgMergeRegistry.ts`, `services/tenantExportPolicyRegistry.ts`, `services/deviceCascadeTables.ts`, `routes/devices/core.ts`, `services/deviceInstallBoundary/classification.ts`.

**Interfaces:** table `restart_bitlocker_event_receipts(id uuid pk, org_id uuid not null → organizations on delete cascade, device_id uuid not null, event_id varchar(32) not null, outcome varchar(32) not null, rejected_reason varchar(64) null, received_at timestamptz not null default now())`, unique `(device_id, event_id)`, composite FK `(device_id, org_id) → devices(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED`; shape-5 policies like `endpoint_message_receipts` (`2026-12-29-200000-endpoint-messaging-tables.sql`). Export policy: all columns `included`. Merge: repoint. Device-move: restamped by `breeze_cascade_device_org_id()` (one disposition).

- [ ] Step 1: Run the contract suites before the change to see the new table flagged (they fail once the schema exists and registrations are missing).
- [ ] Step 2: Migration + schema + registrations.
- [ ] Step 3: `pnpm db:migrate && pnpm db:check-drift`; `cd apps/api && npx vitest run src/routes/devices/cascadeDelete.test.ts src/routes/devices/moveOrg.coverage.test.ts src/db/migrationRlsScope.test.ts src/db/autoMigrate.test.ts`; `pnpm test-stack up`, integration `tenantCascade`, `orgMergeRegistry`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, `orgLifecycleFoundations`, `installBoundaryContract`, then `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; forge a cross-tenant insert as `breeze_app` (must fail); `pnpm test-stack down`.
- [ ] Step 4: Commit.

### Task 3a.2: Ingest, audit, acknowledgement

**Files:** create `apps/api/src/services/restartBitLockerEvents.ts` + test; modify `routes/agents/schemas.ts` (next to `rollbackObservation` :604), `routes/agents/heartbeat.ts` (after :2931-2950; response :3572), `services/deviceEventFeed.ts` (`actionLabels` :438), `routes/agents/heartbeat.test.ts` (ack tests; parked `FORBIDDEN_KEYS` :10295-10311).

**Interfaces:**

```ts
export const RESTART_BITLOCKER_OUTCOMES: readonly string[]; // the 12 agent outcomes
export function restartBitLockerAuditAction(outcome: string): string; // map below
export async function ingestRestartBitLockerEvent(
  ctx: { deviceId: string; orgId: string; agentId: string; c: RequestLike },
  raw: unknown,
): Promise<{ ack: string | null }>; // ack = event id when a receipt exists (new, duplicate or rejected)
```

Schema member: `restartBitLockerEvents: z.array(z.unknown()).max(20).optional().catch(undefined)`; each item `safeParse`d in the service against `{ id: /^[a-f0-9]{32}$/, operation?: /^[a-f0-9]{32}$/, outcome: /^[a-z_]{1,32}$/, atUnixMs: int ≥ 0, source?: /^[a-z0-9_]{1,32}$/, owner?: ≤ 64, error?: ≤ 500 }`. Heartbeat: after `scoped`, one `withDbAccessContext(dbContext, …)`, sequential `for`, each `try { withDbTransaction(() => ingest…) } catch { log safeErrorMessage }`. Inside the transaction: `INSERT … ON CONFLICT (device_id, event_id) DO NOTHING RETURNING id`; inserted and valid → audit row in the same transaction via `buildAuditLogParams` + `db.insert(auditLogs)` + `markRequestAuditWritten()` (pattern `services/groupAdmissions.ts:297-317`), actor `agent`, resource `device`, details `{outcome, operation, source, owner, error, atUnixMs}`, result `failure` for `failed` and `resume_failed`. Id readable but rest malformed → receipt with `rejected_reason`, no audit. Id unreadable → no receipt, no ack (logged). Response `acknowledgedRestartBitLockerEventIds` (omitted when empty). Watchdog-role heartbeats ignore the member.

Audit map: `suspended`→`device.reboot.bitlocker_suspended`; `not_needed`, `not_protected`, `unavailable`, `already_suspended`→`…_not_needed`; `failed`→`…_suspend_failed`; `resumed_after_restart`, `resumed_by_windows`, `resumed_no_restart`, `resumed_deadline`→`…_resumed`; `released`→`…_released`; `resume_failed`→`…_resume_failed`; anything else→`…_other`.

Labels: suspended "BitLocker suspended for a restart"; not_needed "BitLocker suspension not needed for a restart"; suspend_failed "Restart stopped: BitLocker could not be suspended"; resumed "BitLocker protection back on"; released "BitLocker left as found"; resume_failed "BitLocker could not be switched back on"; other "BitLocker restart report".

- [ ] Step 1: Failing tests (`restartBitLockerEvents.test.ts`): each outcome → its action; same id twice → one audit row, acknowledged both times; a bad `outcome` with a good id → rejection receipt, acknowledged, no audit; bad id → not acknowledged; a throwing second event does not stop the third (heartbeat test); 21 events → member dropped; `failed`/`resume_failed` → result `failure`; heartbeat response carries the ids; parked heartbeat never returns the key; labels in `routes/devices/events.test.ts`.
- [ ] Step 2: Run, fail: `cd apps/api && npx vitest run src/services/restartBitLockerEvents.test.ts src/routes/agents/heartbeat.test.ts src/routes/devices/events.test.ts src/__tests__/dbTransactionPromiseAll.contract.test.ts`.
- [ ] Step 3: Implement. Step 4: Run, pass; integration `caughtQueryAgentPaths` on the test stack. Step 5: Commit.

**PR 3a description:** the outbox growth this fixes (today's servers strip the field); tenancy registrations; no behaviour change for restarts.

---

# PR 3b: policy (`feat(api): suspend BitLocker before restarts by policy`) — Closes #13202

### Task 3b.1: Version constant and the setting

**Files:** create `packages/shared/src/utils/restartBitLocker.ts` + test (export from `utils/index.ts`): `BITLOCKER_SUSPEND_MIN_AGENT_VERSION` (maintainers' value), `agentSupportsBitLockerSuspend(v)`, `RESTART_COMMAND_TYPES`. Migration `<sorts last>-patch-reboot-suspend-bitlocker.sql`: `ALTER TABLE config_policy_patch_settings ADD COLUMN IF NOT EXISTS reboot_suspend_bitlocker boolean NOT NULL DEFAULT false`; re-emit `breeze_partner_export_policy_settings_pre_patch` in full from `2027-02-17-121000-config-policy-automation-triggers.sql:209-358` (re-check it is still the newest definition) with `'rebootSuspendBitLocker', settings.reboot_suspend_bitlocker`, then `REVOKE`/`GRANT`. Plumb next to `rebootAllowDeferral`: `db/schema/configurationPolicies.ts:368`, `packages/shared/src/validators/index.ts:962`, `services/configurationPolicy.ts:1258,1821`, `services/configPolicyPatching.ts:377,455`, `routes/partnerApi/configuration.ts:46-62` (+ comment :43-44), `services/patchRebootHandler.ts` (`ResolvedRebootPlan.suspendBitLocker`).

- [ ] Step 1: Failing tests: version gate table (as `forceReboot.test.ts`: null, `dev`, blank, below, equal, prerelease of the minimum, above); validator default false and `'yes'` rejected; `configPolicyPatching` round trip; partner fixture `routes/partnerApi/configuration.test.ts:25-42`; `resolveRebootPlan` row true → true, no policy → false, throw → false.
- [ ] Step 2: Run, fail. Step 3: Implement. Step 4: Unit tests; `pnpm db:check-drift`; integration `patchCanonicalExportParity` (`EXPECTED_PATCH_EXPORT_KEYS`) and `partnerApiConfigurationWatermark` (expected to red until the key is added, then green, ACL check). Step 5: Commit.

### Task 3b.2: Who may turn it on (people and AI)

**Files:** generalise the readers in `routes/configurationPolicies/oemUpdatesGate.ts` by `(featureType, armed)` into a shared module `featureArmingGate.ts` (OEM keeps its names as thin wrappers); create `patchBitLockerGate.ts` (`checkPatchBitLockerArmAllowed`, code `patch_bitlocker_execute_required`); service helpers in `services/configurationPolicy.ts` next to `parentPolicyArmsOemUpdates` :652 / `policyEffectivelyArmsOemUpdates` :673 (generalised the same way); option `patchBitLockerArmAuthorized` on `addFeatureLink`/`updateFeatureLink` (:2435, :2625, :2846). Wire into `featureLinks.ts` patch branches (:474, :991) and override delete (:1312), `assignmentGates.ts` (`checkAddArming`, `policyArmsGatedFeature`), `crud.ts` child create (:137) and activate (:419), `configPolicyCopy.ts` (:240, patch case :540). AI: `PATCH_BITLOCKER_AI_REFUSAL` in `aiToolsConfigPolicy.ts` at link add/update/remove (:1671, :1783, :1880), `apply_configuration_policy` (:953), `activationRefusal` (:431), and `remove_configuration_policy_assignment` (:1086, new: refuse when the policy next in line for the target effectively has the switch on, following `assertCodeHandoffAllowed`, `configPolicyCodeAuthoring.ts:463-470`).

Armed = `settings?.rebootSuspendBitLocker === true`; turning on = previous not armed and next armed.

- [ ] Step 1: Failing tests mirroring the OEM suites (`oemUpdatesGate.test.ts`, `featureLinks.oemUpdates.test.ts`, `assignments.oemUpdates.test.ts`, `crud.oemUpdates.test.ts`, `assignmentGates.test.ts`, `crud.copy.test.ts`, `configPolicyCopy.test.ts`, `aiToolsConfigPolicy.test.ts` 'AI tools cannot arm vendor updates'): each door refuses without `devices.execute` or MFA, allows with both, never gates narrowing writes; AI refused at every door incl. assignment removal that exposes an inherited "on"; OEM tests unchanged and green.
- [ ] Step 2–4: Run, fail; implement; run the OEM and new suites. Step 5: Commit.

### Task 3b.3: The decision and the marker

**Files:** create `apps/api/src/services/restartBitLocker.ts` + test; modify `services/dispatchDeviceCommand.ts` (`prepareDeviceCommand` after the device read :217, before `queueCommand` :303; error union :103), `services/commandQueue.ts` (`queueCommand` option `bitlockerSuspend`), schema `db/schema/devices.ts` (`device_commands.bitlocker_suspend boolean NOT NULL DEFAULT false`, migration in this task), `routes/mobile.ts` (`runNonScriptQuickAction` :1651: call the decision before its raw insert), callers' refusal mapping: `routes/devices/commands.ts` (single → 409 `AGENT_UPGRADE_REQUIRED` with `minAgentVersion`; bulk → per-device failure), `routes/devices/forceReboot.ts`, `jobs/maintenanceRebootWorker.ts` (:283 refusal → expected skip like `tenant_inactive`), `services/oemUpdates/{rebootSweep,results}.ts`, `services/fixMemory/builtinActions.ts`, fleet findings worker; extend `__tests__/restartSuspendKey.contract.test.ts` (who may pass `bitlockerSuspend`).

**Interfaces:**

```ts
export type RestartBitLockerDecision =
  | { kind: 'unchanged' }                                  // not a restart, not Windows, policy off or unreadable
  | { kind: 'suspend'; payload: Record<string, unknown> }  // key added
  | { kind: 'agent_too_old'; minAgentVersion: string }
  | { kind: 'delay_not_allowed' };
export async function decideRestartBitLocker(
  device: { id: string; osType: string; agentVersion: string | null },
  type: string, payload: Record<string, unknown>,
  deps?: { readPolicy: (deviceId: string) => Promise<boolean | 'unknown'>; audit: … },
): Promise<RestartBitLockerDecision>;
```

`readPolicy` = `withDbTransaction(() => resolvePatchConfigPolicyForDevice(id))` with the catch outside → `settings.rebootSuspendBitLocker === true`, `null` → false, throw → `'unknown'` (+ audit `…_policy_unavailable`). New dispatch codes `bitlocker_agent_too_old` and `bitlocker_suspend_delay`: a `reboot` or `reboot_safe_mode` with a non-zero `delay` and the policy on is refused (the agent refuses a delayed suspend; design revision 3 §4.6, #12321 point 5); the console says to use an immediate restart.

- [ ] Step 1: Failing tests: non-restart type → no policy read; macOS → unchanged; policy off → unchanged; on + Windows + new agent → key + marker; on + old agent → `agent_too_old`, no insert; on + `reboot`/`reboot_safe_mode` with `delay` 5 → `delay_not_allowed`, no insert; `schedule_reboot` with `delayMinutes` 15 → suspend; read throws → unchanged + one audit entry, nothing throws; output never carries `suspendBitLocker: false`; the fence still refuses a client payload with the key; mobile on → insert carries key and marker, old agent → 409; maintenance worker → skip with no `captureMessage`; console single → 409 body.
- [ ] Step 2–4: Run, fail; implement; run (`dispatchDeviceCommand.test.ts`, `commandQueue.test.ts`, `routes/devices/commands.test.ts`, `forceReboot.test.ts`, `mobile.test.ts`, `maintenanceRebootWorker.test.ts`, `oemUpdates/*.test.ts`, contract test). Step 5: Commit.

### Task 3b.4: Delivery check

**Files:** `services/commandClaimEligibility.ts` (`ClaimEligibilityDevice` :107 gains required `agentVersion` and `osType`; `ClaimCandidate` :124 gains `bitlockerSuspend`; fence cancel :768); the three device selects and the push-claim candidate in `services/commandDispatch.ts` (:171-200, :487-497, :556-566).

Rule: a row carrying the key passes only when `bitlockerSuspend === true`, its type is a restart type, the device is Windows and `agentSupportsBitLockerSuspend(device.agentVersion)`; otherwise cancelled (`restart_suspend_not_allowed`, or new `restart_suspend_agent_too_old` when only the version fails).

- [ ] Step 1: Failing tests (`commandClaimEligibility.test.ts`, `commandDispatch.test.ts`): unmarked row with the key → cancelled (unchanged); marked + supported → claimable; marked + agent downgraded → cancelled `restart_suspend_agent_too_old`; marked non-restart type → cancelled; order still ahead of drain/teardown exemptions.
- [ ] Step 2–4. Step 5: Commit.

### Task 3b.5: Patch job result

**Files:** migration adds `patch_job_results.restart_hold_reason varchar(48) null`; schema `db/schema/patches.ts:321`; `services/patchRebootHandler.ts` (`executeReboot` option `patchJobId` → payload; result `notSent?: 'bitlocker_agent_too_old'`), `services/patchJobFinalizer.ts` (:694-767: pass `patchJobId`; on `notSent` lock the device's summary rows (`patchId IS NULL`) `FOR UPDATE`, create one if none, set the reason only when null and write one audit entry `…_agent_too_old` in the same transaction); 3a's ingest: a `failed` event whose owner command is a `schedule_reboot` with `payload.patchJobId` for the reporting device sets `bitlocker_suspend_failed` the same way.

- [ ] Step 1: Failing tests: finalizer with `notSent` and no summary row → row created with the reason, one audit; finalized twice → still one audit; a `failed` event for a patch restart → reason set; the command is matched by reporting device and type (another device's command is ignored); OEM callers unaffected.
- [ ] Step 2–4. Step 5: Full gate: `pnpm --filter @breeze/api test`; typecheck (`tsc --build apps/api/tsconfig.tests.json`); test stack + integration + rls-coverage; `pnpm pre-pr`. Commit.

**PR 3b description:** settings rule 9 (home Patch tab restart section; partner-wide with the existing overrides; resolver `resolvePatchConfigPolicyForDevice`; places configured 0 → 1); the gates; tenancy note: `config_policy_patch_settings`, `device_commands` and `patch_job_results` have no `org_id`, so the new columns need no export-policy entry (tenancy-rls.md :38, :83) — answers #12321 point 14; no web change (that is #13204).
