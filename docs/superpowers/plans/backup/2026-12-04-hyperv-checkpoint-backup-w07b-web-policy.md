---
title: Hyper-V checkpoint backup W07b, web policy and profile fields
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W07b (web part; W07a is the API part)
depends_on: W07a group A pushed (shared fields and the /config feature); W06 Step 0 result for Task 2
status: drafted
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W07b: Web Policy Fields Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** when the server reports the checkpoint feature, an MSP can choose "Backup method: Export (default) / Checkpoint, no local copy" for Hyper-V on a backup policy and on a backup profile, and, if W06 proved it, allow a crash-consistent fallback.

**Architecture:** `featuresStore` gains `hypervCheckpointBackup` from `/config`. The Hyper-V blocks of `BackupTab.tsx` (inline targets) and `BackupProfilesTab.tsx` (profile selections) each get one select and one checkbox, bound to `targets.method` / `targets.crashConsistentFallback` and `selections.hyperv.method` / `.crashConsistentFallback`, saved through the existing `runAction` paths. Hidden while the feature is off; a stored `checkpoint` value is then shown read-only as a note so it is not silently lost.

**Tech Stack:** React islands, Zustand, react-i18next, Vitest + Testing Library.

**Spec:** overview decision 1 (opt-in on the policy) and 3 (crash fallback).

**Baseline:** `main`. If W07a has not merged, copy `packages/shared/src/validators/backupTargets.ts` **verbatim** from W07a's pushed branch and check `git diff origin/main -- packages/shared/` is empty before this PR once W07a merges.

## No migration

Web only.

## Global Constraints

- Default `export`. Labels: "Backup method", "Export (copies the VM locally first)", "Checkpoint (no local copy)"; help: "Checkpoint takes a production checkpoint and uploads the VM's disks from where they are. Some VMs cannot use it (pass-through or shared disks, Hyper-V Replica); those backups fail with the reason." Fallback label: "If an application-consistent checkpoint is not possible, take a crash-consistent backup instead".
- All new keys in the 8 locales (`en de-DE es-419 fr-CA fr-FR it-IT pt-BR tr-TR`), translated.
- `data-testid` on every new control (Playwright rule).
- Mutations stay on the existing save paths (`runAction`); no new request.

## Review Focus

1. **Feature off, stored value `checkpoint`.** Expected: the select is hidden, a note says the policy is set to the checkpoint method and the server has it turned off, and saving does not drop the stored value. Pinned by Task 1 (`keeps a stored checkpoint method when the feature is off`).
2. **Switching the mode away from Hyper-V and back.** Expected: the method survives like `consistencyType`. Pinned by Task 1 (`round-trips method across a mode switch`).
3. **Profile editor parity.** Pinned by Task 1 (`BackupProfilesTab saves method`).
4. **Fallback checkbox shown with the export method.** Expected: only shown with `checkpoint`. Pinned by Task 2 (`fallback only with the checkpoint method`).
5. **Locales.** Pinned by the locale suites (humanized-key baseline, placeholder parity).

---

### Task 1: Method select (policy and profile)

**Files:**
- Modify: `apps/web/src/stores/featuresStore.ts:5-20` (`hypervCheckpointBackup: boolean`, default `false`), `featuresStore.test.ts`
- Modify: `apps/web/src/components/configurationPolicies/featureTabs/BackupTab.tsx:1779-1850` (after the consistency select `:1797-1814`; state and load/save where `consistencyType` is handled)
- Modify: `apps/web/src/components/backup/BackupProfilesTab.tsx:58,73,109-110,263,958-975`
- Modify: `apps/web/src/locales/{8}/policies.json` (next to `consistencyType`, `en/policies.json:232`), `apps/web/src/locales/{8}/backup.json` (`profiles.hypervMethod*` beside `profiles.hypervConsistency*`)
- Test: `BackupTab.test.tsx`, `BackupProfilesTab.test.tsx`

**Interfaces:**
- Consumes: `HYPERV_BACKUP_METHODS` (`@breeze/shared`, W07a Task 2), `features.hypervCheckpointBackup`.
- Produces: test ids `backup-hyperv-method`, `backup-hyperv-method-off-note`, `backup-profile-hyperv-method`; keys `hypervMethod`, `hypervMethodExport`, `hypervMethodCheckpoint`, `hypervMethodHelp`, `hypervMethodOffNote` (policies) and `profiles.hypervMethodLabel`, `…Export`, `…Checkpoint`, `…Help` (backup).

- [ ] **Step 1: Write the failing tests:** `hides the method select while the feature is off`; `shows it in Hyper-V mode when on, default Export`; `saves targets.method checkpoint`; `keeps a stored checkpoint method when the feature is off` (note visible, save payload still has `method: 'checkpoint'`); `round-trips method across a mode switch`; `BackupProfilesTab saves method`.
- [ ] **Step 2: Run** `cd apps/web && npx vitest run src/components/configurationPolicies/featureTabs/BackupTab.test.tsx src/components/backup/BackupProfilesTab.test.tsx src/stores/featuresStore.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement; add the keys to all 8 locales of both files.**
- [ ] **Step 4: Run** the same command plus `cd apps/web && npx vitest run src/locales`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Hyper-V backup method on backup policies and profiles (#<wave>)`

---

### Task 2: Crash-consistent fallback checkbox (skip if W06 Step 0(a) failed)

**Files:** the same component, locale and test files as Task 1.

**Interfaces:**
- Produces: test ids `backup-hyperv-crash-fallback`, `backup-profile-hyperv-crash-fallback`; keys `hypervCrashFallback`, `hypervCrashFallbackHelp` ("The backup still succeeds when the guest cannot freeze its applications (for example a Linux VM without hv_vss_daemon). Its disks are then only crash-consistent, like a power cut.") and the profile equivalents.

- [ ] **Step 1: Write the failing tests:** `fallback only with the checkpoint method`; `saves crashConsistentFallback`; profile equivalent.
- [ ] **Step 2: Run** the Task 1 command. Expected: FAIL.
- [ ] **Step 3: Implement; 8 locales.**
- [ ] **Step 4: Run** the Task 1 command plus `src/locales`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): crash-consistent fallback for Hyper-V checkpoint backups (#<wave>)`

---

## Execution split and parallelism

Web part of W07, from `main` to `main`. Owns `apps/web/**` only (plus the verbatim shared copy until W07a merges). Starts once W07a group A is pushed; parallel with W06 and the rest of W07a. Task 2 waits for W06 Step 0's result.

**PARALLEL GROUPS:** Task 1 alone, then Task 2 alone (same files). **Sonnet:** both tasks.

## Verification before PR

```bash
cd apps/web && npx vitest run && NODE_OPTIONS=--max-old-space-size=12288 pnpm exec astro check; echo "exit=$?"
```

- Check `astro check`'s exit code, not its tail. PR body: screenshots of both editors with the feature on and off; settings Rule 9 statement copied from W07a.

## Decisions made in this plan

1. **Hidden while the server feature is off**, but a stored `checkpoint` value is shown as a note and preserved on save.
2. **Same control in the policy tab and the profile editor**, next to the consistency select.
3. **No restore UI** (none exists for Hyper-V today; restores stay REST and AI tool).
