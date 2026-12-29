# Printer Supplies W01a — Schema and Tenancy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create the four printer tables with forced RLS and every tenancy registration, and prove they
survive an org delete and an org merge.

**Architecture:** One idempotent migration adds `UNIQUE (id, org_id)` to `snmp_devices` and creates four
shape-1 tables whose composite foreign key `(snmp_device_id, org_id)` ties each row to its enrollment's
org. Drizzle mirrors the tables. Nothing reads or writes them yet.

**Tech Stack:** PostgreSQL, Drizzle ORM, Vitest integration config (real Postgres).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md` §5.2, §5.3, §9.
Index: [2026-12-03-printer-supplies.md](2026-12-03-printer-supplies.md).

## Global Constraints

- Rigor: high. New tenant tables. Read `docs/agents/tenancy-rls.md` and `apps/api/migrations/README.md` first.
- The foreign key column is `snmp_device_id`, never `device_id` (§5.2).
- All four tables: `org_id uuid NOT NULL REFERENCES organizations(id)` (no action), composite FK
  `(snmp_device_id, org_id) → snmp_devices(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE`.
  No `ON UPDATE CASCADE` (its action trigger is not deferrable and breaks org merge).
- No `id` columns, no jsonb. Primary keys are the natural keys in §5.3.
- Migration is idempotent, has no inner `BEGIN`/`COMMIT`, writes no rows, and its name sorts after the
  newest committed migration. Today that is `2027-02-02-160500-action-intents-wisp-report-owed-idx.sql`.
- `breeze_app` gets SELECT, INSERT, UPDATE, DELETE on all four tables.
- Never edit a shipped migration.

## Review Focus

- **A migration that waits forever on `snmp_devices`.** Adding the UNIQUE takes ACCESS EXCLUSIVE while
  polls write to that table. Expect a bounded wait and a clean failure, not a hung deploy. Pinned by
  Task 1 step 3 (`lock_timeout`).
- **Re-running the migration.** A second apply must be a no-op. Pinned by Task 1 step 6.
- **An org merge where both orgs hold the same printer IP.** Expect the merge to finish and both
  enrollments to keep their printer rows. Pinned by Task 3.
- **A row whose org differs from its enrollment's org.** Expect the database to refuse it. Pinned by
  Task 1 test `refuses a printer row in a different org from its enrollment`.
- **Deleting an enrollment.** Expect all four tables' rows to go with it. Pinned by Task 1 test
  `deleting the enrollment removes its printer rows`.

---

### Task 1: Migration, Drizzle schema, and the tenancy test

**Files:**
- Create: `apps/api/migrations/2027-02-03-100000-network-printers.sql`
- Create: `apps/api/src/db/schema/networkPrinters.ts`
- Modify: `apps/api/src/db/schema/snmp.ts` (add a third-argument block to `snmpDevices`, line 26)
- Modify: `apps/api/src/db/schema/index.ts` (add `export * from './networkPrinters';` after line 63)
- Test: `apps/api/src/__tests__/integration/networkPrintersTenancy.integration.test.ts`

**Interfaces:**
- Produces: Drizzle tables `networkPrinters`, `networkPrinterSupplies`, `networkPrinterDailyReadings`,
  `networkPrinterSupplyDailyReadings`; constraint `snmp_devices_id_org_uq`.

Names the migration and the schema must agree on:

| Table | Primary key | Composite FK name | Index |
|---|---|---|---|
| `network_printers` | `(snmp_device_id)` | `network_printers_snmp_device_org_fk` | `network_printers_org_id_idx (org_id)` |
| `network_printer_supplies` | `(snmp_device_id, supply_instance)` | `network_printer_supplies_snmp_device_org_fk` | `network_printer_supplies_org_id_idx (org_id)` |
| `network_printer_daily_readings` | `(snmp_device_id, reading_date)` | `network_printer_daily_readings_snmp_device_org_fk` | `network_printer_daily_readings_org_date_idx (org_id, reading_date)` |
| `network_printer_supply_daily_readings` | `(snmp_device_id, supply_instance, reading_date)` | `network_printer_supply_daily_readings_snmp_device_org_fk` | `network_printer_supply_daily_readings_org_date_idx (org_id, reading_date)` |

Columns and types are exactly §5.3. `life_count` is `bigint`; in Drizzle use `bigint('life_count', { mode: 'number' })`.
Timestamps are `timestamp(..., { withTimezone: true })`.

- [ ] **Step 1: Write the failing integration test**

Copy the harness of `apps/api/src/__tests__/integration/learnedNetworksTenancy.integration.test.ts`
(its `admin`, `scoped`, `asOrg`, `rejectsCode` and fixture helpers, lines 9–60). Fixture: two orgs A and
B under one partner, each with a site, a `discovered_assets` row and an `snmp_devices` row.

```ts
const TABLES = ['network_printers', 'network_printer_supplies',
  'network_printer_daily_readings', 'network_printer_supply_daily_readings'] as const;

describe('network printers: RLS and composite tenancy FKs', () => {
  it('every table has RLS enabled and forced with the four org-isolation policies', async () => {
    for (const table of TABLES) {
      const [rel] = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ${`public.${table}`}::regclass`);
      expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await admin<{ cmd: string }>(
        sql`SELECT cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = ${table}`);
      expect(policies.map((p) => p.cmd).sort()).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    }
  });

  it('refuses a cross-tenant insert and a cross-tenant org_id rewrite', async () => {
    // as org B, insert a network_printers row carrying org A's id and enrollment -> 42501
    // as org A, UPDATE own row SET org_id = B -> 42501
  });

  it('refuses a printer row in a different org from its enrollment', async () => {
    // as admin: INSERT network_printers (snmp_device_id = A's enrollment, org_id = B) -> 23503
  });

  it('every composite FK is deferrable, initially immediate, ON DELETE CASCADE, ON UPDATE NO ACTION', async () => {
    const rows = await admin<{ conname: string; condeferrable: boolean; condeferred: boolean; confdeltype: string; confupdtype: string }>(sql`
      SELECT conname, condeferrable, condeferred, confdeltype::text, confupdtype::text
        FROM pg_constraint WHERE contype = 'f' AND conname LIKE 'network_printer%_snmp_device_org_fk'`);
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).toMatchObject({ condeferrable: true, condeferred: false, confdeltype: 'c', confupdtype: 'a' });
    }
  });

  it('deleting the enrollment removes its printer rows', async () => {
    // insert one row in each table for A's enrollment, DELETE the snmp_devices row, expect 0 rows in all four
  });

  it('breeze_app holds SELECT, INSERT, UPDATE and DELETE on every table', async () => {
    for (const table of TABLES) {
      const [row] = await admin<{ ok: boolean }>(sql`
        SELECT bool_and(has_table_privilege('breeze_app', ${`public.${table}`}, p)) AS ok
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p`);
      expect(row?.ok).toBe(true);
    }
  });
});
```

Fill the three commented bodies in the style of the template's lines 164–190.

- [ ] **Step 2: Run it and watch it fail**

Run: `pnpm test-stack up` then
`cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/networkPrintersTenancy.integration.test.ts`
Expected: FAIL, `relation "public.network_printers" does not exist`.

- [ ] **Step 3: Write the migration**

Mirror `apps/api/migrations/2027-01-31-120000-backup-tree-checkpoints.sql`:

- its LOCKS header and `SET LOCAL lock_timeout = '5s'` (lines 60–99), stating that this file takes
  ACCESS EXCLUSIVE on `snmp_devices` for the UNIQUE;
- the idempotent parent UNIQUE (lines 434–437), as `snmp_devices_id_org_uq UNIQUE (id, org_id)`;
- `CREATE TABLE IF NOT EXISTS` for the four tables, `CREATE INDEX IF NOT EXISTS` for the four indexes;
- the idempotent composite FK block (lines 438–442) once per table, with the names in the table above;
- `ENABLE` + `FORCE ROW LEVEL SECURITY` and the four `breeze_org_isolation_{select,insert,update,delete}`
  policies per table (lines 187–204): SELECT and DELETE `USING (public.breeze_has_org_access(org_id))`,
  INSERT `WITH CHECK (...)`, UPDATE both;
- the `GRANT SELECT, INSERT, UPDATE, DELETE … TO breeze_app` loop from
  `2027-01-29-100000-learned-networks.sql:186-220`.

- [ ] **Step 4: Write the Drizzle schema**

`networkPrinters.ts`, first table in full; the other three follow the same shape with the names above.

```ts
export const networkPrinters = pgTable('network_printers', {
  snmpDeviceId: uuid('snmp_device_id').primaryKey(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  serialNumber: varchar('serial_number', { length: 128 }),
  lifeCount: bigint('life_count', { mode: 'number' }),
  lifeCountInstance: varchar('life_count_instance', { length: 200 }),
  detectedErrorState: varchar('detected_error_state', { length: 64 }),
  firstReadingAt: timestamp('first_reading_at', { withTimezone: true }).notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
}, (table) => ({
  enrollmentOrgFk: foreignKey({
    name: 'network_printers_snmp_device_org_fk',
    columns: [table.snmpDeviceId, table.orgId],
    foreignColumns: [snmpDevices.id, snmpDevices.orgId],
  }).onDelete('cascade'),
  orgIdx: index('network_printers_org_id_idx').on(table.orgId),
}));
```

In `snmp.ts` add to `snmpDevices`: `(table) => ({ idOrgUq: unique('snmp_devices_id_org_uq').on(table.id, table.orgId) })`.
Drizzle cannot express DEFERRABLE; it lives in SQL only (precedent `db/schema/backup.ts:459-468`).

- [ ] **Step 5: Apply and run the test**

Run: `export DATABASE_URL=<test-stack url from .env.test> && pnpm db:migrate`, then the command from step 2.
Expected: PASS, 6 tests.

- [ ] **Step 6: Prove the migration re-applies cleanly and there is no drift**

Run: `psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f apps/api/migrations/2027-02-03-100000-network-printers.sql`
(`-1` wraps the file in one transaction, as `autoMigrate` does, so `SET LOCAL` applies.)
Expected: exits 0, no `ERROR`.
Run: `pnpm db:check-drift`
Expected: no drift reported.

- [ ] **Step 7: Check the name still sorts last, then commit**

Run: `ls apps/api/migrations/*.sql | sort | tail -1`
Expected: the new file. If another migration has landed after it, rename before committing (the
pre-push hook re-checks against `origin/main`).

```bash
git add apps/api/migrations/2027-02-03-100000-network-printers.sql apps/api/src/db/schema/networkPrinters.ts \
  apps/api/src/db/schema/snmp.ts apps/api/src/db/schema/index.ts \
  apps/api/src/__tests__/integration/networkPrintersTenancy.integration.test.ts
git commit -m "feat(monitoring): network printer tables with forced RLS (#13018 W01a)"
```

---

### Task 2: Cascade, merge and export registrations

**Files:**
- Modify: `apps/api/src/services/tenantCascade.ts` (`CORE_ORG_CASCADE_DELETE_ORDER`, after `'network_monitors'` near line 856)
- Modify: `apps/api/src/services/orgMergeRegistry.ts` (`REPOINT_TABLES`, after `"network_monitors"` near line 1223)
- Modify: `apps/api/src/services/tenantExportPolicyRegistry.ts`

**Interfaces:**
- Consumes: the four tables from Task 1.

The contract tests are the failing tests here. They exist already and are red as soon as Task 1 lands.

- [ ] **Step 1: Watch the contract suites fail**

Run:
```bash
cd apps/api && npx vitest run --config vitest.integration.config.ts \
  src/__tests__/integration/tenantCascade.integration.test.ts \
  src/__tests__/integration/orgMergeRegistry.integration.test.ts \
  src/__tests__/integration/tenant-export-policy.integration.test.ts
npx vitest run src/services/orgMerge.test.ts
```
Expected: FAIL naming the four `network_printer*` tables (missing from the cascade order, no merge
policy registered, no export policy).

- [ ] **Step 2: Add the four names to `CORE_ORG_CASCADE_DELETE_ORDER`**

In `localeCompare` order, between `'network_monitors'` and `'network_topology'`:
`'network_printer_daily_readings'`, `'network_printer_supplies'`,
`'network_printer_supply_daily_readings'`, `'network_printers'`.

- [ ] **Step 3: Add the same four names to `REPOINT_TABLES`**, same order, after `"network_monitors"`.

- [ ] **Step 4: Add four `tablePolicy("org_id", …)` entries to `CORE_TENANT_EXPORT_POLICY`**

Every column of each table goes in `included`; the other three buckets are empty arrays. Format is the
`"snmp_metrics"` entry at line 984. Column lists come from §5.3 plus `snmp_device_id` and `org_id`.

- [ ] **Step 5: Run the contract suites**

Run: the two commands from step 1, plus
```bash
npx vitest run --config vitest.integration.config.ts \
  src/__tests__/integration/orgLifecycleFoundations.integration.test.ts \
  src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
```
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/api/src/services/tenantCascade.ts apps/api/src/services/orgMergeRegistry.ts \
  apps/api/src/services/tenantExportPolicyRegistry.ts
git commit -m "feat(monitoring): register network printer tables for org cascade, merge and export (#13018 W01a)"
```

---

### Task 3: Org merge with a same-IP printer

**Files:**
- Test: `apps/api/src/__tests__/integration/networkPrintersOrgMerge.integration.test.ts`

**Interfaces:**
- Consumes: the tables and registrations from Tasks 1 and 2.

If this test fails, the fallback in spec §14 applies: drop the composite FK for a plain
`snmp_device_id → snmp_devices(id) ON DELETE CASCADE` with the org copied by the writer, in a **new**
migration, and say so in the PR. Do not weaken the test.

- [ ] **Step 1: Write the test**

Copy the harness of `apps/api/src/__tests__/integration/learnedNetworksOrgMerge.integration.test.ts`
(how it builds a loser and a survivor org and runs the merge).

```ts
it('merging two orgs that hold the same printer IP keeps both enrollments and their printer rows', async () => {
  // loser and survivor each: a site, a discovered_assets row at 192.0.2.50 typed 'printer',
  // an snmp_devices row on that asset, and one row in each of the four tables.
  // run the merge loser -> survivor
  const enrollments = await admin<{ id: string; org_id: string }>(
    sql`SELECT id, org_id FROM snmp_devices WHERE id IN (${loserEnrollment}::uuid, ${survivorEnrollment}::uuid)`);
  expect(enrollments).toHaveLength(2);
  expect(new Set(enrollments.map((e) => e.org_id))).toEqual(new Set([survivorOrgId]));
  for (const table of TABLES) {
    const rows = await admin<{ snmp_device_id: string; org_id: string }>(
      sql`SELECT snmp_device_id, org_id FROM ${sql.identifier(table)}
           WHERE snmp_device_id IN (${loserEnrollment}::uuid, ${survivorEnrollment}::uuid)`);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.org_id === survivorOrgId)).toBe(true);
  }
});

it('deleting an org removes its printer rows', async () => {
  // one org with rows in all four tables; run the tenant cascade delete; expect 0 rows for that org in all four
});
```

- [ ] **Step 2: Run it**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/networkPrintersOrgMerge.integration.test.ts`
Expected: PASS. A `23503` or `23505` here is a real finding; see the note above the steps.

- [ ] **Step 3: Verify by hand as `breeze_app`** (`docs/agents/tenancy-rls.md` step 6)

Run a forged cross-tenant insert in `psql -U breeze_app` against the test stack.
Expected: `new row violates row-level security policy for table "network_printers"`.

- [ ] **Step 4: Run the whole API unit suite, then commit**

Run: `cd apps/api && npx vitest run`
Expected: PASS (this is where `orgMerge.test.ts` and the schema-scanning tests run together).

```bash
git add apps/api/src/__tests__/integration/networkPrintersOrgMerge.integration.test.ts
git commit -m "test(monitoring): network printer rows survive org merge and org delete (#13018 W01a)"
```

PR body: `Closes #<W01 sub-issue>`, the lock note for `snmp_devices`, and the output of the hand
verification in step 3. Then `pnpm test-stack down`.
