---
title: Device questions belong on the Devices list
status: draft, owner questions open (§9)
date: 2026-12-28
issues: "#14971, #14969, #14998, #15038"
related: "docs/agents/ui-coherence.md rules 5, 6 and 7; docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md"
---

# Device questions belong on the Devices list

**Evidence.** Facts come from reading `origin/main` and are verified unless marked otherwise; §6 says what was measured.
API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, unless they start with `apps/`, `packages/` or `docs/`.

**Words.** A **fact** is the stored answer to a question about one device ("is the disk encrypted?"). A **catalog field**
is a filter field that works on every device list and in a device group's rule. A **list field** works on every device
list, but not in a rule. A **page field** works only on the page that brings its data.

**In short.** The pages stay. Their facts become ordinary columns and filters, in three stages. Each stage is complete
and useful alone:

| Stage | What people get | Database |
|---|---|---|
| **1** | antivirus, firewall, encryption, password policy and OneDrive facts on every device list and in groups | none |
| **2** | Admin audit and Device time on the shared list, with their facts everywhere | a few stored values for admin accounts |
| **3** | "which devices drift from the baseline" and "which are below a CIS score" | one index per result table, three columns |

## 1. What a technician wants to do

1. **Combine questions.** "Windows laptops with no disk encryption *and* no firewall." Today each half is on its own page.
2. **Keep a question.** "Devices without real-time protection, every Monday, and in a report." Today the antivirus page
   can filter this, but the filter cannot be saved as a device group.
3. **Follow a number.** "14 devices do not comply with the baseline. Which ones?" Today no page lists them.
4. **Find the weak ones.** "Servers below a CIS score of 70: run the fix script." Today there is no score filter.
5. **Look a person up.** "Where is `jsmith` an administrator?" Today Admin audit finds the devices, and that is all.

## 2. What exists today

### 2.1 The pages

Five of the seven pages already show the shared list (`components/devices/list/DeviceListView.tsx`). What is missing is
that their columns and filters stop at the edge of their page.

| Page | Component | Shared list? | What else is on the page | Data |
|---|---|---|---|---|
| `/security/antivirus` | `security/AntivirusPage.tsx`, `antivirusDeviceList.tsx` | yes | tiles, coverage, chart by product | `security_status` |
| `/security/firewall` | `security/FirewallPage.tsx` | yes | tiles, coverage | `security_status` |
| `/security/encryption` | `security/EncryptionPage.tsx` | yes | tiles, details drawer with recovery keys | `security_status`, `device_recovery_keys` |
| `/security/password-policy` | `security/PasswordPolicyPage.tsx` | yes | tiles, common failures, details drawer | `security_status` |
| `/onedrive` | `onedrive/OneDriveFleetPage.tsx`, `onedriveDeviceList.tsx` | yes | four tiles | `onedrive_device_state` |
| `/security/admin-audit` | `security/AdminAuditPage.tsx` | **no**, own table | tiles, accounts per device in a folded row | `security_status.local_admin_summary` |
| `/devices/time` | `devices/time/FleetTimeSyncReport.tsx`, `DomainGroupView.tsx` | **no**, own table | "By domain" view, two exports, time commands | `device_time_status`, daily history |

Two questions cannot be asked. **Baseline drift:** `auditBaselines/ComplianceDashboard.tsx` and
`BaselineComplianceTab.tsx` show counts that are not links; one device's deviations are at `GET
/audit-baselines/devices/:deviceId`. **CIS score:** `cisHardening/CisComplianceTab.tsx` draws its own list, one row per
device and baseline; `GET /cis/compliance` takes `minScore` and `maxScore`, but the page does not offer them.

### 2.2 The list and its two kinds of field

- **Catalog fields** are declared in `services/filterFieldCatalog.ts`, compiled in `services/filterEngine.ts` and
  mirrored in `components/filters/filterFields.ts` (parity test). They work on every list, in groups, and in the AI
  device tools.
- **Page fields** come from a *projection*: a request to `POST /devices/query` names it in `include` and gets extra
  columns, sort keys and filter fields (`services/deviceListQuery/projections/`), at most three projections a request.
- A **device group** is the only saved set of devices (coherence rule 6). **Save as group** is blocked while a page
  field is in the filter (`components/devices/DeviceFilterToolbar.tsx`).
- Dynamic groups are re-evaluated when a write announces a changed field (`requestDeviceGroupReevaluation`).

### 2.3 Where the facts are stored

| Fact | Stored how | Ready for a filter on a long list? |
|---|---|---|
| Antivirus product, real-time protection, threats, firewall | plain columns, one row per device | yes |
| Encryption state and method, password policy, account counts | JSON, worked out by one bounded read per device that all conditions of a request share (`projections/securityStatusValues.ts`) | yes, measured (§6) |
| Admin issues, admin account names | worked out in TypeScript from JSON (`parseLocalAdminSummary`, `routes/security/helpers.ts`) | no |
| OneDrive counts and states | plain or generated columns, one row per device | yes |
| Time health and findings | `device_time_status.health` and `findings` (text array, GIN index), one row per device, worked out with the device's policy at each report (`services/timeSync/ingest.ts`) | yes |
| Baseline result | `audit_baseline_results`, a **history**: a new row per device at each hourly check | no, needs "the newest one" |
| CIS result | `cis_baseline_results`, a **history**: a new row per scan | no, same |

## 3. Ways to do it

**A. Keep the pages, fill the gaps.** Put Admin audit, Device time and CIS on the shared list and add a drift list.
*Cost:* the least. *Breaks:* nothing. *Leaves:* situations 1 and 2 unsolved.

**B. Make the facts part of the list; the pages become prepared openings of it. Recommended.** A page keeps its address,
menu entry, tiles and drawer, and shows the same list with its columns already on. *Cost:* three stages, no new table.
*Breaks:* nothing people use; three hand-drawn tables go and their old links keep working.

**C. Remove the pages.** Every address redirects to `/devices`. *Cost:* the API work of B. *Breaks:* tiles,
the product chart, common failures, "By domain" and the evidence downloads lose their place.

**Recommendation: B, stage 1 first.** It answers all five situations, keeps what a list cannot show (coherence rule 7) and
adds **no new saved object**. Not in this spec: partner-wide audit baselines, a filter on one named CIS check, trends.

## 4. Rules for every new field

### 4.1 One definition per fact

There are five **families**: security, onedrive, time, baseline, cis. Each has three small files:

- `packages/shared/src/deviceFacts/<family>.ts`: key, type, operators, values, needed permission, whether a group may use
  it, and the sort keys. The API and web catalogs and the shared list of sort keys all read it.
- `services/deviceFacts/<family>.ts`: one compile function per field, read by the filter engine and by the family's
  projection. So a field means the same on its page, on the Devices list and in a group.
- `components/devices/facts/<family>.tsx`: the columns.

Fields that exist today keep their keys (`securityStatus.firewallEnabled`, `onedrive.…`), so old links keep working.
The bounded read of JSON values goes with them into the filter engine: one read per device, shared by all conditions.

| Stage | Family | Fields (**new** ones bold) | In a group? |
|---|---|---|---|
| 1 | Security | reported, provider, antivirusStatus, realTimeProtection, threatsDetected, firewallEnabled, encryptionStatus, encryptionMethod, recoveryKeyEscrowed, passwordPolicyCompliant, localAccounts, adminAccounts | yes |
| 1 | OneDrive | the filter fields of `onedriveDeviceList.tsx` | yes |
| 2 | Security | **adminIssues**, **adminAccountName** | yes |
| 2 | Time | **reported**, **health**, **findings**, **role**, **source**, **domain**, **lastReportedAt** (Windows only) | yes |
| 3 | Baseline | **result**, **deviations**, **checkedAt** | **no** (§4.4) |
| 3 | CIS | **result**, **score**, **failedChecks**, **baselineName**, **checkedAt** | yes |

`securityStatus.status` and `riskLevel` stay page fields: they also depend on whether the device is online.

### 4.2 Three answers stay three

| Answer | Cell and export | Filter that finds it |
|---|---|---|
| the device sent **no report** | Not reported | "reported is no", and no filter on a value, also not a negative one ("provider is not X") |
| it sent a report **without this value** | Unknown | "is unknown", and a negative filter, as today |
| the value is **zero** or empty | 0, None | "equals 0", "has no issues" |

This holds for the cell, the filter, the sort (the first two last, both ways), the tiles and the export. Number fields
get the choice "is unknown". Two exceptions: `recoveryKeyEscrowed` is known for every device, and `threatsDetected` is
stored as 0 when a report has no count (`threat_count` is NOT NULL), so its 0 is shown as "None reported". For CIS the
three are not scanned, scan failed, and a score of 0. In a group's rule, dates take only "within the last" and "not
within the last".

### 4.3 The shared list (all in stage 1)

- **Columns.** The column chooser of every full device list gets a group per family, all off by default. A family's
  projection goes into `include` only while the list shows, sorts by or filters by one of its fields. `show=<family>` in
  the address switches its default columns on for this visit and never changes a person's saved columns.
- **Sort keys are registered.** The list accepts only keys in `DEVICE_LIST_PROJECTION_SORT_KEYS`
  (`packages/shared/src/constants/deviceListColumns.ts`). P1 builds that list from the family files, with an empty list
  for the later families. After that each family's API part writes its keys only in its own file.
- **Device class "All".** Sorting by a projection is off there today, because `deviceListSortKeyAllowed` takes such a
  key for class `agent` only. The API can already do it when a key has a type (`projectionUnionOrder` in `classes.ts`).
  P1 gives every fact key a type and allows it; network and manual devices come last. Showing all *organizations*
  switches no sort off.
- **Export.** One export takes at most 24 page-specific columns (`DEVICE_LIST_EXPORT_MAX_PROJECTION_COLUMNS`), and all
  families together have more. P1 moves the number into `packages/shared` and raises it to 64, above all families
  together plus the largest page; a test counts them. `MAX_PROJECTIONS` goes from 3 to 8: five families and three of the
  page.
- **One result.** Rows, tile counts, export and "select all matching" (targets) compile a field with the same function.

### 4.4 Permissions

- No new permission. Security, OneDrive, time and CIS facts need `devices:read`, as the Devices list does. Organization
  and site scope come from the list, unchanged. Recovery keys stay in the drawer, with its own permission.
- **Baseline facts need `audit:read`, everywhere:** columns, filters and sorts, in rows, tile counts, exports and
  targets. They are offered only to people who have it. A request that names one without it gets 403 `ACCESS_DENIED` and
  no partial answer. The page says: "You need permission to read audit data for the filter 'Baseline result'. Remove it
  to see the list."
- **Baseline facts are list fields.** Until sharing of such groups is decided (question 7), no rule can hold one: not a
  group, its preview or its member list, not an alert rule, and not an AI tool that saves a rule. `checkRequestRule`
  refuses it for everybody, and the save button says: "Groups cannot use 'Baseline result' yet. Remove it to save this
  filter."

### 4.5 Groups

- **A saved group is never wider than the list.** A page can lock a filter (Device time locks "Windows"). Today the
  toolbar names it as "not saved". From P2 the rule is the page's own filter **and** the person's
  (`combinePresetFilter`), and the dialog shows both. If the page's filter cannot be a rule, saving is off, with the
  reason: "This page's own filter '<name>' cannot be saved in a group." Search text and device class are not rules;
  while one is active, saving is off too and says which one to remove.
- **Re-evaluation.** Each writer compares old and new facts and announces only the changed fields, like
  `services/hardwareGroupFilterFields.ts`, after the commit. An unchanged report announces nothing.
- **The clock.** "Stale admin account" means no login for more than 90 days, so it changes without a report.
  `securityStatus.adminIssues` joins `TIME_RELATIVE_FIELDS` (`services/groupFilterRefs.ts`), which the existing sweep
  reads.
- **Running things.** These fields come from what the device says about itself, so they join
  `EXECUTION_REFUSED_AGENT_FIELDS`. To run something on such a group, use a reviewed group. Ticking rows stays as it is.

### 4.6 Upgrade: old and new servers side by side

During an update, old and new API processes, workers and web pages run at the same time. An old API refuses a field or
projection it does not know, an old worker cannot evaluate a rule with it, and an old writer leaves a stored value
stale. So:

1. **The server says which fields it knows.** `GET /devices/query/fields` returns for each family "list" and "group" yes
   or no, and which extra search fields it takes (§4.7). The web offers only those. No answer means none.
2. **Release one: writers first.** The API parts ship. Every process now knows the fields and writes the new values, but
   the answer says no, and the old pages stay as they are.
3. **One last pass.** The first process of the next release starts a batch job that works out again every row an old
   writer touched (§5.2, §5.3) and records its end in `system_one_time_tasks`. No older writer is left then: the upgrade
   guide already says to stop all old processes when a release is skipped. A failed job is retried and opens nothing.
4. **Release two: the pages and the filters open.** The page parts ship here, never earlier, so no page loses a filter
   in between. Until the pass is recorded, a new page shows its list with the note "Preparing filters" in place of the
   new ones. A rollback to release one finds nothing it cannot read.

Stage 1 stores nothing and needs no pass, so its list fields and pages open at once: a request that shows, sorts or
filters by a fact also names its projection, which old servers know, and stays within the old limits (3 projections, 24
export columns, no such sort under class "All") until the next release. Its **group** use opens one release later. If a
server still refuses a filter, the list says so and keeps the filter; it never drops it and shows more devices.

### 4.7 Old searches

`q` in an address keeps its meaning. Admin audit finds devices **or accounts** today and the CIS tab devices **or baseline
names**; the shared list uses the same key for device search only. So these two pages let the list search one field more:
the request gets `searchAlso: ['securityStatus.adminAccountName']` or `['cis.baselineName']`, for rows, counts, export and
targets, and "select all matching" names that field as reported by the device. "Open in Devices" turns the text into a
filter: device name contains, **or** account name contains.

**Older agents** need no change. What an agent never sent is "Not reported"; one that stopped sending keeps its last
answer, with its date in "Last report".

## 5. The three stages

### 5.1 Stage 1: security and OneDrive

No migration and no stored copy. The five pages keep their address, tiles and drawers; their columns and filters come from
the fact files. Firewall's tiles become links that filter the list. "Open in Devices" and "Save as group" work on all five.

### 5.2 Stage 2: Admin audit and Device time

**Admin audit.** Its own table goes. The page shows the shared list with columns Admin accounts, Issues, Local accounts. A
row action **Details** opens a drawer with the accounts (name, type, enabled, last login, issues), built like
`PasswordPolicyDetailsDrawer`. The old keys `issue`, `os` and `page` are translated once; `q` stays (§4.7). The old
`issue=not_reported` means "no account list", so it becomes "reported is no **or** admin issues is unknown". Four of the
seven tiles add up accounts today; they become device counts ("Devices with a default account"), so each opens its list.
Account names are searchable, but an export holds them only when the person ticks "Include account names" (question 6).

*Stored values.* Issues and names are worked out only in TypeScript today, from many shapes of JSON, so SQL has nothing to
read. Migration on `security_status`: `admin_issue_types`, `admin_account_names` (text arrays, names in lower case),
`admin_oldest_login_at` (timestamp), `admin_facts_for` (text).

- Ingest writes them with the existing helpers. An empty array is "none"; NULL is a report without an account list.
- An old writer changes the report but not these columns. `admin_facts_for`, a short hash of the report they were made
  from, shows that; the last pass (§4.6) redoes each row where it is missing or differs.
- `stale_account` is stored only when the agent said so; else it is read as an `admin_oldest_login_at` older than 90
  days.

**Device time.** `/devices/time` stays with its two tabs. **Devices** becomes the shared list, locked to Windows, with
columns Time health, Findings, Role, Time source, Last report. Time commands become bulk and row actions
(`devices:execute`, as today). All old hash keys keep their meaning.

- **Every view of device time uses the same stored state** (`device_time_status.health` and `findings`, worked out with
  the policy of the moment at each report): the list, "By domain", both downloads, the device's own page and the AI
  tools. Today "By domain", the current download and the device page work the policy in live (`fleetHealth`,
  `getDeviceTimeStatusView`), so their numbers could differ from the list. A policy change shows after the next report;
  "Last report" makes that visible (question 4).
- **By domain** keeps its groups, also "No domain", and its four counts, also "Unknown". Each count links to the list
  with the same condition that counted it. A device without a report is in both groups today and stays there: Unknown is
  "health is unknown **or** reported is no", and No domain is "domain is empty **or** reported is no".
- **Both evidence downloads stay** as they are, with their buttons, file names and columns: the current state
  (`/time-status/export`) and the daily history (`/time-status/history/export`). The list's own export is an extra.

### 5.3 Stage 3: baselines and CIS

**The newest result, by an index.** The answer of a device is found by one indexed read of its newest row per active
baseline, `ORDER BY checked_at DESC, id DESC LIMIT 1`. The other way is a mark on the newest row. Both were measured (§6):

| | Indexed read (chosen) | Mark on the newest row |
|---|---|---|
| Reads | one index entry and one row per device and baseline | about 40 times fewer pages, one row per marked entry |
| Writers | no change, no locks | every writer locks the device; the hourly pass must be split into many transactions |
| Old writer during an update | its row is the newest and needs only its verdict (below) | its row has no mark, and the old answer stays |

The index is `(org_id, device_id, baseline_id, checked_at DESC, id DESC)` on both tables. It replaces the shorter
`(org_id, device_id…)` index of each, so writes do not get more expensive. The organization must come first: without it,
the planner took the old index and read the whole history. Marks come back only if the measurement in P12 or P13 fails.

**One winner per device**, chosen before paging by one function that rows, filter, sort, tiles, export, targets and
averages all use.

- *Baseline:* the newest result against the one active baseline for the device's organization and system.
- *CIS:* of the newest results against each active baseline, the measured one with the **lowest score**; equal scores: the
  newest, then the baseline's id. Score, failed checks and date all come from that row (question 2).

**Drift.** `baseline.result` is one of:

| Value | Shown as | When |
|---|---|---|
| `matches` | Matches | the last conclusive check found no difference |
| `drifting` | Drifting | the last conclusive check found at least one real difference |
| `not_verified` | Could not be verified | some rule could not run and nothing was ever proven |
| `not_checked` | Not checked | no result, or no active baseline for this device |

**Evidence.** A check that proves nothing carries the last verdict over, but stores only its own inconclusive list. So
`audit_baseline_results` gets `verdict`, `deviation_count` (real differences only) and `verdict_result_id`: the result
that found the drift; a conclusive check names itself. The **Deviations** drawer shows the differences of *that* result
with its date, and above them: "Found on <date>. The last check on <date> could not run 3 rules." The history cleanup
only counts rows today (`jobs/historyRetention/complianceEvents.ts`); once it deletes, it keeps a result that a kept row
names.

Rows from before, or from an old worker, have no verdict. When a check proves nothing and the previous row has none, the
evaluator looks for the last conclusive result in the history, as `driftPrecedesNonCompliantVerdict` does today, so
proven drift is not lost. The last pass gives each newest row its verdict the same way; until then it reads as Not
checked. CIS needs no new column: `cisMeasuredSql` (`services/cisScore.ts`) already tells a measured scan from a failed
one.

**One number for one question.** Today the baseline summary counts pairs of device and baseline over the whole history,
also for inactive baselines, and a device with one measured and one failed CIS scan counts in two tiles. Both summaries
change:

- They count **devices**, each once, by its winner, within the list's own scope (organization, sites, removed devices
  left out). Tiles come from the list's counts endpoint and open `/devices` with the same filter, so a number equals its
  list.
- `cis.result` is `measured`, `scan_failed` (nothing measured, at least one scan failed) or `not_scanned`. A measured
  device with a failed scan stays `measured`, and its cell adds "1 scan failed".
- An average is taken over exactly the devices with a score, in the same statement as their number, and shows it: "71,
  142 devices". The AI tools (`aiToolsAuditBaselines.ts`, `aiToolsCisBenchmark.ts`) and the posture report
  (`postureEvidence.ts`) work out their own today; they move to the winner too. The report keeps its age limit.
- The row per baseline stays, for active baselines only. The endpoints keep their addresses and field names; the docs
  and the release note say that they now count devices.

**Pages.** The Compliance tab of a baseline (`/audit-baselines/[id]`) gets the shared list with a Deviations drawer; the
dashboard's counts become links, and Non-compliant splits into Drifting and Could not be verified. The Compliance tab of
`/cis-hardening` becomes the shared list, one row per device, lowest score first, with quick filters Below 50, Below 70,
Scan failed, Not scanned and a **Findings** drawer. Old `osType` is translated, `q` stays (§4.7). A picker above each
list shows one named baseline; its filters (`baseline.thisResult`, `cis.baselineScore`) are page fields, so they cannot
be saved in a group. "Below 70" never finds a failed scan.

A CIS baseline that is switched on or off, renamed or moved to another system queues a whole evaluation of the groups
that use the family; for a partner-wide one, in the partner and all its organizations.

**All migrations:** no new table. New columns are classified in the export policy; row security, cascade and merge
registrations exist. File names sort after the newest committed one (now `2027-03-02-140000-…`).

## 6. Cost on a list of 10,000 devices

A statement has a 500 ms limit and a request a 1,500 ms deadline. "Answered" means within both, in three runs.

**Measured for round 2, stage 1:** the list's own code (page and total) on a test database with 10,000 devices.

| Request | Result |
|---|---|
| each security filter alone (22 conditions), each sort key alone (15) | all answered |
| 3 plain facts, plain sort; 3 JSON facts, 1 plain, sort by a JSON fact | answered |
| all 5 JSON facts and a sort by a JSON fact, with AND; the same 5 or 3 plain facts with OR | **over the limit**: the list says to narrow the filter |

So **no security field needs a stored value** for the list. OneDrive uses plain columns; it was not measured.

**The measurement that decides.** P3 (security) and P5 (OneDrive) repeat this for rows, tile counts, export, targets and
the evaluation of a group, with reports of realistic size. A JSON fact gets a stored value only if it is not answered (a)
alone, or (b) with any two other JSON facts and a sort by one. All five at once may still answer "narrow the filter".

**Measured for round 2, stage 3:** tables of the same shape in a plain database, not the list's code, with 10,000
devices, 110,000 audit rows (100,000 of them old) and 120,000 CIS rows. "Drifting" by index reads one row per device,
about 50,000 pages; with a mark about 1,300. Within the limit were: "Drifting and CIS below 70 and firewall off, lowest
score first", and both results of all 10,000 devices, sorted, without a filter. P12 and P13 repeat the first request
through the list's own code on the same numbers, for rows, tile counts, export, targets and averages.

So stored values are needed only for `adminIssues`, `adminAccountName` (stage 2) and the baseline verdict (stage 3).
**Not measured:** OneDrive and time fields, tile counts, export, targets and group evaluation.

## 7. What goes away

No address, menu entry, download or table goes, so no page needs a redirect.

| Removed | Replaced by | Old links |
|---|---|---|
| column and field code in `antivirusDeviceList.tsx`, `onedriveDeviceList.tsx` (stage 1) | `components/devices/facts/` | none |
| the hand-drawn table in `security/AdminAuditPage.tsx` (stage 2) | the shared list and a Details drawer | `issue`, `os`, `page` translated, `q` unchanged |
| the device rows in `devices/time/FleetTimeSyncReport.tsx` (stage 2) | the shared list | all keys translated |
| `cisHardening/CisComplianceTab.tsx`, `CisComplianceRow.tsx` (stage 3) | the shared list and a Findings drawer | tab key and `q` unchanged, OS translated |

## 8. Parts

Each part is at most about 800 changed lines with tests. P1 and P2 create an empty file per family (facts, columns, locale
file `locales/*/facts<Family>.json`), so later parts edit no shared index, catalog or locale file.

| Part | What | Files it owns | After |
|---|---|---|---|
| **Stage 1** | | | |
| **P1** API frame | fact files, field answer, registered and typed sort keys, class "All", export number, `MAX_PROJECTIONS`, permission per family, list fields refused in rules | `packages/shared/src/deviceFacts/**`, `constants/deviceListColumns.ts`, `validators/deviceList.ts`, `services/deviceFacts/**`, `filterFieldCatalog.ts`, `filterEngine.ts`, `requestRule.ts`, `deviceListQuery/{filter,run,classes,scope,export,counts,targets}.ts`, `projections/index.ts`, new `routes/devices/queryFields.ts` and `routes/devices/index.ts` | – |
| **P2** Web frame | column groups, `show=`, offer only known fields, group = page filter and own filter | `components/devices/facts/**`, `DeviceListView.tsx`, `DevicesPage.tsx`, `DeviceFilterToolbar.tsx`, `DeviceGroupMenu.tsx`, `deviceListClient.ts`, `filterFields.ts`, `lib/executionRefusedFields.ts` | P1 |
| **P3** Security API | the 12 fields, three answers, announcing, **the deciding measurement** | security fact files, `projections/securityStatus*.ts`, security part of `routes/agents/helpers.ts`, `recoveryKeyEscrow.ts` | P1 |
| **P4** Security pages | the four pages on the fact columns | `facts/security.tsx`, `components/security/**` | P2, P3 |
| **P5** OneDrive | fields, announcing, page | onedrive fact files, `projections/onedrive.ts`, OneDrive part of `routes/agents/heartbeat.ts`, `components/onedrive/**` | P2 |
| **P6** Close stage 1 | open the fields for groups (next release); docs | docs pages, `docs/agents/ui-coherence.md` §7 | P3, P4, P5 |
| **Stage 2** | | | |
| **P7** Admin values | migration, ingest, last pass, two fields, `searchAlso` | migration, `db/schema/security.ts`, new `services/securityFacts/`, security part of `helpers.ts`, `groupFilterRefs.ts`, security fact files, `deviceList.ts`, `run.ts`, `targets.ts` | P3 |
| **P8** Admin audit page | the list, drawer, export choice, table guard | `AdminAuditPage.tsx`, new `AdminAuditDetailsDrawer.tsx`, `facts/security.tsx`, `deviceListExport.ts` | P4, P7 |
| **P9** Time API | projection, fields, announcing; all views read the stored state | time fact files, `projections/time.ts`, `services/timeSync/**`, `routes/timeStatus.ts` | P1 |
| **P10** Time page | the list, commands as actions, links from By domain | `facts/time.tsx`, `components/devices/time/**` | P8, P9 |
| **P11** Close stage 2 | open the fields; docs | docs pages | P8, P10 |
| **Stage 3** | | | |
| **P12** Baseline API | migration with index, verdict and evidence, winner, summary | migration, `db/schema/auditBaselines.ts`, `auditBaselineService.ts`, `routes/auditBaselines.ts`, `aiToolsAuditBaselines.ts`, `complianceEvents.ts`, baseline fact files, `projections/baseline.ts` | P1 |
| **P13** CIS API | migration with index, winner, summary, posture report, announcing | migration, `db/schema/cisHardening.ts`, `cisScore.ts`, `aiToolsCisBenchmark.ts`, `postureEvidence.ts`, `routes/cisHardening.ts`, CIS part of `helpers.ts`, cis fact files, `projections/cis.ts` | P7, P12 |
| **P14** Baseline pages | list, drawer with evidence, linked counts | `facts/baseline.tsx`, `components/auditBaselines/**` | P2, P12 |
| **P15** CIS page | list, picker, drawer | `facts/cis.tsx`, `components/cisHardening/**` | P10, P13 |
| **P16** Close stage 3 | open the fields; docs | docs pages `security.mdx`, `cis-hardening.mdx` | P14, P15 |

**Shared, always one after the other:** `routes/agents/helpers.ts` (P3, P7, P13), the export policy registry (P7, P12),
the security fact files (P1, P3, P7), `deviceList.ts`, `run.ts` and `targets.ts` (P1, P7), and the table guard (P8, P10,
P15), which misses the tables of Admin audit, Device time and CIS today. **The shared sort keys belong to P1**; nobody
edits that list later. In stages 2 and 3 the API parts (P7, P9, P12, P13) ship in release one, the page and close parts
in release two (§4.6). A "close" part comes last in its stage, because its docs describe all parts before it. P3 and P5,
and P7 and P9, can run at the same time.

### Tests and browser walk per part

| Part | Tests (each seen red first) | Browser walk |
|---|---|---|
| P1 | every fact sort key is registered and has a type; class "All" sorts and puts other devices last; an export with every family's columns; a list field is refused in every rule; 403 without the family's permission in rows, counts, export, targets | none: no visible change |
| P2 | no projection in a request until needed; `show=` saves nothing; a field the server does not name is not offered; a group from a locked page holds the page's filter, or saving is off with a reason | `/devices` with class All: show Firewall, sort by it, export |
| P3 | each field finds the same devices as catalog and page field; the three answers for each field; an unchanged report announces nothing; the measurement | filter `/devices` by "no encryption" and "firewall off" |
| P4, P5 | old links give the same rows; "Open in Devices" gives the same number | open an old link on each page, "Open in Devices", compare the numbers |
| P6 | a rule is refused before opening and works after; a changed report moves a device into a group | save situation 1 as a group, open it |
| P7 | stored values equal the helpers over their fixtures; an old writer's row is redone; the pass stops and can run twice; stale flips with the clock; "select all matching" by account name reports that field | none |
| P8 | an old `q` finds an account name; names are in an export only when asked for | old `#q=<account>` link, tick two devices, open Details, reload, Back |
| P9 | list, By domain, both downloads and the device page give one health after a policy change; Unknown and No domain add up to the total | none |
| P10 | each old key; commands need `devices:execute`; a group from here says Windows | follow "Unknown" and "No domain" in By domain, both downloads, resync a ticked device |
| P12 | newest row wins with equal times; carried-over drift names its result, also when it was proven before the migration; an inactive baseline does not count; the 403 cases; the combined request; cascade, merge and export suites | none |
| P13 | lowest of two baselines wins everywhere; a late scan changes nothing; one measured and one failed scan count once; page, AI tool and report give one average; renaming a baseline updates groups | none |
| P14, P15 | each tile equals its list; nothing offered without `audit:read`; page fields cannot be saved; an old `q` finds a baseline name | click Drifting, open Deviations of a carried-over drift; use Below 70, open Findings |
| P11, P16 | a mixed set of old and new servers: nothing offered before the pass is recorded | the docs' own steps, once |

## 9. Owner questions

| | Question | Recommended | If nobody answers |
|---|---|---|---|
| 1 | Do Antivirus and Firewall stay as pages? | Yes, as prepared openings of the list | They stay |
| 2 | Which CIS score counts when a device has several baselines? | The lowest; an average hides a bad result | The lowest |
| 3 | Should a baseline fact need `audit:read` on the Devices list? | Yes, as on the baseline API today | `audit:read` |
| 4 | May time health be as old as the last report (about 30 minutes for an online device)? | Yes, on the condition that every view of device time uses the same stored state | Yes, with that condition |
| 5 | Do we ship ready-made device groups ("No disk encryption")? | Not now; quick filters give the same start | None |
| 6 | May admin account names be stored as a searchable column? | Yes, else the search of Admin audit is lost; they stay out of exports unless asked for | Yes, and out of exports |
| 7 | May a device group that uses a baseline fact be shared with people without `audit:read`? | No; stage 3 keeps these fields out of saved groups | No |
| 8 | Is stage 1 enough for version 1.0? | Yes; stages 2 and 3 come after it | Yes |
