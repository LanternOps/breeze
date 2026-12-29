---
title: Backup at 2 to 5 million files: streaming helper, segmented manifest, hashed GC marking
status: approved by the maintainer 2026-12-14. All twelve decisions in section 6 were settled as option (a), the recommendation. Per-part plans follow; nothing is implemented.
date: 2026-12-14
source: issue #13547 (W00 results in its comments), plan docs/superpowers/plans/2026-12-08-progressive-seeding.md ("Thresholds that decide W08", W02b, W04b, W08), design docs/superpowers/specs/backup/2026-12-08-progressive-seeding-design.md (section 5). Both were read at `c373c03924` (#13538); they are not on main at `2bd8654d6d`.
code_facts: every code fact was read on main `2bd8654d6d` unless it says otherwise
author: Claude (Opus 5.5). Heap profiles run by the author (section 2.1). Contract surface (section 2.4) mapped by two Opus subagents (agent side, API side); the author re-read the lines the design's conclusions rest on, and the rest of 2.4 is cited from that map. Independent design opinion by Codex gpt-6.3-astra at xhigh, read-only, given the problem, the measurements and the code pointers but not this design (section 10). The author's position was written down before that opinion was requested.
---

# Backup at 2 to 5 million files

## 1. Problem

Progressive seeding (#13547) lets a first backup of any size converge in slices. Its measurement
step W00 failed every threshold the plan set for the code that seeding sits on. The failures are
in today's code, not in seeding.

Measured on 2026-12-14, one run each, macOS arm64 developer machine (issue #13547 comments; raw
JSON kept outside the repo):

| Measure | Result | Plan threshold |
|---|---|---|
| Helper peak RSS, 2,000,000 files, 2,000,000-entry base, every file uploading | 15.0 GB | ≤ 1.5 GiB |
| Helper peak Go heap (`HeapInuse`), same run | 10.3 GB | ≤ 1 GiB |
| Heap after walk / after base decode / after snapshot | 1.86 / 3.79 / 8.00 GB | |
| Manifest, 2 M entries | 1.23 GB (616 B per entry) | |
| API manifest stream, 5 M entries | 2.52 GB (503 B per entry) | ≤ 1.5 GiB; hard cap 2 GiB |
| GC charged live set, 2 M / 5 M keys | 508 MB / 1.27 GB | ≤ 307 MiB |
| GC sweep at the default 384 MiB budget | blocked from key 1,586,765 | swept |

What these numbers prove:

- The helper's memory grows linearly with the file count, at about 5 kB of peak heap and 7.5 kB
  of RSS per file. The 200,000-file profile in section 2.1 gives the same per-file figures, so the
  slope holds over a 10× range.
- A 5 M manifest written by today's helper does not fit the API's 2 GiB stream cap. At 616 B per
  entry the cap is reached near 3.4 M entries.
- Today's GC mark pass fails closed for any unit (storage identity, org, key root) holding more
  than about 1.59 M live keys of 179 characters. Such a unit is never swept. This is production
  behaviour now.

What they do not prove:

- They are macOS numbers. Windows path strings and allocator behaviour differ. Not measured.
- The fixture is the worst case: every base entry differs and every file uploads. Section 2.1 adds
  the opposite case (every file unchanged): it still needs 3.2 kB of peak heap per file.
- The helper harness stops after `createSnapshotWithProgress`. The command result that follows
  marshals every manifest entry again (section 2.2). The real helper peak is higher than measured.
- File-index hydration at 2 M (Postgres) and the helper at 5 M were not measured.

## 2. Where the memory goes

### 2.1 Helper: measured attribution

Method. A throwaway test (not committed) drove the W00a fixture and code path
(`seedScaleFixture`, `collectBackupFiles`, `fetchServerOwnedBase`, `createSnapshotWithProgress`
against the real brokered writer over an in-memory transport) at 200,000 files with a
200,000-entry base. `runtime.MemProfileRate` was 16 KiB. It wrote heap profiles after the walk,
after the base decode, at each new `HeapInuse` high during the snapshot, and after the snapshot,
plus an allocation profile. Run through `scripts/dev/heavy`, once at 0 % unchanged (every file
uploads) and once at 100 % unchanged (an ordinary incremental with nothing to send).

Totals:

| | 0 % unchanged | 100 % unchanged | W00a at 2 M, per file |
|---|---|---|---|
| Live heap after walk (after a forced GC) | 538 B/file | 539 B/file | |
| `HeapInuse` after walk | 851 B/file | 679 B/file | 930 B/file |
| `HeapInuse` after base decode | 1,992 B/file | 2,014 B/file | 1,895 B/file |
| `HeapInuse` after snapshot | 4,118 B/file | 3,196 B/file | 4,000 B/file |
| Live heap after snapshot (after a forced GC) | 2,485 B/file | 1,345 B/file | |
| Peak `HeapInuse` | 5,522 B/file | 3,196 B/file | 5,150 B/file |
| Peak RSS | 7,668 B/file | 4,822 B/file | 7,500 B/file |
| Manifest | 594 B/entry | 595 B/entry | 616 B/entry |

The 200,000-file run matches the 2 M run within 10 % at every phase, so each structure below
scales linearly. Peak `HeapInuse` is about 2.2× the live set: Go's default `GOGC=100` lets the
heap grow to twice what survived the last collection.

Per structure, 0 % unchanged (in-use bytes from the heap profiles, divided by 200,000):

| Structure | Where (file:line) | B/file | Lifetime |
|---|---|---|---|
| Walk result: `backupFile` structs | `backup.go:2249` (append), struct `backup.go:1733-1772` | 192 | whole run |
| Walk result: path strings (source path, snapshot path) | `backup.go:2209`, `filepath.Join` | 294 | whole run |
| Walk result: owner (Unix only) | `owner_unix.go:16` | 15 | whole run |
| Walk de-duplication set `seen` and walk garbage | `backup.go:2056` | ≈ 310 (the gap between in-use and live heap after the walk; not split further) | walk only |
| Base manifest raw bytes | `incremental.go:189` (`os.ReadFile`) | ≈ 510 | decode only |
| Decoded base manifest: strings | `incremental.go:200` (`json.Unmarshal`) | 395 | whole run |
| Decoded base manifest: `SnapshotFile` structs | same | 192 | whole run |
| `prevIndex` map, a struct copy per base entry | `incremental.go:234,239` | 200 | snapshot |
| `plannedDecisions`, a `SnapshotFile` copy per file | `snapshot.go:1204`, struct `snapshot.go:56-60` | 176 | snapshot |
| Object key strings, two per upload (plan key and manifest `BackupPath`) | `snapshot.go:2315` via `:1226` and the upload loop | 327 to 343 | snapshot |
| Journal in-memory `entries` map, one struct per upload | `journal.go:837` | 189 | journal open |
| `snapshot.Files` structs | `snapshot.go:1641` | ≈ 192 | until result |
| `PrepareUploads` copy and key index | `storagesession/write_batch.go:74-75` | 66 | snapshot |
| Checksum hex strings | `encoding/hex` via the upload digest | 56 to 61 | until result |
| Key-claim set | `objectkey_casefold.go:75` | 34 | snapshot |
| Manifest JSON encode buffer | `snapshot.go:2328-2329` (`json.Encoder.Encode` buffers the whole value) | 587 | publish only |

At 100 % unchanged the key strings, journal map, `PrepareUploads` copy and checksum strings
disappear (no uploads); reference entries share the base's strings. The rest remains.

Reading the table:

- The base manifest share is about 0.19 of peak heap, as W00a found. Removing only the base map
  (the plan's W08b branch) would leave about 4 kB per file. The plan's branch "file a helper
  memory issue" applies.
- No single structure dominates. The walk result, the base, the plan, the keys, the journal map,
  the manifest entries and the encode buffer each cost 150 to 600 B per file, and several hold
  the same entry in a different shape. Only a pipeline that keeps none of them whole meets the
  target.

### 2.2 Helper: read from code, not measured

- **The command result** marshals the job with `Snapshot.Files` (`cmd/breeze-backup/main.go:1178-1214`,
  `json.Marshal(job)` then `string(data)`). Result bounding then parses it back into raw messages
  and empties `files` when the result is over the delivery cap
  (`cmd/breeze-backup/result_bounds.go:592-618`), which is about 5 MB (comment at `:62-66`). For a
  2 M run that is about 1.2 GB marshalled, copied to a string, parsed and re-marshalled, after the
  snapshot and while `Snapshot.Files` is still live. The W00a harness does not include it.
- **The legacy base path** (`previousManifest`, `backup.go:1290` → `incremental.go:56` →
  `ListSnapshots`, `snapshot.go:2206`) decodes every manifest in the bucket whole. It runs only
  without a server-selected base.
- **The resume check** decodes an already-published manifest whole (`snapshot.go:1783-1816`).

### 2.3 API: read from code

| Reader | Where | Memory |
|---|---|---|
| GC mark | `jobs/backupRetention.ts:1820-1975` (`markLiveBackupObjects`) | Streams each manifest (`openRootedObjectStream` + `scanManifest`, `:1874-1896`) into one `Set<string>` per unit (`:1848`). Each key is charged `length` (×2 above U+00FF) + 96 B (`:1810-1812`) against `BACKUP_GC_LIVE_SET_MAX_BYTES`, default 384 MiB (`:1798-1806`). Over budget: `BackupGcLiveSetBudgetError` (`:1855`), the mark returns `null`, the unit is not swept (`:2515`, `:2530`, `:3583-3593`). The code comment (`:1793-1795`): "Measured live sets cost 170-180 bytes per 132-character key, so the default holds about 1.7 million keys of that shape and stays well inside the 1 GiB heap the split worker runs with." |
| Stream cap | `services/backupSnapshotStorage.ts:52` (`MANIFEST_STREAM_MAX_BYTES` = 2 GiB) | Applied by GC, reconcile, hydration and attestation verification. S3 refuses on declared length (`:519-524`), local storage on file size (`:535-538`), mid-stream overrun errors (`:487-510`). Attestation of a larger manifest stays pending, never mismatch (`services/backupAttestationVerify.ts:291`). |
| Scanner | `services/backupManifestScanner.ts` | Streaming tokenizer; holds one entry at a time (`:358-369`). No total-size or entry-count cap of its own. `files` must be an array or `null` (`:250-258`); `null` means no entries. Requested top-level fields must be scalars (`:270-281`). |
| Reconcile | `services/backupSnapshotReconcile.ts:1225-1236`, `:719-810` | Streams; keeps the file list inline only up to 5,000,000 characters (`:401`, `:772-776`). |
| Hydration | `services/backupSnapshotFileIndex.ts:535-566`, `:573-666`, `:866-882`; `services/backupManifestSpool.ts` | Spools to disk beside the data directory (`/tmp` is a 64 MB tmpfs, `backupManifestSpool.ts:7-11`), hashes on arrival, scans the spool twice, inserts 250 rows per batch in one transaction. Eager only up to 250,000 entries (`services/backupResultPersistence.ts:901`). |
| Attestation verification | `services/backupAttestationVerify.ts:158-218`, `:289-312` | Streams and re-hashes the manifest against the agent's attested size and SHA-256. |

The API side is already streaming. Its two limits are the 2 GiB byte cap and the GC live set,
which is the only structure that grows with the key count.

### 2.4 The contract surface: every reader and writer

**Manifest object** `snapshots/<id>/manifest.json` (`agent/internal/backup/snapshot.go:73-75`).
Not compressed, not encrypted; no size cap in Go.

Agent writers:

| Writer | file:line |
|---|---|
| File backup publish (normal end, source-gone abort, system-state-only run) | `snapshot.go:1740`, `:1399`, `backup.go:1212` → `publishSnapshotManifest` `snapshot.go:1854` → `writeSnapshotManifest` `:2323` |
| Digest and upload of control objects | `upload_digest.go:256` (`publishControlObject`; hash of the local file `:261`, journaled `:269`, upload digest checked `:275`) |
| MSSQL manifest | `cmd/breeze-backup/exec_hyperv.go:108`, `:123`, `:835` |
| Hyper-V export and checkpoint manifests (own types) | `exec_hyperv.go:412`, `:644-650`; `exec_hyperv_checkpoint.go:421` |
| Vault sync (re-uploads the primary's bytes) | `vault.go:208` |
| Command result (carries `Snapshot.Files`) | `cmd/breeze-backup/main.go:1178-1214` |
| Test seeder | `cmd/breeze-backup/snapshot_dir_cmd.go:176-195` |

Agent readers:

| Reader | file:line | Reads |
|---|---|---|
| Server-selected base | `incremental.go:142`, from `backup.go:1269` | whole (`ReadFile` + `Unmarshal`) |
| Legacy base, `backup_list` | `snapshot.go:2206`, `incremental.go:56`, `cmd/breeze-backup/main.go:1034` | whole, every manifest |
| Resume "already published" | `backup.go:694`, `snapshot.go:912` → `:1783` | whole |
| Restore | `restore.go:209` → `:673` → `decodeSnapshotManifest` `:696`; rescan `:643` | streamed, selected entries |
| Verify and test restore | `verify.go:103`, `:421` → `:315` → `:343` | streamed, keeps every entry |
| Vault sync references | `vault.go:166` → `vault_manifest.go:32`, `:54` | streamed, keeps every `BackupPath` |
| Vault retention and status | `vault_manifest.go:228`, `vault.go:419`, `:465`, `:552` | streamed; status uses `ListSnapshots` (whole) |
| Attested control-object fetch | `integrity/download.go:139-151`, `:200-206` | whole |
| Bare-metal recovery | `bmr/bmr.go:153` → `:478`, `:496` (own type `:378`); `bmr/scope.go:170-197` | whole |
| Rebuild preflight | `rebuild/fetch.go:64`, from `rebuild/preflight.go:131`, `rebuild/win_preflight.go:28` | whole |
| MSSQL, Hyper-V restore and estimate | `cmd/breeze-backup/app_restore_integrity.go:37`, `exec_hyperv.go:497-520`, `:679`, `:701`, `:877`, `:1211-1229`; `hyperv/restore_integrity.go:31-68` | whole (their own small manifests) |
| Hard-coded manifest key | `bmr/bmr.go:26-28`, `integrity/expectation.go:63-64,238`, `cmd/breeze-backup/app_restore_integrity.go:38`, `hyperv/restore_integrity.go:35`, `rebuild/fetch.go:80`, `exec_hyperv.go:1211`, `snapshot_dir_cmd.go:184` | |

API readers (none in `apps/web`, `apps/portal`, `apps/viewer`, `ee/` or `packages/`):

| Reader | file:line |
|---|---|
| GC mark, and org-erasure fence | `jobs/backupRetention.ts:1874-1896`, `:2879` |
| GC system-state manifest (separate object, buffered, 200 MiB cap) | `jobs/backupRetention.ts:1936-1949`; `services/backupSnapshotStorage.ts:46` |
| Reconcile | `services/backupSnapshotReconcile.ts:1225-1236`, `:719-810`; fields `:300-314` |
| Hydration and index publish | `services/backupSnapshotFileIndex.ts:535-882`; `services/backupSnapshotIndexPublish.ts:139-160`, `:414-560` |
| Attestation verification | `services/backupAttestationVerify.ts:158-218`, `:289-312` |
| Key and digest only (no read of the object) | brokered read and write sessions `services/backupStorageSessions.ts:445-450`, `:893`, `services/backupStorageWriteDelivery.ts:107-111`; base attestation `jobs/backupWorker.ts:1198`, `:1334-1366`; restore integrity `services/backupRestoreIntegrity.ts:102-130`, `:242-251`; recovery tokens `routes/backup/bmr.ts:1507`, `routes/backup/bmrRecoveries.ts:689`, `services/recoveryCapabilities.ts:150`, `services/recoveryDownloadService.ts:97-112`; vault sync stores the agent's `manifestVerified` flag only (`services/vaultSyncPersistence.ts:233`, `:247`) |

Selective restore, browse, brokered reads and recovery downloads authorise by the database file
index, not by reading the manifest (`routes/backup/restore.ts:268-299`,
`services/backupSnapshotBrowse.ts:165-338`, `services/backupStorageSessionStore.ts:47`, `:172`,
`services/recoveryDownloadService.ts:45`, `:107-112`). They depend on hydration succeeding.

**Checkpoint journal** (agent-local, never uploaded): JSON Lines,
`backup-journal-<sha256(identity)[:16]>.jsonl` (`journal.go:176-179`), header `journal.go:50-85`,
data lines `SnapshotFile` or `journalEntryLine` (`journal_verification.go:82-98`), 1 MiB line
limit on read (`journal.go:382`).

| Role | file:line |
|---|---|
| Create, header rewrite, record | `journal.go:496`, `:763`, `:814` (called `snapshot.go:1662`) |
| Verification records | `journal_verification.go:136`, `:154`, `:488`, `:567` |
| Published objects, base decision | `journal.go:737` (from `upload_digest.go:269`), `backup.go:1311` |
| Tail repair, complete, poison | `journal_tail.go:103-128`, `journal.go:949`, `:969` |
| Read and replay | `journal.go:373-484`, from `openSnapshotJournalAt` `:234` (opened at `backup.go:590`); `brokered_journal.go:32`; `Lookup` `snapshot.go:1116`; `attest_run.go:171-190` |
| In-memory maps | `entries` `journal.go:119`; `verifications` `:124`; `foldCollidingKeys` copies all entries `:888-896` |

## 3. Proposed design

Three parts with explicit interfaces between them: a streaming file pass in the helper (3.1), a
segmented manifest format (3.2), and hashed GC marking (3.3). They ship independently. 3.1
changes no stored byte. 3.2 is the only storage-format change. 3.3 is API-internal.

### 3.1 Helper: a streaming file pass

**Goal.** Peak memory bounded independently of file count, except for 8-byte hashes used only
where a false positive changes nothing (step 6) or costs one extra upload (step 3).

**Two orders.** The pass uses two total orders, both byte comparisons:

- **Join order:** the journal key (`journalEntryKey`: `OriginalPath` if set, else `SourcePath`,
  `snapshot.go:461-466`). It is the key `prevIndex` and the journal already use
  (`incremental.go:239`, `journal.go:837`). `BackupPath` cannot be the key: a reference entry
  keeps the `BackupPath` of the snapshot that first stored it, and long or case-twin names are
  hashed (`objectkey_casefold.go:92-133`).
- **Emission order:** `snapshotPath`, which is today's manifest order: the walk sorts its result
  by `snapshotPath` (`backup.go:2302-2304`) and the upload pool commits entries in that order
  (`upload_pool.go:12-17`, 8 workers × a 4-file window). Emitting in this order is what lets the
  streaming writer produce today's bytes exactly.

**Stages and their interfaces.** All spool files live in the helper's trusted state directory,
under the rules the seed inventory follows (`seedinventory/store.go:54-56`).

1. **Walk sink.** The walker emits full-fidelity records (every `backupFile` field,
   `backup.go:1733-1772`, including the security descriptor, owner, link target, VSS original
   path) to a sink. The sink holds records in memory until they reach a charged size of 64 MiB,
   then spills sorted runs to disk. A small run never touches disk. Directories are read in
   bounded batches, as the seed inventory does, because `filepath.WalkDir` (`backup.go:2143`)
   reads a whole directory at once and a directory with a million entries defeats the bound. The
   `seen` de-duplication (`backup.go:2056`) becomes a duplicate check at merge time.
2. **External sort.** One library for every spool, generalised from the seed inventory's run
   writer and k-way merge (`seedinventory/sort.go:16-17`, `:221-287`). It takes a comparator, so
   the inventory keeps its profile-then-size order. Memory: one run buffer of at most 64 MiB.
3. **Base reader** (`ManifestSource`, shared with 3.2). The base is downloaded to disk, checked
   against its attested size and SHA-256 by streaming (today it is read whole first,
   `incremental.go:189-198`), then stream-decoded through the logical manifest stream of 3.2
   (`decodeSnapshotManifest`, extended with a visitor that retains nothing) into a spool sorted in
   join order. The case-collision taint (`foldCollidingBackupPaths`, `incremental.go:233`) becomes a
   pass over 8-byte hashes of folded `BackupPath`s: sort, find duplicate hashes, and re-check those
   entries exactly. A hash collision only sends an extra entry through the exact check.
4. **Journal.** File format unchanged. `Record` only appends; the in-memory `entries` map is
   dropped. On resume the journal is replayed once into a spool sorted in join order (last line per
   key wins, carrying its verification record). Torn-tail repair, header updates and verification
   invalidation keep their current rules (`journal.go:395-406`, `:467-482`, `:803-842`). A spool
   read failure ends the run; it never reads as "not journaled".
5. **Join.** Walk spool × journal spool × base spool, in join order, gives one decision per file:
   resumed, reference (base entry reused), or upload. The decisions, each carrying its
   `snapshotPath` and assigned object key, are re-sorted into emission order in a decision spool.
6. **Key claims.** Exact semantics kept (`objectkey_casefold.go:43-133`, `snapshot.go:1094-1103`).
   A pre-pass sorts 8-byte hashes of the folded natural key of every upload and every resumed
   entry; only keys whose hash repeats go through today's exact claim logic, with resumed keys
   claimed first as today. A hash collision sends a non-twin through the exact logic, which finds
   no twin and assigns the natural key, so no assignment changes.
7. **Planning windows.** The upload loop reads the decision spool in emission order.
   `PrepareUploads` gets rolling windows (at most 2,000 entries and 4 GiB of source bytes, then
   replaced; `write_batch.go:70-81` already replaces the plan on each call). The forecast's
   planned bytes are a running sum from the join.
8. **Manifest writer** (`ManifestSink`). Entries are written as they commit, in emission order,
   to a local manifest spool: `id` and `timestamp`, then `files`, then the fields that follow
   `files` in the struct (`snapshot.go:242-316`), all known by then (totals, `IncompleteFiles`,
   the fidelity stamp `snapshot.go:432-439`, the descriptor table, junctions). Same escaping,
   omissions, `null` versus empty array and trailing newline as `json.Encoder.Encode`
   (`snapshot.go:2328-2329`). The source-gone partial publish closes the stream where it is, as
   today's partial `Files` does. At publish the spool is uploaded as today's single object, or as
   segments (3.2).
9. **Result.** The command result is built as a small object before it is marshalled, without
   `snapshot.files` once the run has spilled. The key is omitted, not sent empty: a present
   `files` array makes the API delete and re-insert the index rows
   (`services/backupResultPersistence.ts:1808-1821`). The API hydrates large snapshots from the
   manifest (`services/backupResultPersistence.ts:894-901`).
10. **Soft memory limit.** Once the run spills, the helper sets `debug.SetMemoryLimit` (1 GiB) so
    GC headroom does not double the bounded buffers.

**What stays in memory per file:** the 8-byte hash arrays of steps 3 and 6, transient and not
both at once: at most 8 B per file, 40 MB at 5 M. Everything else is bounded: one sort buffer
(64 MiB), one planning window, one manifest segment buffer (32 MiB), the descriptor table (grows
with distinct descriptors, not files). Projected peak heap at 5 M: under 512 MiB. Projected, not
measured.

**Disk it needs** (5 M files, first full run, compact binary spool records, estimated): walk spool
about 1.3 GB, decision spool about 1.3 GB, manifest spool about 3 GB (before segmenting and
compression). A base adds about 1.5 GB; a resumed journal adds its own size again. The helper
checks free space before each spool write and ends the run with a reason when short, as the
inventory does (`seedinventory/store.go:20`, `ErrDiskFull`).

**What changes for ordinary backups.** No stored byte: the manifest is byte-for-byte today's for
the same inputs, at every size, held by golden tests. The command result of a spilled run has no
`files` key. Spool files appear in the state directory. Small runs never spill.

### 3.2 Manifest format at scale: segmented manifest, format version 4

**Idea.** The logical manifest stays exactly today's JSON document. Above a size threshold it is
stored as a small root plus gzip-compressed byte-range segments of that document. Every reader
gets the same bytes it would read today through a reader that verifies and concatenates the
segments.

**Objects.**

- `snapshots/<id>/manifest.json`, the **root**. Same key, so the attestation key check
  (`backupAttestationVerify.ts:286-288`), reconcile discovery (`backupSnapshotReconcile.ts:476-498`)
  and GC's manifest-presence rules stay. Content (illustrative):

  ```json
  {
    "id": "snapshot-…",
    "formatVersion": 4,
    "files": {
      "encoding": "gzip-snapshot-json-v1",
      "entries": 5000000,
      "decodedBytes": 3080000000,
      "decodedSha256": "<sha256 of the logical document>",
      "parts": [{ "ordinal": 0, "bytes": 4800000, "decodedBytes": 33554432, "sha256": "<sha256 of the stored part>" }]
    }
  }
  ```

  The root is at most 1 MiB (512 parts at about 150 B each is 77 KB).
- `snapshots/<id>/manifest-parts/000000-<sha256>.bin` and onward, the **segments**: each one an
  independent gzip member holding at most 32 MiB of the logical document, in order, split at any
  byte. The key is derived from the snapshot id, ordinal and digest; a reader never follows a key
  taken from the root. `.bin`, not `.gz`: the local provider compresses and decompresses any key
  ending in `.gz` (`providers/local.go:278-286`).
- Limits checked by every reader: root bytes, at most 512 parts (16 GiB decoded), each part's
  stored and decoded size, total decoded bytes, entry count, and today's per-entry caps.

**Publication.** Segments are uploaded and their digests checked first. The root is published
last, under today's lease and reservation rules. Segments of a published root are never
overwritten.

**Digest binding.** The attestation statement binds the root's key, SHA-256 and size, as today
(`services/backupAttestation.ts:1-24`, `:344-346`; agent `upload_digest.go:253-281`). The root
binds each segment's digest, length and position, and the digest of the whole logical document.
The statement does not list segments (it is capped at 16 KiB, `agent/internal/backup/attestation.go:44`).
Every reader verifies each segment before decompressing it and the logical digest at the end.
API attestation verification re-hashes the root as today, then streams the segments, checks them
and runs today's own-key scan over the logical document (`backupAttestationVerify.ts:137-143`).
Hydration keeps the root digest as `fileIndexManifestSha256`, which the read gate compares with
the attestation (`services/backupRestoreIntegrity.ts:242-251`), and verifies the logical digest of
its spool separately; today it treats the spool digest and the manifest digest as one
(`services/backupSnapshotFileIndex.ts:665-679`, `:866-907`).

**Old readers fail, they never read an empty list.** A root without a `files` key reads as an
empty manifest to an old Go reader (`json.Unmarshal` leaves the slice nil), and `files: null`
means "no entries" to the API scanner (`backupManifestScanner.ts:254-255`), so old GC would mark
nothing. `files` as an object:

| Old reader | Behaviour on a v4 root | Effect |
|---|---|---|
| API GC mark | scanner `malformed` (`backupManifestScanner.ts:257`) → mark `null` (`backupRetention.ts:1897-1905`) | the unit is not swept; nothing deleted |
| API reconcile | `manifest-unreadable` (`backupSnapshotReconcile.ts:1237-1245`) | not adopted |
| API hydration | `manifest_invalid` (`backupSnapshotFileIndex.ts:626-628`) | no index; restore of that snapshot refused |
| API attestation verification | root digest matches. A full run is scanned and the scan is `malformed` → `mismatch`, `manifest_unparseable` (`backupAttestationVerify.ts:213-216`, `:345`). An incremental is not scanned → `verified` on the root alone | a full v4 snapshot reads as tampered; an incremental passes with its segments unchecked. So an old API must never see v4 (negotiation below), and an API downgrade is unsafe once v4 exists |
| Agent `json.Unmarshal` readers, streaming decoder | type error; `"files" is …, not an array` (`manifest_decode.go:136-137`) | a base falls back to a full run; restore, verify and vault fail with an error |

**Who must understand v4.** Agent: server-selected base, legacy base and `backup_list`, resume
check, restore, verify, vault sync, vault retention and status, attested fetch, bare-metal
recovery (`bmr.go`, `bmr/scope.go`), rebuild preflight. API: GC mark, reconcile, hydration and
index publish, attestation verification, broker grants. Not changed: MSSQL, Hyper-V,
system-state and layout manifests.

**Broker grants.** A write session grants GET only on the base manifest key and the run's own
prefix (`services/backupStorageWriteSessions.ts:647`, `:905-913`); read sessions grant three
control keys (`services/backupStorageSessions.ts:445-450`). Segment keys of a pinned base or a
restored snapshot must be added from the verified root.

**Capability negotiation.**

- **Write.** The API adds `manifest_segments_v1` to `STORAGE_WRITE_CAPABILITIES`
  (`services/backupStorageWriteSessions.ts:109`) only when the flag allows the org. The helper
  writes v4 only when the session offers it and the logical document exceeds P (decision 4). Old
  helpers ignore an unknown capability (`storagesession/descriptor.go:276-277` checks only the
  ones it needs). Without the capability a new helper writes today's single object; above the
  2 GiB stream cap it ends the run with an upgrade reason instead of publishing a manifest the API
  cannot read.
- **Read, per device.** A new heartbeat field `backupManifestProtocolVersion` (1 when the helper
  reads v4) and one nullable device column, written like the Hyper-V capability
  (`services/backupHelperProtocols.ts:53-79`). Not a new value of an existing protocol field: an
  older API reads an unknown value as 0 and refuses the helper (`backupHelperProtocols.ts:41-51`,
  comment `:53-62`).
- **Per snapshot.** The format is recorded in the existing `backup_snapshots.metadata` jsonb
  (`db/schema/backup.ts:557`) from a flat result scalar, and confirmed from the attested root at
  verification. Base selection offers a v4 base only to a helper that reads v4; restore, verify
  and recovery of a v4 snapshot are refused with a reason for one that does not.
- **Recovery media.** No org gets v4 until recovery media that read v4 have shipped, and recovery
  of a v4 snapshot from older media is refused before the target is touched. How recovery media
  report their version was not verified (section 9; see `services/recoveryCapabilities.ts:90-115`).

**Vault.** Sync copies the root and every segment with the referenced objects; its reference
reader reads the logical stream. Retention removes the root first and the segments after, so an
interrupted removal never leaves a root whose segments are gone.

**Object Lock** lists the snapshot's own prefix (`services/backupSnapshotStorage.ts:793-830`), so
segments under `snapshots/<id>/manifest-parts/` are covered.

### 3.3 GC marking at scale: a hashed live set

- `markLiveBackupObjects` keeps, per unit, a sorted `BigUint64Array` of 64-bit keyed hashes
  (SHA-256 over a per-run random 16-byte salt and the key's UTF-8 bytes, first 8 bytes) instead of
  a `Set<string>`. Each root manifest's hashes are collected, sorted and merged without duplicates
  into the unit's array. The erasure-fence references, which build their own unbudgeted sets today
  (`backupRetention.ts:2865-2905`), go into the same structure.
- The sweep hashes each listed key and looks it up by binary search. The listing order is
  provider-defined (`services/backupSnapshotStorage.ts:307-319`), so lookup, not a merge, is used.
  Every other rule is unchanged: grace window, orphan window, manifest-less prefix protection,
  re-check before delete, per-run delete cap (`backupRetention.ts:2404-2490`, `:1287-1295`).
- **Safety.** A collision can only make a dead object look live, so it is kept; it can never make
  a live object look dead. With M live keys and L dead listed keys the expected number of kept
  dead objects per sweep is L·M/2⁶⁴ (10 M × 5 M gives 3·10⁻⁶). The salt stops a crafted key from
  targeting a collision. The same reasoning is already in production: the re-list skip compares
  64-bit lane sums of per-key SHA-256 digests and accepts a collision because it can only skip a
  delete (`backupRetention.ts:1493-1527`). Every fail-closed branch of section 2.3 stays, and v4
  adds more: a missing segment, a digest mismatch or a decompression limit fails the unit.
- **Memory.** 8 B per live key, up to 16 B during a merge, plus one manifest's hashes. 5 M keys:
  80 MB. Exact strings remain only per prefix (`O(snapshots)`); the cross-root check is done per
  key while marking and stores nothing.
- **Budget.** `BACKUP_GC_LIVE_SET_MAX_BYTES` keeps its name and 384 MiB default and is charged
  16 B per live key: about 25 M keys per unit. Over budget still fails closed.
- **v4.** The mark reads the logical stream and marks the root and every segment key. The 2 GiB
  stream cap then applies per object (root ≤ 1 MiB, segment ≤ 32 MiB decoded), and the logical
  document has its own decoded limit (16 GiB).

### 3.4 Effect on the seeding plan

**W04b** (bounded slices, carry-forward, checkpoint publish):

- Task 2 ("load exactly `baseSnapshotId` … the manifest is the base's entries plus this slice's
  files") keeps its meaning, not its mechanics. The base is read through `ManifestSource` into a
  join-order spool, never into memory. The checkpoint manifest is a merge of the base's entries
  with the slice's finished files, which the slice spools as it commits them (admission order is
  profile-then-size, not emission order). Entries matching the current excludes are dropped, and
  the four outcome counts are computed in the merge. Security-descriptor references are remapped
  through the base's descriptor table, held whole. Wrong as written: any carry-forward over an
  in-memory `Snapshot.Files`, and loading the base through `fetchServerOwnedBase`.
- Emission order of a checkpoint: today's `snapshotPath` order needs each carried entry's
  `snapshotPath`, which the manifest does not store. It can be derived from the journal key and
  the series' root list (the layout fingerprint fixes that list, seeding design 2.1). Overlapping
  roots (#13809) make that derivation ambiguous. W04b's plan picks: derived `snapshotPath` order,
  or join order for checkpoints only. Both are readable; no reader found depends on order.
- The inventory's `Done(snapshotPath)` callback (`backup.go:1847`; only tests supply one today)
  must be exact. A hash set is unsafe there: a false positive marks an uncovered file done and it
  is never uploaded. Coverage is computed by merging the inventory, re-sorted into join order,
  with the base, into a done bitmap.
- Every slice rewrites a manifest that carries the whole base: about 3 GB logical at 5 M, three
  times a day. Segment compression (decision 2) and the publish time per slice must be measured
  in W04b; total manifest work grows with the number of slices.
- W04b is built on the streaming file pass (H2 in section 7), not before it.

**W02b** (storage readers):

- Tasks 1 (base selection), 2 and 3 (retention), 6 (GFS) are database work and do not read the
  manifest. They can proceed.
- Task 4 (GC marks retained checkpoints) and task 5 (reconcile reads `coverageKind`) edit the same
  code as W08c and W08a (`markLiveBackupObjects`, `manifestToCommandResult`). They should be cut
  after those merge, as a separate part.
- Task 2's release rule needs a complete file index for a 2 M checkpoint. Hydration at 2 M is not
  measured (W00b item 3 is still owed).

### 3.5 Tenancy and data model

- **No new table.** GC marking is in memory; helper spools are agent-local.
- **One nullable integer column** on an existing org-scoped table:
  `devices.backup_manifest_protocol_version`, following the Hyper-V column precedent. It needs a
  `CORE_TENANT_EXPORT_POLICY` classification (`included`). No RLS, cascade, merge or device-list
  change: it is a column, not a table.
- The snapshot's format goes into the existing `backup_snapshots.metadata` jsonb, which is
  already classified. No column there.
- Partner-wide-first does not apply: no config or policy table is involved.

### 3.6 Limits this design does not change

- A write session allows 200,000 calls, 2,000,000 resolved objects and 24 h
  (`services/backupStorageWriteSessions.ts:112-118`). An ordinary run that uploads more than 2 M
  objects cannot finish in one session, whatever its memory. Progressive seeding is the answer for
  first backups; an ordinary incremental uploads only changed files.
- Verification is budgeted at most 12 h (`services/backupVerifyBudget.ts:31`), at an observed
  3,000 to 4,500 files per minute (`:32`): about 9 to 14 h for 2.5 M files. A 5 M snapshot cannot
  be verified in one run.
- Restore session and command timeouts for millions of files were reported by the independent
  review and not re-checked (section 9).

## 4. Alternatives considered

| Alternative | Why not |
|---|---|
| Raise `MANIFEST_STREAM_MAX_BYTES` | Fixes only the API byte cap. The helper still needs 15 GB at 2 M; restore and bare-metal recovery still read gigabytes; a 3 GB object is retried whole. The next cap is 4 GiB. |
| One compressed stream (`manifest.json.gz`) | Smaller, but one multi-gigabyte transfer to restart on any failure, and old readers break without a clean refusal. |
| Entry-aligned sorted pages (gzip JSON Lines of `SnapshotFile`, first and last key per page): the author's initial position | Per-key random access for a few-path restore. But every reader in two languages needs a new parser, the descriptor table, junctions and incomplete-path list need a new home, and selective restore already authorises through the database index. The segmented stream keeps every reader's parser and the exact semantics. |
| SQLite or protobuf manifest | A binary format in Go and TypeScript, a new dependency with a supply-chain review, no reuse of today's semantics. |
| Fix only the base map (the plan's W08b) | Section 2.1: the base is 19 % of peak; about 4 kB per file remains. |
| Tune `GOGC` or a memory limit alone | Lowers the 2.2× headroom, not the 2.5 kB per file of live data. Kept as step 10. |
| Streaming pass only for seed runs, or above a file count | An ordinary incremental of 2 M unchanged files still peaks near 6.4 GB of heap (section 2.1 slope). A file-count switch needs the count before the walk; a byte-charged spill does not. |
| Disk-backed exact GC marking (external sort, indexed lookups) | The independent review's recommendation (section 10). Bounded memory regardless of key count; more code, temporary disk on a worker whose `/tmp` is a 64 MB tmpfs (`backupManifestSpool.ts:7-11`), slower, and one more failure mode. Kept as decision 5 (b). |
| Streamed anti-join of the live set against the listing | Listing order is provider-defined (`services/backupSnapshotStorage.ts:307-319`), so the listing would need its own external sort. |
| Content-addressed segments shared between snapshots | Would cut seed-slice manifest storage, but adds a cross-snapshot dependency for GC and vault. Possible later. |

## 5. Compatibility and rollout

**Order of merge: readers before writers.**

1. Result bounding before marshal (step 9) and telemetry on blocked GC units. Small, revertible.
2. W08c (API, hashed GC marking). Revertible at any time.
3. W08a1, W08a2 (API v4 readers, broker grants, device column, heartbeat field). Dark: no session
   offers v4.
4. W08b1 (agent v4 readers, reports the protocol field). Dark.
5. H1, H2 (helper streaming file pass, today's format, byte-identical). Revertible.
6. Recovery media with the v4 reader.
7. W08b2 (helper writes v4 when offered and above P). Dark until the flag offers it.
8. Flag canary on own tenant, then on.

**Flag.** `BACKUP_MANIFEST_SEGMENTS` (`off` default, `canary` with an org list, `on`) gates only the
write capability in the session envelope. Readers are not behind it.

| Helper | API | Behaviour |
|---|---|---|
| old | new | Capability ignored; today's manifest. A manifest over 2 GiB stays unverified, as today. |
| new | old | No capability offered; today's single object. Over 2 GiB the run ends with an upgrade reason. |
| new, downgraded | new | Next heartbeat stores 0: no v4 base offered (the run is full), v4 restore and verify refused with a reason. |
| any | API downgraded below W08a after v4 snapshots exist | Old GC does not sweep units holding a v4 snapshot; old hydration fails those indexes; a full v4 snapshot pending verification is marked `mismatch`; an incremental one is marked `verified` with segments unchecked. Nothing is deleted, but integrity state becomes wrong. Not allowed: turn the flag off first and keep the readers. |

**Never reverted once a v4 snapshot exists:** W08a, W08b1 and the recovery-media reader, as the
seeding plan already rules for its readers. **Revertible:** step 1, W08c (back to strings, same
budget), H1 and H2 (format unchanged), W08b2 and the flag (stop writing v4; existing v4 stays
readable).

## 6. Decisions

**Decided 2026-12-14 by the maintainer: option (a), the recommendation, on all twelve.** The options
are kept below as the record of what was weighed. The two conditional fallbacks stay as written:
decision 5 moves to (b) if any unit approaches 10 M live keys, and decision 7 adds (c) only if a
real over-cap manifest is found.

1. **Manifest format above the cap.**
   - (a) Segmented v4: the logical JSON document in gzip byte-range segments behind a small root
     (3.2). Readers keep their parsers; old readers refuse cleanly; one more stored format forever.
   - (b) Entry-aligned sorted pages: per-key random access; new parsers in both languages and a new
     home for the descriptor table and junctions.
   - (c) Raise the cap to 4 or 8 GiB: no format change; every reader stays O(size); the cap moves.
   - **Recommend (a).** The author started at (b); section 10 explains the change.
2. **Segment compression.**
   - (a) gzip per segment: stdlib in Go and Node; ratio not measured; a decompression limit is
     needed.
   - (b) No compression: simplest; a 5 M seed writes about 3 GB of manifest per slice, three
     slices a day.
   - **Recommend (a)**, with the ratio measured on the W00 fixture in W08b2.
3. **Which runs use the streaming pass.**
   - (a) Every file backup, with an in-memory fast path that spills at 64 MiB of charged records:
     one path, byte-identical output proved by golden tests.
   - (b) Only runs above a file count (for example 100,000): the old path stays for small runs;
     the count is not known before the walk.
   - (c) Seed runs only: ordinary 2 M incrementals keep failing.
   - **Recommend (a).**
4. **When a helper writes v4 (P).**
   - (a) Above 1,536 MiB of logical manifest, the harness's manifest ceiling
     (`seed_scale_acceptance_test.go:112`, 75 % of the stream cap): no single object ever nears
     the cap; v4 only on machines with roughly 2.6 M files or more.
   - (b) Above 1 GiB: v4 exercised earlier, on more machines that then depend on new recovery
     media.
   - (c) Every spilled run: one written format for large machines; widest dependency on new media.
   - **Recommend (a).**
5. **GC marking.**
   - (a) Hashed live set (3.3): small change, errors keep data, about 25 M keys per unit in
     today's budget, precedent in the re-list skip; memory still O(keys).
   - (b) Exact disk-backed index (independent review): bounded memory, exact keys for audit; more
     code, scratch disk and quota on the worker, slower, a new failure mode.
   - **Recommend (a)**, and (b) if any unit approaches 10 M live keys.
6. **Memory targets.**
   - (a) The plan's thresholds as the gate (≤ 1.5 GiB RSS at 2 M, ≤ 3 GiB at 5 M), plus a CI
     guard: heap growth ≤ 64 B per added file between 20,000 and 40,000 files.
   - (b) Tighter (≤ 1 GiB RSS at 5 M): the projection allows it, nothing is measured yet.
   - **Recommend (a)**; revisit after H2 measures.
7. **Interim limits for existing customers.**
   - (a) No default change; tell self-hosters about `BACKUP_GC_LIVE_SET_MAX_BYTES` and the worker
     heap; add a blocked-unit alert; ship W08c first.
   - (b) Raise the GC default: the comment ties 384 MiB to a 1 GiB worker heap
     (`backupRetention.ts:1793-1795`), so heap and container memory must rise with it.
   - (c) Raise the stream cap to 4 GiB for existing large single-object manifests, with hydration
     concurrency limited (independent review). Such a manifest needs a helper with roughly 25 GB
     of memory to have written it; whether any exists was not checked. A larger attested manifest
     already stays pending, not mismatched.
   - **Recommend (a)**, and (c) only if a real over-cap manifest is found.
8. **W04b before or after the helper pipeline.**
   - (a) After H2: W04b builds on the streaming merge and does not write a second carry-forward.
   - (b) Before, on the in-memory path: only selections that fit in memory, the ones that need
     seeding least.
   - **Recommend (a).**
9. **W02b.**
   - (a) Split: tasks 1-3 and 6-7 now; tasks 4-5 after W08c and W08a1.
   - (b) Hold all of W02b until W08 lands.
   - **Recommend (a).**
10. **Device capability column.**
    - (a) One nullable column (3.5): dispatch refuses with a reason; one export classification.
    - (b) None: a helper that cannot read v4 fails loudly, and its base falls back to a full run
      that re-uploads every file.
    - **Recommend (a).**
11. **Recovery media.**
    - (a) No org gets v4 until recovery media that read v4 have shipped, and recovery of a v4
      snapshot from older media is refused before the target is touched.
    - (b) Ship v4 and document the media requirement.
    - **Recommend (a).**
12. **Helper disk for spools.**
    - (a) Check free space for the projected spools; end the run with `disk_full` otherwise.
    - (b) Fall back to the in-memory path: runs out of memory on exactly these machines.
    - **Recommend (a).**

## 7. Draft wave outline (not a plan)

| Part | Scope | Surface | Depends on | Dark? | Notes |
|---|---|---|---|---|---|
| S0 | Contracts doc: v4 root and segment format, the two orders, capability names, flag | docs | none | n/a | Fixed before any part starts |
| H0 | Build the command result before marshalling; omit `files` when spilled | agent | none | live | Agent-shipped; small |
| W08c | Hashed live set in GC mark, fence and sweep; budget charging; blocked-unit alert; scale and collision tests | API | none | live | GC deletes data: high blast radius |
| W08a1 | API `ManifestSource` (single object and v4); GC mark, reconcile and attestation verification read v4 | API | W08c, S0 | dark | Same file as W08c |
| W08a2 | Hydration and index publish over v4; broker grants for segment keys; device column, heartbeat field, export classification; write capability behind the flag | API | W08a1 | dark | Tenancy (column) |
| W08b1 | Agent `ManifestSource`; restore, verify, vault, resume check, rebuild, bare-metal recovery, `backup_list` read v4; report the protocol field | agent | S0 | dark | Agent-shipped |
| H1 | External-sort library from the seed inventory; walk sink with bounded directory reads; journal without the in-memory map, sorted resume replay | agent | S0 | live when spilled | Agent-shipped; file-disjoint from W08b1 |
| H2 | Base spool; join; decision spool; hashed claim and taint passes; planning windows; streaming writer; golden byte-parity tests; memory limit | agent | H1, W08b1, H0 | live when spilled | Agent-shipped |
| W08b2 | v4 writer when offered and above P; compression measured | agent | H2, W08a2 | dark until the flag | Agent-shipped |
| W02b-1 | Seeding plan W02b tasks 1-3, 6-7 | API | W02a (merged) | inert | Can start now |
| W02b-2 | Seeding plan W02b tasks 4-5 on the hashed set and `ManifestSource` | API | W08c, W08a1 | inert | |
| W04b | As planned, rebuilt on H2 and `ManifestSource` | agent | H2, W08b1, W06b | dark | |

Parallel and file-disjoint: H0 ∥ W08c ∥ W08b1 ∥ H1 ∥ W02b-1. W08a1 waits for W08c (both edit
`markLiveBackupObjects`). H2 waits for H1, W08b1 and H0. No part mixes `apps/api` with `agent/`.
Each is to be planned at eight tasks or fewer.

## 8. Test and measurement plan

| Part | Must move | How |
|---|---|---|
| H0 | No `files` key in a spilled run's result; no full-manifest marshal | unit test on the result builder; extend `TestSeedScale` to include result serialization |
| W08c | GC live set at 5 M keys ≤ 307 MiB (plan) and the sweep not blocked at the default budget | `jobs/backupRetention.liveSetScale.acceptance.test.ts` (W00b); a forced-collision test asserting the object is kept; the existing GC integration suites unchanged; a fault-injection run with zero live-object deletions |
| W08a1, W08a2 | A 5 M v4 manifest read with no object over the stream cap; full hydration of 2 M ≤ 30 min and +100,000 successor ≤ 5 min (plan thresholds, Postgres); old-reader tests: a v4 root given to today's scanner is `malformed` and the unit is not swept | W00b harness and the hydration acceptance tests the plan names |
| W08b1 | Every agent reader reads a v4 snapshot to the same entries as its single-object twin; a missing or altered segment fails | agent unit tests with a fake store |
| H1 | Heap after the walk ≤ 64 B per file once spilled (today about 930 B) | `TestSeedScale` phase `AfterWalk`; a single directory of 1 M entries |
| H2 | Peak RSS ≤ 1.5 GiB at 2 M and ≤ 3 GiB at 5 M; heap growth ≤ 64 B per added file between 20,000 and 40,000 files (CI guard); byte-identical manifest to today's path for the same tree (golden) | `TestSeedScale` at 2 M and 5 M on a machine that can run today's code for comparison; all-upload, unchanged, resumed, unique-descriptor and nearly-full-disk cases |
| W08b2 | Manifest at 5 M: every object ≤ 32 MiB decoded; total stored bytes measured | `TestSeedScale` counting the root and every segment (today it records only the last manifest upload, `seedscale_fixture_test.go:159-165`) |

Lab checks only real Windows can do:

- Peak working set of a real 2 M-file Windows tree with VSS, before and after H2.
- Spool files in the state directory under Defender real-time scanning: throughput and locks.
- Free-space exhaustion on the system drive during a spool write.
- Bare-metal recovery of a v4 snapshot from new recovery media; refusal from old media.
- Vault sync of a v4 snapshot and a restore from the vault.
- A full restore of a 2 M-file snapshot compared by bytes and access control.

## 9. Not verified

- All helper numbers are macOS arm64. Windows was not measured.
- The command result's memory cost (2.2) is read from code, not measured.
- The helper at 5 M and API hydration at 2 M were not measured.
- Every projection in 3.1 (peak heap under 512 MiB at 5 M, spool sizes) and the compression ratio.
- That no agent or API reader depends on manifest entry order. The readers in 2.4 were scanned
  for it; downstream consumers of the file index were not.
- How recovery media report their version, and whether the API can refuse a recovery before boot.
- Whether any hosted or self-hosted GC unit is above 1.59 M live keys today, and whether any
  single-object manifest over 2 GiB exists. The blocked count exists (`backupRetention.ts:3583-3593`);
  it was not read.
- That the API records a large run completed and hydrates it when the result has no `files` key.
  Result bounding already drops the array for results over about 5 MB; that persistence path was
  not traced.
- Restore session and command timeouts at millions of files (the independent review cites
  `services/backupStorageSessionBudget.ts:18-26` and `commandTimeouts.ts:133,347`; not re-checked).
- The free disk in the helper's state directory on real machines.
- Deriving a carried entry's `snapshotPath` from its journal key when roots overlap (#13809).

## 10. How this was produced, and where the independent opinion differed

1. The author read the seeding design and plan, the W00 results on #13547 and the helper code,
   ran the two 200,000-file heap profiles (section 2.1), and had two Opus subagents list every
   manifest and journal reader and writer (agent, API). The lines the conclusions rest on were
   re-read on `2bd8654d6d`; the rest of the 2.4 tables is cited from that map.
2. The author wrote a position before asking for an opinion: streaming pipeline above a file-count
   threshold, entry-aligned sorted gzip pages with an object-valued `files` marker, a hashed GC
   live set, no interim limit change, W04b after the pipeline.
3. Codex gpt-6.3-astra at xhigh, read-only, got the problem, the measurements, the per-structure
   attribution and the code pointers, but not that position. Its answer, compared:

| Topic | Author | Codex | Resolution |
|---|---|---|---|
| Helper pipeline on disk, joined by journal key | yes | yes | agreed |
| Which runs | above 100,000 files | every run, spill by charged bytes | **Codex adopted**: the walk already sorts by `snapshotPath` (`backup.go:2302-2304`), so the streaming writer can be byte-identical at every size, and a byte-charged spill needs no count before the walk |
| Manifest order | new canonical order | today's `snapshotPath` order | **Codex adopted**, same reason |
| Huge directories | not covered | `WalkDir` reads a whole directory | **adopted** (`backup.go:2143`) |
| Result | drop `files` above the threshold | build a small result before marshalling; omit the key | **adopted**; a present array triggers delete and re-insert (`backupResultPersistence.ts:1808-1821`) |
| Format | entry-aligned sorted pages | gzip byte-range segments of the legacy JSON, `.bin` keys, logical digest | **Codex adopted** on the merits (section 4); `.bin` because the local provider rewrites `.gz` (`providers/local.go:278`) |
| Old readers | object-valued `files` | same | agreed |
| Old incremental verification passes on the root alone | found | found | agreed; makes an API downgrade unsafe |
| Broker grants for segment keys | missed | required | **adopted** (`backupStorageWriteSessions.ts:647`, `:905-913`; `backupStorageSessions.ts:445-450`) |
| Session ceilings | not covered | 2 M objects, 200,000 calls, 24 h block 5 M uploads | **adopted** as 3.6 |
| Seed manifest rewrite cost | not covered | grows with slices | **adopted** in 3.4 |
| GC marking | hashed live set | exact disk-backed index | **open**: decision 5. The author keeps (a): the codebase already accepts a 64-bit hash where a collision only skips a delete (`backupRetention.ts:1493-1527`), and the worker has no scratch disk policy today. Codex's points (exact keys for audit, bounded memory) are recorded as (b) |
| Fence references | not covered | unbudgeted sets | **adopted** (`backupRetention.ts:2865-2905`) |
| Interim stream cap | no change | raise to 4 GiB for existing large manifests | **open**: decision 7 (c); depends on whether such a manifest exists |
| Snapshot column | new column | existing `metadata` jsonb | **Codex adopted**; one device column remains |
| v4 threshold | 1 M entries | 1,536 MiB | **Codex adopted** (decision 4) |

4. Codex claims this design relies on were re-checked in code: `backup.go:2302-2304`,
   `providers/local.go:276-289`, `backupResultPersistence.ts:1806-1822`,
   `backupStorageWriteSessions.ts:109-118`, `:645-648`, `:905-914`, `backupStorageSessions.ts:445-450`,
   `backupVerifyBudget.ts:28-32`, `backupRetention.ts:1488-1532`, `:2865-2905`,
   `backupSnapshotStorage.ts:305-320`, `db/schema/backup.ts:555-558`. Its restore-session and
   command-timeout figures were not (section 9).
