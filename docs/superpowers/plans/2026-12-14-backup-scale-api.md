---
title: Backup at scale, API parts (W08c, W08a1, W08a2, W02b-2)
date: 2026-12-14
tracking_issue: LanternOps/breeze#13547
source_spec: docs/superpowers/specs/backup/2026-12-14-backup-scale-manifest-memory-gc-design.md
contracts: docs/superpowers/plans/2026-12-14-backup-scale-contracts.md
status: draft for the maintainer's review
code_facts: read on the worktree at `aa519a2927` (main plus the approved design). Paths without a prefix are under `apps/api/src/`. Line numbers are at that commit; re-check them at dispatch.
---

# Backup at scale: API parts

This plan covers the four API parts of the scale design: **W08c** (hashed GC live set), **W08a1**
(API `ManifestSource` and the readers that must not break on v4), **W08a2** (hydration, grants,
capability and the flag-gated write offer) and **W02b-2** (seeding plan W02b tasks 4 and 5 on the
new structures, sub-issue #14070). Every name, format and limit comes from the contracts doc (S0);
"S0 §n" points there. Where a task depends on a decision the design left open, S0 is the authority.

Rigor: W08c and W08a1 change what GC deletes and what attestation decides. They get the full
treatment: characterization first, test first, one independent review, the full API unit suite and
the GC integration suites before the PR. W08a2 adds a column and touches delivery gates; it gets
the same, plus the tenancy contract suites. W02b-2 is inert (no v4 or checkpoint data exists in
production yet) but sits in GC and reconcile, so it follows the same order.

Test commands follow `docs/agents/testing.md`: scoped runs as `cd apps/api && npx vitest run <path>`
(never `pnpm --filter ... -- --run`); integration suites run under CI's **Integration Tests** job
only (`*.integration.test.ts` need the test stack); a stacked PR runs no CI until
`gh workflow run CI --ref <branch>`.

---

## Part W08c: hashed GC live set

### Scope

Replace the per-unit `Set<string>` that the GC mark phase builds (`jobs/backupRetention.ts:1843-1976`)
with a `LiveKeySet` whose default implementation is the sorted salted 64-bit hash array of S0 §6,
charged 16 B per held key plus 24 B per pending batch entry. Fence keys merged into the unit are
charged too. The erasure-fence resolver keeps an exact string collector, but keeps only the keys it
persists (outside the snapshot's own prefix). The re-list skip fingerprint moves to the salted hash
in hashed mode. The previous exact `Set` stays available behind `BACKUP_GC_LIVE_SET_MODE=exact`.
A blocked unit gets a reasoned counter and an alert. No manifest format change: the part reads
single-object manifests exactly as today.

- **Live.** GC runs this code on the first retention run after deploy. The only switch is the mode
  env var.
- **Blast radius: highest in the program.** A live key that the set reports absent is a deleted
  backup object. A dead key reported present only keeps garbage.
- **Depends on:** S0 merged (§6 hashing rules). Nothing else.
- **Runs in parallel with:** H0, W08b1, H1, W02b-1. File-disjoint with all of them: H0, W08b1 and
  H1 are agent-only; W02b-1 touches `jobs/backupWorker.ts`, retention selection and base pins, not
  `jobs/backupRetention.ts` GC code (re-check W02b-1's file list at dispatch; if it edits
  `backupRetention.ts`, serialize).
- **Must not touch:** `services/backupManifestScanner.ts`, `services/backupSnapshotStorage.ts`,
  `services/backupRootedStorage.ts`, any reconcile, attestation or hydration file, the
  `openRootedObjectStream` call at `jobs/backupRetention.ts:1874` (W08a1 replaces it), and the
  reclaim order in `reclaimUnrooted` (`:2456-2490`, W08a1).

### Files

| File | Change |
|---|---|
| `apps/api/src/jobs/backupGcLiveSet.ts` | new: `LiveKeySet` interface, `ExactLiveKeySet`, `HashedLiveKeySet`, `ExternalRefCollector`, `resolveBackupGcLiveSetMode`, the per-run hasher |
| `apps/api/src/jobs/backupGcLiveSet.test.ts` | new: unit tests of the above |
| `apps/api/src/jobs/backupRetention.ts` | mark, fence, fingerprint and sweep call sites |
| `apps/api/src/jobs/backupRetention.test.ts` | budget test numbers; layout-guard test types |
| `apps/api/src/jobs/backupRetention.failClosed.test.ts` | new: every fail-closed path, run in both modes |
| `apps/api/src/jobs/backupRetention.liveSetDifferential.test.ts` | new: exact vs hashed decisions, forced collision, fault injection |
| `apps/api/src/jobs/backupRetention.liveSetScale.acceptance.test.ts` | replace the `ObservedSet` measurement |
| `apps/api/src/services/backupMetrics.ts`, `apps/api/src/routes/metrics.ts` | GC unit counter and its recorder wiring |
| `monitoring/rules/breeze-rules.yml`, `monitoring/rules/tests/breeze-backup-gc.test.yml` (new) | blocked-unit alert and its rule test |
| `apps/api/src/system/connections/internalEnvVars.ts`, `.env.example`, `docker-compose.yml`, `deploy/docker-compose.prod.yml`, `apps/docs/src/content/docs/deploy/environment.mdx` | `BACKUP_GC_LIVE_SET_MODE` |

### Fail-closed paths that exist today

Every row must still hold in both modes after W08c. "Test" is the existing proof; task 1 adds the
missing ones and runs every row in both modes.

| # | Path | Code | Existing test (`jobs/backupRetention.test.ts`) |
|---|---|---|---|
| F1 | Manifest open or stream error returns null; identity blocked, nothing deleted | `:1897-1905`, `:2515`, `:2530`, `:3583-3609` | `:2820`, `:3194` |
| F2 | Stream drops partway, or ends before the document does | scanner error into `:1897` | `:3312`, `:3329` |
| F3 | Invalid JSON; `files` not an array | `services/backupManifestScanner.ts:256-257` | `:3227`, `:3236` |
| F4 | Non-object entry, null entry, no `files` key, another snapshot's id | `:1778-1784`, `:1893-1896` | `:3437-3454` |
| F5 | Entry over `MANIFEST_ENTRY_MAX_CHARS` | scanner `limit` | `:3344` |
| F6 | Manifest over `MANIFEST_STREAM_MAX_BYTES` | `services/backupSnapshotStorage.ts:519-538` | `:3482` |
| F7 | A later manifest fails after an earlier one read cleanly | `:1859-1905` | `:3362` |
| F8 | System-state manifest fetch fails with anything but not-found | `:1936-1945` | `:3620` |
| F9 | System-state manifest parse failure | `:1947-1957` | none: add |
| F10 | System-state artifact marking over budget | `:1959-1972` | none: add |
| F11 | Live set over `BACKUP_GC_LIVE_SET_MAX_BYTES` | `:1852-1857` | `:3456` (numbers change, task 3) |
| F12 | Cross-root reference stops the identity for the run | `:1906`, `:3593-3603` | `:1318`, `:1346`, `:1376` |
| F13 | Per-group re-list failure stops the identity, keeps earlier deletes | `:2328-2332`, `:3573-3582` | `:1903`, `:2253` |
| F14 | Manifest changed or vanished between passes: group skipped | `:2424-2427`, `:2467-2470` | `:1860`, `:2184`, `:2201`, `:2217` |
| F15 | Manifest-less group gained a manifest or a fresh or unknown-age object | `:2440-2447` | `:1825`, `:1843` |
| F16 | Object with no last-modified never deleted; unknown-age manifest treated young | `:2420`, `:1669-1686` | `:2547`, `:925`, `:3151` |
| F17 | Pre-delete fence recheck drops newly fenced candidates | `:2379-2394` | `:1659` |
| F18 | Unresolved fence defers retired and orphan reclamation | `:2848-2856`, `:2880-2890` | `:1616`; `__tests__/integration/backupErasureFence.integration.test.ts` (cases not read) |
| F19 | Deferred mode: every listed manifest is a root (legacy helper, unresolved NULL rows, alias) | `:2508-2525` | `:2454`, `:2729`, `:3680`, `:3749`, `:4062` |
| F20 | Per-run delete cap and per-group candidate buffer | `:1287-1295`, `:2057-2093` | `:2858`, `:1946`, `:2000` |
| F21 | Failed-delete skip set excludes keys; manifest kept while a sibling is excluded | `:1987-1998`, `:2478-2489` | `:2044`, `:3973`; Redis absent: `:3883` |
| F22 | Manifest-last: the manifest goes only when every non-manifest non-live key is gone | `:2478-2489` | `:2268`, `:2283`, `:3943` |
| F23 | Root listing failure: retirement not confirmed swept | `:3573-3609` | `:1420` |
| F24 | A `backup_snapshots` row with NULL `config_id` blocks the run | not re-read | `:3055` |
| F25 | A row with an unreadable key root skips the identity | not re-read | `:1283` |
| F26 | Escaped and non-ASCII keys compared exactly | `:1829-1832` | `:3393` |
| F27 | Young orphan manifest and its `layout.json` are roots | `:1872-1873`, `:2527-2528` | `:3110`, `:2454` |

### Tasks

1. **Characterization net (no production change).** Create `jobs/backupRetention.failClosed.test.ts`
   with one case per row F1-F27, reusing the mock harness of `backupRetention.test.ts`
   (db `select` queue, storage mocks at `vi.mock('../services/backupSnapshotStorage')`). Add the
   missing F9 and F10 cases. Each case asserts both "deleted nothing it must keep" and the
   `blockedIdentities` / `skippedIdentities` count. Wrap the file in
   `describe.each(['exact'])`; task 2 adds `'hashed'`. Must be green on current code.
2. **`LiveKeySet` module, test first.** In `jobs/backupGcLiveSet.ts`:
   - `interface LiveKeySet { has(key: string): boolean; readonly size: number; readonly chargedBytes: number }`
     plus a builder side `add(key, groupId)`, `addExtra(key)`, `seal()`.
   - `ExactLiveKeySet` reproduces today exactly: `liveKeyCostBytes` (`backupRetention.ts:1810-1812`)
     and `ownedKeyCopy` (`:1830-1832`) move here unchanged.
   - `HashedLiveKeySet`: S0 §6 hash (`SHA-256(salt ‖ UTF-16LE(key))`, first 8 bytes big-endian),
     pending batch flushed by sort, dedupe and merge into a `BigUint64Array` at 1,048,576 entries
     and at `seal()`; charge 16 B per held hash and 24 B per pending entry; throws
     `BackupGcLiveSetBudgetError` (moved here and exported) past the budget.
   - `createGcRunHasher()` draws the 16-byte salt once; tests inject a hasher.
   - `resolveBackupGcLiveSetMode()`: `hashed` (default) or `exact`; anything else warns once and
     means `hashed`.
   Tests first: membership for every inserted key across flush boundaries; a key not inserted is
   absent unless a forced hasher collides; duplicate keys charged once; lone surrogates `'\uD800'`
   and `'\uDC00'` hash differently from `'�'`; budget throws at the exact byte; `size` and
   `chargedBytes` after merge. Then add `'hashed'` to task 1's `describe.each`.
3. **Mark builds into the set (`jobs/backupRetention.ts:1843-1976`).** `markLiveBackupObjects`
   takes a sink (`LiveKeySet` builder or `ExternalRefCollector`) instead of creating `new Set` at
   `:1848`; `addLive` (`:1852-1857`) calls the sink; every `return null` path (`:1904`, `:1944`,
   `:1956`, `:1971`) and the cross-root throw (`:1906`) are unchanged; returns the sealed set.
   Update the budget test at `backupRetention.test.ts:3456-3480`: in hashed mode use a budget below
   `16 × keys` (for example 50 keys and 700 bytes) and assert nothing deleted, then a budget that
   fits and assert the sweep; keep today's numbers for the exact-mode run. Observable: with a
   budget that holds, every sweep decision is identical to today's (task 6 proves it).
4. **Fingerprints on the run hasher.** `summarizeListingBySnapshotId` (`:1604-1625`) and
   `addKeyToFingerprint` (`:1519-1524`) take the run hasher: in hashed mode the lanes are the high
   and low 32-bit halves of the key's H64; in exact mode they stay today's unsalted SHA-256 lanes.
   `listStorageIdentityGroups` (`:2153-2160`) passes it through. Replace
   `fingerprintLiveKeysBySnapshotId(liveSet)` (`:1535-1548`, called at `:2517`, `:2532`) with
   fingerprints the set accumulates at merge time: a hash new to the unit adds its lanes to the
   fingerprint of its group (group id from `snapshotIdOfKey`, `:1577-1584`, held per pending
   entry; layout keys skipped as at `:1539`). `listedKeysProvablyAllLive` (`:1557-1566`) accepts
   `{ has(key): boolean }`, so the layout-guard tests at `backupRetention.test.ts:4283-4302` keep
   passing a `Set`. Test first: the gap-4 suite (`backupRetention.test.ts:2570-2729`) green in both
   modes; a forced collision between two live keys of one group makes the fingerprint unequal and
   the group is re-listed, never skipped on a wrong count.
5. **Fence keys charged; fence collector exact and small.** At `:2516` and `:2531` replace
   `liveSet.add(key)` with `addExtra`, charged under the same budget (the sum of
   `fencedRefs.liveKeys` and `fencedObjectKeysUnderRoot`, built at `:3419`). In
   `resolveErasureFencedReferences` (`:2829-2906`) the mark at `:2879` uses an
   `ExternalRefCollector` that keeps only keys outside `snapshots/<id>/` and not the bare key (the
   filter at `:2892-2893`), charging today's string cost for kept keys only. Persisted
   `recordFenceRefsResolved` input (`:2894`) is byte-identical to today. Tests first: a fenced
   manifest of 200 own-prefix keys and 3 external keys persists exactly the 3 (same as today);
   a fenced manifest whose own-prefix keys alone exceed today's budget now resolves instead of
   deferring (the one intended behaviour change, stated in the PR); extra keys past the unit
   budget block the unit (new F11b row in task 1's file).
6. **Differential, collision and fault-injection tests.** `jobs/backupRetention.liveSetDifferential.test.ts`:
   - Generated fixture (seeded PRNG): 3 storage identities, 40 snapshots each, rooted, retired,
     young and old orphans, manifest-less prefixes, shared keys across snapshots, non-ASCII and
     escaped keys, fenced ids, ages on both sides of grace and windows, a delete cap that binds.
     Run `sweepUnreferencedBackupObjects` in exact mode and in hashed mode with the real hasher;
     assert identical deleted-key lists (order included), identical `retiredSweptIds`, identical
     counters.
   - Forced collision: inject a hasher that maps one dead candidate key to the hash of a live key;
     assert the dead object is kept, everything else matches exact mode, and the next run with a
     fresh salt deletes it.
   - Fault injection: for 500 seeded runs, fail a random subset of manifest opens, mid-stream
     reads, re-lists and deletes; assert no key referenced by any rooted manifest is ever passed to
     `deleteBackupObjectKeys` in either mode.
7. **Blocked-unit telemetry and alert.** Give each blocked outcome a reason: `live_set_budget`,
   `manifest_unreadable`, `system_state_unreadable`, `cross_root`, `relist_failed`,
   `listing_failed`, `sweep_error`. Mark reports why it returned null (an internal
   `MarkFailure` value instead of bare `null`; `:2515`, `:2530` throw an error carrying the
   reason). Add `recordBackupGcUnit(outcome: 'swept' | 'blocked', reason)` to
   `services/backupMetrics.ts` and its recorder in `routes/metrics.ts:1324`
   (`breeze_backup_gc_units_total{outcome,reason}`), and replace the generic
   `captureException(error)` at `:3606` with a constant message per reason so repeat runs group
   (the precedent is the constant cross-root text at `:3617-3624`). Existing backup alert rules
   select `job=~"breeze-api.*"` (`monitoring/rules/breeze-rules.yml:517`); the new rule must
   select whichever job scrapes the retention worker. Add `BackupGcUnitBlocked` to
   `monitoring/rules/breeze-rules.yml` beside the backup rules (near `:517-537`) with a rules test.
   First step of the task: confirm whether the process that runs `backupSnapshotCleanup` serves
   `/metrics` (not verified, see below). If it does not, the alert is the Sentry issue only and the
   rule is not added; say so in the PR.
8. **Scale acceptance, env docs, re-run.** In `jobs/backupRetention.liveSetScale.acceptance.test.ts`
   remove `ObservedSet` and `vi.stubGlobal('Set', ...)` (`:170-185`, `:197`); read
   `chargedBytes` and `size` from a test hook that exposes the last unit's `LiveKeySet` stats
   (`__testing.lastMarkStats`); keep the heap samples. Pass thresholds: at LARGE (5 M keys) and
   BASE (2 M), `defaults.blockedIdentities === 0` at the default budget, charged peak ≤ 307 MiB
   (expected about 105 MiB at 5 M: 16 B × 5 M held plus 24 B × 1,048,576 pending), the measured
   heap delta at the second sample ≤ 384 MiB, `liveSetSize` as today (`:208`), and the orphan
   deleted. Register `BACKUP_GC_LIVE_SET_MODE` in `INTERNAL_ENV_VARS`
   (`system/connections/internalEnvVars.ts:121`, beside `BACKUP_GC_LIVE_SET_MAX_BYTES`), both
   Compose files (beside `docker-compose.yml:234`, `deploy/docker-compose.prod.yml:176`),
   `.env.example` (beside `:638`) and the environment docs; update the `.env.example` comment for
   the budget (it now holds about 25 M keys at 384 MiB). Re-run the acceptance file at full scale
   on a machine with the memory for it and attach the `reportSeedScale` lines to the PR.

### Parallel groups

- Group A (sequential, one file): 1 → 2 → 3 → 4 → 5.
- Group B (after 3): 6 (new test file) ∥ 7 (metrics, rules, constant messages) ∥ 8 (acceptance,
  env). 7 and 8 both touch `backupRetention.ts` only at the error sites and a test hook; land 7
  before 8 or rebase.

### Tenancy obligations

None. No table, column or migration. The env var needs the four registrations in task 8;
`config/envReadComposeCoverage.test.ts` and `system/connections/envInventory.test.ts` enforce them.

### Tests

- Unit (Test API): `jobs/backupGcLiveSet.test.ts`, `jobs/backupRetention.failClosed.test.ts`,
  `jobs/backupRetention.liveSetDifferential.test.ts`, `jobs/backupRetention.test.ts` (whole file),
  `services/backupMetrics` tests if present, `config/envReadComposeCoverage.test.ts`,
  `system/connections/envInventory.test.ts`.
- Rules: `promtool test rules monitoring/rules/tests/breeze-backup-gc.test.yml` (how CI runs rule
  tests is not verified; follow the existing `monitoring/rules/tests/*.test.yml` pattern).
- Integration (CI Integration Tests only), unchanged and green:
  `backupGcReclamation`, `backupGcKeyRoots`, `backupErasureFence`, `backupRetentionBlockers`,
  `backupRetentionDifferential`, `backupRetentionPins`, `backupRetentionRestorable` (all under
  `__tests__/integration/`).
- Acceptance (manual, gated by `BREEZE_BACKUP_ACCEPTANCE=1 BREEZE_BACKUP_SEED_SCALE=1`):
  `jobs/backupRetention.liveSetScale.acceptance.test.ts`, thresholds in task 8. A small run uses
  `BREEZE_BACKUP_SEED_BASE=2000 BREEZE_BACKUP_SEED_LARGE=5000`.

### Rollback

- Immediate: set `BACKUP_GC_LIVE_SET_MODE=exact` on the worker and restart it. The next run uses
  today's string set, today's budget charging and today's fingerprints.
- Full: revert the PR. Nothing is persisted in a new shape: the salt lives in memory for one run,
  fence refs are still persisted as strings, and no column or key changes.
- Data written while on: deletions are the same as exact mode would have made (task 6), except
  objects kept by a collision, which a later run deletes. The one behaviour change, fence
  resolution of large fenced manifests, persists the same external-key list exact mode would
  have persisted had it fit.

### Not verified

- Whether the worker process that runs retention serves Prometheus metrics (the backup recorder
  is installed at `routes/metrics.ts:1324`; which process imports it was not traced).
- The retention schedule, which sets the alert window.
- How CI runs `monitoring/rules/tests` (the directory exists; the runner was not read).
- The cases inside `__tests__/integration/backupErasureFence.integration.test.ts`.
- F24 and F25 code paths (tests were found by name; the code was not re-read).
- Whether any production unit is near 1.59 M live keys today (design section 9).

---

## Part W08a1: API `ManifestSource`; GC, reconcile and attestation read v4

### Scope

Add `services/backupManifestSource.ts`, the API side of S0 §5: classify the object at the manifest
key (S0 §1.5), pass a single-object manifest through byte for byte, and for a v4 root verify and
decode the segments into the logical stream. Move the three API readers that would mis-handle a v4
snapshot onto it: GC mark (and with it fence resolution), reconcile, and attestation verification.
Change GC reclaim so a v4 root is deleted before its segments (S0 §1.7). Hydration is W08a2.

- **Dark.** No v4 snapshot can exist until W08b2 writes one behind the W08a2 flag. On today's data
  every reader sees `single` and behaves byte-for-byte as before.
- **Blast radius: high.** GC mark and reclaim decide deletions; attestation decides `verified`.
- **Depends on:** W08c merged (both edit `markLiveBackupObjects` and the sweep). S0 merged. The
  shared vectors file of S0 §9 from W08b1 (if W08b1 has not merged, W08a1 creates the file and
  W08b1 rebases; say which in the PR).
- **Must not touch:** hydration (`services/backupSnapshotFileIndex.ts`), sessions, heartbeat,
  migrations, the agent.

### Files

| File | Change |
|---|---|
| `apps/api/src/services/backupManifestSource.ts` | new |
| `apps/api/src/services/backupManifestSource.test.ts` | new: unit tests and the shared vectors |
| `agent/internal/backup/testdata/manifest-v4-vectors.json` | read only (S0 §9) |
| `apps/api/src/jobs/backupRetention.ts` | mark at `:1874`; reclaim order `:2456-2490` |
| `apps/api/src/jobs/backupRetention.test.ts`, `jobs/backupRetention.failClosed.test.ts` | v4 cases |
| `apps/api/src/services/backupSnapshotReconcile.ts` (+ `.test.ts`) | read phase `:1225-1245` |
| `apps/api/src/services/backupAttestationVerify.ts` (+ test) | `checkManifestObject`, `verifySnapshotAttestation` |
| `apps/api/src/__tests__/integration/backupGcReclamation.integration.test.ts`, `backupSnapshotAttestation.integration.test.ts` | v4 cases |
| `apps/api/src/jobs/backupRetention.liveSetScale.acceptance.test.ts` | the 5 M manifest case over v4 |

### Tasks

1. **Old-reader characterization.** Build a v4 fixture writer in `backupManifestSource.test.ts`
   (test-only; it follows S0 §1 exactly). Pin today's behaviour on a v4 root as tests that later
   tasks flip: GC mark returns null and the unit is blocked (S0 §1.8 row 2); reconcile skips with
   `manifest-unreadable`; full-run attestation finishes `mismatch` / `manifest_unparseable`
   (`services/backupAttestationVerify.ts:213-216`); incremental attestation finishes `verified`
   without reading segments (`:203`). Also pin, for a single-object manifest, the exact byte
   stream each of the three readers consumes today (a spy on the open call) so task 2 can prove
   pass-through.
2. **`ManifestSource`, test first.** `openManifestSource(read, snapshotId, opts)` where `read` is
   `{ open(key, maxBytes): Promise<Readable> }` over logical keys (GC and reconcile pass
   `openRootedObjectStream` from `services/backupRootedStorage.ts:83`; attestation passes its
   `deps.openObject`). Behaviour per S0 §5:
   - read up to 1,048,577 bytes; if the object ended within 1,048,576 and parses with
     `formatVersion === 4`, it is a v4 root; otherwise replay the buffered bytes and continue the
     same stream as `single` (one GET, no re-open) under today's `MANIFEST_STREAM_MAX_BYTES`;
   - validate the root strictly (S0 §1.3), derive segment keys (S0 §1.2);
   - per part: open with `maxBytes = parts[i].bytes`, refuse a short or long object, hash stored
     bytes, decode with a manual gzip reader (10-byte header with FLG 0, `zlib.createInflateRaw`
     with output counted against `parts[i].decodedBytes`, 8-byte trailer checked with
     `zlib.crc32`, then require end of object). Do not use `createGunzip`: it accepts concatenated
     members, which S0 §1.4 forbids;
   - running SHA-256 and length of decoded bytes checked against the root before the logical
     stream ends; entry count checked by the caller's scan result (`scanned.entries`) through a
     `verifyEntries(n)` hook the source exposes;
   - errors are a `ManifestSourceError` with `kind` from S0 §5.
   Tests: every shared vector; `single` pass-through equals the raw object for a 3 MiB fixture;
   a root of exactly 1,048,576 bytes is classified, 1,048,577 is not; an over-limit root
   (`over_limit`) never fetches a part; a part digest mismatch is raised before any decoded byte
   of that part reaches the consumer.
3. **GC mark reads v4.** At `jobs/backupRetention.ts:1874` open through `ManifestSource`. Mark
   unconditionally as today: manifest key and layout key (`:1872-1873`); after a clean scan, for
   a v4 root also mark every segment key; call `verifyEntries`. Any `ManifestSourceError` is a mark
   failure with reason `manifest_unreadable` (W08c task 7). Fence resolution (`:2879`) gets this
   for free; segment keys sit under the snapshot's own prefix and are filtered out at
   `:2892-2893`. Tests first: flip task 1's GC case (a rooted v4 snapshot sweeps, its segments and
   data stay); a missing, short or altered segment blocks the unit and deletes nothing; a v4 root
   naming another id blocks; a rooted v4 group whose listing equals its live keys takes the gap-4
   skip (segments are in both fingerprints); add these rows to `backupRetention.failClosed.test.ts`
   in both modes.
4. **Root before segments in reclaim.** In `reclaimUnrooted` (`:2456-2490`) treat keys matching
   `snapshots/<id>/manifest-parts/<6 digits>-<64 hex>.bin` (a helper `isManifestPartKey(id, key)`
   beside `bareSnapshotKey`, `:1568-1570`) like the manifest in phase 1: not offered, not counted
   in `nonManifestNonLiveCount` (`:2461-2466`). The manifest-last rule (`:2478-2489`) is otherwise
   unchanged. Segments are left for a later run, which finds the group manifest-less and deletes
   them (retired: the remnant path at `:2476`; orphan: `sweepManifestless` after the manifest-less
   window). Tests first: a retired v4 snapshot loses its data objects, then its root, and keeps its
   segments in run 1; run 2 deletes the segments; `swept_at` is confirmed in run 3 only (`:2573-2576`);
   a delete failure on a data object keeps root and segments; in deferred mode (`:2508-2525`) a
   listed v4 root whose segments exist is a root and its segments are live.
5. **Reconcile reads through `ManifestSource`.** Replace the open at
   `services/backupSnapshotReconcile.ts:1227-1231` with `ManifestSource` and pass the logical
   stream to `manifestToCommandResult` (`:719`). For a v4 root add
   `manifestFormatVersion: 4` to the returned `metadata` (`:831-845`), per S0 §4.1. Any source
   error stays `manifest-unreadable` (`:1237-1245`). Tests first: flip task 1's reconcile case
   (a v4 manifest adopts with the same `filesBackedUp`, `referencedFiles` and inline index rule as
   its single-object twin, plus the metadata key); a missing segment is `manifest-unreadable`.
6. **Attestation verifies a v4 manifest.** In `checkManifestObject`
   (`services/backupAttestationVerify.ts:158-219`) keep hashing the stored object against the
   attested size and digest first, as today (`:201-202`). When the matched bytes classify as a v4
   root, verify every part and the logical document through `ManifestSource` (scan only for a full
   run, `:298`); incrementals now verify segments too (today `:203` returns at once). New outcomes
   map to: `manifest_root_invalid`, `manifest_part_size_mismatch`, `manifest_part_digest_mismatch`,
   `manifest_part_invalid` (decode), `manifest_logical_mismatch` (all `finish('mismatch', ...)`);
   `object_missing:manifest_part` and `fetch_failed:manifest_part` (retry); `over_limit` maps to
   retry `manifest_over_server_limit` like `:291`. The size gate at `:291` stays for the root.
   Tests first: flip task 1's two attestation cases (a valid v4 full run and incremental verify);
   one test per new reason; an altered segment never yields `verified`.
7. **Scale case over v4.** In `jobs/backupRetention.liveSetScale.acceptance.test.ts` change the
   "streams a seed checkpoint" case (`:78-109`): when the generated document exceeds P, wrap it as
   v4 with the test fixture writer and read it through `ManifestSource`; assert no object read is
   over 33 MiB, the logical digest verifies, and the scan returns `expected` entries with
   `coverageKind`. Replace the full-scale assertion `bytes <= limit` (`:108`) with: logical bytes
   above P are read as v4, at or below P as single. In the GC hand-off case, serve the successor
   as v4 at LARGE and assert the same `liveSetSize` plus its segment count.
8. **Integration.** `backupGcReclamation.integration.test.ts`: rooted v4 snapshot keeps root,
   segments and data; retired v4 snapshot reclaimed in the task 4 order against a real local
   provider; an interrupted run (delete of the root fails) leaves root and segments.
   `backupSnapshotAttestation.integration.test.ts`: a v4 snapshot verifies end to end; a segment
   rewritten after publish finishes `mismatch`.

### Parallel groups

- Task 2 first (the module). Then 3 → 4 (same function region) ∥ 5 (reconcile) ∥ 6 (attestation).
  Then 7 and 8.

### Tenancy obligations

None. No table, column or migration.

### Tests

- Unit: `services/backupManifestSource.test.ts`, `jobs/backupRetention.test.ts`,
  `jobs/backupRetention.failClosed.test.ts`, `jobs/backupRetention.liveSetDifferential.test.ts`
  (add one v4 snapshot to the generated fixture), `services/backupSnapshotReconcile.test.ts`,
  `services/backupAttestationVerify` tests.
- Integration (CI Integration Tests only): `backupGcReclamation`, `backupSnapshotAttestation`,
  plus every suite W08c lists, unchanged.
- Acceptance: `jobs/backupRetention.liveSetScale.acceptance.test.ts` at full scale (task 7);
  thresholds as W08c task 8 plus no object over 33 MiB read.

### Rollback

- Revert the PR **only while no v4 snapshot exists** (the W08a2 flag has never been `canary` or
  `on`). After that, reverting puts GC, reconcile and attestation back to the old-reader rows of
  S0 §1.8: GC blocks the unit (no data loss), reconcile refuses, attestation marks full v4 runs
  `mismatch` (a false integrity failure that blocks restores). Turn the flag off and leave W08a1 in.
- Data written while on: none of its own. Reclaim order leaves segments one run longer.

### Not verified

- Whether `zlib.crc32` is available in the pinned Node 22 build used by CI (it was added in the
  Node 22 line; check at dispatch, else use a small table CRC).
- Throughput of the manual gzip decode at 3 GB logical.
- Whether any other API code reads `snapshots/<id>/manifest.json` (a full grep for
  `backupSnapshotManifestKey(` callers was not done beyond the readers named in the design).

---

## Part W08a2: hydration over v4, grants, capability, flag-gated write offer

### Scope

Everything the API needs before a helper may write v4: the device capability (column, heartbeat
field, install boundary, export classification), hydration and index publish from a v4 manifest,
GET grants for segment keys in read and write sessions, snapshot metadata of the format, refusal
of v4 snapshots to helpers and recovery media that cannot read them, base selection that never
pins a v4 base for such a helper, and the `manifest_segments_v1` capability in write envelopes
behind `BACKUP_MANIFEST_SEGMENTS`.

- **Dark** until the flag is `canary` or `on`. With it `off` (default) no envelope offers v4, so no
  v4 snapshot is written; the column and heartbeat field are written but read only by gates that
  find no v4 snapshot.
- **Blast radius: high.** A migration on `devices`, delivery refusals, read grants and hydration.
- **Depends on:** W08a1 merged (readers first). S0.
- **Must not touch:** GC code in `jobs/backupRetention.ts`, reconcile, the agent.
- **Overlaps to schedule around:** W02b-1 edits base selection in `jobs/backupWorker.ts`
  (`:1254-1413`) and W03a adds the seed protocol heartbeat write in `routes/agents/heartbeat.ts`
  and `routes/agents/schemas.ts`. Land W08a2 after both, or rebase; do not run them in parallel.

### Files

| File | Change |
|---|---|
| `apps/api/migrations/<newest+1>-devices-backup-manifest-protocol.sql` | new column |
| `apps/api/src/db/schema/devices.ts` | `backupManifestProtocolVersion` beside `:375-376` |
| `apps/api/src/services/deviceInstallBoundary/handlers/deviceRow.ts` | reset list `:42-68` |
| `apps/api/src/routes/agents/enrollmentDeviceWrite.ts` | null at `:211-212` |
| `apps/api/src/services/tenantExportPolicyRegistry.ts` | `devices.included` at `:523` |
| `apps/api/src/routes/agents/schemas.ts`, `routes/agents/heartbeat.ts`, `services/backupHelperProtocols.ts`, `services/backupMetrics.ts`, `services/commandDeliveryRefusal.ts`, `services/commandDelivery.ts` | heartbeat field, column write, delivery context |
| `apps/api/src/services/backupManifestSegmentsFlag.ts` (+ test) | new, copy of `services/backupHypervCheckpointFlag.ts` |
| `apps/api/src/services/backupStorageWriteSessions.ts` | envelope capability `:249-284`, caller near `:676`; base segment GET `:905-913` |
| `apps/api/src/services/backupStorageSessions.ts` | read grant `:1203-1207`; key count `:921-923`; delivery refusal in `deliverBrokeredReadCommand` `:552-623` |
| `apps/api/src/services/backupResultPersistence.ts` | metadata normalization `:1552-1557` |
| `apps/api/src/services/backupAttestationVerify.ts` | record the format on verification |
| `apps/api/src/services/backupSnapshotFileIndex.ts` | hydration open, spool, digest handling |
| `apps/api/src/jobs/backupWorker.ts` | base eligibility `:1280-1322` |
| `apps/api/src/routes/backup/vault.ts` | vault sync refusal near `:332` |
| `apps/api/src/services/recoveryCapabilities.ts`, `routes/backup/bmr.ts:1499`, `routes/backup/bmrRecoveries.ts:681`, `services/backupObjectKey.ts:32` | recovery refusal |
| env registrations as in W08c task 8, for `BACKUP_MANIFEST_SEGMENTS` and `BACKUP_MANIFEST_SEGMENTS_ORG_IDS` | |

### Tasks

1. **Column and its registrations, test first.** Red first: extend
   `services/deviceInstallBoundary/deviceInstallBoundary.test.ts` expectations (its guard at `:65-67`
   fails for any `*ProtocolVersion` column missing from `INSTALL_BOUNDARY_RESET_COLUMNS`) and a
   schema assertion like `db/schema/backupSeedSeries.test.ts:60`
   (`devices.backupManifestProtocolVersion` nullable, no default). Then:
   - migration named to sort after the newest committed one. Today that is
     `2027-02-19-100200-backup-seed-series-indexes.sql`, so
     `2027-02-19-100300-devices-backup-manifest-protocol.sql`; re-check with
     `ls apps/api/migrations/*.sql | tail -3` at dispatch and before merge (a newer migration
     merged first poisons the queue). Body copies
     `2027-02-19-100100-devices-backup-seed-protocol.sql`: `SET LOCAL lock_timeout = '5s';`
     then `ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS backup_manifest_protocol_version integer;`
     No rows written, so no `breeze.scope` line; idempotent; no `BEGIN`/`COMMIT`;
   - Drizzle column in `db/schema/devices.ts` after `:376`;
   - `backupManifestProtocolVersion: null` in `INSTALL_BOUNDARY_RESET_COLUMNS`
     (`deviceRow.ts:42-68`) and in `enrollmentDeviceWrite.ts` beside `:212`;
   - `"backup_manifest_protocol_version"` appended to the `devices` `included` list
     (`tenantExportPolicyRegistry.ts:523`): a non-secret protocol integer, same class as its
     siblings;
   - `pnpm db:check-drift`.
2. **Heartbeat field and column write.** `backupManifestProtocolVersion:
   z.number().int().nullable().optional().catch(undefined)` beside `routes/agents/schemas.ts:341`;
   `manifestProtocolColumnWrite` in `services/backupHelperProtocols.ts` with the
   `hypervCheckpointProtocolColumnWrite` contract (`:76-79`, S0 §4.2); the write beside
   `routes/agents/heartbeat.ts:1371-1373`; a `['manifest_segments', 'backupManifestProtocolVersion']`
   row in `BACKUP_HELPER_CAPABILITY_FIELDS` (`:535-549`) and `'manifest_segments'` in
   `BackupHelperCapability` (`services/backupMetrics.ts:128`); the delivery context field
   `reportedBackupManifestProtocolVersion` beside `heartbeat.ts:2573-2575`,
   `services/commandDeliveryRefusal.ts:39,48` and `services/commandDelivery.ts:278-280`. Tests
   first, mirroring the Hyper-V capability tests: number 1 writes 1, 2 writes 0, null writes NULL,
   absent writes 0; a drop from 1 counts one regression.
3. **Flag and envelope capability.** `services/backupManifestSegmentsFlag.ts`:
   `resolveBackupManifestSegmentsSetting()` and `manifestSegmentsEnabledForOrg(orgId)` with the
   parsing and warnings of `services/backupHypervCheckpointFlag.ts`. `buildWriteEnvelope`
   (`services/backupStorageWriteSessions.ts:249-284`) takes `manifestSegments: boolean` and appends
   `'manifest_segments_v1'` to `capabilities` (`:277`) only when true; its caller (envelope build
   near `:676`) resolves it from the job's org. `STORAGE_WRITE_CAPABILITIES` (`:109`) is
   unchanged. Register both env names (internal env list near `system/connections/internalEnvVars.ts:127-128`,
   both Compose files, `.env.example`, env docs with the recovery media gate of S0 §8.3 and
   "leave it unset"). Tests first: `off` and unset never offer; `canary` offers only listed orgs;
   `on` offers all; a malformed org id warns and is ignored.
4. **Snapshot format metadata.** In `services/backupResultPersistence.ts` where
   `snapshotMetadata` is built (`:1552-1557`), keep `manifestFormatVersion` only when it is the
   number 4 and drop it otherwise (S0 §4.1). In `verifySnapshotAttestation`, when W08a1 found a v4
   root, write `metadata.manifestFormatVersion = 4` in the same `deps.finish` call if absent (one
   jsonb merge under the row lock the finish already takes; read that code before choosing). Tests
   first: a result with `metadata.manifestFormatVersion: 4` stores it; `"4"` or `5` is dropped; a
   v4 snapshot reported without it gains it on verification.
5. **Hydration over v4.** `HydrationDeps.openManifest` (`services/backupSnapshotFileIndex.ts:78-80`)
   keeps opening single objects. In `spoolManifestForHydration` (`:535-566`) open through
   `ManifestSource`; for `v4`, spool the **stored segments** (verified by digest as they arrive,
   one spool file in ordinal order, total ≤ the sum of `parts[i].bytes`) instead of the logical
   bytes, and decode from the spool in both passes (`validateSpooledManifest` `:573-666` and the
   second scan in `verifyOriginsAndWrite` `:866-882`, through `verifiedSpoolBytes` `:669-680`).
   This keeps the "no network inside the publish transaction" rule (`:531-534`) and keeps disk use
   near the compressed size. `manifestSha256` stays the **root** digest everywhere it is used today:
   `attestationRefusal` (`:188-206`), the attestation re-check (`:812`), `publishDeltaIndex`
   (`:894`) and `fileIndexManifestSha256` (`:907`), so `indexMatchesAttestation`
   (`services/backupRestoreIntegrity.ts:242-251`) and session revocation
   (`services/backupStorageSessions.ts:1192-1199`) are unchanged. Map source errors: `not_found`
   to `manifest_missing`, `too_large` and `over_limit` to `manifest_too_large`, `transport` to
   `provider_error`, every integrity kind to `manifest_invalid`. Tests first: a v4 snapshot
   hydrates to the same rows as its single-object twin; the stored `fileIndexManifestSha256` is
   the root digest; an altered segment fails `manifest_invalid` and leaves earlier rows.
6. **Segment GET grants.** Read session: at `services/backupStorageSessions.ts:1206` grant a key
   that is in `control` **or** matches the S0 §4.5 pattern under `snapshots/<snapshot.snapshotId>/`;
   add 512 to `authorizedKeyCount` (`:921-923`). Write session: at
   `services/backupStorageWriteSessions.ts:909` also allow a GET whose key matches the pattern
   under the base id taken from the session's control key (`:647`); still subject to
   `physicalKeyFits`. Tests first: the segment key of the session's own snapshot (read) or base
   (write) is granted for GET; the same shape under any other id, a 5-digit ordinal, uppercase
   hex, or a `.gz` suffix is refused; PUT of a base segment is refused.
7. **Never hand a v4 snapshot to a helper that cannot read it.**
   - Base selection: in the `eligible` condition (`jobs/backupWorker.ts:1280-1322`) add
     `(metadata->>'manifestFormatVersion') IS DISTINCT FROM '4'` when the device's stored
     `backup_manifest_protocol_version` is not 1 (S0 §4.4). An older single-object base is pinned
     when one is eligible.
   - Delivery: in `deliverBrokeredReadCommand` (`services/backupStorageSessions.ts:552-623`), after
     the existing helper gates (`:564-573`), resolve the snapshot once with
     `findSnapshotForIntegrity` (`:750-775`, reused by `gatePrivilegedRestore` so it is not read
     twice) and, when its metadata says v4, apply the effective capability (this beat's
     `reportedBackupManifestProtocolVersion`, else the stored column): NULL defers with
     `helper_unreported`; anything but 1 refuses `manifest_v4_helper_update_required`, recorded via
     `deps.recordDispatch`. Operator text in `services/backupWriteHelperGate.ts` beside `:140`.
   - Vault: `routes/backup/vault.ts` after `resolveVaultSyncSource` (`:332`) refuses 409 with the
     same code when the chosen snapshot is v4 and the vault device's stored capability is not 1.
   Tests first: each path refuses or defers on 0 and NULL and passes on 1; a single-object
   snapshot is never affected; base selection with a v4 newest and a single older base pins the
   older base.
8. **Recovery media refusal and integration.** `NegotiationInput`
   (`services/recoveryCapabilities.ts:10-19`) gains `manifestFormatVersion: number | null`;
   `negotiateRecoveryCapabilities` (`:90`) first refuses `client_manifest_segments_required`
   (new `NegotiationErrorCode`, `:26-32`, and message) when it is 4 and `clientCapabilities` lacks
   `snapshot-manifest-segments-v1` (constant beside `services/backupObjectKey.ts:32`); both call
   sites (`routes/backup/bmr.ts:1499`, `routes/backup/bmrRecoveries.ts:681`) pass the snapshot's
   metadata value. Integration: `tenant-export-policy` and `tenantExportErasureRoundtrip` (the
   column), `backupStorageSessions` (grants and the delivery refusal), `backupAttestedBase`
   (base exclusion), `backupIndexAttestationBinding` (root digest binding of a v4 index).

### Parallel groups

- Group A: 1 → 2 (2 needs the column).
- Group B, after 1: 3 ∥ 4 ∥ 5 ∥ 6 (disjoint files except `backupStorageSessions.ts` in 6 and 7).
- Group C, after 2: 7 (needs the delivery context field), then 8.

### Tenancy obligations

- Migration naming and body: task 1 (README rules 1-3; `pnpm db:check-drift`).
- Export policy: `devices` is in `CORE_ORG_CASCADE_DELETE_ORDER`, so the new column needs a
  `CORE_TENANT_EXPORT_POLICY` classification even though no table is added
  (`docs/agents/tenancy-rls.md`, the cascade row of the registration table): `included`. Enforced
  by `tenant-export-policy.integration.test.ts` and `tenantExportErasureRoundtrip.integration.test.ts`
  (Integration Tests only).
- Install boundary: `INSTALL_BOUNDARY_RESET_COLUMNS` (`deviceRow.ts:42-68`), enforced by
  `deviceInstallBoundary.test.ts:65-67` (Test API).
- No RLS, cascade-order, org-merge or device-move change: it is a column on an existing table.
- `backup_snapshots.metadata` is an existing jsonb column, already classified.

### Tests

- Unit: the files above, plus `services/backupStorageWriteSessions` and `backupStorageSessions`
  unit tests, `services/backupSnapshotFileIndex` tests, `services/recoveryCapabilities` tests,
  `routes/agents/heartbeat` tests, `deviceInstallBoundary.test.ts`,
  `config/envReadComposeCoverage.test.ts`, `system/connections/envInventory.test.ts`.
- Integration (CI only): `tenant-export-policy`, `tenantExportErasureRoundtrip`,
  `backupStorageSessions`, `backupAttestedBase`, `backupIndexAttestationBinding`,
  `backupSnapshotFileIndexResultRace`.
- Acceptance (manual, `BREEZE_BACKUP_ACCEPTANCE=1 BREEZE_BACKUP_SEED_SCALE=1`):
  `__tests__/integration/backupFileIndexMillionEntries.acceptance.integration.test.ts` (seed rows,
  `:319-325`) and `backupIndexDeltaPerf.acceptance.integration.test.ts` (delta, `:796`) with the
  seed pair served as v4. Thresholds from the design (section 8): full hydration of 2 M entries
  ≤ 30 min and a +100,000 successor ≤ 5 min on Postgres; peak spool bytes reported and ≤ the sum
  of stored segment sizes. Serving the pair as v4 needs an option in
  `__tests__/integration/helpers/backupSeedScale.ts` (not read in detail).

### Rollback

- Turn `BACKUP_MANIFEST_SEGMENTS` to `off`: no new v4 snapshot is written. Existing v4 snapshots
  stay readable because hydration, grants and refusals stay in.
- Revert the PR only while no v4 snapshot exists. After one exists, reverting removes the hydration
  path (v4 snapshots fail `manifest_invalid`), the grants (helpers cannot fetch segments) and the
  refusals (old helpers receive v4 snapshots and fail).
- The column is additive and nullable; a revert leaves it in place (never drop it in a revert).

### Not verified

- How recovery media report capabilities in practice, and whether they negotiate before touching
  the target disk (design section 9).
- Whether `vault_sync` goes through a delivery refresher (it is not in `BROKERED_READ_COMMAND_TYPES`,
  `services/backupStorageSessions.ts:126-130`); the route-level check covers dispatch from the UI
  route only.
- How hydration reads a snapshot on a local destination (the `openManifest` comment at
  `services/backupSnapshotFileIndex.ts:79` names a device upload).
- Whether `deps.finish` in attestation verification can take a metadata write in its transaction.
- Disk free space beside the data directory for the segment spool.
- Nothing open on the result marker: contracts 4.1a makes result bounding keep it at tiers 1 to 3
  (W08b2), reconcile sets it (W08a1 task 5), and task 4's attestation write-back is the backstop.
  The residual case (a helper that breaks 4.1a) is stated under "For the maintainer" in the
  contracts doc.
- The current line numbers in `jobs/backupWorker.ts` after W02b-1 lands.

---

## Part W02b-2: GC and reconcile for seed checkpoints (#14070)

### Scope

The seeding plan's W02b task 4 ("GC marks retained checkpoints like any retained snapshot; the
hand-off pair never loses a shared key"), task 5 (reconcile never adopts a `seed_checkpoint`
manifest or a `selection_complete` manifest of a series job) and the task-7 cases for them,
rebuilt on the hashed live set and `ManifestSource`. It also carries the failure classification of
contracts 4.6 (`disk_full`, `manifest_over_server_cap`), the only API change those agent-side
failures need; it is placed here because seed slices are the first runs that can end `disk_full`.

- **Inert.** No production snapshot has `coverage_kind` set until seeding ships.
- **Blast radius: medium.** GC root selection (expected unchanged) and reconcile adoption.
- **Depends on:** W08c and W08a1 merged; W02b-1 merged (its retention rules decide when a
  checkpoint row is retired, which the hand-off test needs).
- **Must not touch:** retention selection and base pins (W02b-1), hydration, sessions, the agent.

### Files

| File | Change |
|---|---|
| `apps/api/src/jobs/backupRetention.test.ts`, `jobs/backupRetention.liveSetDifferential.test.ts` | checkpoint root-set cases |
| `apps/api/src/services/backupSnapshotReconcile.ts` (+ `.test.ts`) | fields, skip reasons, job series |
| `apps/api/src/__tests__/integration/backupGcReclamation.integration.test.ts` | hand-off and orphan cases |
| `apps/api/src/jobs/backupRetention.liveSetScale.acceptance.test.ts` | re-run only |
| `packages/shared/src/utils/backupFailureCategory.ts` (+ `.test.ts`), `apps/web/src/locales/*/backup.json` (all eight locales) | failure classification (task 7) |

### Tasks

1. **GC root set: characterization.** `loadIdentityGcState` (`jobs/backupRetention.ts:2644-2725`)
   selects every `backup_snapshots` row of the identity with no `coverage_kind` filter, so a
   checkpoint row is already a root. Pin it: a `seed_checkpoint` row (pending, then dropped by the
   series before retirement) is marked like any row in both live-set modes; its files are kept
   while its row exists. Expected green with no code change; if red, stop and report.
2. **Hand-off pair, test first.** Fixture: checkpoint C and successor S share 95 % of keys (S
   references C's objects); S served as v4. Cases: both rows retained, nothing shared is deleted;
   C retired by W02b-1's rule while S retained, C's shared keys stay live through S, C's own
   unreferenced keys are reclaimed, then C's root, then (next run) C's segments if C was v4; both
   modes; plus one generated variant in the differential file.
3. **Reconcile reads `coverageKind`.** Add `'coverageKind'` to `RECONCILE_MANIFEST_FIELDS`
   (`services/backupSnapshotReconcile.ts:300-313`) and
   `coverageKind: z.enum(['seed_checkpoint', 'selection_complete']).optional().catch(undefined)` to
   `reconcileManifestFieldsSchema` (`:315-330`); carry it out of `manifestToCommandResult`
   alongside `fields` without putting it on the result. The scan runs on `ManifestSource`'s logical
   stream (W08a1 task 5). Test first: a v4 and a single-object manifest both report it.
4. **Reconcile refusals.** Two `ReconcileSkipReason` values (`:162-204`): `seed-checkpoint` (the
   manifest says `seed_checkpoint`) and `seed-series-job` (`selection_complete` and the claiming or
   matched job has `seed_series_id`). Add `seedSeriesId` to the claimed-job select (near
   `:570-580`) and to `loadUnattributedJobs` (`:653-660`, `AdoptableJob` at `:282-288`), carry it on
   the `adoptable` entries (`:1021-1025`, `:1124-1131`), and check both reasons after the base
   checks (`:1276`, `:1285`) and before `applyBackupCommandResultToJob` (`:1305-1312`), so nothing
   is submitted. Tests first: each refusal leaves the job untouched and no snapshot row; a
   `selection_complete` manifest of a non-series job adopts as today; dry run reports the reason.
5. **Lost checkpoint result ages out.** Integration in `backupGcReclamation.integration.test.ts`:
   a checkpoint manifest with no row is a young orphan root inside the orphan window (`:2527-2528`)
   and is reclaimed once older (via `reclaimUnrooted`, root before segments); reconcile run in
   between reports `seed-checkpoint` and adopts nothing.
6. **Scale re-run.** Re-run the GC hand-off acceptance at BASE and LARGE with C and S as checkpoint
   and successor rows; thresholds as W08c task 8.
7. **Failure classification (contracts 4.6), test first.** Rows first in the binding corpus
   `packages/shared/src/utils/backupFailureCategory.test.ts` (its header, `:11-12`, requires a row
   per new message): `disk_full: ...` text that also quotes "no space left on device" is
   `device_disk_low`, not `storage`; `manifest_over_server_cap: ...` is `configuration`. Then add
   `'device_disk_low'` to `BACKUP_FAILURE_CATEGORIES` (`:16-26`), a `RULES` entry for
   `/\bdisk_full: /` placed before the `storage` rule (`:78-80`, beside the `staging_volume_low`
   precedent at `:53-61`), `manifest_over_server_cap` in the `configuration` pattern (`:94-96`),
   and a `device_disk_low` label and hint in every `apps/web/src/locales/*/backup.json` (eight
   locales, beside `staging_volume_low` at `:1280` in each). Check for any exhaustive switch or
   record over the category type in `apps/web` and `apps/api` (not grepped).

8. **Carried over from the review of W02b-1 (#14072): two retention leaks, storage only, to close before any
   writer ships (W03a, W04c).** Both are in `services/backupSeedRetention.ts` (`predecessorRetentionReason` and
   the closed-series rule) as merged by #14072; re-read the lines, they are not cited here.
   a. One checkpoint that can never be released blocks every later predecessor of its series for good. The
      in-order rule (`olderCheckpoint`) does not ask why the older row is still there: an index that never
      reaches `complete`, a malformed successor `seed_result`, or a permanent `indexMismatch` or `indexTimeout`
      on ordinal k now strands k+1 to N-1 as well, and the block survives the series closing. Fix:
      `olderCheckpoint` blocks only while the older row is held by a pin or legal hold; otherwise the predecessor
      is compared against its nearest surviving promoted successor, with the drop counts of the intermediate
      jobs summed. Tests first: ordinal 1 with a permanently incomplete index; ordinal 1 with a permanent
      mismatch; a pinned ordinal 1 still holds 2.
   b. A predecessor is stranded when its series' base leaves by another rule. A superseded series' base
      (ordinal N) is released by a later restorable snapshot or by `retentionDays`; N-1 then has no successor
      and returns `notDue` forever. Likewise when a completed series' `selection_complete` base is retired by
      ordinary retention. Fix: once a series is closed or absent, the later-snapshot and `retentionDays` rules
      release every checkpoint of that series, not only the last, pins and holds excepted. Tests first: a
      superseded base released before N-1; a completed series whose base is retired while a predecessor remains.
   c. Measure the predecessor/successor index comparison (15 s statement timeout, under the row locks) on the
      2 M seed-pair fixture. If it times out, the release rule never fires at the scale this feature targets;
      report the number and stop for the maintainer before changing the rule or the bound.
   The comparison's unit is manifest ENTRIES (directories and symlinks included, duplicates counted), matching
   `FilesBackedUp = len(snapshot.Files)` today. The helper's four `seedFiles*` counts must use the same unit
   (agent plan, W04b).

### Parallel groups

- 1 → 2 (GC, same files). 3 → 4 (reconcile). The two chains are disjoint. 5 after 2 and 4. 6 last.
  7 is independent of all others (shared and web files only).

### Tenancy obligations

None. No table or column.

### Tests

- Unit: `jobs/backupRetention.test.ts`, `jobs/backupRetention.failClosed.test.ts`,
  `jobs/backupRetention.liveSetDifferential.test.ts`, `services/backupSnapshotReconcile.test.ts`,
  `packages/shared/src/utils/backupFailureCategory.test.ts`, and the web locale parity test if
  one exists (not checked).
- Integration (CI only): `backupGcReclamation` (new cases), `backupRetentionPins`,
  `backupAttestedBase` (unchanged, to catch interaction with W02b-1).
- Acceptance: `jobs/backupRetention.liveSetScale.acceptance.test.ts` (task 6).

### Rollback

Revert the PR. Reconcile then adopts checkpoint manifests again, which only matters once seeding
writes them; GC is unchanged by this part. No data written.

### Not verified

- W02b-1's final retirement rule for checkpoint rows (not merged; the hand-off fixture follows the
  seeding plan's wording).
- Where the agent writes `coverageKind` in the manifest (not in `agent/internal/backup/snapshot.go`
  today; the W00b fixture writes it).

---

## Part dependency table

| Part | Surface | Depends on | Parallel with | Dark/live |
|---|---|---|---|---|
| S0 | docs | none | none | n/a |
| W08c | API GC | S0 | H0, W08b1, H1, W02b-1 | live (mode env) |
| W08a1 | API readers | W08c, S0 (vectors from W08b1) | H2 | dark |
| W08a2 | API column, hydration, grants, gates, flag | W08a1; after W02b-1 and W03a (shared files) | H2 | dark until flag |
| W02b-2 | API GC tests, reconcile, failure classification (shared, web) | W08c, W08a1, W02b-1 | W08a2 (disjoint files; check reconcile is untouched by W08a2) | inert |
| W08b2 (agent, other plan) | agent writer | H2, W08a2 | none | dark until flag |

## Merge order

1. S0 (both docs).
2. W08c (with H0, W08b1, H1, W02b-1 in any order).
3. W08a1.
4. W02b-2 and W08a2 (either order; W08a2 after W02b-1 and W03a).
5. Agent writer W08b2 after W08a2. Recovery media with `snapshot-manifest-segments-v1` shipped.
6. Only then `BACKUP_MANIFEST_SEGMENTS=canary` for an own-tenant org.

Readers before writers: no step may be reverted after a v4 snapshot exists (W08a1, W08a2 and the
agent readers in W08b1).

## Where the design is wrong or contradicts the code

1. Design 3.3 says fence refs "go into the same structure" as the hashed set. They are persisted
   as strings and read back as strings (`jobs/backupRetention.ts:2866`, `:2870`, `:2892-2895`), so
   resolution needs an exact collector. W08c task 5 keeps one and charges the merged keys.
2. Design 3.3 does not mention the re-list skip fingerprint, which iterates the string live set
   (`fingerprintLiveKeysBySnapshotId`, `jobs/backupRetention.ts:1535-1548`, used at `:2517`,
   `:2532`) and hashes listed keys (`:1519-1524`, `:1620`). A hashed set cannot be iterated as
   strings. W08c task 4 and S0 §6 define the replacement.
3. Design 3.3 says the budget is "charged 16 B per live key" but fence keys are added to the set
   uncharged today (`jobs/backupRetention.ts:2516`, `:2531`). S0 §6 and W08c task 5 charge them.
4. Design 3.2 says segment keys "must be added from the verified root" to broker grants. Read
   grants are built at session mint and checked against `session.controlKeys`
   (`services/backupStorageSessions.ts:921-923`, `:1203-1207`); write GETs against
   `controlKeys` (`services/backupStorageWriteSessions.ts:647`, `:905-909`). Building them from the
   root would need a storage read during delivery. S0 §4.5 grants by key shape instead.
5. The design defines root-before-segments deletion for vault only. API GC's manifest-last rule
   (`jobs/backupRetention.ts:2478-2489`) would delete a retired v4 snapshot's segments before its
   root, and a root left without segments then blocks the identity forever in deferred mode
   (`:2508-2515`). W08a1 task 4 changes this.
6. Design section 9 lists as not verified that the API records a run with no `files` key. It does:
   `files` is optional (`routes/backup/resultSchemas.ts:47`), index rows are rewritten only when
   `result.snapshot?.files` is present (`services/backupResultPersistence.ts:1808`) and
   `fileCount` falls back to `filesBackedUp` (`:1596`). Hydration of such a run is on demand, not
   eager: `snapshotIndexHydrationReason` returns null above `EAGER_HYDRATION_MAX_ENTRIES`
   (250,000, `:901`, `:926`).
7. Design 7/8 (W08c) asks for the acceptance measurement at 5 M; the existing test measures by
   subclassing the global `Set` (`jobs/backupRetention.liveSetScale.acceptance.test.ts:170-185`,
   `:197`) and the unit budget test assumes string charging (`jobs/backupRetention.test.ts:3456-3480`).
   Both must change with W08c (tasks 3 and 8); the design does not say so.
8. Design 2.2/H0 describes the over-cap result as omitting `files`. Today the agent sends
   `files: []` (present) with the "omitted" note (`agent/cmd/breeze-backup/result_bounds.go:592-618`).
   Only the spilled-run result of H0 omits the key (S0 §7). Not an error in the design's target
   behaviour, but the present-day description is inexact.
9. Design 3.2 lists vault sync and recovery among v4 readers that need grants. Recovery downloads
   already allow every key under the snapshot's own prefix
   (`services/recoveryDownloadService.ts:353-356`), so no grant change is needed there; only read
   sessions and write sessions need one.
10. Design 7 cites `markLiveBackupObjects` at `backupRetention.ts:1820-1975`; it is at `:1843-1976`.
    Other citations checked matched within a few lines.
