# Printer supplies: fleet dashboard and usage report (managed print, step 1)

Date: 2026-12-03
Status: **Approved by the owner 2026-12-03.** Plan:
[index](../../plans/monitoring/2026-12-03-printer-supplies.md), tracking issue #13085. The approval was given on the draft as revised after the Codex read. The
builder-check answers (series pooling in 6.4, the paused state in 6.2, question O3) were folded in the same hour and
have not had a separate owner read. The three open questions in section 15 proceed on the author's recommendation
until the owner says otherwise. D3, D4 and D5 fix the shape of rows that start accruing the day W01 deploys and cannot
be re-keyed or re-bucketed afterwards.
Codex (gpt-6.2-astra, xhigh, read-only) gave an independent opinion on the data design, and a builder check read the
revised draft; section 16 records both.
Related: #13018 (Managed Print request, the source of this spec), #5908 (printer management device tab and IPP capture, a separate track),
[network device page truth](2026-09-16-network-device-page-truth-design.md) (shipped: table walks, per-printer Health card).

## 1. Problem and goal

#13018 asks for managed print: watch toner over SNMP, reorder from the distributor, bill on real usage. Breeze already
has the three ends of that (SNMP polling, TD SYNNEX price and availability lookups, invoicing), but nothing joins them,
and the middle is missing two basic things:

- **No fleet view.** Supply levels and page counts are collected and shown on one printer's page
  (`PrinterHealth.tsx`). Every read path works on one asset. Nobody can ask "which printers across my clients need
  toner this week".
- **No history.** Raw SNMP rows are pruned after 30 days (`jobs/snmpRetention.ts`). The durable rollup table keys on an
  agent device (`metric_rollups.device_id → devices`), so a network printer never gets a rollup. Last quarter's page
  count for a printer cannot be answered today, and every day without a durable reading is lost for good.

**Goal of this step:** one page where an MSP sees every printer it manages, with supplies, page volume, a run-out
estimate and coverage gaps, plus a usage report for a date range. Underneath it, durable readings that the later
steps (alerts, ordering, billing) will build on.

Success is a technician answering these without opening a single device page:

1. Which printers need a supply soon, at which client and site?
2. How many pages did each printer at a client print last month?
3. Which printers have we discovered but are not watching?

## 2. Decisions

| # | Decision | By |
|---|---|---|
| D1 | Step 1 is read-only. No alerts, ordering, SKU mapping or billing. | owner (request: "minimal dashboard … see a report") |
| D2 | Printer data gets its own **four small tables**, written when a poll result is ingested: current state per printer and per supply, and one daily reading per printer and per supply. | author + Codex, sections 5 and 13 |
| D3 | Rows key on the **SNMP enrollment** (`snmp_devices.id`), the same identity `snmp_metrics` uses. The page still shows and links to the discovered asset, and usage pools an asset's enrollments by serial number (section 6.4). | Codex, adopted; section 5.2 |
| D4 | Counters are stored as the **day's maximum** and differenced at read time. No running totals are kept. | author, section 5.4 |
| D5 | Days are **UTC**, bucketed by the time the server received the result, not the agent's timestamp. Every page is counted exactly once; the daily cut-off is 00:00 UTC rather than local midnight. Permanent for stored rows. | author, **open question O3** |
| D6 | The page is partner-wide by default (all accessible orgs, with an Organization column) and narrows to the selected org. | author, MSP-first |
| D7 | "Low", "critical" and "soon" thresholds are **constants** in step 1. They become settings in the step that adds alerts, when something consumes them. | author |
| D8 | "Report" in step 1 means the Usage tab plus CSV. A registered report type (PDF, scheduled email, portal) is a later wave (W04) and needs the owner's go. | author, **open question O1** |
| D9 | No agent change, no new SNMP queries, no template change. Step 1 only reads what the shipped printer templates already collect. | author |
| D10 | One decode implementation. `printerMib.ts` moves to `packages/shared`, takes plain `{ baseOid, instance, value }` rows, and is used by the device card, the ingest writer and the fleet read. The card adapts its `Collection` to that shape. | author |

## 3. Scope

**In**

- Four tables of printer state and daily readings, written at poll ingest, with retention.
- A fleet read and a usage read over them, under `/monitoring`.
- A web page with a Supplies tab and a Usage tab, CSV export, and a sidebar entry.

**Not in this step** (named so the design leaves room for them)

- Low-supply alerts and notifications.
- Supply to distributor SKU mapping, order creation, "on order" state.
- Billing: cost per page, invoice lines from page deltas.
- Registered report type: PDF, scheduled delivery, client portal (W04, see O1).
- Enrolling printers into SNMP automatically. Enrollment stays the existing per-asset action.
- Configurable thresholds.
- Vendor-specific counters (colour vs mono pages, duplex, scans).
- An AI tool for the fleet read.

**Anti-goals** (the step fails if it does any of these, even if it works)

- **A confident number that is not known.** No percentage for a supply that reports a sentinel level. No run-out date
  from a few days of data. No page total for a window the readings do not cover without saying so. No page total that
  silently includes a counter jump.
- **Extra load on printers or agents.** Nothing here adds a poll or an OID.
- **A reading failure that costs a poll.** Writing printer rows must never roll back or delay the raw metric insert.
- **An agent with a wrong clock writing into the future.** A reading dated next year would be the "newest" forever.

## 4. What the user sees

One page, `/monitoring/printers`, two tabs kept in the URL hash (`#supplies`, `#usage`).

```
Printers                                [All sites ▾] [Needs attention ▾] [Search…]        [Export CSV]

┌ Monitored ┐ ┌ Low supplies ┐ ┌ Runs out in 14 days ┐ ┌ Not reporting ┐ ┌ Not monitored ┐
│    42     │ │      6       │ │          3          │ │       2       │ │       9       │
└───────────┘ └──────────────┘ └─────────────────────┘ └───────────────┘ └───────────────┘

[ Supplies ]  [ Usage ]

Printer             Organization / Site   Supplies                        Lowest        Runs out    Pages 30 d   Last reading
HP M479 (Front)     Acme / HQ             K ▇▇▇▇▁ C ▁▁▁▁▁ M ▇▇▇▁▁ Y ▇▇▁▁▁  Cyan 8 %      ~5 days     3,214        4 min ago
Brother HL-L2350    Acme / Warehouse      K ▇▇▁▁▁                         Black 31 %    ~40 days    1,020        2 min ago
Xerox C405          Birch / Main          K ok  C ok  M ok  Y ok          Low toner     –           812          6 min ago
Canon iR-ADV        Birch / Main          No supply data                  –             –           –            3 min ago
Lexmark MS621       Cedar / Office        Not reporting since 28 Nov      –             –           –            5 days ago
Epson WF-C5790      Cedar / Office        Not monitored                   [Set up monitoring]
```

- Each summary card is a filter. Clicking it narrows the table.
- A row opens the existing network device page (`/devices/network/<assetId>`), which already has the detailed supply
  meters and status.
- "Set up monitoring" opens that page's existing SNMP settings. This step adds no enrollment flow.
- The Xerox row is a printer that reports "some remaining" rather than a level. It shows "ok" with no bar, and takes its
  warning from the printer's own low-toner flag (section 6.2).
- "Runs out" shows `–` until there is enough history, with a tooltip that says how many more days are needed.

```
[ Supplies ]  [ Usage ]        Period: [Last 30 days ▾]  (This month · Last month · Last 90 days · Custom)

Acme Corp          12,480 pages · 7 printers · 3 supplies replaced

Printer            Site        Serial        Start count   End count   Pages    Per day   Replaced        Coverage
HP M479 (Front)    HQ          VNB3K12345    184,220       187,434     3,214    107       Cyan (12 Nov)   30 / 30 days
Brother HL-L2350   Warehouse   U63879E1N     41,877        42,897      1,020    34        –               30 / 30 days
Lexmark MS621      Office      S45100PQ      9,112         9,560       448      –         –               11 / 30 days  ⚠ readings begin 22 Nov
```

- With one org selected the tab shows that org. With all orgs it groups by org with a total per org.
- "Coverage" is the count of days in the period that have a reading. A partly covered row says so; its pages are a
  floor, not a total.
- A row whose counter jumped or reset inside the period carries a warning that names the date. A different serial
  number on the same printer is a separate row.

## 5. Printer tables

### 5.1 Why new tables

| Option | Why not |
|---|---|
| Read `snmp_metrics` directly | Gone after 30 days. A fleet read is "latest row per device, OID and instance" over a row-per-sample log whose only useful index is `(device_id, oid, timestamp)`; for a partner-wide view that scans every printer's recent samples on each page load. |
| Reuse `metric_rollups` | `device_id` is a foreign key to `devices`. Unlinked printers cannot be stored, and the SNMP rollup drops non-numeric values (`db/schema/analytics.ts`, `services/metricRollups.ts`). Changing its key is a far larger change than this feature. |
| Raise SNMP retention | Keeps every 5-minute sample of every OID for every SNMP device to save a few numbers a day per printer. |

### 5.2 Identity

Rows key on `snmp_device_id`, the SNMP enrollment. Verified in the code:

- Enabling monitoring reuses and reactivates an existing enrollment row; disabling keeps it (`routes/monitoring.ts`).
  History therefore survives a pause.
- An org merge that finds the same IP in both orgs merges the two **assets** and re-homes both enrollments onto the
  survivor (`orgMergeCustomExecutors.ts`, `DISCOVERED_ASSET_CHILDREN`). Rows keyed on the asset would collide on their
  primary key in the middle of a merge. Rows keyed on the enrollment only need their `org_id` repointed.
- A hard delete of an asset deletes its metrics, then its enrollment. ON DELETE CASCADE takes the printer rows with it.

The column is named `snmp_device_id`, never `device_id`: these rows do not name a Breeze agent device, and the
device-side cascade and org-move lists key on that column name.

### 5.3 Tables

All four carry `org_id uuid NOT NULL` and a composite foreign key
`(snmp_device_id, org_id) → snmp_devices(id, org_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE`. That needs
`UNIQUE (id, org_id)` on `snmp_devices`, added in the same migration. The database then guarantees a printer row can
never sit in a different org from its enrollment. No `id` columns; the primary key is the natural key. No jsonb.

`network_printers`: current state, one row per enrollment that has ever returned printer data. PK `snmp_device_id`.

| Column | Type | Notes |
|---|---|---|
| `serial_number` | varchar(128) NULL | last `prtGeneralSerialNumber` |
| `life_count` | bigint NULL | last `prtMarkerLifeCount` |
| `life_count_instance` | varchar(200) NULL | which marker the count came from (first valid marker, as the device card does) |
| `detected_error_state` | varchar(64) NULL | last raw `hrPrinterDetectedErrorState`; decoded at read |
| `first_reading_at` | timestamptz NOT NULL | |
| `observed_at` | timestamptz NOT NULL | when the row last changed or was confirmed |

`network_printer_supplies`: current state, one row per supply slot. PK `(snmp_device_id, supply_instance)`.

| Column | Type | Notes |
|---|---|---|
| `supply_instance` | varchar(200) | the walk instance suffix, same width as `snmp_metrics.instance` |
| `supply_type` | smallint NULL | raw `prtMarkerSuppliesType` |
| `description` | varchar(255) NULL | `prtMarkerSuppliesDescription`, clipped |
| `colorant` | varchar(64) NULL | `prtMarkerColorantValue`, clipped |
| `level` | integer NULL | raw `prtMarkerSuppliesLevel`, **including negative sentinels** |
| `max_capacity` | integer NULL | raw `prtMarkerSuppliesMaxCapacity`, including sentinels |
| `first_seen_at` | timestamptz NOT NULL | |
| `observed_at` | timestamptz NOT NULL | when the slot was last seen in a poll |

`network_printer_daily_readings`: PK `(snmp_device_id, reading_date)`.

| Column | Type | Notes |
|---|---|---|
| `reading_date` | date | UTC |
| `life_count` | bigint NULL | highest count seen that day |
| `serial_number` | varchar(128) NULL | last serial seen that day; a different serial is a different physical printer and a separate usage series |

`network_printer_supply_daily_readings`: PK `(snmp_device_id, supply_instance, reading_date)`.

| Column | Type | Notes |
|---|---|---|
| `reading_date` | date | UTC |
| `level` | integer NULL | last raw level of the day |
| `max_capacity` | integer NULL | last raw capacity of the day |

Indexes besides the primary keys: `(org_id)` on the two current tables, `(org_id, reading_date)` on the two daily
tables.

Why current rows as well as daily rows: a supply's description, type and colorant belong to the slot, not to a day;
the fleet page needs one indexed read that does not depend on which day a printer last answered; and the supply row is
the thing ordering will later attach a SKU and an "on order" flag to.

Raw values are stored, never a computed percentage. The decode rules (sentinels, percentage, type names) live in one
shared module, so a rule change never needs a backfill.

### 5.4 Writer

`processPollResults` (`jobs/snmpWorker.ts`) gains a final phase, after the raw insert and device stamp have committed:

1. A pure function takes the already shaped metric rows and returns printer readings, or nothing when the poll holds no
   printer OIDs. A switch or UPS poll costs one in-memory check and no query.
2. If there are readings, a **separate** system DB context upserts them. The whole phase is wrapped so a failure is
   logged with the enrollment and org and then dropped. The next poll writes the same rows again.

Rules:

- **Time:** the reading date and every `observed_at` use the server's receipt time: the result job's enqueue time
  where the job carries one, otherwise the time it is processed. Agent-supplied metric timestamps are not used here. A
  queue backlog across midnight can put a reading on the next day; the counter is cumulative, so no pages are lost.
- **Org:** `org_id` is selected from `snmp_devices` in the writing statement. If the enrollment is gone, nothing is
  written.
- **Current rows:** last value wins. Description, type and colorant arrive on roughly one poll in twelve
  (`SLOW_CADENCE_EVERY`); a poll without them keeps what the row has.
- **Daily counter:** `life_count = GREATEST(existing, new)`. Order-independent and idempotent, so a replayed or late
  result cannot move it backwards, and a printer that briefly answers 0 does not register as a reset.
- **Daily level and capacity:** last value of the day wins.
- **Write only on change:** an update is skipped unless a value differs or `observed_at` is more than an hour old.
  "Last reading" on the page comes from `snmp_devices.last_polled`, not from `observed_at`.
- An enrollment with no `asset_id` is still written (it is still a printer's history) but cannot appear on the page
  until it has an asset.

Every statement is an idempotent upsert, so a queued or replaying projector can be added later without changing the
tables (section 16).

### 5.5 Retention

Daily rows older than `PRINTER_READINGS_RETENTION_DAYS` (default 800, about 26 months, so a report can compare a
quarter with the same quarter a year earlier) are pruned by a job that follows `jobs/snmpRetention.ts` (ctid batches,
one context per batch). At about 6 daily rows per printer this is roughly 2,200 rows per printer per year. Current rows
are not pruned; they go when the enrollment goes.

### 5.6 No backfill

Readings start on the day W01 deploys. Up to 30 days of raw samples exist and could seed history, but few printers are
enrolled today and every newly enrolled printer starts with no history anyway, so the page has to handle "still
learning" regardless. W01 ships first and alone so that readings accrue while the rest is built.

## 6. Derivations

All of this is pure code in `packages/shared`, unit-tested against fixtures, and used by both the API and the web.

### 6.1 Supplies

- **Percentage:** `level / max_capacity`, clamped to 0–100, only when `level ≥ 0` and `max_capacity > 0`. This is the
  existing `groupSupplies` rule.
- **Sentinels** (RFC 3805): level `-3` is "some remaining" and shows as `ok` with no bar; `-2` and `-1` show as
  `unknown`. A sentinel supply never counts as low and never gets a run-out estimate. Today's device card shows every
  negative level as unknown, so moving it to the shared module visibly changes a `-3` supply there from "unknown" to
  "ok". That is intended; the W01 PR says so.
- **Receptacles:** for a waste container the level is the remaining **space** (RFC 3805), so low is still bad and the
  same thresholds apply. The supply type only changes the wording: "space left" and "full in ~N days". Some vendors
  report waste the other way round; that is a known limit until the supply class column is collected (section 12).
- **Retired slots:** a supply not seen for 24 hours while its printer is still reporting is hidden from the page. Its
  history stays.
- **Labels:** description if present, else colorant, else the type name, else "Supply `<instance>`".

### 6.2 Printer state

Each printer gets exactly one state, first match wins:

| State | Rule |
|---|---|
| `not_monitored` | Asset typed `printer`, not dismissed, with no enrollment, or only switched-off enrollments that never returned printer data. Shows "Set up monitoring". |
| `not_reporting` | The enrollment's collection status is not `ok` (the existing `CollectionStatus`: failing, no agent, no template, asset moved, never polled). Also a **paused** (switched-off) enrollment that has printer data: it shows its last known supplies, dimmed, with "Monitoring paused" and the date. Carries the reason and the date of the last good poll. |
| `no_supply_data` | Polling is healthy but the enrollment has no supply rows. Wrong template, an agent too old to walk tables, or a printer without the Printer MIB. |
| `critical` | A numeric supply at or below 10 %, or a run-out estimate of 7 days or less, or the printer's `noToner` flag. |
| `low` | A numeric supply at or below 20 %, or a run-out estimate of 14 days or less, or the printer's `lowToner` flag. |
| `ok` | Everything else. |

The `lowToner` and `noToner` flags come from `detected_error_state` (`decodeErrorState`). They are the only low signal
a sentinel-only printer has, which is why that one status field is stored.

The printer list is every asset typed `printer` plus every asset whose enrollment has a `network_printers` row, so a
multifunction device typed `unknown` still appears once it reports supplies. An asset with several enrollments shows
the current state of one: active before switched-off, then newest, the same rule `loadAssetMetricHistory` applies. So
the fleet read includes switched-off enrollments.

Summary cards count states: Monitored = all except `not_monitored`; Low supplies = `low` + `critical`; Runs out in 14
days = any estimate ≤ 14; Not reporting; Not monitored.

### 6.3 Run-out estimate

Per numeric supply, from its daily percentages over the last 30 days:

1. Cut the series at the last **replacement**: a day-over-day rise of 15 points or more. Only days after it count.
2. Require at least 7 days between first and last point, at least 3 points, and a fall of at least 2 points. Otherwise
   there is no estimate.
3. Rate is `(first − last) / days`. Estimate is `last / rate`, rounded down, shown as "~N days" and capped at
   "180+ days".

The tooltip states the basis ("34 % → 12 % over 21 days"). This is a straight line through level history. #13018
suggests burn rate from page counts; that needs a rated yield per cartridge and belongs with SKU mapping.

### 6.4 Pages

**The unit is a series: one asset and one serial number.** An asset can have more than one enrollment: an old one
switched off beside a new one, or two left active by an org merge that found the same IP in both orgs (both then poll
the same address). So daily readings from all of an asset's enrollments are pooled, then split by serial number:

- Same serial, or no serial on any of them: one series, with one value per day, the highest. A printer polled twice
  is counted once, and history carries across a re-enrollment.
- Different serials: separate series and separate usage rows. A serial that changes on one enrollment starts a new
  series the same way.

Known limit: two different printers that share an asset after a merge and expose no serial are pooled into one series.

Pages for a window are the sum of differences between adjacent days of a series. The baseline is the last reading
before the window, or the first reading inside it; a window that starts before the first reading is marked partial.
Two things break the chain, and each is reported on the row instead of being added up silently:

| Break | Rule |
|---|---|
| Count went down | A reset. The new value is the pages since the reset, the same treatment as `toResetAwareDeltas`. |
| Implausible jump | More than 200,000 pages per elapsed day. Counted as zero. |

"Pages 30 d" on the Supplies tab is the same calculation, summed over the asset's series.

### 6.5 Replacements

The same 15-point rise, reported per supply with its date. Used for "Replaced" on the Usage tab. Nothing is stored;
it is recomputed from readings.

## 7. API

New route file `routes/monitoringPrinters.ts`, mounted under `/monitoring`. Same gate as the other monitoring reads:
`devices:read`, scopes organization / partner / system. All reads run in the request's `withDbAccessContext`. No
system-context escalation.

- **Org scope is an explicit predicate** (`org_id = ANY(accessible orgs)`, narrowed by `orgId`), following
  `routes/analyticsQueryScope.ts`. RLS stays the backstop, but a partner-wide read must not rely on the policy alone
  to keep the planner off other tenants' rows. Check the plan as `breeze_app` at a few thousand printers.
- **Site restriction is always applied** through the asset's `site_id` for a site-restricted caller, whether or not a
  `siteId` filter was sent (precedent: `routes/discovery.ts`).

**`GET /monitoring/printers?orgId=&siteId=`**

```
{ generatedAt, truncated,
  summary: { monitored, low, critical, runsOutSoon, notReporting, notMonitored },
  printers: [{ assetId, name, orgId, orgName, siteId, siteName, ipAddress, manufacturer, model, serialNumber,
               state, stateReason, lastPolledAt, lifeCount, pages30d, pages30dPartial, errors: string[],
               supplies: [{ instance, label, colorant, type, kind: 'consumable'|'receptacle',
                            percent, levelState: 'numeric'|'ok'|'unknown', runsOutInDays, estimateBasis,
                            lastReplacedOn }] }] }
```

The response is the whole scope, capped at 2,000 printers with `truncated: true` beyond that. The web filters, sorts
and searches client-side, as `MonitoringAssetsDashboard` does. Estimates use one range read over the daily supply
table for the scope. Page totals are aggregated per printer **before** supplies are joined, so four cartridges cannot
multiply a printer's pages.

**`GET /monitoring/printers/usage?from=&to=&orgId=&siteId=`**

```
{ range: { from, to, days },
  orgs: [{ orgId, orgName, totalPages, printerCount, replacements,
           printers: [{ assetId, name, siteName, serialNumber, startCount, endCount, pages, pagesPerDay,
                        daysCovered, partial, firstReadingOn, breaks: [{ kind, on }],
                        replaced: [{ label, on }] }] }] }
```

`from` and `to` are UTC dates, inclusive, at most 366 days apart. The read is driven by daily rows in the range, so a
printer whose monitoring was paused during or after the period still counts.

Contracts the plan has to satisfy for a new route and service file: `mcpCoverage.ts`, the parked-fanout module list,
and the full API unit suite (not only touched files).

## 8. Web

- `pages/monitoring/printers.astro` and `components/monitoring/printers/` (page, supplies table, usage table,
  summary cards).
- Org scope from `useOrgStore`: all accessible orgs when none is selected, with the Organization column shown.
- Site filter, state filter and search are client-side over the loaded rows. Tab and filter live in the URL hash.
- CSV uses the existing `lib/csvExport.ts` and exports the rows as filtered.
- Sidebar: a "Printers" item in Fleet Management next to "Network", gated on `devices:read`. The label key goes into
  all eight locales.
- Empty states: no printers discovered (points to Network Discovery); printers discovered but none monitored (lists
  them with "Set up monitoring").
- Read-only, so there are no mutation handlers and nothing for `runAction`.
- `data-testid` on the cards, tabs, rows and export button for Playwright.

## 9. Tenancy contract

All four tables are shape 1 (direct `org_id`). They are telemetry, not config, so `org_id NOT NULL` and no partner axis.

| Obligation | What |
|---|---|
| RLS | Enabled, forced, `breeze_has_org_access(org_id)` for read and write, in the migration that creates the tables. |
| Migration | Idempotent, named to sort after the newest committed migration (currently `2027-02-02-160500-…`), no row writes. Adds `UNIQUE (id, org_id)` to `snmp_devices`. |
| Foreign keys | Composite to `snmp_devices(id, org_id)`, ON DELETE CASCADE, DEFERRABLE INITIALLY IMMEDIATE. `org_id → organizations(id)` with no action. Declared in Drizzle as well as SQL. |
| Org cascade | All four in `CORE_ORG_CASCADE_DELETE_ORDER`, alphabetical. The child-before-parent check runs on the computed topological order, which is how `snmp_metrics → snmp_devices` already passes. |
| Org merge | `repoint` entries in `orgMergeRegistry.ts`. The merge re-homes enrollments, not printer rows, so no custom executor. |
| Export policy | Every column `included`. No jsonb, no secrets. |
| Device lists | None. No `device_id` column, no Breeze device reference. Agent-device org moves leave SNMP data alone today (`moveOrg.coverage.test.ts`) and leave these alone too. |
| Verify | Forge a cross-tenant insert as `breeze_app`; run `rls-coverage`, `tenantCascade`, `orgMergeRegistry`, `orgLifecycleFoundations` (merge contract), `tenant-export-policy` and the erasure round trip against real Postgres. |

## 10. Testing

- **Shared decode:** sentinels, clamping, receptacle wording, retired slots, label fallback, error bits, estimate
  thresholds (too few days, too flat, replacement mid-series), series pooling (two enrollments with one serial counted
  once, two serials kept apart, a serial change mid-enrollment), page chain breaks (reset, implausible jump), partial
  windows. Table-driven.
- **Writer, unit:** a non-printer poll writes nothing; a fast poll keeps the description; a late result does not lower
  the daily counter; a transient zero count is ignored; an agent timestamp a year ahead does not move the reading date.
- **Writer, integration (real Postgres):** poll result → rows in all four tables; a forced failure in the printer phase
  leaves the raw metrics and the device stamp committed; unchanged values do not rewrite the row inside the hour.
- **Merge, integration:** two orgs with the same printer IP merge without a key or constraint failure, both
  enrollments keep their rows, and the survivor asset's usage counts overlapping same-serial days once.
- **Read, integration:** an org token sees only its org; a partner token sees all its orgs; a site-restricted user
  sees only their sites with no `siteId` sent; `truncated` at the cap; a paused printer with data is `not_reporting`
  with its last supplies, and still appears in usage.
- **Web:** component tests for each state row, the estimate tooltip, the partial-coverage and chain-break markers,
  card filters, CSV contents.
- **End to end:** one Playwright spec that loads the page against seeded readings.

## 11. Waves

| Wave | Contents | Rigor |
|---|---|---|
| W01 | Tables, RLS, registrations, retention job, shared decode module (the web card switches to it in the same PR), ingest writer. No UI. | High: new tenant tables and the ingest path. |
| W02 | Fleet and usage reads, route, contract registrations. | High: tenant-scoped read. |
| W03 | Web page, sidebar entry, locales, docs page, Playwright spec. | Normal. |
| W04 | Registered report type `printer_usage`: PDF, CSV, scheduled email, optional portal exposure. **Only on the owner's go (O1).** | Normal; touches the report registry and about fifteen files. |

W01 merges and deploys first so readings accrue. Multi-wave, so the plan registers a feature with wave sub-issues.

## 12. What this leaves for the later steps

- **Alerts:** an evaluator over the current rows that calls `createSourcedAlert`. D7's constants become partner
  default → org override settings at that point.
- **Ordering:** SKU mapping and "on order" state attach to `network_printer_supplies`, in records with their own
  identity so a replaced cartridge or a deleted enrollment never rewrites a purchasing decision. Replacement detection
  (6.5) is what clears "on order".
- **Billing:** page deltas (6.4) feed charge rows the way `ai_usage_charges` feed `ai_usage` invoice lines. Invoices
  snapshot their own quantities, so readings do not have to be immutable evidence.
- **Better printer data:** the built-in templates do not collect the counter unit (impressions or sheets), the supply
  class (consumed or filled), the supply's colorant index, or the supply unit. All four are static descriptors, so
  collecting them later loses nothing. Billing needs the counter unit before it charges per page.
- **Drop-ship:** `sites.address` is untyped jsonb with no validation. Ordering will have to fix that first.

## 13. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Read through `snmp_metrics`, no new tables | Nothing to register or migrate. But 30 days of history at most, a heavy partner-wide read, and nothing durable for billing. Every week on A is a week of page history that can never be recovered. |
| B | Daily reading tables only; current state is the newest day's rows | Two tables. But slot descriptors are repeated on every day and need a carry-forward rule, "current" depends on which day a printer last answered, and ordering would have to create the supply entity later and seed it. |
| **C** | **Current rows plus daily readings (chosen)** | Four small tables and their registrations. Flat indexed fleet read, descriptors stored once, durable history from day one, and the supply row ordering needs already exists. |
| D | Generalise `metric_rollups` to SNMP devices | Would serve every SNMP metric, but re-keys a hot shared table, stores numbers only (no description or colorant) and still needs a printer read model on top. |

The first draft chose B. Codex argued for C on slot lifecycle, and the argument held.

## 14. Risks

| Risk | Mitigation |
|---|---|
| Printers report nonsense: levels stuck at 100 %, sentinels only, a count that jumps. | Raw values stored; sentinels never shown as numbers; counter is day-max; chain breaks are reported, not summed; estimates need a real fall over real days. |
| Supply instance numbers change after a firmware update. | The supply appears as a new slot with fresh history and the old one retires after 24 hours. Accepted; the description makes it recognisable. |
| An agent too old to walk tables. | Row state `no_supply_data`. The existing legacy-walk warning already logs it. |
| The printer phase fails for a long time and days go missing. | Each failure is logged with the enrollment. Raw samples remain for 30 days, so a one-off recovery from them is possible; a standing reconciler is not built (section 16). |
| UTC day boundaries skew a "month" by hours for far-off time zones. | Accepted for reporting. Billing will decide its own boundary. |
| The estimate read grows with fleet size (30 days × supplies × printers). | Capped scope; one range read on an `(org_id, reading_date)` index. If it ever matters, store the estimate on the supply row at write time. History makes that a pure optimisation. |
| Several markers, or a counter in a unit other than pages. | First valid marker, as the device card does today, with the marker instance recorded. Known limit until the counter unit is collected. |
| After a same-IP org merge one asset has two active enrollments, and the fleet page shows the current state of only one. | Pre-existing: the asset page has the same limit, and the merge leaves both enrollments polling. Usage still counts both (6.4). Not fixed here. |
| `UNIQUE (id, org_id)` and a composite FK on `snmp_devices` change what org merge must defer. | The merge contract suite runs in W01. If it cannot be made to pass, fall back to a plain FK with the org copied by the writer, and say so in the PR. |

## 15. Open questions for the owner

None of these was answered explicitly. Each proceeds on its recommendation; O1 and O2 are cheap to change before W03,
O3 is not changeable after W01 deploys.

- **O1. Does step 1 include the registered report (W04)?** The Usage tab and CSV answer "how many pages did this
  client print". A registered `printer_usage` report adds PDF, scheduled email and optional client-portal exposure.
  Recommendation: ship W01–W03, look at real numbers from real printers, then decide.
- **O2. Sidebar placement.** "Printers" under Fleet Management, next to "Network". The alternative is a third tab on
  the Network page, which is smaller now but has no room for ordering and billing later.

- **O3. The UTC day cut-off is permanent for stored rows (D5).** Every page is counted once, but a "day" and a "month"
  end at 00:00 UTC, which is mid-afternoon in North America. For a usage report that is a fixed meter-reading time.
  Bucketing by the site's time zone instead means deciding what a site's time zone is first. Recommendation: UTC.

## 16. Quorum record

Codex (gpt-6.2-astra, xhigh, read-only) was given the facts in sections 1 and 5.1 and four candidate designs, without
the author's pick.

**Adopted**

- Current-state rows next to daily history (approach C instead of the draft's B).
- Enrollment identity. The author had chosen the discovered asset; Codex pointed at the org-merge path that re-homes
  two enrollments onto one asset, which the author then confirmed in `orgMergeCustomExecutors.ts`.
- Composite deferrable foreign key to `snmp_devices(id, org_id)`.
- Usage driven by readings rather than by currently active printers; pages aggregated before supplies are joined;
  explicit org predicate and an always-on site predicate.
- A serial change as a break in the page chain.
- RFC 3805 semantics for receptacles (level is remaining space). The draft had them inverted.

**Not adopted**

- *A queued projector that recomputes daily rows from raw samples, with a periodic reconciler.* It gives replay and
  recovery of missed writes, but it is a second derivation path, and reading one printer's day out of `snmp_metrics`
  is not served by the existing index. The inline writer's upserts are idempotent and order-independent, so a
  projector can be added later against the same tables.
- *Per-marker grain as part of the key.* One meter per printer, with the marker instance recorded.
- *Collecting counter unit, supply class, colorant index and supply unit now.* Static descriptors; deferring them
  loses no history (section 12).
- *Server-side keyset paging for the fleet read.* The estimate is computed from history at read time, so sorting by
  it needs the whole scope anyway; a capped full read with client-side sorting matches the existing dashboards.

**Builder check** (fresh reviewer, read the revised draft against the code). It confirmed the code claims in sections
1, 5.2, 5.4 and 9, and raised three things, all folded in:

- An asset can carry several enrollments, so per-enrollment rows do not add up to per-printer usage by themselves.
  Answer: series pooling by serial number (6.4).
- Section 6.2 put "paused" under an active enrollment, which the code never produces. Answer: a paused enrollment with
  data is `not_reporting`; without data it is `not_monitored`.
- Rows accrue in a fixed shape from W01. Answer: the approval gate in the header, and O3.
