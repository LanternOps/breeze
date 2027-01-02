---
title: Backup at scale, cross-part contracts (part S0)
date: 2026-12-14
tracking_issue: LanternOps/breeze#13547
source_spec: docs/superpowers/specs/backup/2026-12-14-backup-scale-manifest-memory-gc-design.md
status: draft for the maintainer's review
code_facts: read on the worktree at `aa519a2927` (main plus the approved design). Paths in tables and citations without an `agent/` or `packages/` prefix are under `apps/api/src/`.
---

# Backup at scale: contracts (S0)

Every part of the scale work (H0, H1, H2, W08a1, W08a2, W08b1, W08b2, W08c, W02b-2) builds against this
file. The API parts and the agent parts do not read each other's code; they read this. A change here
goes first, in its own docs PR, before any part that depends on it.

"MUST" is binding on every implementation. "Reader" means any code that reads a snapshot manifest
(API or agent). "Writer" means the helper that publishes it.

## For the maintainer

1. **When the API learns that a snapshot is v4 (section 4.1, rule 4.1a).** The API's gates (base
   selection, read delivery, vault sync, recovery negotiation) go by
   `backup_snapshots.metadata.manifestFormatVersion`. This doc closes the gap where that value could
   be missing: the helper's result bounding MUST keep the marker at every tier (4.1a), reconcile
   sets it from the manifest it reads (W08a1), and attestation verification writes it if it is
   still absent (W08a2). The marker is missing only if a helper breaks 4.1a or sends no marker at
   all. In that case, until attestation verification finishes, the gates do not treat the snapshot
   as v4. If that result was also reduced to tier 3, it carries no attestation either
   (`reduceToScalars` drops every container), so verification never runs and the snapshot is
   never marked. Two things can then go wrong: a device whose helper was downgraded below manifest
   protocol 1 can have the snapshot pinned as its incremental base, and a restore, verify, test
   restore, VM restore or vault sync can be sent to a device with such a helper. Either way the
   old helper fails to read the root (`files` is an object, section 1.8) and the run or restore
   fails. No stored data changes. A failed base read falls back to the old helper's unusable-base
   handling. Nothing to decide unless you want a server-side check that does not depend on the
   marker. The only such check is reading the root before every dispatch, which costs a storage
   read inside command delivery.

## 1. Manifest format v4 (segmented manifest)

### 1.1 Terms

- **Logical document**: the exact bytes today's writer produces for the snapshot
  (`json.NewEncoder(f).Encode(snapshot)`, `agent/internal/backup/snapshot.go:2323-2329`), including the
  trailing newline. Its top-level keys, escaping, omissions and `null` versus `[]` are today's. Its own
  `formatVersion` is today's value (absent, 2 or 3; `snapshot.go:256-262`, `:335`). It is never 4.
- **Logical size**: the length in bytes of the logical document.
- **Single-object manifest**: the logical document stored as one object at the manifest key. Every
  manifest written today is one.
- **v4 manifest**: a root object at the manifest key plus 1 to 512 segment objects that together
  hold the logical document.

### 1.2 Keys

| Object | Key |
|---|---|
| Root (v4) or single-object manifest | `snapshots/<id>/manifest.json` (unchanged; `backupSnapshotManifestKey`, `services/backupSnapshotStorage.ts:209`) |
| Segment `n` | `snapshots/<id>/manifest-parts/<NNNNNN>-<sha256>.bin` |

- `<id>` is the snapshot id; it MUST equal the root's `id`.
- `<NNNNNN>` is the ordinal, decimal, zero-padded to exactly 6 digits (`000000` to `000511`).
- `<sha256>` is the SHA-256 of the segment's **stored** (compressed) bytes, 64 lowercase hex digits.
- A reader MUST derive every segment key from (`id`, `ordinal`, `sha256`) of the root. The root
  carries no keys. A reader never lists `manifest-parts/` to find segments.
- The key passes today's object-key grammar (`services/backupObjectKey.ts:41-63`) and sits under the
  snapshot's own prefix, so `authorizeWriteKey` already allows the writer to PUT it
  (`services/backupStorageWriteSessions.ts:152-159`). It cannot collide with a file object: those are
  under `snapshots/<id>/files/` and end in `.gz` (`snapshot.go:72`, `:2313-2315`).
- `.bin`, never `.gz`: the agent's local provider transforms any key ending in `.gz`
  (design 3.2).

### 1.3 Root object

The root is a JSON object of exactly this shape. A reader MUST return `root_invalid` for
invalid UTF-8, an unknown key, or a duplicate key in any object, including `files` and each
part. Compare keys after decoding JSON escapes. A reader using `JSON.parse` must detect
duplicates separately because parsing alone keeps only the last value. Check the original
bytes for valid UTF-8 before accepting a root, even if classification replaced malformed
sequences with U+FFFD.

```json
{"id":"<snapshot id>","formatVersion":4,"files":{"encoding":"gzip-snapshot-json-v1","entries":5000000,"decodedBytes":3080000000,"decodedSha256":"<64 hex>","parts":[{"ordinal":0,"bytes":4800000,"decodedBytes":33554432,"sha256":"<64 hex>"}]}}
```

| Field | Type | Rule |
|---|---|---|
| `id` | string | equals the snapshot id in the key. Reject an empty id, `.`, `..`, or an id containing `/`, `\` or NUL with `root_invalid` |
| `formatVersion` | number | exactly `4` |
| `files.encoding` | string | exactly `"gzip-snapshot-json-v1"` |
| `files.entries` | integer ≥ 0 | number of elements of the logical document's `files` array (0 when it is `null`) |
| `files.decodedBytes` | integer, 1 ≤ n ≤ 17,179,869,184 | logical size |
| `files.decodedSha256` | string, 64 lowercase hex | SHA-256 of the logical document |
| `files.parts` | array, length 1 to 512 | in ordinal order |
| `parts[i].ordinal` | integer | equals `i` |
| `parts[i].bytes` | integer, 1 ≤ n ≤ 34,603,008 (33 MiB) | stored (compressed) size |
| `parts[i].decodedBytes` | integer | exactly 33,554,432 (32 MiB) for every part but the last; the last is 1 to 33,554,432 |
| `parts[i].sha256` | string, 64 lowercase hex | SHA-256 of the stored bytes |

Further rules a reader MUST check: the sum of `parts[i].decodedBytes` equals `files.decodedBytes`;
the root object is at most 1,048,576 bytes; integers are JSON numbers without fraction or exponent.

Writer serialization (so roots are deterministic for golden tests): compact JSON, keys in the order
shown above, followed by one `\n`. Readers do not depend on key order or whitespace.

### 1.4 Segments

- The logical document is cut into consecutive byte ranges at fixed offsets: part `i` holds logical
  bytes `[i × 33,554,432, min((i + 1) × 33,554,432, decodedBytes))`. Cuts fall at any byte, including
  inside a UTF-8 sequence or a JSON token. Readers concatenate decoded parts before parsing.
- Each segment is exactly one gzip member (RFC 1952) with MTIME and FLG both zero. No bytes
  follow the member. Compression level is the writer's choice.
- A reader MUST, for each part, in ordinal order:
  1. fetch the segment under the derived key, refusing it once more than `parts[i].bytes` bytes
     arrive or when the stored length differs from `parts[i].bytes`;
  2. check the SHA-256 of the stored bytes against `parts[i].sha256` **before** decompressing;
  3. reject the part with `segment_decode` if MTIME (bytes 4–7, zero-based) is nonzero or any
     FLG bit (byte 3) is set, including FTEXT, FHCRC, FEXTRA, FNAME, FCOMMENT and reserved bits.
     Accept every value of XFL (byte 8) and OS (byte 9).
  4. decompress, stopping with an error as soon as output exceeds `parts[i].decodedBytes`, and fail
     when output ends short of it, when a second gzip member starts, or when bytes follow the member.
- After the last part the reader MUST check the running SHA-256 and length of the decoded bytes
  against `files.decodedSha256` and `files.decodedBytes`, and the scanned entry count against
  `files.entries`. Any mismatch fails the whole read.
- The Go entry counter requires one top-level JSON object with exactly one `files` key.
  It matches decoded keys case-insensitively with Go `strings.EqualFold`, so `files` and
  `Files` together are duplicates. `null` counts as zero. Otherwise the value must be an
  array, and each element counts once, including repeated paths.
- Each array element gets 1,048,576 units. Charge 8 per JSON token (including delimiters),
  plus 16 per string (including keys) or number, plus one per decoded UTF-16 code unit
  in strings or byte in number literals. At most 32 arrays or objects may be open within
  an element, counting its own container and excluding the enclosing array and document.
  The decoder reads through an 8 MiB (8,388,608-byte) input window reset before each
  top-level key and each token scanned within an entry or metadata value. This bounds
  new input including whitespace and lookahead, excluding bytes already buffered.
- A non-object document, missing or duplicate `files`, invalid value, count mismatch,
  malformed or trailing JSON, or violation of any entry, depth or token input limit
  fails the read with `logical_mismatch`.
- **Decompression limit**: per part, `parts[i].decodedBytes` (at most 32 MiB); per document, 16 GiB
  (512 parts). There is no separate entry-count maximum; the 16 GiB bound and today's per-entry caps
  (API `MANIFEST_ENTRY_MAX_CHARS`, `services/backupManifestScanner.ts:30`) apply.

### 1.5 How an object at the manifest key is classified

An object at `snapshots/<id>/manifest.json` is a **v4 root** if and only if its total size is at most
1,048,576 bytes **and** it parses as a JSON object whose top-level `formatVersion` is the number `4`.
Every other object is a single-object manifest and is read as today. A v4 root that then fails any
rule of 1.3 or 1.4 is an error; it is never re-read as a single-object manifest. A logical document is
never itself classified (readers do not recurse).

### 1.6 Binding chain

- The attestation statement binds the **root**: role `manifest`, key `snapshots/<id>/manifest.json`,
  SHA-256 and size of the root bytes, exactly as for a single-object manifest today
  (`services/backupAttestationVerify.ts:284-316`; agent `upload_digest.go:253-281`). The statement
  never lists segments.
- The root binds each segment (ordinal, stored size, stored SHA-256, decoded size) and the whole
  logical document (decoded size, decoded SHA-256, entry count).
- The server-selected base handed to a helper (`baseAttestation`, `jobs/backupWorker.ts:1362-1367`)
  carries the root's key, SHA-256 and size for a v4 base.
- `backup_snapshots.file_index_manifest_sha256` stores the **root** digest for a v4 snapshot, so the
  read gate's comparison with the attestation (`services/backupRestoreIntegrity.ts:242-251`) is
  unchanged.

### 1.7 Publication and deletion order

- Writer: upload every segment and confirm its digest, then publish the root last, under today's
  lease and reservation rules. A segment of a published root is never overwritten (its key contains
  its digest, so new bytes get a new key).
- **Any deleter (API GC, agent vault retention, any later cleanup) MUST delete the root before any of
  its segments.** An interrupted deletion then leaves segments without a root (an ordinary
  manifest-less prefix), never a root whose segments are gone.

### 1.8 What an old reader sees

| Old reader | On a v4 root | Code |
|---|---|---|
| API manifest scanner (GC mark, reconcile, hydration, attestation scan) | `ManifestScanError('malformed', 'manifest files is not an array')` | `services/backupManifestScanner.ts:256-257` |
| API GC mark | mark returns `null`; the unit is not swept; nothing deleted | `jobs/backupRetention.ts:1897-1905`, `:2515`, `:2530` |
| API reconcile | `manifest-unreadable`, not adopted | `services/backupSnapshotReconcile.ts:1237-1245` |
| API hydration | `manifest_invalid`, no index | `services/backupSnapshotFileIndex.ts:626-628` |
| API attestation, full run | root digest matches, scan malformed: `mismatch`, `manifest_unparseable` | `services/backupAttestationVerify.ts:213-216`, `:345` |
| API attestation, incremental | root digest matches, no scan: `verified` with segments unchecked | `services/backupAttestationVerify.ts:203` |
| Agent `json.Unmarshal` readers | type error (`files` is an object) | design 3.2 |
| Agent streaming decoder | `invalid manifest: "files" is {, not an array` | `agent/internal/backup/manifest_decode.go:136-137` |

Because of the last two API rows, an API that predates W08a1 must never see a v4 snapshot. That is
what capability negotiation (section 4) and the rollback rule ("never revert W08a once v4 exists")
guarantee.

## 2. Threshold P and logical size

- `P = 1,610,612,736` bytes (1,536 MiB, 75 % of `MANIFEST_STREAM_MAX_BYTES`,
  `services/backupSnapshotStorage.ts:52`; the same figure as `agent/internal/backup/seed_scale_acceptance_test.go:112`).
- The writer compares the **logical size** (section 1.1), known once the manifest spool is closed.
- Writer decision, evaluated once at publish:

| Session offers `manifest_segments_v1` | Logical size | Writer publishes |
|---|---|---|
| yes | `> P` | v4 |
| yes | `≤ P` | single object |
| no | `≤ 2,147,483,648` | single object (today's behaviour) |
| no | `> 2,147,483,648` | nothing; the run fails with `manifest_over_server_cap` (section 4.6) |

## 3. The two orders

Both orders compare keys as **raw bytes** of the Go string (the UTF-8 bytes as stored in the
manifest or produced by the walk): lexicographic, unsigned byte by byte, a proper prefix sorting
first. This is Go's `<` on `string` and `bytes.Compare`. No Unicode normalization, no case folding,
no path cleaning, no separator rewriting.

| Order | Key | Today | Used for |
|---|---|---|---|
| **Emission order** | `snapshotPath` of the walked file (the manifest entry's position) | the walk sorts by it, `agent/internal/backup/backup.go:2302-2304` | manifest `files[]` order of every ordinary run (including the reconciliation slice that ends a seed series), decision spool, upload loop, streaming writer |
| **Join order** | `journalEntryKey`: `OriginalPath` if non-empty, else `SourcePath` | `agent/internal/backup/snapshot.go:461-466` | walk spool × journal spool × base spool join |
| **Checkpoint order** | join key, then `BackupPath`, then source (an entry carried from the base before an entry of the current slice), each compared as raw bytes | new (W04b) | manifest `files[]` order of a seed checkpoint (`coverageKind: "seed_checkpoint"`) only |
| `files[].seedRoot` | string, `path_N` for the zero-based configured root that produced the entry | omitted in ordinary manifests | distinguishes overlapping roots so checkpoint carries apply excludes relative to the correct root |

- A manifest's `files[]` order is therefore emission order for an ordinary run and checkpoint order
  for a seed checkpoint. No reader may infer which one from the order. A checkpoint's merge keeps
  at most one source per join key (a slice entry replaces every carried entry with that key), so
  the "source" tie-break orders only what the merge keeps.
- No API reader depends on entry order. Checked: GC mark (inserts into a set,
  `jobs/backupRetention.ts:1875-1889`); reconcile (`manifestToCommandResult`,
  `services/backupSnapshotReconcile.ts:719-847`: counts, sums and an inline list stored as rows);
  attestation's full-run reference check (per entry, `services/backupAttestationVerify.ts:138-144`,
  `:172-176`); hydration's row publish and the delta publish (pairs entries by exact tuple and
  ordinal, `services/backupSnapshotIndexPublish.ts:17-22`, `:195-209`; a new checkpoint is numbered
  `ORDER BY source_path, backup_path`, `:514`). Not checked: consumers of the stored file index
  (browse, selective restore lookups), which read rows through SQL, and every agent reader (design
  2.4 scanned them).
- A base manifest may hold two entries with the same join key. The base spool keeps the **last**
  such entry in manifest order, which is today's `idx[journalEntryKey(f)] = f` map overwrite
  (`agent/internal/backup/incremental.go:234-240`). For a checkpoint base, "last" is the last in
  checkpoint order, so the choice is deterministic.
- A journal replay keeps the last line per join key (design 3.1 step 4).

### 3.1 Duplicate paths within a manifest

- Readers MUST NOT assume that `sourcePath`, `originalPath`, the join key or `backupPath` is unique
  within a manifest. Duplicates occur today when backup roots overlap (#13809: one file reached
  through two roots) and in seed checkpoints, which keep such duplicates.
- `snapshotPath` is unique within an ordinary run's walk (the walk's de-duplication; H1 keeps
  today's rule that the first walked record of a path wins). It is not stored in the manifest
  (`SnapshotFile`, `agent/internal/backup/snapshot.go:344-424`), so no reader can use it.
- What each reader does with a duplicate:

| Reader | On two entries with the same path |
|---|---|
| API GC mark | marks each referenced key; a repeated key is one member of the set |
| API reconcile | counts and sums every entry (`filesBackedUp` includes both, as the agent's `FilesBackedUp` does); the inline index keeps both |
| API attestation (full run) | checks each entry's reference on its own |
| API hydration, rows | one row per entry; the index on `(snapshot_db_id, source_path)` is not unique (`db/schema/backup.ts:785`) |
| API hydration, delta publish | treats entries as a multiset paired by exact tuple and ordinal (`services/backupSnapshotIndexPublish.ts:20-22`) |
| API read-session grants | membership by object key; a repeated key is granted once |
| Agent base index (incremental, H2 base spool) | keeps the last entry in manifest order (above) |
| Agent bare-metal recovery | treats the two as one file (`agent/internal/backup/bmr/target_paths.go:520-529`) |
| Agent restore, verify, vault | today's behaviour, unchanged; not verified here. W08b1 adds a duplicate-path vector to section 9 and records what each reader does |

## 4. Capability, protocol and refusal names

### 4.1 Names

| Item | Name and type |
|---|---|
| Device column | `devices.backup_manifest_protocol_version integer NULL` (Drizzle `backupManifestProtocolVersion`) |
| Heartbeat field | `backupManifestProtocolVersion`: number, `null`, or absent; top level, beside `backupHypervCheckpointProtocolVersion` (`routes/agents/schemas.ts:341`) |
| Helper protocol info | `backupipc.ProtocolInfo.BackupManifestProtocolVersion`, JSON `backupManifestProtocolVersion`, printed by `--protocol-info` beside the Hyper-V field (`agent/cmd/breeze-backup/storage_session.go:54-60`) |
| Value | `1` = the helper reads v4 in every agent reader the design lists (3.2 "Who must understand v4"). Only `1` is defined. |
| Write capability (command payload) | the string `manifest_segments_v1` in the write session envelope's `capabilities` array (`buildWriteEnvelope`, `services/backupStorageWriteSessions.ts:249-284`, today `[...STORAGE_WRITE_CAPABILITIES]` at `:277`) |
| Flag | `BACKUP_MANIFEST_SEGMENTS` = `off` (default) \| `canary` \| `on`; org list `BACKUP_MANIFEST_SEGMENTS_ORG_IDS` (comma-separated UUIDs, used only for `canary`). Same parsing as `services/backupHypervCheckpointFlag.ts`. |
| Result field | `metadata.manifestFormatVersion`: number `4`, inside the backup command result's `metadata` object, present only when the published manifest is v4. On the API side `metadata` already exists: it is `z.record(...)` (`routes/backup/resultSchemas.ts:150`, `jobs/queueSchemas.ts:79`), forwarded by name (`routes/agentWs.ts:2243`) and spread into the snapshot's metadata (`services/backupResultPersistence.ts:1552-1553`), so the API needs no schema change. On the agent side the `backup_run` result (`BackupJob`, `agent/internal/backup/backup.go:206-269`) has no such field today; W08b2 adds `metadata` (omitted when empty) |
| Snapshot record | `backup_snapshots.metadata.manifestFormatVersion = 4` (jsonb key in the existing column, `db/schema/backup.ts:557`); absent means single object. The API keeps the key only when its value is exactly the number 4 and drops it otherwise (W08a2). Readers never trust it for parsing: they classify by content (1.5). It is the input of every dispatch gate in 4.4, written from the result (4.1a), from reconcile (W08a1) and, if still absent, by attestation verification (W08a2) |

**4.1a Result bounding keeps the marker (rule on W08b2).** The helper's `metadata` object holds at
most the marker (under 64 bytes encoded). Result bounding MUST deliver it at every tier that still
reports a snapshot:

- tiers 1 and 2: `dropBulkFields` removes only containers over 4 KiB
  (`agent/cmd/breeze-backup/result_bounds.go:632-643`, threshold `:155`), so the marker survives
  as long as `metadata` stays that small. W08b2 MUST NOT put anything else in `metadata`;
- tier 3: `reduceToScalars` drops every container (`result_bounds.go:683-689`). When the input
  object's `metadata.manifestFormatVersion` is 4, tier 3 MUST put back exactly
  `"metadata":{"manifestFormatVersion":4}`, the same way it puts back the snapshot identity;
- tier 4 (oversize failure) reports no snapshot, so no row is written and no marker is needed.

Test (W08b2): a v4 result forced to each tier carries the marker at tiers 1 to 3.
| Recovery client capability | `snapshot-manifest-segments-v1`, reported in `clientCapabilities` beside `snapshot-file-membership-v1` (`services/backupObjectKey.ts:32`, `agent/internal/backup/bmr/capabilities.go:10`) |

### 4.2 Heartbeat column write

Copy the Hyper-V checkpoint capability (`hypervCheckpointProtocolColumnWrite`,
`services/backupHelperProtocols.ts:76-79`): a number writes `1` when it is 1, else `0`; an explicit
`null` writes NULL (a stored positive value is never kept across a null beat); an absent field writes
`0`. The column is NULL until the first heartbeat, and the install boundary resets it to NULL.

### 4.3 Flag

The flag gates **only** whether the API puts `manifest_segments_v1` in a write session envelope for
an org. It gates no reader. With the flag `off`, no envelope carries the capability.

### 4.4 Who refuses what

| Where | Condition | Behaviour | Reason code |
|---|---|---|---|
| API seed result | The slice stopped successfully with matching echoes, a stop reason and no snapshot or coverage kind. | Keep an existing reaper failure unchanged. Otherwise end the job as failed without advancing the series. Skip empty slices and update or reboot deferrals in backup outcome counts and streaks. Retry in 15 minutes. From the third consecutive empty slice, the series counts a failure and applies backoff. Requested stops and update or reboot deferrals never count toward that threshold. | `seed_empty_slice` |
| API seed result | A later run with no open series echoes the dispatch, reports `base_unavailable` and returns a full snapshot without a coverage kind or decline. | Store the ordinary complete backup without opening a series or holding the destination. | `base_unavailable` |
| API base selection (`jobs/backupWorker.ts`, the `eligible` filter at `:1280-1322`) | candidate has `metadata.manifestFormatVersion = 4` and the device's stored `backup_manifest_protocol_version` is not 1 (NULL included) | the candidate is not eligible; the newest other eligible base is pinned, else today's full-run path | none (existing `fullBackupReason` values) |
| API read delivery (`deliverBrokeredReadCommand`, `services/backupStorageSessions.ts:552`, registered for every `BROKERED_READ_COMMAND_TYPES` entry at `services/commandDelivery.ts:157`: `backup_restore`, `backup_verify`, `backup_test_restore`, `mssql_restore`, `mssql_verify`, `hyperv_restore`, `vm_restore_from_backup`, `vm_instant_boot`; `services/backupStorageSessions.ts:126-130`, `services/backupReadHelperGate.ts:29-36`) | snapshot resolved by `findSnapshotForIntegrity` (`:750-775`) has `manifestFormatVersion = 4` | effective capability (this beat's report, else stored column) NULL: deferred; 0: refused | `manifest_v4_helper_update_required` (refusal); `helper_unreported` (deferral, existing) |
| API vault sync route (`resolveVaultSyncSource`, `routes/backup/vault.ts:332`) | chosen snapshot is v4 and the vault device's stored capability is not 1 | HTTP 409, nothing queued | `manifest_v4_helper_update_required` |
| API recovery negotiation (`negotiateRecoveryCapabilities`, `services/recoveryCapabilities.ts:90`) | snapshot is v4 and `clientCapabilities` lacks `snapshot-manifest-segments-v1` | HTTP 409, no session, no download grant | `client_manifest_segments_required` |
| Helper, write | logical size > 2 GiB and the session does not offer `manifest_segments_v1` | run fails, no manifest published | `manifest_over_server_cap` |
| Helper, read | a v4 root that fails any rule of 1.3 or 1.4 | the read fails; a base read falls back as an unusable base does today | `manifest_v4_invalid` |

The operator message for `manifest_v4_helper_update_required` leads with the action, as
`HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE` does (`services/backupWriteHelperGate.ts:140-142`).

### 4.5 Broker grants for segment keys

- **Write session** pinned to base `B`: in addition to today's control key
  `snapshots/<B>/manifest.json` (`services/backupStorageWriteSessions.ts:647`, checked at `:905-909`),
  GET is authorized for any key that matches exactly
  `^snapshots/<B>/manifest-parts/[0-9]{6}-[0-9a-f]{64}\.bin$`.
- **Read session** for snapshot `S` (`controlKeysFor`, `services/backupStorageSessions.ts:445-451`):
  GET is authorized for any key matching the same pattern under `snapshots/<S>/`.
- Only GET. The grant is by key shape under that one snapshot's own prefix; the API does not read the
  root to build it. The helper verifies every segment against the attested root (1.4, 1.6).
- The session's authorized-key count used for its budgets grows by 512 for a read session.

### 4.6 Failure reason text

Three failure texts are fixed. In both the error string the helper reports (the command result's
`stderr`, which the API stores in the job's `errorLog`) starts with the token, then `: `, then an
operator message on the same line:

| Token | When | Operator message must say | API classification |
|---|---|---|---|
| `manifest_over_server_cap` | logical size > 2 GiB and no `manifest_segments_v1` (section 2) | update the Breeze server | category `configuration` |
| `manifest_over_format_limit` | logical size > 16 GiB or more than 512 parts, with `manifest_segments_v1` (W08b2) | split the selection into two or more backups | category `configuration` |
| `disk_full` | the helper's free-space check fails, or a spool write fails for lack of space, on any run (ordinary, spilled, seed slice, segmenting); decision 12 of the design | the directory that ran out, the bytes needed and the bytes free, and that nothing was published and the next run resumes | new category `device_disk_low` |

- Neither run publishes a manifest. The journal stays resumable after `disk_full`.
- The API classifies by the token on the failure line, in
  `packages/shared/src/utils/backupFailureCategory.ts` (`RULES`, `:52`). The `disk_full` rule sits
  before the `storage` rule (`:78-80`), because the wrapped OS error can contain
  "no space left on device", which today reads as a destination problem. `device_disk_low`
  is a new `BACKUP_FAILURE_CATEGORIES` value (`:16-26`) with a label and hint in all eight web
  locales ("The device ran out of disk space for the backup's working files"). The
  `manifest_over_server_cap` rule joins the existing `configuration` pattern (`:94-96`). Each
  message gets a row in the binding corpus, `backupFailureCategory.test.ts` (the file's header,
  `:11-12`, requires it).
- Owner: W02b-2 task 7 (API plan). Until it merges, both failures show as category `unknown`
  with the full text visible. That is acceptable because neither token can occur before H2 or
  W08b2 is live.

## 5. `ManifestSource`: observable behaviour

`ManifestSource` is the one way each side opens a snapshot manifest. Its code is per side; this is
what callers on both sides may rely on.

1. **Input**: storage access, the snapshot id, and optionally an expected root digest and size (the
   attestation). **Output**: the format (`single` or `v4`), the root key, the root's SHA-256 and
   size, the list of segment keys (empty for `single`), and the logical document as a byte stream.
2. Classification follows 1.5. For `single`, the logical stream is the stored object. The API applies
   `MANIFEST_STREAM_MAX_BYTES`. The agent has no size cap. For `v4`, the stream is the concatenation of
   verified, decompressed parts (1.4).
3. When an expected digest and size are given, the root (or single object) is checked against them
   before any segment is fetched; a mismatch is reported as a digest or size mismatch of the
   manifest itself.
4. A failure is raised by the logical stream **before** it signals a clean end. A consumer never sees
   a clean end of a document whose final digest, length or entry check failed. Consumers therefore
   act on what they read only after the stream ends cleanly (GC marks into a structure it discards on
   error; hydration writes inside one transaction; reconcile and attestation decide at the end).
5. Every failure carries one of these kinds:

| Kind | Meaning |
|---|---|
| `not_found` | the manifest key does not exist |
| `too_large` | a single object over the per-object cap |
| `root_invalid` | a v4 root breaking 1.3 |
| `over_limit` | a valid root whose declared totals exceed this reader's limits |
| `segment_missing` | a derived segment key does not exist |
| `segment_size_mismatch` | stored length differs from `parts[i].bytes` |
| `segment_digest_mismatch` | stored SHA-256 differs |
| `segment_decode` | gzip error, extra member, trailing bytes, or decoded length differs from `parts[i].decodedBytes` |
| `logical_mismatch` | decoded length or SHA-256 differs, or the entry counter rejects the document or count (1.4) |
| `transport` | any other read failure |

6. Reading a `single` manifest through `ManifestSource` yields byte-for-byte the stream callers read
   today.
7. API callers map kinds to their own outcomes (W08a1, W08a2); agent callers map them per reader
   (W08b1). Every API mapping is fail-closed: GC treats any kind as "mark failed, do not sweep".

## 6. Hashed GC live set (API internal, fixed here because W08c, W08a1 and W02b-2 share it)

| Item | Rule |
|---|---|
| Hash | first 8 bytes, read big-endian as an unsigned 64-bit integer, of `SHA-256(salt ‖ UTF-16LE(key))` |
| Key | the **logical** object key (as manifests reference it and as `iterateRootedObjects` returns it) |
| Salt | 16 bytes from `crypto.randomBytes`, drawn once per call of `sweepUnreferencedBackupObjects`, held in memory only, never logged or persisted; the same salt serves every unit and every listing summary of that run |
| Width | 64 bits; stored as a sorted, duplicate-free `BigUint64Array` per unit |
| Membership | `has(key)` is true when the key's hash is in the array (binary search) |
| Budget | `BACKUP_GC_LIVE_SET_MAX_BYTES` (default 384 MiB, `jobs/backupRetention.ts:1798-1806`) per unit. Charged: 16 bytes per distinct hash held, plus 24 bytes per entry of the pending batch not yet merged. Fence keys merged into the unit are charged the same way. Over budget: `BackupGcLiveSetBudgetError`, the unit is not swept |
| Collisions | a false positive makes a dead object look live: it is kept this run. A live key is always present (every live key's hash is inserted), so a live object never looks dead. Expected dead objects kept per sweep: L·M/2⁶⁴ |
| Re-list skip fingerprint | in hashed mode the per-snapshot multiset digest (`KeySetFingerprint`, `jobs/backupRetention.ts:1513-1528`) uses the high and low 32-bit halves of this same hash for both the listed side and the live side; equal digests skip the re-list, as today (a false "equal" only skips deletes) |

## 7. Command result when the helper spills (H0)

- **Spilled run**: the helper builds the result object before marshalling it and **omits** the
  `files` key from `snapshot`. It never sends `files` as `[]` or `null` for a spilled run. It
  appends the drop note to `warning` in the existing form
  `snapshot file index not sent with the result (<n> entries): the result exceeded the in-memory file list bound; the server reads it from the snapshot manifest`,
  where `<n>` is the manifest's entry count. This matches `INDEX_DROP_NOTE`
  (`packages/shared/src/utils/backupFileIndexNote.ts:28-29`).
- **Tier 3 keeps it absent (rule on H0).** `reduceToScalars` today puts back `files: []`
  unconditionally (`agent/cmd/breeze-backup/result_bounds.go:701`). It MUST put back `files: []`
  only when the input `snapshot` object had a `files` key, so a spilled result has no `files` key
  at any tier.
- **Not spilled, over the delivery cap**: unchanged: `files` becomes `[]` and the "omitted" note is
  added (`agent/cmd/breeze-backup/result_bounds.go:592-618`). Tier 2 sends `[]` rather than
  omitting the key on purpose (`result_bounds.go:248-254`): the API's cleanup of earlier index rows
  runs only when the key is present.
- **Earlier index rows when the key is absent.** The API leaves any existing
  `backup_snapshot_files` rows of that snapshot untouched (the delete at
  `services/backupResultPersistence.ts:1808-1814` does not run) and does not change
  `file_index_status`. This is correct for a spilled result:
  - a snapshot id names one published manifest, which is never rewritten once published (the
    publish lease and reservation rules), so any rows already present describe that same manifest;
  - such rows come either from server hydration (authoritative when `complete`, which today's code
    already protects at `:1808`; a failed or interrupted hydration leaves no rows because its
    publish is one transaction) or from an earlier delivery of a result for the same snapshot that
    carried a full agent list, which is the same list the manifest holds (the agent sends the
    whole list or none, `result_bounds.go:255-261`). A spilled run never sends a list, so for one
    run this second case cannot arise; it needs two different results for one snapshot id, such as
    a resumed attempt that re-reports a snapshot an earlier attempt already delivered;
  - the only inconsistency is the snapshot's `metadata.hasIndexedFiles`, written false
    (`:1554`) while agent rows may exist. Nothing reads that key (it is written at `:1554` and by
    hydration at `services/backupSnapshotFileIndex.ts:919` and read nowhere in `apps/api`,
    `apps/web` or `packages/shared`).
- **How the API tells them apart**: by the presence of the `snapshot.files` key.
  - present (array, possibly empty): agent-reported rows; the API deletes and re-inserts the index
    rows unless the index is already `complete` (`services/backupResultPersistence.ts:1808-1821`);
  - absent: no index rows are written; `fileCount` comes from `filesBackedUp`
    (`services/backupResultPersistence.ts:1596`). Hydration from the manifest follows today's
    rules: `snapshotIndexHydrationReason` (`:919-933`) requests it eagerly up to
    `EAGER_HYDRATION_MAX_ENTRIES` (250,000, `:901`) and otherwise leaves it to the first browse,
    selective restore, brokered read or recovery preflight that asks for it (comment at `:890-900`).
    A spilled run can fall on either side, depending on H2's spill budget.
  - The schema already allows absence (`files: z.array(...).optional()`, `routes/backup/resultSchemas.ts:47`).
    H0 needs no API change.

## 8. Recovery media (decision 11) as testable statements

1. `negotiateRecoveryCapabilities` returns `{ ok: false, status: 409, error: 'client_manifest_segments_required' }`
   for any snapshot whose `metadata.manifestFormatVersion` is 4 when `clientCapabilities` does not
   contain `snapshot-manifest-segments-v1`, whatever the other inputs, and before any file-index or
   download decision. Proven by a unit test per call site's input shape and one integration test at
   each route that negotiates (`routes/backup/bmr.ts:1499`, `routes/backup/bmrRecoveries.ts:681`).
2. A recovery client that does report the capability is negotiated exactly as today.
3. The rollout checklist for `BACKUP_MANIFEST_SEGMENTS` (W08a2 rollout notes, and the env docs entry)
   states that `canary` or `on` is set for no organization until a recovery media build that reports
   `snapshot-manifest-segments-v1` has shipped. This is a release gate checked by a person, not code.

## 9. Shared test vectors

- File: `agent/internal/backup/testdata/manifest-v4-vectors.json`, beside the existing shared
  `attestation-vectors.json` (consumed by `agent/internal/backup/attestation_test.go` and
  `apps/api/src/services/backupAttestation.test.ts`).
- Each vector: `name`, `logicalBase64` (the logical document), `rootBase64`, `parts` (array of
  `{ key, storedBase64 }`), and `expect`: either `{ ok: true, entries, decodedSha256 }` or
  `{ ok: false, kind }` with a kind from section 5.
- Use the snapshot ID from the part keys (or `s1` without parts). In `invalid_utf8` the
  ID in the key contains U+FFFD so a decoder that replaces invalid bytes would match it.
- The optional `limits` object applies only to its vector. Omitted or zero values use
  production defaults. First classify as in 1.5, using `rootBytes` to lower the 1,048,576-byte
  classification threshold. Only after classification as `single`, reject a stored object
  larger than a positive `singleBytes` with `too_large`. In production the agent has no
  single-object cap and the API retains `MANIFEST_STREAM_MAX_BYTES`. A v4 root, its parts
  and its logical document are all exempt from `singleBytes`. Positive `partCount`,
  `partDecodedBytes` and `totalDecodedBytes` lower the part count, decoded cut size and total
  decoded cap respectively. Each non-final part must match the reduced cut size exactly or
  the reader returns `root_invalid`. The last part must decode to 1 through that many bytes.
  Exceeding a reduced count or total on an otherwise valid root gives `over_limit`.
- Required vectors: one part; three parts with a cut inside a multi-byte UTF-8 sequence; `files: null`;
  each failure kind of section 5 except `transport` and `not_found`; roots with an unknown key,
  a duplicate key or invalid UTF-8; a short non-final part; parts with nonzero MTIME, FNAME,
  a second gzip member or trailing bytes; a valid v4 root larger than `singleBytes`;
  a single-object manifest whose
  `formatVersion` is 3 (classified `single`); a v4 manifest with two entries of the same
  `sourcePath` and different `backupPath` (section 3.1), for which each agent reader's test records
  what that reader does today.
- Owner: W08b1 creates the file (it merges first). W08a1 reads it unchanged. A part that needs a
  new vector adds it in its own PR and runs both the Go and the TypeScript vector tests.

## 10. Decided here, not in the design

1. **Root classification rule** (1.5): size ≤ 1 MiB and top-level `formatVersion` number 4. Reason:
   readers must decide without buffering a 2 GiB single-object manifest, and no writer has ever
   emitted 4.
2. **Strict root schema**, unknown keys rejected (1.3). Reason: a later change takes a new
   `formatVersion`; strictness keeps Go and TypeScript readers from diverging on extras.
3. **Fixed cut offsets**: every part but the last decodes to exactly 32 MiB (1.4). Reason: readers
   can check the layout, and writers produce the same root for the same document.
4. **Stored part cap 33 MiB** (1.3). Reason: gzip of incompressible data grows a few KB per 32 MiB;
   the cap bounds the fetch before the digest check.
5. **One gzip member, zero header, no trailing bytes**, readers reject extras (1.4). Reason: Node and
   Go both accept concatenated members by default; one rule keeps both readers identical.
6. **No entry-count maximum** beyond 16 GiB and the per-entry caps (1.4). Reason: any fixed count
   would either be looser than the byte bound or refuse real trees of short entries.
7. **Six-digit ordinal and lowercase hex in segment keys** (1.2). Reason: the design left the
   spelling open; both sides derive the key, so it must be exact.
8. **Root before segments for every deleter** (1.7). Reason: the design set this for vault only; API
   GC's manifest-last rule (`jobs/backupRetention.ts:2478-2489`) would otherwise delete segments
   first and leave a root that fails every later read.
9. **Broker grants by key shape**, not from the root (4.5). Reason: the design says "from the verified
   root", which needs a storage read while a session is minted inside command delivery; the shape
   grant is GET-only, limited to one snapshot's own manifest parts, and the helper verifies each part
   against the attested root anyway.
10. **Hash over UTF-16LE code units**, not UTF-8 (6). Reason: Node's UTF-8 encoding replaces a lone
    surrogate with U+FFFD, so two different JavaScript keys would hash alike (the same hazard the
    comment at `jobs/backupRetention.ts:1829-1830` names); UTF-16LE is injective over the strings the
    exact `Set` compares today.
11. **Charging 16 B per distinct hash plus 24 B per pending batch entry**, fence keys charged (6).
    Reason: covers the merge peak (old array, new batch with its group index, merged array); today's
    fence keys bypass the budget (`jobs/backupRetention.ts:2516`, `:2531`).
12. **Fingerprint lanes from the salted hash** in hashed mode (6). Reason: the live side can no longer
    iterate key strings to compute today's unsalted SHA-256 lanes
    (`fingerprintLiveKeysBySnapshotId`, `jobs/backupRetention.ts:1535-1548`).
13. **Names**: `manifestFormatVersion` (result `metadata` key and snapshot metadata key),
    `disk_full` and `device_disk_low` (4.6),
    `BACKUP_MANIFEST_SEGMENTS_ORG_IDS`, `snapshot-manifest-segments-v1`,
    `client_manifest_segments_required`, `manifest_v4_helper_update_required`,
    `manifest_over_server_cap`, `manifest_v4_invalid`. Reason: the design named only the column, the
    heartbeat field, the capability and the flag.
14. **NULL capability**: never pins a v4 base; defers a v4 read at delivery (4.4). Reason: base
    selection cannot wait for a report without stalling the backup, and a skipped v4 base costs only
    an older base or a full run; a read can wait, as the Hyper-V checkpoint read does.
15. **An older single-object base is pinned instead of a v4 one** for a helper that cannot read v4
    (4.4). Reason: the design said "the run is full"; the newest eligible older base uploads less and
    is equally valid.
16. **Refusal at delivery and in the vault route, not at every request site** (4.4). Reason: every
    file-manifest read command type passes through `deliverBrokeredReadCommand`, which already
    resolves the snapshot row; vault sync does not, so its route checks.
17. **The flag does not consult the device column** (4.3). Reason: a helper that understands
    `manifest_segments_v1` is the same release that reports protocol 1; a helper that does not
    ignores the capability (`agent/internal/backup/storagesession/descriptor.go` checks only the ones
    it needs, design 3.2).
18. **P compared as strictly greater, against the logical size** (2). Reason: the design gave the
    figure, not the comparison or what is measured.
19. **Spilled-result note text** (7). Reason: it must match the API's existing regex so the API keeps
    recording `fileIndexInlineDroppedEntries`.
20. **Duplicate join keys in a base: last wins** (3). Reason: that is what `prevIndex` does today; the
    spool must give the same decisions.
21. **Recovery refusal through the existing negotiation** (8). Reason: recovery clients already present
    capabilities there before any download is granted. Whether media touch the target before
    negotiating is not verified (W08a2 "Not verified").
22. **Shared v4 test vectors owned by W08b1** (9). Reason: the Go and TypeScript readers must agree
    byte for byte, and the repo already shares attestation and object-key vectors this way.
23. **Result carries the format in a `metadata` object** (4.1), not a new top-level field.
    Reason: the API already accepts, forwards and stores `metadata` unchanged, so the API needs no
    result schema, queue schema or WebSocket change; the agent adds the field (W08b2).
24. **Recovery downloads need no new grant**. Reason: `getAuthenticatedRecoveryDownloadTarget` already
    serves any well-formed key under the snapshot's own prefix (`services/recoveryDownloadService.ts:353-356`),
    which covers `manifest-parts/`.
25. **Result bounding keeps the format marker at tiers 1 to 3** (4.1a). Reason: the dispatch gates
    read the marker; leaving it advisory would let a v4 snapshot go unrecognised until attestation
    verification, and tier 3 also drops the attestation, so for those results verification would
    never run. Keeping one small object costs a few lines in `reduceToScalars`.
26. **Tier 3 keeps `files` absent for a spilled result** (7). Reason: `result_bounds.go:701` would
    otherwise turn a spilled result into an empty agent index.
27. **An absent `files` key leaves earlier index rows alone** (7). Reason: any such rows describe the
    same immutable manifest; no API change is needed.
28. **Seed checkpoints are stored in checkpoint order** (3; chosen by the agent plan, recorded here).
    Reason: a carried entry's `snapshotPath` is not stored and cannot be derived when roots overlap;
    no API reader depends on order.
29. **Readers do not assume unique paths** (3.1). Reason: overlapping roots already produce
    duplicates today, and checkpoints keep them.
30. **`disk_full: ` failure text and the `device_disk_low` category** (4.6). Reason: a device-side
    disk failure must not read as a destination (`storage`) problem, and the existing
    `staging_volume_low` category's hint is Hyper-V specific.
