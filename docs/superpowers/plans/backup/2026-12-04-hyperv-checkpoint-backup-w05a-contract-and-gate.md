---
title: Hyper-V checkpoint backup W05a, contract and gate (shared + API)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W05a (API part; W05b is the agent part)
depends_on: main
status: drafted
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W05a: Contract and Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** before any agent can produce or restore a `hyperv_checkpoint` snapshot, the server reads write protocol 3, refuses checkpoint payloads to helpers below it, keeps the kind and the VM identity through result persistence, listing and reconciliation, and is proven to keep every object a checkpoint manifest lists.

**Architecture:** The manifest contract lives once in `@breeze/shared` as a Zod schema with a graph check and a golden fixture; the agent (W05b) mirrors it and reads the same fixture. The kind stays in `backup_snapshots.metadata` (no column): the list response lifts `backupKind`, `vmName` and `vmId` out of it, and reconciliation reads them from the manifest. Write protocol gains 3 with a gate next to W03's staging gate, appended at the same five call sites. The failure classifier learns the two new agent tokens.

**Tech Stack:** Zod 4 (`@breeze/shared`), Hono + Drizzle (queries only), BullMQ worker, Vitest.

**Spec:** spec Part 4 and "Decisions after the spike"; overview "Shared contract" (manifest v1, payloads, protocol 3, tokens).

**Baseline:** `main` at the commit this plan merges on. Step 0: `git fetch origin main && git rebase origin/main`; re-check the anchors below with `grep -n` (they move).

## No migration

`backupKind` already lives in `backup_snapshots.metadata` (`apps/api/src/db/schema/backup.ts:531`, written at `backupResultPersistence.ts:1551-1556,1597`). The protocol reuses `devices.backup_write_protocol_version` (W03 precedent). No table, column, enum or index changes, so no RLS, cascade or export-policy registration. A column for the kind was considered and rejected: nothing filters snapshots by kind in SQL today, and a later column can be backfilled from metadata. If an implementer finds a query that needs one, stop and raise it. (Newest committed migration at plan time: `2027-02-08-100320-ticket-link-provenance-validate.sql`.)

## Global Constraints

- Manifest v1 fields, invariants and fixture: exactly as the overview's "Shared contract". The fixture path is `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`.
- `BACKUP_WRITE_PROTOCOL.HYPERV_CHECKPOINT = 3`. Release order: this wave merges before W06 (which makes the helper report 3).
- The gate refuses only payloads with `backupMethod: "checkpoint"` (`hyperv_backup`) or `backupKind: "hyperv_checkpoint"` (`hyperv_restore`); `null` protocol is not refused (existing waits apply); no local-destination exemption.
- `hyperv_export` behaviour is unchanged everywhere.
- Tokens: `hyperv_checkpoint_unsupported` and `hyperv_checkpoint_consistency` classify as `configuration`; `staging_volume_low` keeps its rule.

## Review Focus

1. **Write protocol 3 normalised to 0.** An API without this change refuses every S3 backup from a W06 helper. Expected: 3 normalises to 3; 4 still to 0. Pinned by Task 2 (`backupHelperProtocols.test.ts` rows `[3, 3]`, `[4, 0]`) and the W06 dependency.
2. **A reconciled checkpoint snapshot loses its kind** and is later restored through the export reader. Expected: reconcile reads `backupKind`, `vmId`, `vmName` from the manifest and sets `backupType: 'application'`. Pinned by Task 4 (`adopts a hyperv_checkpoint manifest with its kind and VM identity`).
3. **An export manifest reconciled after this change.** Expected: kind `hyperv_export` inferred from `exportRoot` + `vmName`, never `hyperv_checkpoint`. Pinned by Task 4 (`infers hyperv_export from an export manifest`).
4. **GC sweeps an ancestor disk.** Expected: every `files[].backupPath` in the fixture is live, including base disks no attachment names directly. Pinned by Task 3 (`marks every disk of a hyperv_checkpoint manifest live`) with a control run that removes one ancestor entry and watches the test fail.
5. **A restore payload for a checkpoint snapshot reaches an old helper through the read-delivery path** (brokered read sessions), not only request time. Pinned by Task 2 (`backupStorageSessions` read-delivery case).

---

### Task 1: Manifest schema, graph check and golden fixture (`@breeze/shared`)

**Files:**
- Create: `packages/shared/src/validators/hypervCheckpointManifest.ts`, `hypervCheckpointManifest.test.ts`
- Create: `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`
- Modify: `packages/shared/src/validators/index.ts` (export)

**Interfaces:**
- Produces:
  - `export const HYPERV_BACKUP_KINDS = ['hyperv_export', 'hyperv_checkpoint'] as const; export type HypervBackupKind = typeof HYPERV_BACKUP_KINDS[number]`
  - `export const HYPERV_CHECKPOINT_SCHEMA_VERSION = 1`
  - `export const hypervCheckpointManifestSchema` (Zod, `.passthrough()` at top level so later versions' extra fields parse; arrays strict per entry) with the overview's fields and enums.
  - `export function hypervCheckpointGraphErrors(m: HypervCheckpointManifest): string[]` — the overview's invariants, one message per violation; `[]` when valid. Path checks: no `..`, no leading `/` or drive, no `:` and no `\`.
  - `export function isHypervBackupKind(v: unknown): v is HypervBackupKind`
- The fixture: overview's description; `id` `hyperv-app01-1764867000-a1b2c3d4`, GUIDs fixed, checksums 64 hex (made up but well-formed), `timestamp` RFC 3339 UTC.

- [ ] **Step 1: Write the failing tests**
  - `parses the golden fixture` (and `hypervCheckpointGraphErrors(fixture)` is `[]`).
  - Table `reports each graph violation` on fixture mutations: duplicate nodeId; `parentNodeId` naming no node; a two-node cycle; attachment `leafNodeId` unknown; a disk node with no `files[]` entry; checksum ≠ `blobSha256`; two `vmcx`; a `vmrs` with `consistencyType: 'crash'`; restorePaths differing only by case; `backupPath` not `snapshots/<id>/files/<sourcePath>`; `size` ≠ sum; `sourcePath` `../x.vhdx`. Each yields exactly one message containing the offending id or path.
  - `rejects an unknown role`, `rejects a missing checksum` (schema level).
  - `accepts an unknown top-level field` (forward compatibility).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd packages/shared && npx vitest run src/validators/hypervCheckpointManifest.test.ts`
  Expected: FAIL (module missing).
- [ ] **Step 3: Implement per Interfaces; write the fixture.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit and push** `feat(shared): Hyper-V checkpoint manifest v1 schema and fixture (#<wave>)` — W05b copies the fixture from this push.

---

### Task 2: Write protocol 3 and the checkpoint gate

**Files:**
- Modify: `apps/api/src/services/backupHelperProtocols.ts:28-51` (constant, type, normaliser, doc comment with the release order)
- Modify: `apps/api/src/services/backupWriteHelperGate.ts` (new exports after `isHypervStagingHelperUpdateRequiredError`, `:122`)
- Modify call sites (append `?? hypervCheckpointHelperRefusal(type, payload, <write protocol>)` after the staging refusal): `services/commandQueue.ts:1580-1583`, `services/dispatchDeviceCommand.ts:257-260`, `jobs/backupWorker.ts:1655` (same failure handling as the staging refusal block), `services/hypervStagingDelivery.ts:56-71` (`assertHypervStagingDeliverable` checks both, distinct reasons), which also covers `services/backupStorageSessions.ts:553` (read delivery) and `services/backupStorageWriteDelivery.ts:213`
- Modify: `services/backupStorageWriteDelivery.ts:58-59` (reason → message map gains `helper_checkpoint_unsupported`)
- Test: `services/backupHelperProtocols.test.ts`, `services/backupWriteHelperGate.test.ts`, `jobs/backupWorker.multiTarget.test.ts`, `services/backupStorageWriteDelivery.test.ts`, `services/backupStorageSessions.test.ts` (or the file holding the W03 read-delivery staging case: `grep -ln "HYPERV_STAGING_HELPER_UPDATE_REQUIRED" apps/api/src --include='*.test.ts'`)

**Interfaces:**
- Produces:
  - `BACKUP_WRITE_PROTOCOL = { BROKERED_WRITES: 1, HYPERV_STAGING_DIR: 2, HYPERV_CHECKPOINT: 3 } as const`; `BackupWriteProtocolVersion = 0 | 1 | 2 | 3`.
  - `export const MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION = 3`
  - `export const HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE = 'Update the Breeze agent on this device, then try again. This Hyper-V backup uses the checkpoint method, and the backup component on this device does not support it yet.'`
  - `export function hypervCheckpointHelperRefusal(type: string, payload: unknown, protocolVersion: number | null | undefined): string | null`
  - `export function isHypervCheckpointPayload(type: string, payload: unknown): boolean` — `hyperv_backup` with `backupMethod === 'checkpoint'`, or `hyperv_restore` with `backupKind === 'hyperv_checkpoint'`.
  - `export function isHypervCheckpointHelperUpdateRequiredError(error: string | null | undefined): boolean`
  - Worker metric reason and delivery refusal reason: `helper_checkpoint_unsupported`.
- `mintBackupWriteSession` compares `>= 1`, so 3 still brokers writes; the heartbeat drop audit treats 3 → 2 as a regression (correct).

- [ ] **Step 1: Write the failing tests**
  - `backupHelperProtocols.test.ts`: write rows `[3, 3]`, `[4, 0]`; `BACKUP_WRITE_PROTOCOL` deep-equals the three-key object.
  - `backupWriteHelperGate.test.ts` (`describe('hypervCheckpointHelperRefusal')`, table): backup + `backupMethod: 'checkpoint'` with 2 → message; 0 → message; `undefined` → message; 3 → null; `null` → null; `backupMethod: 'export'` with 2 → null; no field → null; restore + `backupKind: 'hyperv_checkpoint'` with 2 → message; restore + `backupKind: 'hyperv_export'` with 0 → null; `backup_run` + `backupMethod: 'checkpoint'` → null; `provider: 'local'` does not exempt.
  - `backupWorker.multiTarget.test.ts`: `fails a checkpoint-method hyperv target for a protocol-2 helper` (row failed with the message, nothing sent, other targets run).
  - `backupStorageWriteDelivery.test.ts`: `refuses delivery of a checkpoint hyperv_backup to a protocol-2 helper`.
  - Read delivery: `refuses delivery of a hyperv_restore of a hyperv_checkpoint snapshot to a protocol-2 helper`.
  - Request-time chains: one case each in the `commandQueue` and `dispatchDeviceCommand` refusal tests.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/backupHelperProtocols.test.ts src/services/backupWriteHelperGate.test.ts src/jobs/backupWorker.multiTarget.test.ts src/services/backupStorageWriteDelivery.test.ts src/services/backupStorageSessions.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command, the chain tests found by the grep, and `cd apps/api && npx vitest run src/routes/agents`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): write protocol 3 and the Hyper-V checkpoint helper gate (#<wave>)`

---

### Task 3: Retention, file index and brokered-read contract tests on the fixture

These pin behaviour that should already hold; the red step is a control (evidence-discipline).

**Files:**
- Test: `apps/api/src/jobs/backupRetention.test.ts` (near the mark-phase cases around `markLiveBackupObjects`, `backupRetention.ts:1479-1610`), `apps/api/src/services/backupSnapshotFileIndex.test.ts` (scan `:580-620`), the brokered read-grant test for index candidates (`backupStorageSessions.ts:1181-1200`; find with `grep -ln "filterIndexedKeys" apps/api/src --include='*.test.ts'`)

**Interfaces:**
- Consumes: the fixture (Task 1), read with `readFileSync(new URL('../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json', import.meta.url))` (adjust depth per file).

- [ ] **Step 1: Write the tests**
  - `marks every disk of a hyperv_checkpoint manifest live` — storage listing holds every `files[].backupPath` plus one unlisted object under the prefix older than 48 h; after the sweep, every listed key remains and only the unlisted one is deleted.
  - `hydrates every file of a hyperv_checkpoint manifest into the index` — row count equals `files.length`; each `backup_path` matches; extra keys (`role`, `nodeId`) are ignored, not rejected.
  - `grants a brokered read of an ancestor disk through the file index` — a read session for the snapshot requests the base disk's key → granted.
- [ ] **Step 2: Control:** in a temporary local copy of the fixture, delete the base disk's `files[]` entry and point the retention test at it. Run `cd apps/api && npx vitest run src/jobs/backupRetention.test.ts -t "hyperv_checkpoint"`. Expected: FAIL (the base disk is swept). Revert the copy; record the control in the PR body.
- [ ] **Step 3: Run** `cd apps/api && npx vitest run src/jobs/backupRetention.test.ts src/services/backupSnapshotFileIndex.test.ts src/services/backupStorageSessions.test.ts`. Expected: PASS. If a test fails on the real fixture, stop: the contract the quorum relied on does not hold and the manifest decision must be revisited.
- [ ] **Step 4: Commit** `test(api): retention, file index and read grants keep every checkpoint manifest object (#<wave>)`

---

### Task 4: Kind label, list exposure and reconciliation

**Files:**
- Modify: `apps/api/src/services/backupResultPersistence.ts:346-356` (`buildSnapshotLabel`)
- Modify: `apps/api/src/routes/backup/snapshots.ts:895-934` (`toSnapshotResponse`)
- Modify: `apps/api/src/services/backupSnapshotReconcile.ts:299` (`RECONCILE_MANIFEST_FIELDS`), `:745-778` (adopted result: `backupType`, metadata)
- Test: `services/backupResultPersistence.test.ts`, `routes/backup/snapshots.test.ts`, `services/backupSnapshotReconcile.test.ts`

**Interfaces:**
- Consumes: `isHypervBackupKind` (Task 1).
- Produces:
  - Label `Hyper-V ${vmName} ${date}` for both kinds; `Hyper-V ${vmName} checkpoint ${date}` is **not** used (the kind is a separate field).
  - `toSnapshotResponse` adds `backupKind: string | null` (any string metadata value, so MSSQL kinds also show), `vmName: string | null`, `vmId: string | null` (GUID-shaped only).
  - `RECONCILE_MANIFEST_FIELDS` gains `'backupKind', 'vmId', 'vmName', 'exportRoot', 'checkpointSchemaVersion'`.
  - `export function reconciledHypervIdentity(fields): { backupKind: HypervBackupKind; vmName: string; vmId?: string } | null` — `backupKind === 'hyperv_checkpoint'` with string `vmName` → checkpoint; no `backupKind`, string `exportRoot` and string `vmName` → `hyperv_export`; otherwise null. When non-null the adopted result carries `backupType: 'application'` and the metadata gains the three fields.

- [ ] **Step 1: Write the failing tests**
  - `labels a hyperv_checkpoint snapshot with its VM name`.
  - `GET /snapshots exposes backupKind, vmName and vmId from metadata` (and `null`s when absent; a non-GUID `vmId` → `null`).
  - `adopts a hyperv_checkpoint manifest with its kind and VM identity` (fixture-shaped manifest in storage, no row → adopted row `backupType 'application'`, metadata `backupKind 'hyperv_checkpoint'`, `vmId`, `vmName`).
  - `infers hyperv_export from an export manifest` (`{ id, vmName, exportRoot, files }`).
  - `leaves a file-backup manifest's metadata as before` (no new keys).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/backupResultPersistence.test.ts src/routes/backup/snapshots.test.ts src/services/backupSnapshotReconcile.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): keep the Hyper-V backup kind and VM identity through listing and reconciliation (#<wave>)`

---

### Task 5: Failure classifier tokens (Sonnet)

**Files:**
- Modify: `packages/shared/src/utils/backupFailureCategory.ts:90` (the `configuration` rule's pattern)
- Test: `packages/shared/src/utils/backupFailureCategory.test.ts` (`WRITER_CORPUS`)

**Interfaces:**
- Produces: `\bhyperv_checkpoint_(unsupported|consistency)\b` added to the `configuration` rule. No new category (so no web badge or locale change).

- [ ] **Step 1: Write the failing tests:** `WRITER_CORPUS` rows (status `failed`) for each exact refusal string of W05b Task 3 and Task 6 (consistency copy and the in-place destination refusal) with sample values → `configuration`; the W05b Task 5 parent-volume abort and preflight strings → `staging_volume_low`.
- [ ] **Step 2: Run** `cd packages/shared && npx vitest run src/utils/backupFailureCategory.test.ts`. Expected: FAIL (`unknown`).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): classify Hyper-V checkpoint refusals as configuration (#<wave>)`

---

## Execution split and parallelism

One part of a two-part wave: **W05a (this plan, API)** and **W05b (agent)**, each from `main` to `main`, run in parallel. W05a owns `packages/shared/**` and `apps/api/**`; W05b owns `agent/**` and copies the fixture verbatim (it checks `git diff origin/main -- packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json` is empty before its PR once W05a has merged).

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 alone | shared validator and fixture. **Push** (W05b needs the fixture). |
| B | 2 ∥ 3 ∥ 5 | gate and protocol files / test-only files / shared classifier |
| C | 4 alone | persistence, snapshots route, reconcile (needs Task 1's guard) |

**Sonnet:** Task 5. Opus: Tasks 1 to 4 (graph invariants, a release-order-critical gate, reconciliation).
- Concurrent subagents never `git commit`; the implementer commits once per group, groups in order.

## Verification before PR

```bash
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/api && npx vitest run    # whole API unit suite, after the last commit
NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"
```

- Whole API unit suite: registry and contract tests (command tables, protocol normalisation used by heartbeat tests) are not reached by the scoped runs. Never `pnpm --filter <pkg> test -- --run <path>`.
- No migration and no tenancy change; CI's `integration-test` still runs the contract suites.
- PR body: the release-order note (this wave before W06), the Task 3 control result, "no migration" and why.

## Decisions made in this plan

1. The kind stays in `metadata` jsonb; the list response lifts it out. No column.
2. The manifest contract is owned by `@breeze/shared` (schema, graph check, fixture) and mirrored in Go against the same fixture.
3. Write protocol 3 carries the checkpoint capability (W03's ladder) instead of a new protocol column.
4. The checkpoint gate is a sibling of the staging gate at the same call sites, with its own message and reason code.
5. Refusal tokens map to the existing `configuration` category; no new category.
6. Reconciliation infers `hyperv_export` only from `exportRoot` + `vmName`, so older export manifests get their kind back too.
