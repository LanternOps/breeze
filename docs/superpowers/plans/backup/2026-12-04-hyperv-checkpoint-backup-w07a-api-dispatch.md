---
title: Hyper-V checkpoint backup W07a, API dispatch, opt-in and restore routing
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W07a (API part; W07b is the web part)
depends_on: W05a merged
status: drafted
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W07a: API Dispatch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** with the rollout flag on for an organisation, a backup policy (or backup profile) set to the checkpoint method makes every scheduled and on-demand Hyper-V backup for its devices carry `backupMethod: "checkpoint"`; restores route `hyperv_checkpoint` snapshots to capable helpers; the assurance script exercises both kinds against the exact snapshot it created.

**Architecture:** A tri-state server flag (`off | canary | on`, org allowlist for canary) in the `backupIndexDeltaFlag.ts` style, read per call; `/config` exposes whether it is not `off` so the web can show the field. Two fields join the Hyper-V source settings where `consistencyType` already lives (inline `targets` and profile `selections.hyperv`): `method` (`export` default, `checkpoint`) and `crashConsistentFallback`. The resolver and worker turn them into payload fields only when the flag allows it for the device's org; W05a's gate then refuses helpers below protocol 3. Restores accept both kinds, add `backupKind` to the payload, and are never gated by the flag (a snapshot is never stranded).

**Tech Stack:** Zod 4 (`@breeze/shared`), Hono + Drizzle, BullMQ worker, Vitest, bash + jq (assurance script), Starlight MDX.

**Spec:** spec Part 4 "Decisions after the spike"; overview decisions 1 to 3.

**Baseline:** `main` with W05a merged. Step 0: rebase; confirm `grep -n "hypervCheckpointHelperRefusal" apps/api/src/services/backupWriteHelperGate.ts` hits.

## No migration

`method` and `crashConsistentFallback` live in `config_policy_backup_settings.targets` and `backup_profiles.selections` (both jsonb, already classified); the flag is an environment variable. No table, column or registry change.

## Global Constraints

- Flag: `BACKUP_HYPERV_CHECKPOINT` = `off` (default) | `canary` | `on`; `BACKUP_HYPERV_CHECKPOINT_ORG_IDS` (comma-separated UUIDs) for `canary`. Read on every call.
- Default method is `export`. The checkpoint method is dispatched only when the policy (or the on-demand request) asks for it **and** the flag allows the device's org. Flag not allowing → the export method runs (the snapshot's `backupKind` shows which ran); an explicit on-demand request for `checkpoint` is answered 409 instead.
- `allowCrashConsistent: true` is sent only with `backupMethod: "checkpoint"` and only when `crashConsistentFallback` is true.
- Restores of either kind are never gated by the flag.
- Settings Rule 9 (`docs/agents/settings.md`): home = the backup feature's Hyper-V source settings, next to `consistencyType` (inline targets for a custom link, the profile's Hyper-V selection for a profile-linked one); level = policy (and profile), resolved per device through the winning backup link; resolver = `resolveBackupConfigForDevice` → `backupSelectionSpecs` / `resolveBackupTargets`; places configured: 0 before, 1 per link shape after.
- The AI tool input schema does not grow (tool-index budget): `trigger_hyperv_backup` uses the device policy's method.

## Review Focus

1. **Flag turned off with policies still set to checkpoint.** Expected: scheduled backups run the export method; no job fails for it. Pinned by Task 3 (`dispatches export while the flag is off`).
2. **Canary org list malformed or empty.** Expected: warn once, treat as no orgs (export everywhere). Pinned by Task 1 (`canary with an empty list enables no org`).
3. **A checkpoint snapshot restored after the flag is turned off.** Expected: allowed. Pinned by Task 5 (`restores a hyperv_checkpoint snapshot with the flag off`).
4. **A profile-linked policy.** Expected: the profile's `selections.hyperv.method` reaches the payload exactly like `consistencyType`. Pinned by Task 3 (`copies method and fallback from the profile hyperv selection`).
5. **vTPM VM restored to a different device.** Expected: allowed with a warning in the response. Pinned by Task 5 (`warns when a vTPM checkpoint snapshot is restored to another device`).

---

### Task 1: Rollout flag and `/config` (Sonnet)

**Files:**
- Create: `apps/api/src/services/backupHypervCheckpointFlag.ts`, `backupHypervCheckpointFlag.test.ts` (shape of `backupIndexDeltaFlag.ts:1-80`)
- Modify: `apps/api/src/routes/config.ts:23-67` (`features.hypervCheckpointBackup`), its test
- Modify: `apps/api/src/system/connections/internalEnvVars.ts` (two entries beside `BACKUP_INDEX_DELTA_PUBLISH`, `:119-120`), `.env.example` (generic placeholders, commented)

**Interfaces:**
- Produces:
  - `export type HypervCheckpointSetting = 'off' | 'canary' | 'on'`
  - `export const BACKUP_HYPERV_CHECKPOINT_ENV = 'BACKUP_HYPERV_CHECKPOINT'`, `export const BACKUP_HYPERV_CHECKPOINT_ORG_IDS_ENV = 'BACKUP_HYPERV_CHECKPOINT_ORG_IDS'`
  - `export function resolveHypervCheckpointSetting(env?: NodeJS.ProcessEnv): HypervCheckpointSetting`
  - `export function hypervCheckpointEnabledForOrg(orgId: string, env?: NodeJS.ProcessEnv): boolean`
  - `/config` → `features.hypervCheckpointBackup: resolveHypervCheckpointSetting() !== 'off'`

- [ ] **Step 1: Write the failing tests:** unset/`''`/garbage → `off` (garbage warns once); `on` → every org; `canary` + list → listed orgs only; `canary with an empty list enables no org`; malformed list items ignored with one warning; `/config` exposes the boolean.
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/backupHypervCheckpointFlag.test.ts src/routes/config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): rollout flag for Hyper-V checkpoint backups (#<wave>)`

---

### Task 2: Policy and profile fields (`@breeze/shared`) (Sonnet)

**Files:**
- Modify: `packages/shared/src/validators/backupTargets.ts:82-85` (`hypervTargetsSchema`), `:267-273` (profile `selections.hyperv`)
- Test: `packages/shared/src/validators/backupTargets.test.ts`

**Interfaces:**
- Produces:
  - `export const HYPERV_BACKUP_METHODS = ['export', 'checkpoint'] as const; export type HypervBackupMethod = …`
  - Both Hyper-V objects gain `method: z.enum(HYPERV_BACKUP_METHODS).default('export')` and `crashConsistentFallback: z.boolean().default(false)`.

- [ ] **Step 1: Write the failing tests:** defaults (`export`, `false`) when absent; `checkpoint` accepted; `snapshot` rejected at `['targets','method']` through `backupInlineSettingsSchema`; the profile selection round-trips both fields.
- [ ] **Step 2: Run** `cd packages/shared && npx vitest run src/validators/backupTargets.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit and push** `feat(shared): Hyper-V backup method and crash-consistent fallback fields (#<wave>)` — W07b copies this file from the push.

---

### Task 3: Resolver and scheduled dispatch

**Files:**
- Modify: `apps/api/src/services/featureConfigResolver.ts:2340-2399` (`backupSelectionSpecs`: the hyperv spec copies `method` and `crashConsistentFallback` beside `consistencyType`, `:2396-2397`)
- Modify: `apps/api/src/jobs/backupWorker.ts:609-638` (`resolveBackupTargets`, case `hyperv`)
- Create: helper `hypervMethodPayload` in `apps/api/src/services/hypervBackupMethod.ts` (+ test)
- Test: `services/featureConfigResolver.backupSelectionSpecs.test.ts`, `jobs/backupWorker.test.ts` (`describe('resolveBackupTargets')`)

**Interfaces:**
- Consumes: `HYPERV_BACKUP_METHODS` (Task 2), `hypervCheckpointEnabledForOrg` (Task 1).
- Produces:
  - `export function hypervMethodPayload(targets: { method?: unknown; crashConsistentFallback?: unknown }, orgId: string): { backupMethod: 'checkpoint'; allowCrashConsistent?: true } | Record<string, never>` — `{}` unless `method === 'checkpoint'` and the flag allows `orgId`.
  - `resolveBackupTargets` spreads it into each `hyperv_backup` payload (it already receives the org; if not, thread `orgId` from the caller's job row).

- [ ] **Step 1: Write the failing tests**
  - `copies method and fallback from the profile hyperv selection` (and defaults when absent).
  - `forwards backupMethod checkpoint on every hyperv_backup payload when the flag is on`.
  - `dispatches export while the flag is off` (no `backupMethod`, no `allowCrashConsistent`).
  - `canary: only the listed org gets the checkpoint method`.
  - `forwards allowCrashConsistent only with method checkpoint`.
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/services/hypervBackupMethod.test.ts src/services/featureConfigResolver.backupSelectionSpecs.test.ts src/jobs/backupWorker.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command plus `cd apps/api && npx vitest run src/jobs/backupWorker.multiTarget.test.ts src/services/featureConfigResolver.backupAssignments.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): dispatch the Hyper-V checkpoint method from the backup policy (#<wave>)`

---

### Task 4: On-demand backup route and AI tool

**Files:**
- Modify: `apps/api/src/routes/backup/schemas.ts:655-659` (`hypervBackupSchema.method` optional)
- Modify: `apps/api/src/routes/backup/hyperv.ts:312-430` (phase 1 resolves the method: request, else the device policy's `targets.method`, else `export`; payload `:416-418` spreads `hypervMethodPayload`; refusals), `:526-535` (`mapDispatchErrorStatus` adds `isHypervCheckpointHelperUpdateRequiredError` → 409), `:429` (same check in the job failure branch)
- Modify: `apps/api/src/services/aiToolsHyperv.ts:320-376` (policy method only; gate refusal text returned)
- Test: `routes/backup/hyperv.test.ts`, `services/aiToolsHyperv.test.ts`

**Interfaces:**
- Produces: request `method?: 'export' | 'checkpoint'`; an explicit `checkpoint` with the flag not allowing the org → 409 `{ error: 'The checkpoint backup method is not enabled for this organization.', code: 'hyperv_checkpoint_disabled' }`; gate refusal → 409 with `HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE`.

- [ ] **Step 1: Write the failing tests**
  - `hyperv.test.ts`: `uses the device policy's checkpoint method on an on-demand backup`; `request method export overrides the policy`; `answers 409 hyperv_checkpoint_disabled for an explicit checkpoint request while the flag is off`; `answers 409 when the helper is below protocol 3`.
  - `aiToolsHyperv.test.ts`: `trigger_hyperv_backup uses the policy method`; `returns the update-the-agent message when the gate refuses`.
- [ ] **Step 2: Run** `cd apps/api && npx vitest run src/routes/backup/hyperv.test.ts src/services/aiToolsHyperv.test.ts src/services/aiToolsHyperv.siteScope.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): checkpoint method on on-demand Hyper-V backups (#<wave>)`

---

### Task 5: Restore routing by kind

**Files:**
- Modify: `apps/api/src/routes/backup/hyperv.ts:539-680` (select `deviceId` too; `:584-586` accepts `isHypervBackupKind`; payload `:642-649` adds `backupKind`; response `warnings`)
- Modify: `apps/api/src/services/aiToolsHyperv.ts:429-510` (same)
- Test: `routes/backup/hyperv.test.ts`, `services/aiToolsHyperv.test.ts`

**Interfaces:**
- Consumes: `isHypervBackupKind` (W05a), `hypervCheckpointHelperRefusal` (applies through the existing dispatch chains).
- Produces: error for other kinds `Snapshot is not a Hyper-V backup` (400); payload `backupKind`; when `metadata.backupKind === 'hyperv_checkpoint' && metadata.vtpm === true && snapshot.deviceId !== deviceId`, response `warnings: ['This VM has a virtual TPM and is being restored to a different Hyper-V host. It starts only if that host trusts the source host's guardian key; this is not yet certified.']` (also in the AI tool's result text).

- [ ] **Step 1: Write the failing tests:** `restores a hyperv_checkpoint snapshot with backupKind in the payload`; `restores a hyperv_checkpoint snapshot with the flag off`; `still restores hyperv_export with backupKind hyperv_export`; `rejects an mssql snapshot`; `answers 409 for a checkpoint restore to a protocol-2 helper`; `warns when a vTPM checkpoint snapshot is restored to another device`; the AI tool equivalents.
- [ ] **Step 2: Run** the Task 4 command. Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): restore Hyper-V checkpoint snapshots through the route and AI tool (#<wave>)`

---

### Task 6: Assurance script (Sonnet)

**Files:**
- Modify: `scripts/backup-assurance/cells-hyperv.sh:20-32`

- [ ] **Step 1:** Replace the first-non-file selection (`:27`) with the snapshot whose `jobId` is `$J`, and assert its `backupKind` is `hyperv_export` (fail the cell otherwise). Add **H3** (on-demand backup with `method: "checkpoint"`, expect `backupKind: "hyperv_checkpoint"`, skipped with a message when `/config` reports the feature off) and **H4** (restore H3's snapshot as `${VM}-cp-restored`; verify like H2).
- [ ] **Step 2:** `bash -n scripts/backup-assurance/cells-hyperv.sh && shellcheck scripts/backup-assurance/cells-hyperv.sh`. Expected: clean.
- [ ] **Step 3: Commit** `test(backup): assurance cells pick the exact Hyper-V snapshot and cover the checkpoint method (#<wave>)`

---

### Task 7: Docs (Sonnet)

**Files:**
- Modify: `apps/docs/src/content/docs/backup/hyperv.mdx` (new section "Checkpoint method (preview)")
- Modify: `apps/docs/src/content/docs/features/configuration-policies.mdx:260-265` (field table rows `method`, `crashConsistentFallback`)

- [ ] **Step 1: Write:** what the method does (production checkpoint, uploads from where the disks are, no local copy, checkpoint deleted afterwards); which VMs it refuses and why (exact list from W05b Task 3); application consistency on Windows and file-system consistency on Linux with `hv_vss_daemon` (and the crash-consistent option when available); free space it needs on the volume holding the VM's disks and what the guard does; restore (needs staging space like today; user checkpoints are not restored; vTPM caveat); the flag for self-hosters; that Export stays the default and how it differs (it captures memory today, #13218). No host names.
- [ ] **Step 2:** `pnpm --filter @breeze/docs build`. Expected: success.
- [ ] **Step 3: Commit** `docs(backup): Hyper-V checkpoint method (#<wave>)`

---

## Lab proof (required before merge)

With a W06 helper on the lab host and this branch's server: H1 to H4 of the assurance script pass; with the last release's helper (write protocol 2) a policy set to checkpoint fails the scheduled job with the update-the-agent message and nothing runs on the host; flag `off` → the same policy runs the export method. If W06 has not merged yet, run the old-helper and flag-off legs only and record the rest as deferred to W08.

## Execution split and parallelism

API part of W07 (W07b is the web part), from `main` to `main`, after W05a merges; parallel with W05b, W06 and W07b. Owns `packages/shared/**` (Task 2), `apps/api/**`, `apps/docs/**`, `scripts/backup-assurance/**`, `.env.example`.

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 ∥ 2 | flag service, `/config`, env registry / shared validator. **Push** (W07b needs Task 2 and the `/config` field). |
| B | 3 alone | resolver, worker, `hypervBackupMethod.ts` |
| C | 4 alone | on-demand route, AI tool backup |
| D | 5 alone | restore route, AI tool restore (same two files as C) |
| E | 6 ∥ 7 | assurance script / docs |

**Sonnet:** Tasks 1, 2, 6, 7. Opus: Tasks 3 to 5. Concurrent subagents never commit; one commit per group.

## Verification before PR

```bash
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/api && npx vitest run    # whole API unit suite after the last commit (AI tool registry and route-binding contracts)
NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"
pnpm --filter @breeze/docs build
```

- PR body: settings Rule 9 statement (Global Constraints), the flag's default and rollout plan, "no migration" and why, the release-order note (dark until helpers report 3).

## Decisions made in this plan

1. **Tri-state flag with an org allowlist** (overview decision 2), read per call, exposed to the web as one boolean.
2. **The method lives beside `consistencyType`** in both Hyper-V settings shapes; no new top-level inline field.
3. **Flag off means export runs**, not a failed job; an explicit on-demand checkpoint request is refused instead, because the caller asked for it.
4. **Restores ignore the flag.**
5. **The AI tool gets no new input**; it follows the policy.
6. **The vTPM cross-host case is a warning** (overview decision 5).
