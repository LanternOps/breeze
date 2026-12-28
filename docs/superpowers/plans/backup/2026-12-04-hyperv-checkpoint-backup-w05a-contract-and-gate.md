---
title: Hyper-V checkpoint backup W05a, contract and gate (shared + API)
spec: docs/superpowers/specs/backup/2026-12-03-hyperv-backup-staging-design.md
spike: docs/superpowers/specs/backup/2026-12-04-hyperv-checkpoint-backup-spike-result.md
index: docs/superpowers/plans/backup/2026-12-04-hyperv-checkpoint-backup-overview.md
wave: W05a (API part; W05b is the agent part)
wave_issue: LanternOps/breeze#13226
depends_on: main
status: approved, revised after review (2026-12-04)
tracking_issue: LanternOps/breeze#13125
---

# Hyper-V Checkpoint Backup W05a: Contract and Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** before any agent can produce or restore a `hyperv_checkpoint` snapshot, the server records each helper's Hyper-V checkpoint capability (a field separate from the write protocol), refuses checkpoint payloads to helpers without it at request time and again at delivery from the current report, keeps the kind and the VM identity through result persistence, listing and reconciliation, and is proven to keep every object a checkpoint manifest lists.

**Architecture:** The manifest contract lives once in `@breeze/shared` as a Zod schema with a graph and path check and a golden fixture; the agent (W05b) mirrors it and reads the same fixture. The kind stays in `backup_snapshots.metadata`: the list response lifts `backupKind`, `vmName`, `vmId` and `vtpm` out of it, and reconciliation reads them from the manifest. The capability is a new nullable `devices` column written from a new heartbeat field; request-time chains refuse from the stored value, and a delivery-time check (sibling of W03's `hypervStagingDelivery.ts`) refuses or defers from the beat that carries the command. The write protocol stays at 2. The failure classifier learns the new agent tokens.

**Tech Stack:** Zod 4 (`@breeze/shared`), Hono + Drizzle (queries only), hand-written SQL migration, BullMQ worker, Vitest.

**Spec:** spec Part 4 and "Decisions after the spike"; overview "Shared contract" and "Review record".

**Baseline:** `main` at the commit this plan merges on. Step 0: `git fetch origin main && git rebase origin/main`; re-check the anchors below with `grep -n` (they move). Read `docs/agents/tenancy-rls.md` (adding a column to an org-cascade table) and `apps/api/migrations/README.md` before Task 2.

## Code facts this plan builds on (verified on main)

- An API reads any write protocol it does not implement as 0 (`backupHelperProtocols.ts:47-51`) and then refuses every S3 backup from that helper (`backupWriteHelperGate.ts:64-77`). Raising the agent's write protocol to 3 would therefore break S3 backups on any older server. The capability goes in its own field instead.
- A heartbeat whose helper probe failed sends `null`, and the stored value then keeps its last positive value unless the beat's helper version predates the protocol's **first** version (`heartbeat.ts:1311-1326`, `backupHelperProtocols.ts:58-62`). A downgraded helper whose probe fails would keep a stale capability. The new column never keeps a positive value across a `null`.
- The heartbeat schema is a plain `z.object` (`routes/agents/schemas.ts:208-589`), which strips unknown keys: an older server ignores the new field.
- The reconcile scanner's field list and its Zod projection are separate (`backupSnapshotReconcile.ts:299-306`); a field must be added to both or the projection strips it (`:730-735`).
- Retention marks objects live from `files[].backupPath` (`backupRetention.ts:1495-1530`).

## Migration

One migration, one column.

- File: `apps/api/migrations/<YYYY-MM-DD-HHMMSS>-device-backup-hyperv-checkpoint-protocol.sql`, named to sort after the newest committed migration at the time it is written (at plan time the newest is `2027-02-08-100320-ticket-link-provenance-validate.sql`, so for example `2027-02-08-100330-…`; check, do not assume; `2026-08-06` is a closed block).
- Content: `ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS backup_hyperv_checkpoint_protocol_version integer;` and a `COMMENT ON COLUMN` (`Current-heartbeat Hyper-V checkpoint backup capability reported by the backup helper: 1 = supported, 0 = not supported, NULL = not reported yet or the last probe got no answer.`). Nullable, no default. No row writes, so no `set_config('breeze.scope', …)`. No inner `BEGIN`/`COMMIT`.
- Tenancy: a column on `devices`, which already has RLS and cascade registration; no policy change. Export policy: add `backup_hyperv_checkpoint_protocol_version` to the `devices` `included` list beside `backup_write_protocol_version` (`apps/api/src/services/tenantExportPolicyRegistry.ts:514`). An integer, not `json`/`jsonb`/`bytea`, so not `excludedOpen`.
- Drizzle: `apps/api/src/db/schema/devices.ts:362` gains `backupHypervCheckpointProtocolVersion: integer('backup_hyperv_checkpoint_protocol_version')`. Then `pnpm db:migrate && pnpm db:check-drift`.
- The kind stays in `backup_snapshots.metadata` (no column): nothing filters snapshots by kind in SQL.

## Global Constraints

- Manifest v1 fields, path rules, invariants and fixture: exactly as the overview's "Shared contract". The fixture path is `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`.
- `BACKUP_WRITE_PROTOCOL` is unchanged (max 2). The capability field is `backupHypervCheckpointProtocolVersion`; 1 = supported; any other number = 0; absent = 0; `null` = not reported.
- The gate refuses only payloads with `backupMethod: "checkpoint"` (`hyperv_backup`) or `backupKind: "hyperv_checkpoint"` (`hyperv_restore`). Request time: stored `NULL` is not refused (the delivery check decides). Delivery: the value in the beat that carries the command wins when it is a number; a `null` in that beat defers; otherwise the stored value, where `NULL` defers and below 1 refuses. No local-destination exemption.
- `hyperv_export` behaviour is unchanged everywhere.
- Tokens: `hyperv_checkpoint_unsupported` and `hyperv_checkpoint_consistency` classify as `configuration`; `staging_volume_low` keeps its rule.

## Review Focus

1. **An old server next to a new agent.** Expected: S3 exports keep working (write protocol still 2) and the capability field is ignored. Pinned by Task 2 (`keeps BACKUP_WRITE_PROTOCOL at two versions`, `the heartbeat schema strips a key it does not know`) and W06 Task 5 (`TestProtocolVersionsThisBuildImplements` expects write 2).
2. **A helper downgraded after it reported 1.** Expected: the next beat writes 0 (field absent from the old helper's answer) or `NULL` (probe failed), never keeps 1; a checkpoint command is refused or deferred at delivery. Pinned by Task 2 (`never keeps a stored capability across a null beat`, `defers delivery when the carrying beat reports null`, `refuses delivery after a downgrade beat`).
3. **A reconciled checkpoint snapshot loses its kind or `vtpm`.** Expected: reconcile carries `backupKind`, `vmId`, `vmName`, `checkpointSchemaVersion`, `vtpm`. Pinned by Task 4 (`adopts a hyperv_checkpoint manifest with its kind, VM identity and vtpm`).
4. **GC sweeps an ancestor disk.** Expected: every `files[].backupPath` in the fixture is live, including bases no attachment names. Pinned by Task 3 (`marks every disk of a hyperv_checkpoint manifest live`) with a control whose expected keys and storage listing do not come from the manifest it serves.
5. **A crafted manifest path.** Expected: the shared validator rejects every path the overview's rules reject. Pinned by Task 1 (`reports each graph and path violation`).

---

### Task 1: Manifest schema, graph and path check, golden fixture (`@breeze/shared`)

**Files:**
- Create: `packages/shared/src/validators/hypervCheckpointManifest.ts`, `hypervCheckpointManifest.test.ts`
- Create: `packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json`
- Modify: `packages/shared/src/validators/index.ts` (explicit named exports, as the backup target block does at `:1230-1260`)

**Interfaces:**
- Produces:
  - `export const HYPERV_BACKUP_KINDS = ['hyperv_export', 'hyperv_checkpoint'] as const; export type HypervBackupKind = typeof HYPERV_BACKUP_KINDS[number]`
  - `export const HYPERV_CHECKPOINT_SCHEMA_VERSION = 1`
  - `export const hypervCheckpointManifestSchema` (Zod, `.passthrough()` at top level; arrays strict per entry) with the overview's fields and enums.
  - `export function hypervCheckpointGraphErrors(m: HypervCheckpointManifest, expectedId?: string): string[]` — the overview's invariants and path rules, one message per violation; `[]` when valid.
  - `export function isHypervBackupKind(v: unknown): v is HypervBackupKind`
- The fixture: overview's description; `id` `hyperv-app01-1764867000-a1b2c3d4`, GUIDs fixed, checksums 64 hex (well-formed), `timestamp` RFC 3339 UTC.

- [ ] **Step 1: Write the failing tests**
  - `parses the golden fixture` (and `hypervCheckpointGraphErrors(fixture, fixture.id)` is `[]`).
  - Table `reports each graph and path violation` on fixture mutations: duplicate nodeId; `parentNodeId` naming no node; a two-node cycle; attachment `leafNodeId` unknown; two attachments on one slot; two attachments on one leaf; an attachment leaf that is another node's parent; a node no leaf reaches; a disk node with no `files[]` entry; checksum ≠ `blobSha256`; two `vmcx`; a `vmrs` with `consistencyType: 'crash'`; a disk file `sourcePath` ≠ its node's `restorePath`; `restorePath` values `Virtual Hard Disks/../x.vhdx`, `Virtual Hard Disks/./x.vhdx`, `Virtual Hard Disks/a/x.vhdx`, `Virtual Hard Disks\\x.vhdx`, `C:/x.vhdx`, `Virtual Hard Disks/x.vhdx:s`, `Virtual Hard Disks/CON.vhdx`, `Virtual Hard Disks/x.vhdx.`, `Virtual Hard Disks/x.txt`; a `vmcx` `sourcePath` with another GUID or extension; two `sourcePath`s differing only by case; `backupPath` not `snapshots/<id>/files/<sourcePath>`; `size` ≠ sum; `id` ≠ `expectedId`. Each yields exactly one message containing the offending id or path.
  - `rejects an unknown role`, `rejects a missing checksum` (schema level).
  - `accepts an unknown top-level field` (forward compatibility).
  - `exports the kind helpers from the validators barrel` (`import { HYPERV_BACKUP_KINDS, isHypervBackupKind } from './index'`).
- [ ] **Step 2: Run to verify they fail**
  Run: `cd packages/shared && npx vitest run src/validators/hypervCheckpointManifest.test.ts`
  Expected: FAIL (module missing).
- [ ] **Step 3: Implement per Interfaces; write the fixture.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit and push** `feat(shared): Hyper-V checkpoint manifest v1 schema and fixture (#13226)` — W05b copies the fixture from this push.

---

### Task 2: Checkpoint capability column, heartbeat field and the gate

**Files:**
- Create: the migration above
- Modify: `apps/api/src/db/schema/devices.ts:362`, `apps/api/src/services/tenantExportPolicyRegistry.ts:514`, `apps/api/src/routes/agents/enrollmentDeviceWrite.ts:167` (`backupHypervCheckpointProtocolVersion: null`)
- Modify: `apps/api/src/routes/agents/schemas.ts:309` (`backupHypervCheckpointProtocolVersion: z.number().int().nullable().optional().catch(undefined)`)
- Modify: `apps/api/src/services/backupHelperProtocols.ts` (normaliser and column-write rule for the new field; `BACKUP_WRITE_PROTOCOL` untouched)
- Modify: `apps/api/src/routes/agents/heartbeat.ts:1311-1326` (write the column with the new rule), `:530-534` (drop audit list gains the field), `:2483` (delivery context gains `reportedBackupHypervCheckpointProtocolVersion`)
- Modify: `apps/api/src/services/commandDeliveryRefusal.ts:31-37`, `services/commandDelivery.ts:214` (carry the new context field)
- Create: `apps/api/src/services/hypervCheckpointDelivery.ts`, `hypervCheckpointDelivery.test.ts` (leaf module, shape of `hypervStagingDelivery.ts`)
- Modify: `apps/api/src/services/backupWriteHelperGate.ts` (new exports after `isHypervStagingHelperUpdateRequiredError`)
- Modify request-time call sites (append `?? hypervCheckpointHelperRefusal(type, payload, <stored capability>)` after the staging refusal, loading the column beside `backupWriteProtocolVersion` where each site reads it): `services/commandQueue.ts:1580-1583`, `services/dispatchDeviceCommand.ts:257-260`, `jobs/backupWorker.ts:1655`
- Modify delivery call sites (call `assertHypervCheckpointDeliverable` right after `assertHypervStagingDeliverable`): `services/backupStorageSessions.ts:553` (read delivery), `services/backupStorageWriteDelivery.ts:213`; `:58-59` (reason → message map gains `helper_checkpoint_unsupported`)
- Test: `services/backupHelperProtocols.test.ts`, `services/backupWriteHelperGate.test.ts`, `services/hypervCheckpointDelivery.test.ts`, `routes/agents/heartbeat*.test.ts` (the file holding the helper-protocol write cases: `grep -ln "backupWriteProtocolVersion" apps/api/src/routes/agents/*.test.ts`), `jobs/backupWorker.multiTarget.test.ts`, `services/backupStorageWriteDelivery.test.ts`, `services/backupStorageSessions.test.ts`

**Interfaces:**
- Produces:
  - `export function normalizeHypervCheckpointProtocolVersion(value: unknown): 0 | 1` — `1` → 1, anything else → 0.
  - `export function hypervCheckpointProtocolColumnWrite(reported: unknown): 0 | 1 | null` — number → normalised; `null` → `null`; `undefined` (absent) → 0.
  - `export const MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION = 1`
  - `export const HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE = 'Update the Breeze agent on this device, then try again. This Hyper-V backup uses the checkpoint method, and the backup component on this device does not support it yet.'`
  - `export function isHypervCheckpointPayload(type: string, payload: unknown): boolean`
  - `export function hypervCheckpointHelperRefusal(type: string, payload: unknown, capability: number | null | undefined): string | null` — `null` → null (not reported yet); `undefined` or < 1 → message.
  - `export function isHypervCheckpointHelperUpdateRequiredError(error: string | null | undefined): boolean`
  - `export async function assertHypervCheckpointDeliverable(payload: Record<string, unknown>, ctx: DeliveryRefreshContext, deps: { loadStoredCapability(deviceId: string): Promise<number | null | undefined>; record(outcome: 'deferred' | 'refused', reason: string): void }): Promise<void>` — rule in Global Constraints; reasons `helper_unreported` (deferred) and `helper_checkpoint_unsupported` (refused).

- [ ] **Step 1: Write the failing tests**
  - `backupHelperProtocols.test.ts`: `keeps BACKUP_WRITE_PROTOCOL at two versions` (deep-equals `{ BROKERED_WRITES: 1, HYPERV_STAGING_DIR: 2 }`; `normalizeBackupWriteProtocolVersion(3) === 0` unchanged); `normalizeHypervCheckpointProtocolVersion` rows `[1, 1]`, `[2, 0]`, `[0, 0]`, `['1', 0]`; `hypervCheckpointProtocolColumnWrite` rows `[1, 1]`, `[null, null]`, `[undefined, 0]`.
  - Heartbeat route: `writes backupHypervCheckpointProtocolVersion from the beat`; `never keeps a stored capability across a null beat` (stored 1, beat `null` → column `NULL`); `writes 0 when an older agent omits the field`; `the heartbeat schema strips a key it does not know` (`heartbeatSchema.parse` of a valid beat plus `backupFutureProtocolVersion: 1` → no such key, no error; this is what a server without this wave does with the new field).
  - `backupWriteHelperGate.test.ts` (`describe('hypervCheckpointHelperRefusal')`, table): backup + `backupMethod: 'checkpoint'` with 0 → message; `undefined` → message; 1 → null; `null` → null; `backupMethod: 'export'` with 0 → null; restore + `backupKind: 'hyperv_checkpoint'` with 0 → message; restore + `backupKind: 'hyperv_export'` with 0 → null; `backup_run` + `backupMethod: 'checkpoint'` → null; `provider: 'local'` does not exempt; write protocol 2 alone never satisfies it.
  - `hypervCheckpointDelivery.test.ts`: `delivers when the carrying beat reports 1` (stored 0 ignored); `defers delivery when the carrying beat reports null`; `refuses delivery after a downgrade beat` (beat 0, stored 1); `falls back to the stored value when the context has no report` (stored 1 → delivers, `NULL` → defers, 0 → refuses); `ignores non-checkpoint payloads`.
  - `backupWorker.multiTarget.test.ts`: `fails a checkpoint-method hyperv target for a helper without the capability` (row failed with the message, nothing sent, other targets run).
  - `backupStorageWriteDelivery.test.ts`: `refuses delivery of a checkpoint hyperv_backup to a helper reporting 0`.
  - Read delivery (`backupStorageSessions.test.ts`): `refuses delivery of a hyperv_restore of a hyperv_checkpoint snapshot to a helper reporting 0`.
  - Request-time chains: one case each in the `commandQueue` and `dispatchDeviceCommand` refusal tests.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/backupHelperProtocols.test.ts src/services/backupWriteHelperGate.test.ts src/services/hypervCheckpointDelivery.test.ts src/jobs/backupWorker.multiTarget.test.ts src/services/backupStorageWriteDelivery.test.ts src/services/backupStorageSessions.test.ts src/routes/agents`
  Expected: FAIL.
- [ ] **Step 3: Write the migration; implement per Interfaces.** Then `pnpm db:migrate && pnpm db:check-drift` against the worktree's test stack (`pnpm test-stack up`; `pnpm test-stack down` when done).
- [ ] **Step 4: Run** the same command, the chain tests found by `grep -ln "HYPERV_STAGING_HELPER_UPDATE_REQUIRED" apps/api/src -r --include='*.test.ts'`, and the export-policy contract: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): Hyper-V checkpoint capability column, heartbeat field and delivery gate (#13226)`

---

### Task 3: Retention, file index and brokered-read contract tests on the fixture

These pin behaviour that should already hold; the red step is a control (evidence-discipline).

**Files:**
- Test: `apps/api/src/jobs/backupRetention.test.ts` (mark phase, `backupRetention.ts:1479-1610`), `apps/api/src/services/backupSnapshotFileIndex.test.ts` (scan `:580-620`), the brokered read-grant test for index candidates (`backupStorageSessions.ts:1181-1200`; find with `grep -rln "filterIndexedKeys" apps/api/src --include='*.test.ts'`)

**Interfaces:**
- Consumes: the fixture (Task 1), read with `readFileSync(new URL('../../../../packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json', import.meta.url))` (adjust depth per file).
- Test-local constant `EXPECTED_CHECKPOINT_KEYS`: the fixture's seven `backupPath` values written out as literals in the test file (not derived from the fixture at run time).

- [ ] **Step 1: Write the tests**
  - `marks every disk of a hyperv_checkpoint manifest live` — the storage listing is built from `EXPECTED_CHECKPOINT_KEYS` plus the manifest key plus one unlisted object older than 48 h; the served manifest is the fixture; after the sweep every expected key remains and only the unlisted object is deleted.
  - `hydrates every file of a hyperv_checkpoint manifest into the index` — row count equals `files.length`; each `backup_path` matches; extra keys (`role`, `nodeId`) are ignored.
  - `grants a brokered read of an ancestor disk through the file index` — a read session for the snapshot requests the base disk's key → granted.
- [ ] **Step 2: Control:** keep the storage listing and `EXPECTED_CHECKPOINT_KEYS` exactly as in Step 1 and change only the **served manifest** to the fixture minus the base disk's `files[]` entry. Run `cd apps/api && npx vitest run src/jobs/backupRetention.test.ts -t "hyperv_checkpoint"`. Expected: FAIL (the base disk's key is swept). Revert; record the control in the PR body.
- [ ] **Step 3: Run** `cd apps/api && npx vitest run src/jobs/backupRetention.test.ts src/services/backupSnapshotFileIndex.test.ts src/services/backupStorageSessions.test.ts`. Expected: PASS. If a test fails on the real fixture, stop: the contract the quorum relied on does not hold.
- [ ] **Step 4: Commit** `test(api): retention, file index and read grants keep every checkpoint manifest object (#13226)`

---

### Task 4: Kind label, list exposure and reconciliation

**Files:**
- Modify: `apps/api/src/services/backupResultPersistence.ts:346-356` (`buildSnapshotLabel`)
- Modify: `apps/api/src/routes/backup/snapshots.ts:895-934` (`toSnapshotResponse`)
- Modify: `apps/api/src/services/backupSnapshotReconcile.ts:299` (`RECONCILE_MANIFEST_FIELDS`), `:301-306` (`reconcileManifestFieldsSchema`), `:745-778` (adopted result: `backupType`, metadata)
- Test: `services/backupResultPersistence.test.ts`, `routes/backup/snapshots.test.ts`, `services/backupSnapshotReconcile.test.ts`

**Interfaces:**
- Consumes: `isHypervBackupKind` (Task 1).
- Produces:
  - Label `Hyper-V ${vmName} ${date}` for both kinds.
  - `toSnapshotResponse` adds `backupKind: string | null`, `vmName: string | null`, `vmId: string | null` (GUID-shaped only), `vtpm: boolean | null`.
  - `RECONCILE_MANIFEST_FIELDS` **and** `reconcileManifestFieldsSchema` both gain `backupKind` (string), `vmId` (string), `vmName` (string), `exportRoot` (string), `checkpointSchemaVersion` (number), `vtpm` (boolean), each `.optional().catch(undefined)` so a malformed value never fails the parse.
  - `export function reconciledHypervIdentity(fields): { backupKind: HypervBackupKind; vmName: string; vmId?: string; vtpm?: boolean; checkpointSchemaVersion?: number } | null` — `backupKind === 'hyperv_checkpoint'` with string `vmName` → checkpoint; no `backupKind`, string `exportRoot` and string `vmName` → `hyperv_export`; otherwise null. Non-null → adopted result `backupType: 'application'` and those fields in metadata.

- [ ] **Step 1: Write the failing tests**
  - `labels a hyperv_checkpoint snapshot with its VM name`.
  - `GET /snapshots exposes backupKind, vmName, vmId and vtpm from metadata` (and `null`s when absent; a non-GUID `vmId` → `null`).
  - `adopts a hyperv_checkpoint manifest with its kind, VM identity and vtpm` (fixture-shaped manifest with `vtpm: true` in storage, no row → adopted metadata has all five fields and `backupType 'application'`).
  - `keeps the fields through the projection` (scanner output containing all six → `checkedFields.data` has all six; a non-boolean `vtpm` → dropped, not a parse failure).
  - `infers hyperv_export from an export manifest` (`{ id, vmName, exportRoot, files }`).
  - `leaves a file-backup manifest's metadata as before`.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/api && npx vitest run src/services/backupResultPersistence.test.ts src/routes/backup/snapshots.test.ts src/services/backupSnapshotReconcile.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement per Interfaces.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(api): keep the Hyper-V backup kind, VM identity and vtpm through listing and reconciliation (#13226)`

---

### Task 5: Failure classifier tokens (Sonnet)

**Files:**
- Modify: `packages/shared/src/utils/backupFailureCategory.ts:90` (the `configuration` rule's pattern)
- Test: `packages/shared/src/utils/backupFailureCategory.test.ts` (`WRITER_CORPUS`)

**Interfaces:**
- Produces: `\bhyperv_checkpoint_(unsupported|consistency)\b` added to the `configuration` rule. No new category.

- [ ] **Step 1: Write the failing tests:** `WRITER_CORPUS` rows (status `failed`) for each exact string of W05b Task 3 (up-front refusals) and Task 6 (in-place, job id, both consistency strings) with sample values → `configuration`; W05b Task 5's preflight, saved-memory and the three `checkpointVolumeLowMessage` variants → `staging_volume_low`.
- [ ] **Step 2: Run** `cd packages/shared && npx vitest run src/utils/backupFailureCategory.test.ts`. Expected: FAIL (`unknown`).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command and `pnpm --filter @breeze/shared typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): classify Hyper-V checkpoint refusals as configuration (#13226)`

---

## Execution split and parallelism

One part of a two-part wave: **W05a (this plan, shared + API)** and **W05b (agent)**, each from `main` to `main`, run in parallel. W05a owns `packages/shared/**`, `apps/api/**` and the migration; W05b owns `agent/**` and copies the fixture verbatim (checks `git diff origin/main -- packages/shared/src/validators/__fixtures__/hyperv-checkpoint-manifest.v1.json` is empty before its PR once W05a has merged).

**PARALLEL GROUPS:**

| Group | Tasks | Files |
|---|---|---|
| A | 1 alone | shared validator and fixture. **Push** (W05b needs the fixture). |
| B | 2 ∥ 3 ∥ 5 | migration, schema, heartbeat, gate and delivery files / test-only files / shared classifier |
| C | 4 alone | persistence, snapshots route, reconcile (needs Task 1's guard) |

**Sonnet:** Task 5. Opus: Tasks 1 to 4 (graph and path invariants, a migration and a heartbeat write rule, reconciliation).
- Concurrent subagents never `git commit`; the implementer commits once per group, groups in order.

## Verification before PR

```bash
cd packages/shared && npx vitest run && pnpm --filter @breeze/shared typecheck
cd apps/api && npx vitest run    # whole API unit suite, after the last commit
NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"
pnpm db:migrate && pnpm db:check-drift
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
```

- Rename the migration before merge if a newer one lands first (merge-queue trap).
- PR body: the migration (slot, column, export classification `included`), the release-order note (either order with the agent is safe; the feature works once both W05a and W06 are deployed), the Task 3 control result.

## Decisions made in this plan

1. The kind stays in `metadata` jsonb; the list response lifts it out. No kind column.
2. The manifest contract is owned by `@breeze/shared` and mirrored in Go against the same fixture.
3. **The capability is its own heartbeat field and nullable device column**, not write protocol 3: an older server reads an unknown write protocol as 0 and would refuse every S3 backup. Revised after review; supersedes the earlier "protocol 3, no column" decision.
4. **A `null` beat never preserves a positive capability**; the beat that carries a checkpoint command decides its delivery.
5. Refusal tokens map to the existing `configuration` category.
6. Reconciliation infers `hyperv_export` only from `exportRoot` + `vmName`.
