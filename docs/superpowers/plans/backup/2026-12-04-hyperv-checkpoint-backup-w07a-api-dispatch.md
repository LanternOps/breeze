---
title: Hyper-V checkpoint backup W07a, API dispatch, opt-in and restore routing
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W07a (API part; W07b is the web part)
wave_issue: LanternOps/breeze#13229
depends_on: W05a merged
status: approved, revised after review (2026-12-04)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W07a: API Dispatch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** with the rollout flag on for an organisation, a backup policy (or backup profile) set to the checkpoint method makes every scheduled and on-demand Hyper-V backup for its devices carry `backupMethod: "checkpoint"` and a `jobId`; restores route `hyperv_checkpoint` snapshots to capable helpers; the assurance script exercises both kinds against the exact snapshot and job it created and fails on anything but a completed job.

**Architecture:** A tri-state server flag (`off | canary | on`, org allowlist for canary) in the `backupIndexDeltaFlag.ts` style, read per call. Whether the method is available is answered per organisation by an authenticated route, never by the public `/config`. Two fields join the Hyper-V source settings where `consistencyType` lives (inline `targets` and profile `selections.hyperv`): `method` (`export` default, `checkpoint`) and `crashConsistentFallback`. One helper reads them from a resolved backup config, taking the Hyper-V selection spec for a profile-linked policy and the settings row's targets otherwise; the worker, the on-demand route and the AI tool all use it. The resolver and dispatchers emit payload fields only when the flag allows the device's org; W05a's gates then refuse helpers without the capability. Restores accept both kinds, add `backupKind` to the payload, and are never gated by the flag.

**Tech Stack:** Zod 4 (`@breeze/shared`), Hono + Drizzle, BullMQ worker, Vitest, bash + jq (assurance script), Starlight MDX.

**Spec:** spec Part 4 "Decisions after the spike"; overview decisions 1 to 3 and "Review record".

**Baseline:** `main` with W05a merged. Step 0: rebase; confirm `grep -n "hypervCheckpointHelperRefusal" apps/api/src/services/backupWriteHelperGate.ts` hits.

## Code facts this plan builds on (verified on main)

- `GET /api/v1/config` is unauthenticated and env-derived (`apps/api/src/routes/config.ts:19-22`): it cannot say whether one organisation is in a canary list.
- For a profile-linked policy the Hyper-V settings live in the resolved `selectionSpecs` (`featureConfigResolver.ts:1066-1072`, built by `backupSelectionSpecs`), while today's on-demand route and AI tool read only `resolvedConfig.settings.targets` (`routes/backup/hyperv.ts:343,394`, `services/aiToolsHyperv.ts:326,343` via `hypervStagingDirFromSettings`, `featureConfigResolver.ts:2415-2430`).
- The backup-target validators are exported from the shared barrel by name (`packages/shared/src/validators/index.ts:1230-1260`), so a new export must be added there.
- The AI tool's backup payload sends `backupJobId` (`aiToolsHyperv.ts:370`), but the agent reads `jobId` (`agent/cmd/breeze-backup/exec_hyperv.go:257`) and silently skips the attestation without it (`exec_hyperv.go:778-780`). Today's AI-triggered Hyper-V export backups are therefore unattested. The stale-command reaper reads either name (`jobs/staleCommandReaper.ts:1578-1580`).
- The worker forwards `consistencyType` from targets (`jobs/backupWorker.ts:631-636`); W05b's engine ignores it for the checkpoint type.
- Assurance: `lab.sh` `snapshots()` projects away `backupKind` (`scripts/backup-assurance/lab.sh:115`), `wait_job` returns 0 for `failed`, `cancelled` and `partial` (`lab.sh:106-114`), `cells-hyperv.sh` `jobid()` does not read `restoreJobId` (`cells-hyperv.sh:17`), which the restore route returns as `data.restoreJobId` (`routes/backup/hyperv.ts:669-676`), and H1 takes the first non-file snapshot (`cells-hyperv.sh:27`).

## No migration

`method` and `crashConsistentFallback` live in `config_policy_backup_settings.targets` and `backup_profiles.selections` (both jsonb, already classified); the flag is an environment variable. No table, column or registry change.

## Global Constraints

- Flag: `BACKUP_HYPERV_CHECKPOINT` = `off` (default) | `canary` | `on`; `BACKUP_HYPERV_CHECKPOINT_ORG_IDS` (comma-separated UUIDs) for `canary`. Read on every call.
- Availability is never exposed on `/config`. The availability route answers for one org the caller can access; with no org (a partner-level policy) it answers `true` only when the flag is `on`.
- Default method is `export`. The checkpoint method is dispatched only when the policy (or the on-demand request) asks for it **and** the flag allows the device's org. Flag not allowing → the export method runs; an explicit on-demand request for `checkpoint` is answered 409 instead.
- `allowCrashConsistent: true` is sent only with `backupMethod: "checkpoint"` and only when `crashConsistentFallback` is true. `consistencyType` is still forwarded and is ignored by the checkpoint engine.
- Every `hyperv_backup` payload carries `jobId` (the AI tool keeps `backupJobId` too, for the reaper).
- Restores of either kind are never gated by the flag.
- Settings Rule 9 (`docs/agents/settings.md`): home = the backup feature's Hyper-V source settings, next to `consistencyType` (inline targets for a custom link, the profile's Hyper-V selection for a profile-linked one); level = policy (and profile), resolved per device through the winning backup link; resolver = `resolveBackupConfigForDevice` → `backupSelectionSpecs` / `resolveBackupTargets`, read through `hypervMethodFromResolvedConfig`; places configured: 0 before, 1 per link shape after.
- The AI tool input schema does not grow (tool-index budget): `trigger_hyperv_backup` uses the device policy's method.

## Review Focus

1. **Flag turned off with policies still set to checkpoint.** Expected: scheduled backups run the export method; no job fails for it. Pinned by Task 3 (`dispatches export while the flag is off`).
2. **A canary-excluded tenant.** Expected: the web is told the method is unavailable for that org; another org in the list is told it is. Pinned by Task 1 (`answers per org during canary`).
3. **A profile-linked policy, on demand.** Expected: the profile's `selections.hyperv.method` reaches the REST and AI payloads. Pinned by Task 4 (`uses the profile hyperv selection's method for an on-demand backup`, AI equivalent).
4. **AI-triggered backup.** Expected: payload carries `jobId`, so the agent attests the snapshot. Pinned by Task 4 (`trigger_hyperv_backup sends jobId`) and the lab proof.
5. **vTPM VM restored to a different device from an adopted snapshot.** Expected: warning. Pinned by Task 5 (`warns for a vTPM snapshot adopted by reconciliation`).

---

### Task 1: Rollout flag and the per-org availability route (Sonnet)

**Files:**
- Create: `apps/api/src/services/backupHypervCheckpointFlag.ts`, `backupHypervCheckpointFlag.test.ts` (shape of `backupIndexDeltaFlag.ts:1-80`)
- Modify: `apps/api/src/routes/backup/hyperv.ts` (new `GET /checkpoint-availability`, same auth middleware and org-access check as the route's other reads), `routes/backup/hyperv.test.ts`
- Modify: `apps/api/src/system/connections/internalEnvVars.ts` (two entries beside `BACKUP_INDEX_DELTA_PUBLISH`, `:119-120`), `.env.example` (generic placeholders, commented)

**Interfaces:**
- Produces:
  - `export type HypervCheckpointSetting = 'off' | 'canary' | 'on'`
  - `export const BACKUP_HYPERV_CHECKPOINT_ENV = 'BACKUP_HYPERV_CHECKPOINT'`, `export const BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV = 'BACKUP_HYPERV_CHECKPOINT_ORG_IDS'`
  - `export function resolveHypervCheckpointSetting(env?: NodeJS.ProcessEnv): HypervCheckpointSetting`
  - `export function hypervCheckpointEnabledForOrg(orgId: string | null, env?: NodeJS.ProcessEnv): boolean` (`null` → `on` only)
  - `GET /api/v1/backup/hyperv/checkpoint-availability?orgId=<uuid>` → `{ data: { available: boolean } }`; an `orgId` the caller cannot access → 403 (as the route's other org checks); no `orgId` → partner scope.

- [ ] **Step 1: Write the failing tests:** unset/`''`/garbage → `off` (garbage warns once); `on` → every org and `null`; `canary` + list → listed orgs only, `null` false; `canary with an empty list enables no org`; malformed list items ignored with one warning; route: `answers per org during canary` (listed org true, other org false), `answers 403 for an org outside the caller's access`, `requires authentication`, `/config does not mention the checkpoint method` (no key containing `hypervCheckpoint`).
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/backupHypervCheckpointFlag.test.ts src/routes/backup/hyperv.test.ts src/routes/config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): rollout flag and per-org availability for Hyper-V checkpoint backups (#13229)`

---

### Task 2: Policy and profile fields (`@breeze/shared`) (Sonnet)

**Files:**
- Modify: `packages/shared/src/validators/backupTargets.ts:82-85` (`hypervTargetsSchema`), `:267-273` (profile `selections.hyperv`)
- Modify: `packages/shared/src/validators/index.ts:1230-1260` (add `HYPERV_BACKUP_METHODS` and `type HypervBackupMethod` to the named export block)
- Test: `packages/shared/src/validators/backupTargets.test.ts`

**Interfaces:**
- Produces:
  - `export const HYPERV_BACKUP_METHODS = ['export', 'checkpoint'] as const; export type HypervBackupMethod = …`
  - Both Hyper-V objects gain `method: z.enum(HYPERV_BACKUP_METHODS).default('export')` and `crashConsistentFallback: z.boolean().default(false)`.

- [ ] **Step 1: Write the failing tests:** defaults (`export`, `false`) when absent; `checkpoint` accepted; `snapshot` rejected at `['targets','method']` through `backupInlineSettingsSchema`; the profile selection round-trips both fields; `HYPERV_BACKUP_METHODS is exported from the validators barrel` (import from `'./index'`).
- [ ] **Step 2: Run** `cd packages/shared && npx vitest run src/validators/backupTargets.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit and push** `feat(shared): Hyper-V backup method and crash-consistent fallback fields (#13229)` — W07b copies this from the push.

---

### Task 3: Resolver, one reader, scheduled dispatch

**Files:**
- Modify: `apps/api/src/services/featureConfigResolver.ts:2340-2399` (`backupSelectionSpecs`: the hyperv spec copies `method` and `crashConsistentFallback` beside `consistencyType`, `:2396-2397`)
- Create: `apps/api/src/services/hypervBackupMethod.ts`, `hypervBackupMethod.test.ts`
- Modify: `apps/api/src/jobs/backupWorker.ts:609-638` (`resolveBackupTargets`, case `hyperv`)
- Test: `services/featureConfigResolver.backupSelectionSpecs.test.ts`, `jobs/backupWorker.test.ts` (`describe('resolveBackupTargets')`)

**Interfaces:**
- Consumes: `HYPERV_BACKUP_METHODS` (Task 2), `hypervCheckpointEnabledForOrg` (Task 1).
- Produces:
  - `export function hypervMethodFromResolvedConfig(resolved: { settings: { targets: unknown } | null; selectionSpecs: BackupSelectionSpec[] | null } | null): { method: HypervBackupMethod; crashConsistentFallback: boolean }` — profile-linked (`selectionSpecs` non-null): the `hyperv` spec's values; otherwise `settings.targets`; anything invalid → `{ method: 'export', crashConsistentFallback: false }`.
  - `export function hypervMethodPayload(fields: { method: HypervBackupMethod; crashConsistentFallback: boolean }, orgId: string): { backupMethod: 'checkpoint'; allowCrashConsistent?: true } | Record<string, never>` — `{}` unless `method === 'checkpoint'` and the flag allows `orgId`.
  - `resolveBackupTargets` spreads `hypervMethodPayload` into each `hyperv_backup` payload (thread `orgId` from the caller's job row if it is not already in scope).

- [ ] **Step 1: Write the failing tests**
  - `copies method and fallback from the profile hyperv selection` (and defaults when absent).
  - `hypervMethodFromResolvedConfig reads the hyperv selection spec for a profile link` and `… reads settings.targets for a custom link`.
  - `forwards backupMethod checkpoint on every hyperv_backup payload when the flag is on`.
  - `dispatches export while the flag is off` (no `backupMethod`, no `allowCrashConsistent`).
  - `canary: only the listed org gets the checkpoint method`.
  - `forwards allowCrashConsistent only with method checkpoint`.
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/hypervBackupMethod.test.ts src/services/featureConfigResolver.backupSelectionSpecs.test.ts src/jobs/backupWorker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command plus `cd apps/api && npx vitest run src/jobs/backupWorker.multiTarget.test.ts src/services/featureConfigResolver.backupAssignments.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): dispatch the Hyper-V checkpoint method from the backup policy (#13229)`

---

### Task 4: On-demand backup route and AI tool

**Files:**
- Modify: `apps/api/src/routes/backup/schemas.ts:655-659` (`hypervBackupSchema.method` optional)
- Modify: `apps/api/src/routes/backup/hyperv.ts:312-430` (phase 1: method = request, else `hypervMethodFromResolvedConfig(resolvedConfig)`; payload `:416-418` spreads `hypervMethodPayload`), `:526-535` (`mapDispatchErrorStatus` adds `isHypervCheckpointHelperUpdateRequiredError` → 409), `:429` (same check in the job failure branch)
- Modify: `apps/api/src/services/aiToolsHyperv.ts:320-380` (method from `hypervMethodFromResolvedConfig`; payload adds `jobId: backupJob.id` beside `backupJobId`; gate refusal text returned)
- Test: `routes/backup/hyperv.test.ts`, `services/aiToolsHyperv.test.ts`

**Interfaces:**
- Produces: request `method?: 'export' | 'checkpoint'`; an explicit `checkpoint` with the flag not allowing the org → 409 `{ error: 'The checkpoint backup method is not enabled for this organization.', code: 'hyperv_checkpoint_disabled' }`; gate refusal → 409 with `HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE`.

- [ ] **Step 1: Write the failing tests**
  - `hyperv.test.ts`: `uses the custom link's checkpoint method on an on-demand backup`; `uses the profile hyperv selection's method for an on-demand backup` (profile-linked policy, settings row without `targets.method`); `request method export overrides the policy`; `answers 409 hyperv_checkpoint_disabled for an explicit checkpoint request while the flag is off`; `answers 409 when the helper lacks the capability`.
  - `aiToolsHyperv.test.ts`: `trigger_hyperv_backup sends jobId` (payload `jobId === backupJobId === the job row id`); `trigger_hyperv_backup uses the profile hyperv selection's method`; `returns the update-the-agent message when the gate refuses`.
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/routes/backup/hyperv.test.ts src/services/aiToolsHyperv.test.ts src/services/aiToolsHyperv.siteScope.test.ts src/jobs/staleCommandReaper.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): checkpoint method on on-demand Hyper-V backups; AI backups carry jobId (#13229)`

---

### Task 5: Restore routing by kind

**Files:**
- Modify: `apps/api/src/routes/backup/hyperv.ts:539-680` (select `deviceId` and `metadata`; `:584-586` accepts `isHypervBackupKind`; payload `:642-649` adds `backupKind`; response `warnings`)
- Modify: `apps/api/src/services/aiToolsHyperv.ts:429-515` (same)
- Test: `routes/backup/hyperv.test.ts`, `services/aiToolsHyperv.test.ts`

**Interfaces:**
- Consumes: `isHypervBackupKind` (W05a), `hypervCheckpointHelperRefusal` (applies through the existing dispatch chains), `metadata.vtpm` (written by the agent and by W05a's reconcile).
- Produces: error for other kinds `Snapshot is not a Hyper-V backup` (400); payload `backupKind`; when `metadata.backupKind === 'hyperv_checkpoint' && metadata.vtpm === true && snapshot.deviceId !== deviceId`, response `warnings: ['This VM has a virtual TPM and is being restored to a different Hyper-V host. It starts only if that host trusts the source host's guardian key; this is not yet certified.']` (also in the AI tool's result text).

- [ ] **Step 1: Write the failing tests:** `restores a hyperv_checkpoint snapshot with backupKind in the payload`; `restores a hyperv_checkpoint snapshot with the flag off`; `still restores hyperv_export with backupKind hyperv_export`; `rejects an mssql snapshot`; `answers 409 for a checkpoint restore to a helper without the capability`; `warns when a vTPM checkpoint snapshot is restored to another device`; `warns for a vTPM snapshot adopted by reconciliation` (row whose metadata came from W05a's `reconciledHypervIdentity`, `reconciledFromStorage: true`); the AI tool equivalents.
- [ ] **Step 2: Run** the Task 4 command. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): restore Hyper-V checkpoint snapshots through the route and AI tool (#13229)`

---

### Task 6: Assurance script (Sonnet)

**Files:**
- Modify: `scripts/backup-assurance/lab.sh:105-118` (`snapshots()` projection adds `backupKind`, `vmName`, `vmId`; new `wait_job_ok` / `wait_restore_ok` that exit non-zero unless the status is `completed`; `wait_job` unchanged for other cells)
- Modify: `scripts/backup-assurance/cells-hyperv.sh:17-32`

- [ ] **Step 1:** `jobid()` reads `.data.restoreJobId // .restoreJobId` first for restores (a separate `restorejobid()`); H1 uses `wait_job_ok`, then selects the snapshot whose `jobId` is `$J` and asserts `backupKind == "hyperv_export"`; H2 uses `wait_restore_ok`, then on the host asserts: the VM exists, its `Id` differs from the source VM's `Id`, its `CreationTime` is after the restore request, `Start-VM` reaches heartbeat `Ok*` within 300 s; any failed assertion exits non-zero. Add **H3** (on-demand backup with `method: "checkpoint"`; `wait_job_ok`; the job's snapshot has `backupKind == "hyperv_checkpoint"`; skipped with a message when the availability route answers false for the device's org) and **H4** (restore H3's snapshot as `${VM}-cp-restored`; verify like H2).
- [ ] **Step 2:** `bash -n scripts/backup-assurance/lab.sh scripts/backup-assurance/cells-hyperv.sh && shellcheck scripts/backup-assurance/lab.sh scripts/backup-assurance/cells-hyperv.sh`. Expected: clean. Then a dry run against a stub that returns a `failed` job → the cell exits non-zero.
- [ ] **Step 3: Commit** `test(backup): Hyper-V assurance cells require completed jobs and the exact snapshot, and cover the checkpoint method (#13229)`

---

### Task 7: Docs (Sonnet)

**Files:**
- Modify: `apps/docs/src/content/docs/backup/hyperv.mdx` (new section "Checkpoint method (preview)")
- Modify: `apps/docs/src/content/docs/features/configuration-policies.mdx:260-265` (field table rows `method`, `crashConsistentFallback`)

- [ ] **Step 1: Write:** what the method does (production checkpoint, uploads from where the disks are, no local copy, checkpoint deleted afterwards); that it always tries an application-consistent checkpoint first whatever the consistency setting; which VMs it refuses and why (exact list from W05b Task 3); Linux needs `hv_vss_daemon` (and the crash-consistent option when available); free space needed on the volume holding the VM's disks and what the guard does; it never deletes a checkpoint it did not create; restore (ancestors go straight to the new VM's folder; staging holds the leaves; user checkpoints are not restored; vTPM caveat); the flag for self-hosters; Export stays the default and how it differs (it captures memory today, #13218). No host names.
- [ ] **Step 2:** `pnpm --filter @breeze/docs build`. Expected: success.
- [ ] **Step 3: Commit** `docs(backup): Hyper-V checkpoint method (#13229)`

---

## Lab proof (required before merge)

With a W06 helper on the lab host and this branch's server: H1 to H4 pass; with the last release's helper a policy set to checkpoint fails the scheduled job with the update-the-agent message and nothing runs on the host; flag `off` → the same policy runs the export method; **AI path:** `trigger_hyperv_backup` (AI chat or MCP) against a brokered-storage destination with a policy set to checkpoint → the snapshot row has an attestation and `backupKind: hyperv_checkpoint`; then `restore_hyperv_vm` through the AI tool restores it. If W06 has not merged yet, run the old-helper and flag-off legs only and record the rest as deferred to W08.

## Execution split and parallelism

API part of W07 (W07b is the web part), from `main` to `main`, after W05a merges; parallel with W05b, W06 and W07b. Owns `packages/shared/**` (Task 2), `apps/api/**`, `apps/docs/**`, `scripts/backup-assurance/**`, `.env.example`.

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 ∥ 2 | flag service, availability route, env registry / shared validator and barrel. **Push** (W07b needs Task 2 and the route). |
| B | 3 alone | resolver, worker, `hypervBackupMethod.ts` |
| C | 4 alone | on-demand route, AI tool backup |
| D | 5 alone | restore route, AI tool restore (same two files as C) |
| E | 6 ∥ 7 | assurance scripts / docs |

**Sonnet:** Tasks 1, 2, 6, 7. Opus: Tasks 3 to 5. Concurrent subagents never commit; one commit per group. Task 1 and Task 5 both touch `routes/backup/hyperv.ts` in different handlers; group A commits before group D starts.

## Verification before PR

```bash
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/api && npx vitest run    # whole API unit suite after the last commit (AI tool registry and route-binding contracts)
NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"
pnpm --filter @breeze/docs build
```

- PR body: settings Rule 9 statement (Global Constraints), the flag's default and rollout plan, "no migration" and why, the AI `jobId` fix called out (it also makes today's AI-triggered Hyper-V export backups attested).

## Decisions made in this plan

1. **Tri-state flag with an org allowlist** (overview decision 2), read per call.
2. **Availability is answered per org by an authenticated route,** not by the public `/config` (revised after review).
3. **One reader for the method** (`hypervMethodFromResolvedConfig`) for worker, REST and AI, so profile-linked policies behave the same everywhere.
4. **Flag off means export runs**, not a failed job; an explicit on-demand checkpoint request is refused instead.
5. **Restores ignore the flag.**
6. **The AI tool gets no new input** but sends `jobId`.
7. **The vTPM cross-host case is a warning** (overview decision 5).
