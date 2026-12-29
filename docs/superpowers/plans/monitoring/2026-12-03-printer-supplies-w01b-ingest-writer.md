# Printer Supplies W01b — Decode Module, Ingest Writer, Retention Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every SNMP poll result that carries Printer-MIB data updates the printer's current rows and
its daily readings, without ever putting the raw poll at risk.

**Architecture:** The pure Printer-MIB decode moves to `packages/shared` and gains a row-based entry
point. A new API service turns a poll's metric rows into four idempotent upserts. `processPollResults`
calls it after its own writes have committed, in a separate system context whose failure is logged and
dropped. A report-only retention job covers the two daily tables.

**Tech Stack:** TypeScript, `packages/shared`, Drizzle `sql`, BullMQ, Vitest (unit + integration).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-printer-supplies-dashboard-design.md` §5.4, §5.5, §6.1.
Index: [2026-12-03-printer-supplies.md](2026-12-03-printer-supplies.md). Depends on W01a.

## Global Constraints

- Rigor: high. This is the SNMP ingest path.
- The printer phase runs **after** the raw insert and device stamp have committed, in its own context.
  It never throws into `processPollResults` and never changes its return value `{ metricsWritten }`.
- A poll with no printer OIDs opens no extra DB context and issues no query.
- Reading date and every `observed_at` come from the server's receipt time (`job.timestamp`), never from
  agent-supplied metric timestamps. The reading date is `receivedAt.toISOString().slice(0, 10)`.
- `org_id` is selected from `snmp_devices` inside each writing statement.
- Raw values are stored: negative sentinel levels and capacities go in as they are.
- No web-visible change in this wave. The device card renders exactly as before.
- `packages/shared`'s root barrel stays browser-safe (`browserSafeBarrel.test.ts`).

## Review Focus

- **A NUL byte or control character in a description, colorant or serial.** Postgres rejects NUL in
  text, which would fail the printer write on every poll forever. Expect it stripped. Pinned in Task 1.
- **A supply whose instance suffix is longer than 200 characters.** Expect that supply skipped and the
  rest of the poll written. Pinned in Task 1.
- **A Counter32 at its maximum (4,294,967,295).** Expect it stored exactly. Pinned in Task 3.
- **Two results for one enrollment processed at the same moment.** Expect both to succeed and one row
  per key. Pinned in Task 3.
- **The enrollment is deleted between the raw insert and the printer phase.** Expect nothing written
  and no error. Pinned in Task 3.

---

### Task 1: Shared decode module

**Files:**
- Create: `packages/shared/src/utils/printerMib.ts`
- Create: `packages/shared/src/utils/printerMib.test.ts`
- Modify: `packages/shared/src/utils/index.ts` (add `export * from './printerMib';`)
- Modify: `apps/web/src/components/devices/networkDevice/health/printerMib.ts` (becomes an adapter)

**Interfaces:**
- Produces, from `@breeze/shared`:

```ts
export const PRINTER_OIDS: { deviceStatus; printerStatus; detectedErrorState; serialNumber; lifeCount;
  suppliesType; suppliesDescription; suppliesMaxCapacity; suppliesLevel; colorantValue };  // serialNumber = '1.3.6.1.2.1.43.5.1.1.17'
export const HR_PRINTER_STATUS, HR_DEVICE_STATUS, PRINTER_ERROR_BITS;      // moved verbatim
export function decodeErrorState(raw: string | null | undefined): string[]; // moved verbatim

export type PrinterMetricRow = { baseOid: string; instance: string; value: string | null };
export type SupplyLevelState = 'numeric' | 'ok' | 'unknown';
export type SupplyKind = 'consumable' | 'receptacle';
export interface DecodedSupply { instance: string; supplyType: number | null; description: string | null;
  colorant: string | null; level: number | null; maxCapacity: number | null }
export interface DecodedPrinterPoll { serialNumber: string | null; lifeCount: number | null;
  lifeCountInstance: string | null; detectedErrorState: string | null; supplies: DecodedSupply[] }

export function decodePrinterPoll(rows: readonly PrinterMetricRow[]): DecodedPrinterPoll | null;
export function supplyLevelState(level: number | null, maxCapacity: number | null): SupplyLevelState;
export function supplyPercent(level: number | null, maxCapacity: number | null): number | null;
export function supplyKind(supplyType: number | null): SupplyKind;
export function supplyTypeName(supplyType: number | null): string | null;
export function supplyLabel(s: Pick<DecodedSupply, 'instance' | 'supplyType' | 'description' | 'colorant'>): string;
```

Rules the tests pin:

- `decodePrinterPoll` returns `null` unless some row under `suppliesLevel` or `lifeCount` has a non-null
  value. One supply per `suppliesLevel` instance, joined to type, description, capacity and colorant
  **by instance** (never by position). `lifeCount` is the first row that parses to an integer ≥ 0, and
  `lifeCountInstance` is that row's instance.
- Text is cleaned before it is returned: NUL and other C0 control characters removed, trimmed, empty
  becomes `null`, clipped to 255 (description), 64 (colorant, error state), 128 (serial).
- `supplyLevelState`: `'numeric'` when `level >= 0 && maxCapacity > 0`; `'ok'` when `level === -3`;
  otherwise `'unknown'`. `supplyPercent`: `Math.round(level / maxCapacity * 100)` clamped to 0–100 when
  numeric, else `null`.
- `supplyKind`: `'receptacle'` for types 4, 8, 14, 24, 26 (waste toner, ink, wax, water, paper), else
  `'consumable'`. `supplyTypeName` covers `PrtMarkerSuppliesTypeTC` 3–34 from IANA-PRINTER-MIB in
  camelCase (`3 → 'toner'`, `21 → 'tonerCartridge'`); 1, 2 and `null` give `null`.
- `supplyLabel`: description, else colorant, else type name, else `` `Supply ${instance}` ``.

- [ ] **Step 1: Write the failing tests**

```ts
const row = (baseOid: string, instance: string, value: string | null): PrinterMetricRow => ({ baseOid, instance, value });
const O = PRINTER_OIDS;

describe('decodePrinterPoll', () => {
  it('returns null for a poll with no printer OIDs', () => {
    expect(decodePrinterPoll([row('1.3.6.1.2.1.2.2.1.10', '1', '12345')])).toBeNull();
  });
  it('returns null when every level and count value is null', () => {
    expect(decodePrinterPoll([row(O.suppliesLevel, '1.1', null), row(O.lifeCount, '1.1', null)])).toBeNull();
  });
  it('joins supplies by instance, not by position', () => {
    const poll = decodePrinterPoll([
      row(O.suppliesLevel, '1.2', '40'), row(O.suppliesLevel, '1.1', '900'),
      row(O.suppliesMaxCapacity, '1.1', '1000'), row(O.suppliesMaxCapacity, '1.2', '100'),
      row(O.suppliesDescription, '1.1', 'Black Toner'), row(O.suppliesType, '1.1', '3'),
      row(O.colorantValue, '1.2', 'cyan'),
    ])!;
    expect(poll.supplies).toEqual([
      { instance: '1.2', supplyType: null, description: null, colorant: 'cyan', level: 40, maxCapacity: 100 },
      { instance: '1.1', supplyType: 3, description: 'Black Toner', colorant: null, level: 900, maxCapacity: 1000 },
    ]);
  });
  it('keeps negative sentinels raw', () => {
    const [s] = decodePrinterPoll([row(O.suppliesLevel, '1.1', '-3'), row(O.suppliesMaxCapacity, '1.1', '-2')])!.supplies;
    expect(s).toMatchObject({ level: -3, maxCapacity: -2 });
  });
  it('takes the first valid marker for the life count', () => {
    const poll = decodePrinterPoll([row(O.lifeCount, '1.1', '-1'), row(O.lifeCount, '1.2', '4294967295')])!;
    expect(poll).toMatchObject({ lifeCount: 4294967295, lifeCountInstance: '1.2', supplies: [] });
  });
  it('strips NUL and control characters and clips text', () => {
    const poll = decodePrinterPoll([
      row(O.suppliesLevel, '1.1', '5'), row(O.suppliesDescription, '1.1', `Cyan\u0000 Toner\u0007 ${'x'.repeat(300)}`),
      row(O.serialNumber, '1', '  VNB3K12345\u0000 '),
    ])!;
    expect(poll.supplies[0]!.description).toMatch(/^Cyan Toner x+$/);
    expect(poll.supplies[0]!.description).toHaveLength(255);
    expect(poll.serialNumber).toBe('VNB3K12345');
  });
  it('skips a supply whose instance is longer than 200 characters and keeps the rest', () => {
    const poll = decodePrinterPoll([row(O.suppliesLevel, '9.'.repeat(120), '5'), row(O.suppliesLevel, '1.1', '7')])!;
    expect(poll.supplies.map((s) => s.instance)).toEqual(['1.1']);
  });
});

describe('supply helpers', () => {
  it.each([[50, 100, 'numeric', 50], [0, 100, 'numeric', 0], [150, 100, 'numeric', 100], [-3, 100, 'ok', null],
    [-2, 100, 'unknown', null], [-1, 100, 'unknown', null], [50, -2, 'unknown', null], [50, 0, 'unknown', null],
    [null, 100, 'unknown', null]])('level %s of %s is %s / %s', (level, max, state, percent) => {
    expect(supplyLevelState(level, max)).toBe(state);
    expect(supplyPercent(level, max)).toBe(percent);
  });
  it('classifies waste containers as receptacles', () => {
    expect([4, 8, 14, 24, 26].map(supplyKind)).toEqual(Array(5).fill('receptacle'));
    expect([3, 21, 9, null].map(supplyKind)).toEqual(Array(4).fill('consumable'));
  });
  it('labels by description, colorant, type name, then instance', () => {
    const base = { instance: '1.4', supplyType: null, description: null, colorant: null };
    expect(supplyLabel({ ...base, description: 'Black Toner', colorant: 'black', supplyType: 3 })).toBe('Black Toner');
    expect(supplyLabel({ ...base, colorant: 'black', supplyType: 3 })).toBe('black');
    expect(supplyLabel({ ...base, supplyType: 21 })).toBe('tonerCartridge');
    expect(supplyLabel(base)).toBe('Supply 1.4');
  });
});
```

Also move the `decodeErrorState` cases from `apps/web/.../health/printerMib.test.ts` into this file.

- [ ] **Step 2: Run and watch it fail**

Run: `cd packages/shared && npx vitest run src/utils/printerMib.test.ts`
Expected: FAIL, cannot resolve `./printerMib`.

- [ ] **Step 3: Implement `printerMib.ts` and export it from the utils barrel**

Move `PRINTER_OIDS` (adding `serialNumber`), the two status maps, `PRINTER_ERROR_BITS` and
`decodeErrorState` verbatim from the web file. Write the new functions to the rules above.

- [ ] **Step 4: Turn the web file into an adapter**

`apps/web/.../health/printerMib.ts` keeps every export and signature it has today. It re-exports
`PRINTER_OIDS`, the status maps, `PRINTER_ERROR_BITS` and `decodeErrorState` from `@breeze/shared`, and
`groupSupplies` computes `percent` with `supplyPercent` and `unknown` as
`supplyLevelState(level, maxCapacity) !== 'numeric'`. Freshness logic, `Collection` types,
`readPageCount`, `readStatusWords` and `summariseDeltas` stay where they are.

- [ ] **Step 5: Run shared and web tests**

Run: `cd packages/shared && npx vitest run src/utils/printerMib.test.ts src/browserSafeBarrel.test.ts`
Run: `cd apps/web && npx vitest run src/components/devices/networkDevice`
Expected: PASS, with the web files' existing assertions untouched apart from the moved `decodeErrorState` cases.

- [ ] **Step 6: Commit**

```bash
git add packages/shared/src/utils/printerMib.ts packages/shared/src/utils/printerMib.test.ts \
  packages/shared/src/utils/index.ts apps/web/src/components/devices/networkDevice/health/
git commit -m "refactor(monitoring): move Printer-MIB decode to shared with a row-based entry point (#13018 W01b)"
```

---

### Task 2: Printer readings writer

**Files:**
- Create: `apps/api/src/services/networkPrinterReadings.ts`
- Create: `apps/api/src/services/networkPrinterReadings.test.ts`

**Interfaces:**
- Consumes: `decodePrinterPoll`, `DecodedPrinterPoll` (Task 1); the four tables (W01a).
- Produces:

```ts
export type PollMetricRow = { oid: string; baseOid: string; instance: string; value: string | null; error: string | null };
export function extractPrinterPoll(rows: readonly PollMetricRow[]): DecodedPrinterPoll | null;
/** Caller holds a system DB context. Four idempotent upserts. */
export async function writePrinterReadings(input: { snmpDeviceId: string; observedAt: Date; poll: DecodedPrinterPoll }): Promise<void>;
/** Never throws. Opens its own context only when the poll has printer data. */
export async function recordPrinterPoll(input: { snmpDeviceId: string; observedAt: Date; rows: readonly PollMetricRow[] }): Promise<'skipped' | 'written' | 'failed'>;
```

Upsert rules (§5.4). Every statement is `INSERT … SELECT … FROM snmp_devices sd WHERE sd.id = $snmpDeviceId`,
so a missing enrollment writes nothing.

| Table | On conflict, set | Update only when |
|---|---|---|
| `network_printers` | serial, life count, life count instance, error state: `COALESCE(new, old)`; `observed_at = new` | new `observed_at >=` old, **and** a value differs or old `observed_at` is more than 1 hour before new |
| `network_printer_supplies` | `level = new`; capacity, type, description, colorant: `COALESCE(new, old)`; `observed_at = new` | same guard |
| `network_printer_daily_readings` | `life_count = GREATEST(old, new)`; serial `COALESCE(new, old)` | a value would change |
| `network_printer_supply_daily_readings` | `level = new`; capacity `COALESCE(new, old)` | a value would change |

On insert, `first_reading_at` / `first_seen_at` equal `observed_at`. Shape of the first statement; the
other three follow it:

```sql
INSERT INTO network_printers (snmp_device_id, org_id, serial_number, life_count, life_count_instance,
                              detected_error_state, first_reading_at, observed_at)
SELECT sd.id, sd.org_id, $2, $3, $4, $5, $6, $6 FROM snmp_devices sd WHERE sd.id = $1
ON CONFLICT (snmp_device_id) DO UPDATE SET
  serial_number = COALESCE(EXCLUDED.serial_number, network_printers.serial_number),
  life_count = COALESCE(EXCLUDED.life_count, network_printers.life_count),
  life_count_instance = COALESCE(EXCLUDED.life_count_instance, network_printers.life_count_instance),
  detected_error_state = COALESCE(EXCLUDED.detected_error_state, network_printers.detected_error_state),
  observed_at = EXCLUDED.observed_at
WHERE EXCLUDED.observed_at >= network_printers.observed_at
  AND ( (network_printers.serial_number, network_printers.life_count, network_printers.life_count_instance,
         network_printers.detected_error_state)
        IS DISTINCT FROM
        (COALESCE(EXCLUDED.serial_number, network_printers.serial_number),
         COALESCE(EXCLUDED.life_count, network_printers.life_count),
         COALESCE(EXCLUDED.life_count_instance, network_printers.life_count_instance),
         COALESCE(EXCLUDED.detected_error_state, network_printers.detected_error_state))
     OR network_printers.observed_at < EXCLUDED.observed_at - interval '1 hour' );
```

`recordPrinterPoll` calls `extractPrinterPoll` first with no context open. On `null` it returns
`'skipped'`. Otherwise it runs `writePrinterReadings` inside `withSystemDbAccessContextIsolated`
(`apps/api/src/db/index.ts`; `docs/agents/tenancy-rls.md` explains why not the plain helper), with the
`try/catch` **outside** that call. On failure it logs `[PrinterReadings] write failed` with the
enrollment id and `safeErrorMessage(err)` and returns `'failed'`.

- [ ] **Step 1: Write the failing unit tests** (`../db` mocked the way `snmpWorker.ingestion.test.ts` mocks it, plus an `execute` mock)

```ts
it('extractPrinterPoll drops error rows and returns null for a switch poll', () => {
  expect(extractPrinterPoll([{ oid: '1.3.6.1.2.1.2.2.1.10.1', baseOid: '1.3.6.1.2.1.2.2.1.10', instance: '1', value: '9', error: null }])).toBeNull();
  expect(extractPrinterPoll([{ oid: `${PRINTER_OIDS.suppliesLevel}.1.1`, baseOid: PRINTER_OIDS.suppliesLevel, instance: '1.1', value: null, error: 'timeout' }])).toBeNull();
});
it('recordPrinterPoll opens no context and runs no query for a non-printer poll', async () => {
  await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: SWITCH_ROWS })).resolves.toBe('skipped');
  expect(isolatedContextMock).not.toHaveBeenCalled();
  expect(executeMock).not.toHaveBeenCalled();
});
it('recordPrinterPoll returns failed and does not throw when a statement rejects', async () => {
  executeMock.mockRejectedValueOnce(new Error('boom'));
  await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: PRINTER_ROWS })).resolves.toBe('failed');
});
it('writes one statement per table for a printer poll', async () => {
  await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: PRINTER_ROWS })).resolves.toBe('written');
  expect(executeMock).toHaveBeenCalledTimes(4);
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run src/services/networkPrinterReadings.test.ts`
Expected: FAIL, cannot resolve `./networkPrinterReadings`.

- [ ] **Step 3: Implement the three functions** to the Interfaces block and the rules table. Supplies go in
one multi-row statement per table.

- [ ] **Step 4: Run the unit tests**

Run: `cd apps/api && npx vitest run src/services/networkPrinterReadings.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/services/networkPrinterReadings.ts apps/api/src/services/networkPrinterReadings.test.ts
git commit -m "feat(monitoring): printer readings writer with idempotent upserts (#13018 W01b)"
```

---

### Task 3: Call the writer from poll ingest

**Files:**
- Modify: `apps/api/src/jobs/snmpWorker.ts` (`processPollResults` line 640, its call site line 236, `__testables`)
- Test: `apps/api/src/__tests__/integration/networkPrinterReadings.integration.test.ts`

**Interfaces:**
- Consumes: `recordPrinterPoll` (Task 2).
- Produces: `processPollResults(data: ProcessPollResultsJobData, receivedAt: Date = new Date())`. The
  worker call site passes `new Date(job.timestamp)`. Return type unchanged.

- [ ] **Step 1: Write the failing integration test**

Harness: `apps/api/src/__tests__/integration/snmpMetricsInstanceWidth.integration.test.ts` (`getTestDb`,
`__testables.processPollResults`). Helper `printerPoll({ levels, capacities, descriptions?, lifeCount?, serial?, at? })`
builds `SnmpMetricResult[]` with `baseOid` and `instance` set; `at` sets the agent timestamp.

```ts
const T = (iso: string) => new Date(iso);

it('a printer poll writes current and daily rows in the enrollment org', async () => {
  await run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 },
    descriptions: { '1.1': 'Black Toner' }, lifeCount: 187434, serial: 'VNB3K12345' }), T('2026-12-03T10:00:00Z'));
  expect(await one('network_printers')).toMatchObject({ org_id: orgId, serial_number: 'VNB3K12345', life_count: '187434' });
  expect(await one('network_printer_supplies')).toMatchObject({ supply_instance: '1.1', level: 400, max_capacity: 1000, description: 'Black Toner' });
  expect(await one('network_printer_daily_readings')).toMatchObject({ reading_date: '2026-12-03', life_count: '187434' });
  expect(await one('network_printer_supply_daily_readings')).toMatchObject({ reading_date: '2026-12-03', level: 400 });
});
it('a fast poll keeps the description', async () => {
  // slow poll with description, then a poll without it -> description still 'Black Toner', level updated
});
it('the daily counter never moves backwards and ignores a transient zero', async () => {
  // counts 1000, 0, 990 on one UTC day -> daily life_count '1000', current life_count '990'
});
it('stores a Counter32 at its maximum exactly', async () => {
  // lifeCount 4294967295 -> life_count '4294967295' in both tables
});
it('an agent timestamp a year ahead does not move the reading date', async () => {
  // at: 2027-12-03, receivedAt 2026-12-03T10:00Z -> the only daily row has reading_date '2026-12-03'
});
it('a result received after midnight UTC opens a new daily row', async () => {
  // receivedAt 2026-12-03T23:59Z and 2026-12-04T00:01Z -> two rows in each daily table
});
it('an older result does not overwrite a newer level', async () => {
  // receivedAt 10:10 level 300, then receivedAt 10:00 level 400 -> current level 300
});
it('unchanged values inside the hour do not rewrite the row', async () => {
  // identical polls at 10:00 and 10:05 -> observed_at 10:00; a third at 11:01 -> observed_at 11:01
});
it('a switch poll writes nothing', async () => {
  // ifInOctets rows only -> 0 rows in all four tables
});
it('two results for one enrollment at the same moment both succeed', async () => {
  await Promise.all([run(pollA, T('2026-12-03T10:00:00Z')), run(pollB, T('2026-12-03T10:00:00Z'))]);
  expect(await count('network_printers')).toBe(1);
  expect(await count('network_printer_daily_readings')).toBe(1);
});
it('writes nothing when the enrollment is gone', async () => {
  // recordPrinterPoll directly with a random uuid -> 'written', 0 rows, no throw
});
it('a failing printer write keeps the raw metrics and the device stamp', async () => {
  await failWritesOn('network_printers');   // caughtQueryFaults.ts:19; clearStatementFaults() in afterEach
  await expect(run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 } }), T('2026-12-03T10:00:00Z')))
    .resolves.toEqual({ metricsWritten: 2 });
  expect(await count('snmp_metrics')).toBe(2);
  expect((await one('snmp_devices')).last_status).toBe('online');
  expect(await count('network_printers')).toBe(0);
});
```

Fill the commented bodies with the same helpers.

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/networkPrinterReadings.integration.test.ts`
Expected: FAIL, 0 rows in `network_printers`.

- [ ] **Step 3: Wire it in**

In `processPollResults`, after the Phase 3 context has closed (after line 770) and only when
`nonErrorRows > 0`: `await recordPrinterPoll({ snmpDeviceId: data.deviceId, observedAt: receivedAt, rows })`.
Add the `receivedAt` parameter and pass `new Date(job.timestamp)` at line 236.

- [ ] **Step 4: Run the new test and the existing worker tests**

Run: the command from step 2. Expected: PASS, 12 tests.
Run: `cd apps/api && npx vitest run src/jobs/snmpWorker.ingestion.test.ts src/jobs/snmpWorkerScheduler.test.ts src/jobs/snmpWorker.dbcontext.test.ts`
Expected: PASS with no edits to those files. Their fixtures carry no printer OIDs, so the context-depth
event lists in `snmpWorker.dbcontext.test.ts` must be unchanged. If one changed, the printer phase opened
a context it should not have.

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/jobs/snmpWorker.ts apps/api/src/__tests__/integration/networkPrinterReadings.integration.test.ts
git commit -m "feat(monitoring): record printer readings at SNMP poll ingest (#13018 W01b)"
```

---

### Task 4: Retention job for the daily tables

**Files:**
- Create: `apps/api/src/jobs/networkPrinterReadingsRetention.ts`
- Create: `apps/api/src/jobs/networkPrinterReadingsRetention.test.ts`
- Modify (one sibling entry each, next to the existing retention entries):
  `apps/api/src/services/workerRegistry.ts` (`WORKER_REGISTRY`, near line 1101),
  `apps/api/src/jobs/workerReadinessManifest.ts` (near line 161),
  `apps/api/src/services/workerEntrypointClosure.contract.test.ts` (`EXPECTED_NAMES`, line 89),
  `apps/api/src/jobs/scheduleRegistry.ts` (`JOB_SCHEDULES`, a once-a-day pattern on a minute no other job uses),
  `apps/api/src/services/retentionMetrics.ts` (`RETENTION_JOB_NAMES`, sorted),
  `apps/api/src/system/connections/internalEnvVars.ts` (`INTERNAL_ENV_VARS`, both env names)

**Interfaces:**
- Produces: queue and job name `network-printer-readings-retention`; worker registry name
  `networkPrinterReadingsRetention`; exports `initializeNetworkPrinterReadingsRetention`,
  `shutdownNetworkPrinterReadingsRetention`, `__testOnly`.
- Env: `PRINTER_READINGS_RETENTION_DAYS` (default 800, clamped 30..1825),
  `PRINTER_READINGS_RETENTION_ENFORCE` (default false, read with `retentionEnforceFromEnv`).

Template: `apps/api/src/jobs/observationRetention.ts` and its test (a `runRetentionTarget` job). Two
targets, `network_printer_daily_readings` and `network_printer_supply_daily_readings`, each with the
predicate `reading_date < (cutoffIso)::date`. The current-state tables are not pruned. Do not copy
`snmpRetention.ts`'s `MAX_RETENTION_DAYS = 365`: it would silently clamp 800 to 365.

- [ ] **Step 1: Write the failing test**

```ts
it('defaults to 800 days and is not clamped to a year', () => {
  expect(__testOnly.resolveDays(undefined)).toBe(800);
  expect(__testOnly.resolveDays('1000')).toBe(1000);
  expect(__testOnly.resolveDays('5000')).toBe(1825);
  expect(__testOnly.resolveDays('1')).toBe(30);
});
it('targets both daily tables by reading_date and neither current table', () => {
  expect(__testOnly.targets.map((t) => t.table)).toEqual(
    ['network_printer_daily_readings', 'network_printer_supply_daily_readings']);
  for (const target of __testOnly.targets) {
    expect(renderSql(target.where('2024-09-25T00:00:00.000Z', '2026-12-03T00:00:00.000Z'))).toContain('reading_date <');
  }
});
it('is report-only unless PRINTER_READINGS_RETENTION_ENFORCE is set', async () => {
  // run the job with the flag unset: pruneInCtidBatches is not called, countEligibleRows is
});
```

- [ ] **Step 2: Run and watch it fail**

Run: `cd apps/api && npx vitest run src/jobs/networkPrinterReadingsRetention.test.ts`
Expected: FAIL, cannot resolve the module.

- [ ] **Step 3: Implement the job and add the six registry entries**

- [ ] **Step 4: Run the job test and every contract test that enumerates workers**

Run:
```bash
cd apps/api && npx vitest run src/jobs/networkPrinterReadingsRetention.test.ts \
  src/services/workerEntrypointClosure.contract.test.ts src/jobs/scheduleRegistry.contract.test.ts \
  src/jobs/workerReadinessCoverage.test.ts src/system/connections/envInventory.test.ts src/jobs/retentionTarget.test.ts
```
Expected: PASS.

- [ ] **Step 5: Run the whole API unit suite, then commit**

Run: `cd apps/api && npx vitest run`
Expected: PASS.

```bash
git add apps/api/src/jobs/networkPrinterReadingsRetention.ts apps/api/src/jobs/networkPrinterReadingsRetention.test.ts \
  apps/api/src/services/workerRegistry.ts apps/api/src/jobs/workerReadinessManifest.ts \
  apps/api/src/services/workerEntrypointClosure.contract.test.ts apps/api/src/jobs/scheduleRegistry.ts \
  apps/api/src/services/retentionMetrics.ts apps/api/src/system/connections/internalEnvVars.ts
git commit -m "feat(monitoring): report-only retention for printer daily readings (#13018 W01b)"
```

PR body: `Closes #<W02 sub-issue>`; state that readings start accruing at deploy, that the device card
is unchanged, and that retention is report-only. Then `pnpm test-stack down`.
