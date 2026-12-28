---
title: Hyper-V backup staging W03, console setting (spec Part 3)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
index: docs/superpowers/plans/backup/2026-12-03-hyperv-backup-staging.md
wave: W03
depends_on: W02
status: drafted
---

# Hyper-V Backup Staging W03: Console Setting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An MSP sets a Hyper-V "Staging location" on a configuration policy's backup feature; every Hyper-V backup and restore dispatched for a device that policy governs carries it; the agent honours it ahead of `agent.yaml` and the W02 default, refusing rather than relocating when it does not fit; a helper too old to honour it is refused with "update the agent".

**Architecture:** One validated field, `stagingDir`, at the top level of both backup inline-settings shapes in `@breeze/shared`. The service persists it inside the existing `config_policy_backup_settings.targets` jsonb under the same key and lifts it back out on read, so no column or migration is added. One API helper reads it from a resolved settings row; the resolver copies it onto the profile fan-out's Hyper-V spec, and every Hyper-V payload builder (scheduled worker, on-demand route, AI tool, both restore paths) forwards it. The helper's existing brokered-write protocol goes from 1 to 2 to advertise the field, and a new gate next to `backupWriteHelperRefusal` refuses a payload carrying `stagingDir` for a helper below 2.

**Tech Stack:** Zod 4 (`@breeze/shared`), Hono + Drizzle (API, queries only), BullMQ worker, Vitest; React island + react-i18next (web); Go 1.26 (agent); Starlight MDX.

**Spec:** `docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md`, Part 3, and Rollout.

**Baseline:** `main` at `77a0f584ba` plus W01 and W02 merged. Step 0: `git fetch origin main && git rebase origin/main`; confirm `git grep -n "func resolveHypervStaging" agent/cmd/breeze-backup` hits. If not, stop.

## No migration

**None is needed.** The value is stored as a key inside `config_policy_backup_settings.targets`, an existing `jsonb NOT NULL DEFAULT '{}'` column (`apps/api/src/db/schema/configurationPolicies.ts:526`) that is already read by the resolver and the worker and is already classified for org cascade and tenant export as part of that table. The old-helper gate reuses the existing integer column `devices.backup_write_protocol_version` (`apps/api/src/db/schema/devices.ts:362`), whose heartbeat schema already accepts any integer (`routes/agents/schemas.ts:309`). No table, column, enum value or index changes, so no tenancy, cascade or export-policy registration either. If an implementer finds they need a column (for example to query devices by staging location), stop and raise it: that is a design change.

## Global Constraints

- **Home and level:** one optional field, "Staging location", on the backup feature of a configuration policy, shown when the backup mode is Hyper-V. Resolves through the normal policy hierarchy (the winning backup link; a device-level policy overrides an org-level one). The only place in the console the concept is set.
- **Count of places the concept is configured:** 1 before (`agent.yaml`), 2 after (`agent.yaml` as local fallback, the policy as managed setting). PR body states home, level, resolver and this count (settings Rule 9, `docs/agents/settings.md`).
- **Precedence on the agent:** policy setting, then `agent.yaml`, then the W02 default.
- **Validation:** an absolute local Windows path, at most **260** characters, no UNC paths. The agent creates the directory if missing and applies the W01 preflight; if it fails, the run is **refused**, never silently moved.
- **Old agents:** when a staging location is set and the helper is too old to honour it, the job is refused with "update the agent".
- **Shared schema:** both inline-settings objects strip unknown keys, so `stagingDir` must be declared on both.
- **Web:** one field in `BackupTab.tsx`, in all 8 locales (`en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- **No migration** (see above).
- Agent-shipped code and a cross-module contract: full rigor, one review round.

## Review Focus

1. **Write-protocol 2 normalised to 0 by an older API.** `normalizeBackupWriteProtocolVersion` returns 0 for anything but 1 today (`backupHelperProtocols.ts:41-43`); an agent reporting 2 to an un-upgraded API would have every S3 backup refused. Expected: the API change ships in the same release as, or before, the agent bump (agents are delivered by the server, so a server always runs at least the agent's release). Pinned by Task 4 (`backupHelperProtocols.test.ts` write row `[2, 2]`) and called out in the PR body.
2. **A raw `targets.stagingDir` sent without the top-level field** (API or MCP caller hand-building `targets`). Expected: dropped, never persisted unvalidated. Pinned by Task 2 (`drops a raw targets.stagingDir`).
3. **Clearing the field.** Expected: saving without `stagingDir` removes it from `targets`; the next dispatch carries none. Pinned by Task 2 (`clearing the field removes it`) and Task 7 (`clearing the field omits it from the save`).
4. **The policy names a path on a volume the host lacks** (`Q:\Staging`). Expected: the agent refuses with a message naming the path and the policy setting, never falls back. Pinned by Task 6 (`TestExecHypervBackup_PolicyStagingDirOnMissingVolumeIsRefused`).
5. **A Hyper-V restore to a device whose helper is too old.** Expected: refused at request time like the backup. Pinned by Task 4 (`hypervStagingHelperRefusal` table includes `hyperv_restore`) and Task 5 (route test).

---

### Task 1: Shared schema

**Files:**
- Modify: `packages/shared/src/validators/backupTargets.ts:166-204` (both inline-settings schemas), new export near `hypervTargetsSchema` (`:82-85`)
- Test: `packages/shared/src/validators/backupTargets.test.ts`

**Interfaces:**
- Produces:
  - `export const HYPERV_STAGING_DIR_MAX_LENGTH = 260`
  - `export const hypervStagingDirSchema` — `z.string().trim()`; `''` → `undefined`; otherwise must match `^[A-Za-z]:\\`, contain no `/`, no control characters, none of `< > " | ? *` and no second `:`, no path segment equal to `.` or `..`, length ≤ 260. Message: `Staging location must be a local Windows path such as D:\BackupStaging (no network or UNC paths, at most 260 characters)`.
  - `stagingDir: hypervStagingDirSchema.optional()` on `backupInlineSettingsSchema` and `backupProfileLinkedInlineSettingsSchema`.
  - Type `BackupInlineSettings['stagingDir']` is `string | undefined`.

- [ ] **Step 1: Write the failing tests** (`describe('hypervStagingDirSchema')` and two cases per inline schema)
  - Accepts `D:\Staging`, `d:\a b\c`, `E:\` ; trims `'  D:\x  '` to `D:\x`; `''` and `'   '` parse to `undefined`.
  - Rejects `\\server\share`, `\\?\D:\x`, `\\.\D:\x`, `D:relative`, `/var/tmp`, `C:/x`, `D:\a\..\b`, `D:\a\.\b`, `D:\a|b`, `D:\a:b`, `D:\` + 258 × `a` (261 chars), a string with `\n`.
  - `backupInlineSettingsSchema.parse({ backupMode: 'hyperv', targets: {}, stagingDir: 'D:\\S' }).stagingDir === 'D:\\S'`; same for `backupProfileLinkedInlineSettingsSchema` (not stripped); an invalid value fails both with the message above at path `['stagingDir']`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd packages/shared && npx vitest run src/validators/backupTargets.test.ts`
  Expected: FAIL (`hypervStagingDirSchema` undefined; `stagingDir` stripped).
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): Hyper-V staging location in backup inline settings (#<wave>)`

---

### Task 2: Persist and read back through the settings row

**Files:**
- Modify: `apps/api/src/services/configurationPolicy.ts:1164-1175` (targets backstop, next to the `excludes` one) and `:1650-1665` (assembly)
- Create: `apps/api/src/services/configurationPolicy.backupStagingDir.test.ts` (mock pattern from `configurationPolicy.backupExcludes.test.ts`)

**Interfaces:**
- Consumes: `hypervStagingDirSchema` (Task 1).
- Produces (module-private in `configurationPolicy.ts`):
  - `function withBackupStagingDir(s: Record<string, unknown>, targets: Record<string, unknown>): Record<string, unknown>` — removes any incoming `targets.stagingDir`; parses `s.stagingDir` (throws `Invalid backup staging location: <message>` on failure, the same shape as the excludes backstop); sets `targets.stagingDir` when the parsed value is a string.
  - Assembly returns `stagingDir` at the top level when `row.targets.stagingDir` is a string, and returns `targets` without that key.
- Why the service, not only the route schema: the MCP `manage_policy_feature_link` tool passes `inlineSettings` unvalidated straight into `addFeatureLink`/`updateFeatureLink` (comment at `:1153-1163`).

- [ ] **Step 1: Write the failing tests**
  - `persists a valid stagingDir inside targets` (create via the service with `{ backupMode: 'hyperv', targets: { consistencyType: 'crash' }, stagingDir: 'D:\\S' }` → inserted `targets` equals `{ consistencyType: 'crash', stagingDir: 'D:\\S' }`).
  - `persists it for a profile-linked link` (featurePolicyId = a profile id; inline `{ schedule, stagingDir }` → `targets: { stagingDir }`).
  - `rejects a UNC stagingDir on the AI create path` and `on the AI update path` (throws, nothing inserted).
  - `drops a raw targets.stagingDir` (`targets: { stagingDir: '\\\\evil\\x' }`, no top-level → inserted targets has no `stagingDir`).
  - `clearing the field removes it` (update without `stagingDir` after a create with it → `targets` without the key).
  - `assembly lifts targets.stagingDir to the top level` (row `targets: { consistencyType: 'application', stagingDir: 'D:\\S' }` → `{ ..., stagingDir: 'D:\\S', targets: { consistencyType: 'application' } }`).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/configurationPolicy.backupStagingDir.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command plus `cd apps/api && npx vitest run src/services/configurationPolicy.backupExcludes.test.ts src/routes/configurationPolicies`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): persist the Hyper-V staging location on backup policy links (#<wave>)`

---

### Task 3: Resolver and scheduled dispatch

**Files:**
- Modify: `apps/api/src/services/featureConfigResolver.ts:2336-2399` (`backupSelectionSpecs`), its callers `:1067-1069` and `:2696-2698`, plus a new exported helper near `:2400`
- Modify: `apps/api/src/jobs/backupWorker.ts:609-629` (`resolveBackupTargets`, case `hyperv`)
- Test: `apps/api/src/services/featureConfigResolver.backupSelectionSpecs.test.ts`, `apps/api/src/jobs/backupWorker.test.ts` (`describe('resolveBackupTargets')`, `:130`)

**Interfaces:**
- Consumes: `hypervStagingDirSchema`.
- Produces:
  - `export function hypervStagingDirFromSettings(settings: { targets: unknown } | null | undefined): string | undefined` — reads `targets.stagingDir`, re-validates with `hypervStagingDirSchema`; invalid → `undefined` plus one `console.warn` naming the feature link.
  - `backupSelectionSpecs(selections: unknown, context?: { profileId?: string | null; hypervStagingDir?: string })` — the `hyperv` spec's `targets` gains `stagingDir` when given; other modes never do.
  - Both callers pass `hypervStagingDir: hypervStagingDirFromSettings(winner.backupSettings)` / `(row.backupSettings)`.
  - `resolveBackupTargets` `hyperv` case: `const stagingDir = hypervStagingDirSchema.safeParse(t.stagingDir)`; each `hyperv_backup` payload adds `stagingDir` when the parse succeeds with a string. Legacy links reach here with `modeTargets = settings.targets` (`backupWorker.ts:1495-1514`), which already carries it; profile links through the spec above.

- [ ] **Step 1: Write the failing tests**
  - `backupSelectionSpecs`: `copies the policy staging location onto the hyperv spec only` (file + hyperv enabled, `hypervStagingDir: 'D:\\S'` → hyperv targets has it, file targets does not); `omits it when not given`.
  - `hypervStagingDirFromSettings`: valid → value; missing → undefined; `\\\\x\\y` → undefined.
  - `resolveBackupTargets`: `forwards targets.stagingDir on every hyperv_backup payload` (two VMs → both payloads `stagingDir: 'D:\\S'`); `omits it when unset`; `drops an invalid stored value`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/featureConfigResolver.backupSelectionSpecs.test.ts src/jobs/backupWorker.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command plus `cd apps/api && npx vitest run src/services/featureConfigResolver.backupAssignments.test.ts src/jobs/backupWorker.multiTarget.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): forward the Hyper-V staging location on scheduled backups (#<wave>)`

---

### Task 4: Old-helper gate (write protocol 2)

**Files:**
- Modify: `apps/api/src/services/backupHelperProtocols.ts:29-43`
- Modify: `apps/api/src/services/backupWriteHelperGate.ts` (new exports below the existing ones)
- Modify call sites: `apps/api/src/services/commandQueue.ts:1565-1567`, `apps/api/src/services/dispatchDeviceCommand.ts:249-251` (append `?? hypervStagingHelperRefusal(...)` to each chain), `apps/api/src/jobs/backupWorker.ts` per-target loop before `brokerWorkerBackupPayload` (~`:1672`; fail the target exactly like the `refused` branch at `:1688-1714`), `apps/api/src/services/backupStorageWriteDelivery.ts:202-225` (delivery-time recheck at the top of `deliverBackupWriteCommand`, before the `local` early return)
- Test: `apps/api/src/services/backupHelperProtocols.test.ts:22-32`, `apps/api/src/services/backupWriteHelperGate.test.ts`, `apps/api/src/jobs/backupWorker.multiTarget.test.ts`, `apps/api/src/services/backupStorageWriteDelivery.test.ts`, the existing tests of `commandQueue`/`dispatchDeviceCommand` refusal chains (find with `grep -ln "backupWriteHelperRefusal\|BACKUP_WRITE_HELPER_UPDATE_REQUIRED" apps/api/src --include='*.test.ts'`)

**Interfaces:**
- Produces:
  - `BACKUP_WRITE_PROTOCOL = { BROKERED_WRITES: 1, HYPERV_STAGING_DIR: 2 } as const`; `type BackupWriteProtocolVersion = 0 | 1 | 2`; `normalizeBackupWriteProtocolVersion` returns `1` or `2` for those exact values, else `0`.
  - `export const MIN_HYPERV_STAGING_DIR_PROTOCOL_VERSION = 2`
  - `export const HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE = 'Update the Breeze agent on this device, then try again. This device\'s backup policy sets a Hyper-V staging location, and the backup component on this device does not support it yet, so it would stage on the system drive instead.'`
  - `export function hypervStagingHelperRefusal(type: string, payload: unknown, protocolVersion: number | null | undefined): string | null` — only `hyperv_backup` and `hyperv_restore`; only when `payload.stagingDir` is a non-empty string; `null` protocol (not reported yet) → `null` (the existing waits apply); `(protocolVersion ?? 0) < 2` → the message. No local-destination exemption.
  - `export function isHypervStagingHelperUpdateRequiredError(error: string | null | undefined): boolean`
  - Worker metric: `recordBackupWriteDispatch(target.commandType, 'refused', 'helper_staging_unsupported')`. Delivery: `refuseDelivery(ctx, 'helper_staging_unsupported', HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE)` using `effectiveHelperProtocol(ctx.reportedBackupWriteProtocolVersion, stored)`.
- `mintBackupWriteSession` compares `>= MIN_BACKUP_WRITE_PROTOCOL_VERSION` (`backupStorageWriteSessions.ts:225`), so protocol 2 still brokers writes. The heartbeat drop audit treats 2 → 1 as a regression, which is correct.

- [ ] **Step 1: Write the failing tests**
  - `backupHelperProtocols.test.ts`: write row `[2, 0]` becomes `[2, 2]`, add `[3, 0]`; `BACKUP_WRITE_PROTOCOL` equals `{ BROKERED_WRITES: 1, HYPERV_STAGING_DIR: 2 }`.
  - `backupWriteHelperGate.test.ts` (`describe('hypervStagingHelperRefusal')`, table): `hyperv_backup` + `stagingDir` + protocol `1` → message; `0` → message; `undefined` → message; `2` → null; `null` → null; no `stagingDir` + `1` → null; `''` → null; `hyperv_restore` + `stagingDir` + `1` → message; `backup_run` + `stagingDir` + `1` → null; `provider: 'local'` does not exempt.
  - `backupWorker.multiTarget.test.ts`: `fails a hyperv target with a staging location for a protocol-1 helper` (row failed with the message, nothing sent, other targets unaffected).
  - `backupStorageWriteDelivery.test.ts`: `refuses delivery of a hyperv_backup with stagingDir to a protocol-1 helper` (local and s3).
  - Request-time chains: one case each for `commandQueue` and `dispatchDeviceCommand` returning the message.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/backupHelperProtocols.test.ts src/services/backupWriteHelperGate.test.ts src/jobs/backupWorker.multiTarget.test.ts src/services/backupStorageWriteDelivery.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command plus the chain tests found by the grep in Files, and `cd apps/api && npx vitest run src/routes/agents`. Expected: PASS (the heartbeat tests exercise normalisation and the drop audit).
- [ ] **Step 5: Commit** `feat(api): refuse a Hyper-V staging location for helpers that cannot honour it (#<wave>)`

---

### Task 5: On-demand route, AI tool, and both restore paths

**Files:**
- Modify: `apps/api/src/routes/backup/hyperv.ts:321-398` (backup: carry `stagingDir` out of phase 1, add to the payload at `:386-398`; 409 mapping at `:405`), `:511-617` (restore: resolve the **target** device's config, add to `buildPayload` at `:610-616`), `:501-507` (`mapDispatchErrorStatus`)
- Modify: `apps/api/src/services/aiToolsHyperv.ts:326-374` (backup payload), `:429-500` (restore payload)
- Test: `apps/api/src/routes/backup/hyperv.test.ts`, `apps/api/src/services/aiToolsHyperv.test.ts`

**Interfaces:**
- Consumes: `hypervStagingDirFromSettings` (Task 3), `resolveBackupConfigForDevice` (already imported in both files), `isHypervStagingHelperUpdateRequiredError`, `HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE` (Task 4).
- Produces: every `hyperv_backup` and `hyperv_restore` payload built in these two files carries `stagingDir` when the device's winning backup link sets one. The request schemas (`routes/backup/schemas.ts:655-667`) do **not** gain the field: a request cannot override the policy.
- Restore with no backup policy on the target device: no `stagingDir` (the agent then uses `agent.yaml` or the default).

- [ ] **Step 1: Write the failing tests**
  - `hyperv.test.ts`: `forwards the device policy staging location on an on-demand backup` (mock `resolveBackupConfigForDevice` → settings `targets: { stagingDir: 'D:\\S' }`; the dispatched payload has `stagingDir: 'D:\\S'`); `sends none when the policy sets none`; `forwards the target device staging location on a restore`; `answers 409 helper_update_required when the staging gate refuses` (dispatch returns `{ status: 'failed', error: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE }`).
  - `aiToolsHyperv.test.ts`: `trigger_hyperv_backup forwards stagingDir`, `restore_hyperv_vm forwards the target device stagingDir`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/routes/backup/hyperv.test.ts src/services/aiToolsHyperv.test.ts src/services/aiToolsHyperv.siteScope.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): forward the Hyper-V staging location on on-demand backups and restores (#<wave>)`

---

### Task 6: Agent honours `stagingDir`

**Files:**
- Modify: `agent/internal/backup/storagesession/descriptor.go:46-53` (`WriteProtocolVersion = 2`, comment: 2 = also honours `stagingDir` on `hyperv_backup` and `hyperv_restore`)
- Modify: `agent/cmd/breeze-backup/exec_hyperv.go` (both payload structs gain `StagingDir string \`json:"stagingDir"\``), `agent/cmd/breeze-backup/exec_hyperv_staging.go` (`resolveHypervStaging` gains the policy source), `agent/cmd/breeze-backup/exec_hyperv_preflight.go` (remedy texts)
- Test: `agent/cmd/breeze-backup/protocol_info_test.go:50-56`, `agent/cmd/breeze-backup/exec_hyperv_staging_test.go`, `agent/internal/heartbeat/backup_protocols_test.go` (only if it pins write = 1)

**Interfaces:**
- Consumes (W02): `resolveHypervStaging`, `hypervStagingNeed`, `hypervStagingChoice`, `sweepOrphanedHypervStaging`.
- Produces:
  - `const hypervStagingSourcePolicy hypervStagingSource = "policy"`; seam `var mkdirAllFn = os.MkdirAll`
  - `func resolveHypervStaging(policyDir string, mgr *backup.BackupManager, need hypervStagingNeed) (hypervStagingChoice, error)` (W02's signature gains `policyDir` first). Policy dir: `validateConfiguredStagingDir`, `os.MkdirAll(dir, 0o700)` when missing (never re-ACL an existing directory), `sweepOrphanedHypervStaging([]string{dir}, …)`, W01 preflight with the policy remedy; refusal never falls through to `agent.yaml` or the default.
  - `func validateWindowsStagingDir(dir string) error` — the shared schema's rules (Task 1) in Go, pure string checks, tested on every OS. `func validateConfiguredStagingDir(dir string) error` — `validateWindowsStagingDir` on Windows, `filepath.IsAbs` elsewhere (Hyper-V never runs there; lets tests use temp dirs).
  - Remedies (replace W01's single constant):
    - `hypervStagingRemedyPolicy = "Free up space on %s, or change the Staging location on this device's backup policy to a directory on a volume with more room"`
    - `hypervStagingRemedyDefault = "Free up space on %s, or set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on a volume with more room"` — used for `agent_yaml` and `default`; W02's chooser refusal uses the same tail.
    - W01's unknown-size refusal on the system volume ends `Set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on another volume`.
    - `watchStagingSpace` receives the remedy for the run's source, so a live abort names the same fix as the preflight.
  - Result metadata `stagingSource: "policy"`.

- [ ] **Step 1: Write the failing tests**
  - `TestProtocolVersionsThisBuildImplements`: want `WriteProtocolVersion == 2`.
  - `TestValidateWindowsStagingDir` (table, all OSes): the accept and reject lists of Task 1, Step 1.
  - `TestExecHypervBackup_PolicyStagingDirWinsOverAgentYAML`: payload `stagingDir` = temp dir P with room, manager `StagingDir` = temp dir A → export path under P; metadata `stagingSource == "policy"`.
  - `TestExecHypervBackup_PolicyStagingDirFailingPreflightIsRefusedNotRelocated`: P too small, A and default volumes roomy → refused, `exportCalls == 0`, `Stderr` contains `Staging location on this device's backup policy`.
  - `TestExecHypervBackup_PolicyStagingDirOnMissingVolumeIsRefused`: `validateConfiguredStagingDir` passes but `MkdirAll` fails (stub `mkdirAllFn`) → refused naming the path.
  - `TestExecHypervBackup_InvalidPolicyStagingDirRefused`: payload `stagingDir: "relative\\dir"` → refused before any directory is created (off Windows the check is `filepath.IsAbs`; the UNC and drive-letter rules are pinned by `TestValidateWindowsStagingDir`).
  - `TestExecHypervBackup_PolicyStagingDirSweptBeforeRun`: a stale `breeze-hyperv-old` (marker 2 h old) in P is removed before the export starts.
  - `TestExecHypervRestore_PolicyStagingDirUsedForDownload`: restore staging dir is under P.
  - Existing W01/W02 tests that assert `backup_staging_dir` in refusals stay green (the default remedy still names it).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd agent && go test -race ./cmd/breeze-backup/ -run 'TestProtocolVersionsThisBuildImplements|TestValidateWindowsStagingDir|TestExecHypervBackup_PolicyStagingDir|TestExecHypervBackup_InvalidPolicyStagingDir|TestExecHypervRestore_PolicyStagingDir' -v`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command, then `cd agent && go test -race ./cmd/breeze-backup/ ./internal/heartbeat/ ./internal/backup/storagesession/`. Expected: PASS (macOS/Linux via seams; Windows by cross-compile vet and the lab).
- [ ] **Step 5: Commit** `feat(agent): honour the policy Hyper-V staging location (write protocol 2) (#<wave>)`

---

### Task 7: Web field

**Files:**
- Modify: `apps/web/src/components/configurationPolicies/featureTabs/BackupTab.tsx` (state near `:688`, load near `:789`, field in the Hyper-V block `:1645-1716` and in the profile-linked section, both save branches `:1233-1243` and `:1296-1305`)
- Modify: `apps/web/src/locales/{en,de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/policies.json` (under `configurationPolicies.featureTabs.backupTab`, next to `consistencyType`, `en/policies.json:232`)
- Test: `apps/web/src/components/configurationPolicies/featureTabs/BackupTab.test.tsx`

**Interfaces:**
- Consumes: `hypervStagingDirSchema`, `HYPERV_STAGING_DIR_MAX_LENGTH` from `@breeze/shared`.
- Produces:
  - State `stagingDir: string` (separate from `targets`), loaded from the stored link's top-level `stagingDir`.
  - Visible when custom selection with `backupMode === "hyperv"`, or profile-linked with the selected profile's `selections.hyperv.enabled === true`.
  - Input `data-testid="backup-hyperv-staging-dir"`, `maxLength={HYPERV_STAGING_DIR_MAX_LENGTH}`; error text `data-testid="backup-hyperv-staging-dir-error"`.
  - Save: validated with `hypervStagingDirSchema.safeParse`; invalid → `setFieldErrors({ stagingDir: t(...stagingLocationInvalid) })` and no request; valid non-empty and visible → `stagingDir` added to `inlineSettings` in either branch; otherwise omitted (clears it).
  - Locale keys: `stagingLocation` ("Staging location"), `stagingLocationHelp` ("Optional. Where the Hyper-V host keeps its temporary copy of each VM before uploading. Leave empty to let Breeze choose a local volume with room. Use a local path such as D:\BackupStaging; network paths are not supported. If the location does not have room, the backup fails rather than staging somewhere else."), `stagingLocationPlaceholder` ("D:\BackupStaging"), `stagingLocationInvalid` ("Enter a local Windows path such as D:\BackupStaging. Network (UNC) paths are not supported, and the path can be at most 260 characters."). Translated in each locale.

- [ ] **Step 1: Write the failing tests**
  - `renders the staging location only in Hyper-V mode` (file and mssql modes: absent; hyperv: present).
  - `round-trips stagingDir on a custom selection` (stored link with `stagingDir: 'D:\\S'` renders it; save sends `inlineSettings.stagingDir === 'D:\\S'`).
  - `clearing the field omits it from the save`.
  - `profile-linked: shown only when the profile backs up Hyper-V, and saved` (profile with `hyperv.enabled` → visible and sent; profile without → hidden and not sent).
  - `refuses a UNC path without saving` (error test id visible; `save` not called).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/web && npx vitest run src/components/configurationPolicies/featureTabs/BackupTab.test.tsx`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces; add the 4 keys to all 8 locale files.**
- [ ] **Step 4: Run** the same command plus `cd apps/web && npx vitest run src/locales src/components/configurationPolicies`. Expected: PASS (the locale suites catch humanized-key and placeholder regressions).
- [ ] **Step 5: Commit** `feat(web): Hyper-V staging location on the backup policy (#<wave>)`

---

### Task 8: Docs

**Files:**
- Modify: `apps/docs/src/content/docs/backup/hyperv.mdx` ("Where the export is staged" note from W01/W02; "Scheduled Backup" `:62-70`)
- Modify: `apps/docs/src/content/docs/features/configuration-policies.mdx` (the backup inline-settings field table)

- [ ] **Step 1: Write:** the **Staging location** field (where: the policy's backup feature, Hyper-V mode or a profile that includes Hyper-V; validation: local Windows path, no UNC, 260 characters); precedence (policy, then `backup_staging_dir` in `agent.yaml`, then the automatic choice); a configured location that lacks room fails the job rather than moving; the agent creates the folder if missing; older agents refuse with "update the agent"; on-demand backups and restores use the device's policy setting. Add `stagingDir` to the configuration-policies field table. Do not hand-edit `apps/api/src/data/docsIndex.json` (generated by `scripts/build-docs-index.ts`).
- [ ] **Step 2: Build** `pnpm --filter @breeze/docs build`. Expected: success.
- [ ] **Step 3: Commit** `docs(backup): Hyper-V staging location setting (#<wave>)`

---

## Lab proof (required before merge)

Lab Hyper-V host (C: system, D: data), a lab server stack running this branch, and two helper builds (this branch and the last release). Pass condition for scenarios 1 to 4: **C: ends with its free space within 1 GiB of where it started, and no `breeze-hyperv-*` directory remains.**

1. **VM larger than free space on C:, policy Staging location `D:\BreezeStaging`** (folder absent): the scheduled backup creates it, stages there, succeeds; snapshot metadata `stagingSource: policy`.
2. **Policy location on a volume that cannot fit** (`C:\Staging` with the VM larger than C:'s free space) while D: has room: refused with the policy remedy; nothing staged on D:.
3. **Drive filled mid-export** and **cancelled job** (W01 scenarios 3 and 4) with the policy location set.
4. **On-demand backup and a restore** from the console with the policy set: both stage in the policy location.
5. **Old helper:** with the last release's helper installed (reports write protocol 1), the same policy → scheduled and on-demand jobs fail with "Update the Breeze agent on this device…"; nothing runs on the host. Clearing the field → the old helper runs as before.

## Verification before PR

```bash
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/api && npx vitest run src/services/configurationPolicy.backupStagingDir.test.ts src/services/featureConfigResolver.backupSelectionSpecs.test.ts src/jobs/backupWorker.test.ts src/jobs/backupWorker.multiTarget.test.ts src/routes/backup/hyperv.test.ts src/services/aiToolsHyperv.test.ts src/services/backupHelperProtocols.test.ts src/services/backupWriteHelperGate.test.ts src/services/backupStorageWriteDelivery.test.ts
cd apps/api && npx vitest run            # whole API unit suite, after the last commit
NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"
cd apps/web && npx vitest run && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"
cd agent && go test -race ./... && go vet ./... && (cd .. && bash scripts/check-windows-vet.sh) && golangci-lint run --new-from-rev=origin/main ./...
pnpm --filter @breeze/docs build
```

- The **whole API unit suite** must run after the last commit: registry and contract tests (AI tool schemas, MCP coverage, command-type tables, protocol normalisation used by heartbeat tests) are not reached by the scoped list above. Never `pnpm --filter <pkg> test -- --run <path>` (`docs/agents/testing.md`).
- No migration, no tenancy change: the RLS and integration contract suites need not be run locally; CI's `integration-test` job still runs them.
- Check `tsc`/`astro check` exit codes, not their tail (heap OOM can look green).
- PR body: settings Rule 9 (home: backup feature of a configuration policy; level: policy, resolved per device through the winning backup link; resolver: `resolveBackupConfigForDevice` / `hypervStagingDirFromSettings`; configured in 1 place before, 2 after); state that no migration is included and why; note the release-order constraint from Review Focus 1.

## Decisions made in this plan

1. **Stored as `targets.stagingDir` inside the existing `config_policy_backup_settings.targets` jsonb**, written from a top-level inline field and lifted back on read. Rejected: the feature link's `inline_settings` mirror (the remote_access merge path already produced #2320), and a new column (a migration the spec rules out).
2. **The inline field is top-level on both schemas** (the spec's wording), and is the only input channel: a raw `targets.stagingDir` is dropped.
3. **Empty or whitespace input means "unset".**
4. **Validation rules** beyond the spec's three: drive-letter form only (`X:\`), no `/`, no `.`/`..` segments, no `< > " | ? *`, no second `:`, no control characters. The same rules are re-checked by the agent.
5. **The resolver copies the link's value onto the profile fan-out's Hyper-V spec** through a new `backupSelectionSpecs` context field; legacy links already carry it in `modeTargets`.
6. **On-demand requests cannot override the policy**: the request schemas do not gain the field.
7. **Restores use the *target* device's policy**, since staging happens on that host.
8. **The old-helper gate bumps the existing write protocol from 1 to 2** instead of adding a fourth protocol (which would need a `devices` column and a migration). Protocol 2 means "brokered writes and honours `stagingDir`"; the gate refuses only when a payload carries `stagingDir`.
9. **The gate has no local-destination exemption** (unlike the brokered-write gate): staging is about the host disk, not the destination.
10. **A device whose helper has not reported yet (`null`) is not refused by the staging gate**; the existing "wait for the report" holds apply.
11. **Delivery-time recheck covers `hyperv_backup` only** (the write delivery refresher); `hyperv_restore` is gated at request time, like the other restore gates' request-time chain.
12. **The agent creates a missing policy directory with `MkdirAll(0o700)` and never re-ACLs an existing one**; W02's private ACL is for Breeze's own default directories.
13. **The agent sweeps orphans in the policy directory at the start of each run**, since the startup sweep cannot know policy paths.
14. **Remedy text names the policy setting first and `agent.yaml` second** for unconfigured and `agent.yaml` runs, and only the policy for policy runs.
