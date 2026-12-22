# Disk Space Over Time W01a — Schema and Tenancy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the two tables that hold per-volume history, with tenant isolation and every cascade
registration, and no behavior.

**Architecture:** `device_volumes` is a durable catalog (one row per device and volume);
`device_volume_usage_daily` is an insert-only history (one row per volume per UTC day). Both carry a
denormalized `org_id` with forced RLS and a composite FK to `devices(id, org_id)` that restamps and deletes
by database cascade. Nothing writes to them in this wave.

**Tech stack:** PostgreSQL (hand-written SQL migration), Drizzle schema, Vitest unit and integration
suites.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` §6.1, §6.2.
**Index and contracts:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md` (C1).
**Read before starting:** `docs/agents/tenancy-rls.md`, `apps/api/migrations/README.md`,
`docs/agents/testing.md`.

## Global Constraints

- Table and column names, types, keys and indexes are exactly those in index contract C1.
- RLS is enabled and forced, with policies, in the migration that creates each table. Policy
  `public.breeze_has_org_access(org_id)`. No app-layer-only isolation.
- Composite FK `(device_id, org_id) → devices(id, org_id)` is `ON UPDATE CASCADE ON DELETE CASCADE
  DEFERRABLE INITIALLY IMMEDIATE` on both tables, declared in Drizzle and in SQL.
- The migration is idempotent, has no inner `BEGIN`/`COMMIT`, writes no rows, and its name sorts after
  the newest migration on `origin/main`.
- Never `drizzle-kit generate` or `push`.
- No column is `json`, `jsonb` or `bytea`.

## Review Focus

Conditions the spec implies that the contract suites do not exercise for these tables by themselves.
Each is pinned by a test in Task 1.

1. **A device moves to another org while it has history.** Every catalog and history row for that device
   carries the new `org_id` afterwards, with no app-level update.
2. **An org merge runs with constraints deferred.** `SET CONSTRAINTS ALL DEFERRED` followed by
   re-pointing `devices.org_id` commits without error.
3. **A volume's catalog row is deleted.** Its history rows go with it.
4. **A device is deleted while it has history.** Both tables are emptied for that device.
5. **A second row for the same volume and day is inserted.** It is rejected by the primary key, which is
   what makes the W01b insert safe to retry.

## File structure

| File | Responsibility |
|---|---|
| `apps/api/migrations/2027-02-03-110000-device-volume-history.sql` (create; re-check the name) | Both tables, FKs, indexes, RLS, grants |
| `apps/api/src/db/schema/deviceVolumes.ts` (create) | Drizzle tables `deviceVolumes`, `deviceVolumeUsageDaily` |
| `apps/api/src/db/schema/index.ts` (modify) | Export the new file |
| `apps/api/src/__tests__/integration/deviceVolumeHistoryTenancy.integration.test.ts` (create) | The tenancy contract for these two tables |
| `apps/api/src/services/tenantCascade.ts`, `orgMergeRegistry.ts`, `tenantExportPolicyRegistry.ts`, `deviceCascadeTables.ts`, `deviceInstallBoundary/classification.ts`, `apps/api/src/routes/devices/core.ts` (modify) | Registrations |

---

### Task 1: Tables, RLS and the tenancy contract test

**Files:**
- Create: `apps/api/src/__tests__/integration/deviceVolumeHistoryTenancy.integration.test.ts`
- Create: `apps/api/migrations/2027-02-03-110000-device-volume-history.sql`
- Create: `apps/api/src/db/schema/deviceVolumes.ts`
- Modify: `apps/api/src/db/schema/index.ts` (add `export * from './deviceVolumes';` beside `./oemUpdates`)

**Interfaces:**
- Consumes: nothing.
- Produces: Drizzle exports `deviceVolumes` and `deviceVolumeUsageDaily` with the properties in C1.
  Constraint names: `device_volumes_device_org_fk`, `device_volumes_device_key_uq`,
  `device_volumes_org_idx`, `device_volume_usage_daily_pkey`, `device_volume_usage_daily_device_org_fk`,
  `device_volume_usage_daily_volume_device_fk`, `device_volume_usage_daily_sample_day_idx`.
  As shipped (#13090) the history table's volume key is `device_volume_usage_daily_volume_device_fk
  (volume_id, device_id) → device_volumes(id, device_id)` (`ON UPDATE NO ACTION ON DELETE CASCADE
  DEFERRABLE INITIALLY IMMEDIATE`), not a key on `volume_id` alone, with its target unique index
  `device_volumes_id_device_uq (id, device_id)`; the migration also adds
  `device_volume_usage_daily_device_idx (device_id)` and `device_volume_usage_daily_org_idx (org_id)`.

- [ ] **Step 1: Confirm the migration name.** Run `git fetch origin main && ls apps/api/migrations | sort | tail -3`.
  The new file must sort after the last name printed. If `2027-02-03-100000-…` does not, pick the next
  free `YYYY-MM-DD-HHMMSS` after it and use that name everywhere below.

- [ ] **Step 2: Write the failing integration test.** Model the file on
  `apps/api/src/__tests__/integration/oemUpdateStatusRls.integration.test.ts` (same helpers for creating
  two orgs, a device in each, and running statements as `breeze_app` under an org context). Tests, by
  name, with their assertions:

  - `both tables have RLS enabled and forced`: `pg_class.relrowsecurity` and `relforcerowsecurity` are
    true for `device_volumes` and `device_volume_usage_daily`.
  - `device-org FKs cascade and are deferrable, initially immediate`: for both constraint names,
    `pg_constraint` has `condeferrable = true`, `condeferred = false`, `confupdtype = 'c'`,
    `confdeltype = 'c'`.
  - `an org cannot read, update or delete another org's rows`: under org A's context, `SELECT`,
    `UPDATE … RETURNING` and `DELETE … RETURNING` against org B's catalog row and history row each
    return zero rows, and org B's rows are unchanged afterwards.
  - `an org cannot insert a row stamped with another org`: inserting into each table with org B's
    `org_id` under org A's context fails with SQLSTATE `42501`.
  - `a row whose org does not match its device is rejected`: in system scope, inserting a catalog row
    with device A's id and org B's id fails with a foreign-key violation (assert with
    `isPgForeignKeyViolation`).
  - `moving a device restamps catalog and history` (Review Focus 1): in system scope,
    `UPDATE devices SET org_id = <B> WHERE id = <device>`; then every row in both tables for that device
    has `org_id = <B>`.
  - `the move commits with constraints deferred` (Review Focus 2): the same update inside a transaction
    that first runs `SET CONSTRAINTS ALL DEFERRED` commits.
  - `deleting a volume deletes its history` (Review Focus 3).
  - `deleting a device deletes its volumes and history` (Review Focus 4).
  - `a second row for the same volume and day is rejected` (Review Focus 5): unique violation `23505`;
    and `INSERT … ON CONFLICT (volume_id, sample_day) DO NOTHING` inserts nothing and does not raise.
  - `a device cannot have two volumes with one key`: unique violation `23505` on
    `(device_id, volume_key)`.

- [ ] **Step 3: Run it and see it fail.**
  Bring up the private stack once: `pnpm test-stack up`. A fresh stack can deadlock if several
  integration files start at once, so run this one file alone first:
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceVolumeHistoryTenancy.integration.test.ts`
  Expected: FAIL, `relation "device_volumes" does not exist`.

- [ ] **Step 4: Write the migration.** Follow
  `apps/api/migrations/2027-01-22-140000-device-oem-update-status.sql` statement for statement (the
  `DO $$ … IF NOT EXISTS (SELECT 1 FROM pg_constraint …)` guard for each FK, `CREATE … IF NOT EXISTS` for
  tables and indexes, `DROP POLICY IF EXISTS` then `CREATE POLICY` for the four
  `breeze_org_isolation_{select,insert,update,delete}` policies, `ENABLE` and `FORCE ROW LEVEL SECURITY`,
  `GRANT SELECT, INSERT, UPDATE, DELETE … TO breeze_app`). Create `device_volumes` first. Columns and
  types from C1; `org_id` also references `organizations(id)`; `(volume_id, device_id)`
  references `device_volumes(id, device_id) ON DELETE CASCADE` (as shipped; see Interfaces above). A header comment states the spec path, that the file writes no
  rows, and why there is no partitioning (spec §6.4).

- [ ] **Step 5: Write the Drizzle schema** in `apps/api/src/db/schema/deviceVolumes.ts`, mirroring how
  `apps/api/src/db/schema/oemUpdates.ts` declares its composite `foreignKey({ columns, foreignColumns,
  name }).onUpdate('cascade').onDelete('cascade')`. Dates are `date(…, { mode: 'string' })`; the three
  byte columns are `bigint(…, { mode: 'number' })`; the history primary key is
  `primaryKey({ columns: [table.volumeId, table.sampleDay] })`. Export from the barrel.

- [ ] **Step 6: Apply and check drift.**
  Run: `pnpm db:migrate && pnpm db:check-drift` (with `DATABASE_URL` pointing at the test stack).
  Expected: migration applied; drift check reports no differences. Run the migration a second time and
  confirm it is a no-op (idempotent).

- [ ] **Step 7: Run the test and see it pass.** Same command as Step 3. Expected: all tests PASS.

- [ ] **Step 8: Commit.**
  ```bash
  git add apps/api/migrations/2027-02-03-110000-device-volume-history.sql apps/api/src/db/schema/deviceVolumes.ts apps/api/src/db/schema/index.ts apps/api/src/__tests__/integration/deviceVolumeHistoryTenancy.integration.test.ts
  git commit -m "feat(api): device volume catalog and daily usage tables with RLS"
  ```

### Task 2: Cascade, merge, export, move and install-boundary registrations

A new `org_id` table is not done until it is registered. Code review has missed this every time; the
contract tests have caught it every time. Add, run, do not judge.

**Files (modify):**
- `apps/api/src/services/tenantCascade.ts` — `CORE_ORG_CASCADE_DELETE_ORDER`
- `apps/api/src/services/orgMergeRegistry.ts`
- `apps/api/src/services/tenantExportPolicyRegistry.ts` — `CORE_TENANT_EXPORT_POLICY`
- `apps/api/src/services/deviceCascadeTables.ts` — `CORE_DEVICE_CASCADE_DELETE_TABLES`
- `apps/api/src/routes/devices/core.ts` — `CORE_DEVICE_ORG_DENORMALIZED_TABLES` and
  `DEVICE_ORG_FK_CASCADE_TABLES`
- `apps/api/src/services/deviceInstallBoundary/classification.ts` — `INSTALL_BOUNDARY_CLASSIFICATION`

**Interfaces:**
- Consumes: the tables from Task 1.
- Produces: both tables present in every registry above. Org-move disposition: database restamp.
  Merge policy: `repoint`. Install-boundary class: `history`.

- [ ] **Step 1: See the unit contract tests fail.** They read the Drizzle schema, so they are already red
  after Task 1.
  Run: `cd apps/api && npx vitest run src/routes/devices/cascadeDelete.test.ts src/routes/devices/moveOrg.coverage.test.ts src/services/orgMerge.test.ts`
  (locate each by name with `rg --files apps/api/src | rg 'cascadeDelete.test|moveOrg.coverage.test|orgMerge.test'`
  if a path differs). Expected: FAIL, each naming `device_volumes` and/or `device_volume_usage_daily`.
  Record which test named which table.

- [ ] **Step 2: Register in each list.** For every list, find where `device_oem_update_status` appears
  (`rg -n "device_oem_update_status" apps/api/src --glob '!db/schema/**'`) and add both new tables in the
  same lists, following each list's own ordering rule:
  - `CORE_ORG_CASCADE_DELETE_ORDER`: alphabetical by `localeCompare`, and FK children before parents.
    `device_volume_usage_daily` goes before `device_volumes`, and both before `devices`.
  - `orgMergeRegistry.ts`: policy `repoint` for both.
  - `CORE_TENANT_EXPORT_POLICY`: `tablePolicy("org_id", { included: [every column], reviewedIncluded: [],
    excludedSensitive: [], excludedOpen: [] })` for both. Every column is ordinary customer data.
  - `CORE_DEVICE_CASCADE_DELETE_TABLES`: both.
  - `CORE_DEVICE_ORG_DENORMALIZED_TABLES` and `DEVICE_ORG_FK_CASCADE_TABLES`: both, in both, with a
    comment that the composite FK's `ON UPDATE CASCADE` restamps them.
  - `INSTALL_BOUNDARY_CLASSIFICATION`: `device_volumes: history('volume catalog')` and
    `device_volume_usage_daily: history('per-volume usage history')`.
  If a test file keeps its own expected list (`routes/devices/moveOrg.test.ts`,
  `routes/devices/moveOrg.coverage.test.ts` name `device_oem_update_status`), add the new tables there in
  the same way the precedent was added.

- [ ] **Step 3: Run the unit contract tests and see them pass.** Same command as Step 1. Expected: PASS.

- [ ] **Step 4: Run the integration contract suites**, one file at a time against the test stack:
  ```bash
  cd apps/api
  for f in tenantCascade orgMergeRegistry tenant-export-policy tenantExportErasureRoundtrip installBoundaryContract orgLifecycleFoundations deviceVolumeHistoryTenancy; do
    npx vitest run --config vitest.integration.config.ts "src/__tests__/integration/$f.integration.test.ts" || echo "FAILED: $f"
  done
  DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
  ```
  Expected: every file passes and nothing prints `FAILED`. A "No test files found" line means the path is
  wrong and the suite did not run; find the file and run it. Fix any registration the suites name.

- [ ] **Step 5: Commit.**
  ```bash
  git add apps/api/src/services apps/api/src/routes/devices
  git commit -m "feat(api): register device volume tables in cascade, merge, export, move and install-boundary lists"
  ```

### Task 3: Pre-PR verification

- [ ] **Step 1: Whole API unit suite.** `pnpm --filter @breeze/api test --run`. Expected: PASS. Registry
  tests that only fail in the full run (a file-list test, a pinned-schema test) show up here; fix what
  they name.
- [ ] **Step 2: Typecheck.** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit; echo "exit=$?"`.
  Expected: `exit=0`. Do not pipe the output through `tail`.
- [ ] **Step 3: Migration checks.** `pnpm db:check-drift`; then repeat Task 1 Step 1 and rename the
  migration (file, header comment, any test that reads it by path) if a newer one has landed on main.
- [ ] **Step 4: Verify as `breeze_app`** per `docs/agents/tenancy-rls.md` step 6: connect as `breeze_app`
  with no context and confirm an insert into each table fails with
  `new row violates row-level security policy`.
- [ ] **Step 5: Tear down.** `pnpm test-stack down`.
- [ ] **Step 6: Open the PR.** Body: `Closes #<wave sub-issue>`; the PR template's Merge Danger section
  filled in (new tables, new migration, no behavior, no data written); the list of registries touched;
  the integration suites run and their result. If the branch is stacked on anything but `main`, dispatch
  CI by hand: `gh workflow run CI --ref <branch>`.
