---
title: Device questions belong on the Devices list
status: draft, owner questions open (§9)
date: 2026-12-28
issues: "#14971, #14969, #14998, #15038"
related: "docs/agents/ui-coherence.md rules 5, 6 and 7; docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md"
---

# Device questions belong on the Devices list

**Evidence.** Facts come from reading `origin/main` at `56ea2f8b`. What is said about today's code is **verified** (read)
unless marked **inferred**. API paths are relative to `apps/api/src/`, web paths to
`apps/web/src/`, unless they start with `apps/`, `packages/` or `docs/`. Nothing was run and no query was measured.

**Words.** A **question** is something you ask about each device ("is the disk encrypted?"). A **fact** is the stored
answer for one device. A **catalog field** is a filter field that works on every device list and in a device group's
rule. A **page field** is a filter field that works only on the page that brings its data.

## 1. What a technician wants to do

1. **Combine questions.** "Windows laptops with no disk encryption *and* no firewall." Today each half is on its own page.
2. **Keep a question.** "Devices without real-time protection, every Monday, and the same set in a report." Today the
   antivirus page can filter this, but the filter cannot be saved as a device group.
3. **Follow a number.** "14 devices do not comply with the baseline. Which ones?" Today the number is not a link and no
   page lists them.
4. **Find the weak ones.** "Servers below a CIS score of 70: run the fix script." Today there is no score filter, and the
   rows cannot be ticked.
5. **Look a person up.** "Where is the account `jsmith` an administrator?" Today Admin audit finds the devices, but
   nothing can be done with them there.

## 2. What exists today

### 2.1 The pages

Five of the seven pages already show the shared list (`components/devices/list/DeviceListView.tsx`, through
`HostedDeviceList` in `components/devices/DevicesPage.tsx`). What is missing is that their columns and filters stop at
the edge of their page.

| Page | Component | Shared list? | What else is on the page | Data |
|---|---|---|---|---|
| `/security/antivirus` | `security/AntivirusPage.tsx`, `antivirusDeviceList.tsx` | yes | tiles, coverage, chart by product | `security_status` |
| `/security/firewall` | `security/FirewallPage.tsx` | yes | tiles, coverage | `security_status` |
| `/security/encryption` | `security/EncryptionPage.tsx` | yes | tiles, details drawer with recovery keys | `security_status`, `device_recovery_keys` |
| `/security/password-policy` | `security/PasswordPolicyPage.tsx` | yes | tiles, common failures, details drawer | `security_status` |
| `/onedrive` | `onedrive/OneDriveFleetPage.tsx`, `onedriveDeviceList.tsx` | yes | four tiles | `onedrive_device_state` |
| `/security/admin-audit` | `security/AdminAuditPage.tsx` | **no**, own table | tiles, accounts per device in a folded row | `security_status.local_admin_summary` |
| `/devices/time` | `devices/time/FleetTimeSyncReport.tsx`, `DomainGroupView.tsx` | **no**, own table | "By domain" view, two exports, time commands | `device_time_status`, daily history |

The two questions that cannot be asked:

- **Baseline drift.** `auditBaselines/ComplianceDashboard.tsx` and `BaselineComplianceTab.tsx` show counts and an average
  score. The counts are not links. One device's deviations are at `GET /audit-baselines/devices/:deviceId`.
- **CIS score.** `cisHardening/CisComplianceTab.tsx` draws its own list, one row per device and baseline, lowest score
  first, filtered by OS and search. `GET /cis/compliance` takes `minScore` and `maxScore`; the page does not offer them.

### 2.2 The list and its two kinds of field

- **Catalog fields** are declared in `services/filterFieldCatalog.ts`, compiled in `services/filterEngine.ts`
  (`buildConditionSQL`) and mirrored in `components/filters/filterFields.ts` (parity test
  `filterFields.apiParity.test.ts`). They work on every list, in groups, and in the AI device tools.
- **Page fields** come from a *projection*: a request to `POST /devices/query` names it in `include`, and gets extra
  columns, sort keys and filter fields (`services/deviceListQuery/projections/`). A request takes at most three
  (`MAX_PROJECTIONS`, `packages/shared/src/validators/deviceList.ts`).
- **Save as group** is blocked while a page field is in the filter (`components/devices/DeviceFilterToolbar.tsx`).
- A **device group** is the only saved set of devices (coherence rule 6).
- Dynamic groups are re-evaluated when a write announces a changed field (`requestDeviceGroupReevaluation`,
  `jobs/deviceGroupJobs.ts`). Security, OneDrive and time reports announce nothing today, because no rule can use them.
- A group whose rule reads a value the device reports about itself is refused as a target for running things, unless it
  is a reviewed group (`EXECUTION_REFUSED_AGENT_FIELDS`, mirrored in `lib/executionRefusedFields.ts`).

### 2.3 Where the facts are stored

| Fact | Stored how | Ready for a filter on a long list? |
|---|---|---|
| Antivirus product, real-time protection, threats, firewall | plain columns, one row per device | yes |
| Encryption state and method, password policy, account counts | worked out from JSON on every read (`projections/securityStatusValues.ts`) | works, but reads the JSON of each candidate |
| Admin issues, admin account names | worked out in TypeScript from JSON (`parseLocalAdminSummary`, `routes/security/helpers.ts`) | no |
| OneDrive counts and states | plain or generated columns, one row per device | yes |
| Time health and findings | `device_time_status.health` and `findings` (text array, GIN index), one row per device, worked out with the device's policy at each report (`services/timeSync/ingest.ts`) | yes |
| Baseline result | `audit_baseline_results`, a **history**: a new row per device at each hourly check | no, needs "the newest one" |
| CIS result | `cis_baseline_results`, a **history**: a new row per scan | no, same |

Agents send security status about every 5 minutes and time status about every 30. **Inferred, to check in the part that
uses it:** no writer other than `routes/agents/helpers.ts` changes the JSON-based security facts.

## 3. Ways to do it

**A. Keep the pages, fill the gaps.** Put Admin audit, Device time and CIS on the shared list and add a drift list. *Cost:*
about five parts, one small migration. *Breaks:* nothing. *Leaves:* situations 1 and 2 unsolved.

**B. Make the facts part of the list; the pages become prepared openings of it. Recommended.** Each fact becomes a
catalog field with a column that any device list can show. A page keeps its address, menu entry, tiles and drawer, and
shows the same list with its columns already on. *Cost:* twelve parts, two migrations, no new table. *Breaks:* nothing
people use; two hand-drawn tables go away and their old links are translated.

**C. Remove the pages.** Every address redirects to `/devices` with a filter. *Cost:* a little less page code than B, the
same API work. *Breaks:* tiles, the product chart, common failures, "By domain" and the history export lose their place.

**Recommendation: B.** It answers all five situations with the same API work as C, and keeps what a list cannot show (a
chart, a summary, domains, history), the reason coherence rule 7 accepts for a page. It adds **no new saved object**. Not
in this spec: partner-wide audit baselines, a filter on one named CIS check, trends, and the security dashboard.

## 4. The design

### 4.1 One definition per fact

There are five **families**: security, onedrive, time, baseline, cis. Each has three small files:

- `packages/shared/src/deviceFacts/<family>.ts`: the field definitions (key, type, operators, values, needed permission).
  The API catalog and the web catalog both read them, so these fields need no second copy.
- `services/deviceFacts/<family>.ts`: one compile function per field, read by the filter engine and by the family's
  projection. So a field has one meaning on its page, on the Devices list and in a group.
- `components/devices/facts/<family>.tsx`: the columns.

Fields that exist today keep their keys (`securityStatus.firewallEnabled`, `onedrive.…`), so old links keep working.
These become catalog fields; the bold ones are new:

| Family | Fields | Rules |
|---|---|---|
| Security | reported, provider, antivirusStatus, realTimeProtection, threatsDetected, firewallEnabled, encryptionStatus, encryptionMethod, recoveryKeyEscrowed, passwordPolicyCompliant, localAccounts, adminAccounts, **adminIssues**, **adminAccountName** | `status` and `riskLevel` stay page fields: they also depend on whether the device is online |
| OneDrive | the filter fields of `onedriveDeviceList.tsx`, unchanged | |
| Time | **health**, **findings**, **role**, **source**, **domain**, **lastReportedAt** | Windows only |
| Baseline | **result**, **deviations**, **checkedAt** | `audit:read`, see §4.6 |
| CIS | **result**, **score**, **failedChecks**, **checkedAt** | the lowest score counts, see §4.5 |

**A missing answer is never a bad answer.** A device without a report matches no value filter, also not a negative one
("provider is not X"); only the family's own "not reported" choice finds it. The one exception is "recovery key stored",
which the server knows for every device. **Dates** (last report, last check) take only "within the last" and "not within
the last" in a group's rule: the existing sweep covers those, and a new date alone never announces a change.

### 4.2 The Devices list

- The column chooser on `/devices` and in every hosted full list gets five groups: Security, OneDrive, Time, Compliance
  baseline, CIS. All are off by default, so nobody's list changes.
- **Data is read only when needed.** A family's projection goes into `include` when one of its columns is visible or the
  list is sorted by one. A catalog filter does not need it. `MAX_PROJECTIONS` goes from 3 to 8:
  five families and up to three that a page brings itself. Each adds one row lookup per device on the page.
- A new address key `show=<family>` switches on that family's default columns for this visit and does not change the
  person's saved columns. "Open in Devices" on each page, and every counted number, uses it with the filter.
- **Save as group** works from every page for catalog fields. The reason text for page fields stays for the rest.
- Export needs nothing new (`exportProjection`). Network and manual devices show a dash in these columns.

### 4.3 The security pages and OneDrive

| Page | Change | Address |
|---|---|---|
| Antivirus, Firewall, Encryption, Password policy | same page; columns and filters now come from `facts/security.tsx`; Firewall's tiles become links that filter the list, as on the other pages | same, old hash keys unchanged |
| OneDrive | same page; "Open in Devices" appears | same |
| **Admin audit** | its own table goes. The page shows the shared list with columns Admin accounts, Issues, Local accounts. A row action **Details** opens a drawer with the accounts (name, type, enabled, last login, issues), built like `PasswordPolicyDetailsDrawer` | same; `q`, `issue`, `os`, `page` in an old link are translated once into the list's own keys |

Password age stays "Not reported", because no agent sends it. The search box searches device names, as on every list. An
account is found with the filter **Admin account name contains**, a quick filter on this page. An old link's `q` searched
both; it becomes the search, and one line on the page points to the filter.

### 4.4 Device time

`/devices/time` stays, with two tabs as today.

- **Devices** becomes the shared list with columns Time health, Findings, Role, Time source, Last report, filtered to
  Windows. Time commands become bulk and row actions of the list (`TimeSyncActions.tsx` gives the action, the list gives
  the ticked devices). Permission stays `devices:execute`.
- **By domain** stays: its rows are domains. Its device counts link to the Devices tab. The history export stays too; the
  current state uses the list's own export.
- Old hash keys are all translated; `view` keeps its meaning.
- **One behaviour changes.** The old table applied the policy of the moment. The list uses the health stored with the last
  report, so a policy change shows after the next report (about 30 minutes for an online device). The "Last report"
  column makes that visible. The device's own page still works it out live.

### 4.5 Baseline drift and CIS score

**Drift.** The current result of a device is its newest result against an active baseline. `baseline.result` is one of:

| Value | Shown as | When |
|---|---|---|
| `matches` | Matches | the last conclusive check found no difference |
| `drifting` | Drifting | the last conclusive check found at least one real difference |
| `not_verified` | Could not be verified | some rule could not run and nothing was ever proven |
| `not_checked` | Not checked | no result, or no active baseline for this device |

Today `not_verified` is stored as non-compliant with a score. The evaluator already tells it from drift
(`driftPrecedesNonCompliantVerdict`); it will store that.

- The Compliance tab of a baseline (`/audit-baselines/[id]`) gets the shared list with the results against that baseline
  (the projection's argument) and a **Deviations** drawer fed by the existing device endpoint. Its filter is the page
  field `baseline.thisResult`: an argument never changes what a catalog field means, or a saved group would differ.
- The dashboard's device counts come from the list's counts endpoint and link to `/devices` with that filter, so a number
  equals the list it opens. Non-compliant splits into Drifting and Could not be verified, and results of inactive
  baselines no longer count. The average score and the row per baseline keep their endpoint; a row links to its tab.

**CIS.** Several CIS baselines can apply to one device. `cis.score` is the **lowest** score among the device's newest
results against active baselines, and `cis.failedChecks` belongs to that same result. `cis.result` is `measured`,
`scan_failed` or `not_scanned`, by the rule in `services/cisScore.ts`. A failed scan has no score, so "below 70" never
finds it. A device with one measured and one failed scan is `measured`, and its cell adds "1 scan failed".

- The Compliance tab of `/cis-hardening` becomes the shared list: one row per device, columns CIS score, Failed checks,
  Baseline, Last scan; quick filters Below 50, Below 70, Scan failed, Not scanned; lowest first. The failed findings move
  from the folded row to a **Findings** drawer.
- A baseline picker above the list shows the score against one baseline (the projection's argument). Its filter is the
  page field `cis.baselineScore`, so a group saved from here can only mean the lowest score.

### 4.6 Permissions

- No new permission. Security, OneDrive, time and CIS facts need `devices:read`, as the Devices list does.
- Baseline facts: `audit:read` in addition, as on the baseline API. The columns and fields are offered to people who have
  it. A list request, or a rule to be saved, that names them without it gets 403 `ACCESS_DENIED`, and the page says which
  filter to remove. A saved group with such a rule shows its members as any group does; its rule is then read-only.
- Organization and site scope come from the list, unchanged. Recovery keys stay in the encryption drawer, with its own
  permission; the list only says whether a key is stored.

### 4.7 Device groups

- **Re-evaluation.** Each writer compares old and new facts and announces only the changed fields, like
  `services/hardwareGroupFilterFields.ts`. Writers: security, OneDrive and time ingest, the key escrow, the baseline
  evaluator and the CIS result writer. An unchanged report announces nothing.
- **A baseline switched on or off, or moved to another system,** changes many devices at once. It queues a whole evaluation
  of the groups that use that family, for a partner-wide CIS baseline in the partner and all its organizations.
- **The clock.** "Stale admin account" means no login for more than 90 days, so it changes without a report.
  `securityStatus.adminIssues` joins `TIME_RELATIVE_FIELDS` (`services/groupFilterRefs.ts`), which the existing sweep reads.
- **Running things.** All these fields come from what the device says about itself, so they join
  `EXECUTION_REFUSED_AGENT_FIELDS`. A group with such a rule works for lists, reports and counters; to run something on
  it, use a reviewed group. Ticking rows and running a script stays as it is.

### 4.8 Older agents

No agent change. A fact that an agent never sent shows **Not reported** (or Not checked, Not scanned) and is found only
by that choice. An agent that stopped sending keeps its last answer, with its date in the "Last report" column.

## 5. What the API and the database need

**No new table**, two migrations; the names are proposals. **Migration 1, `security_status`:** `encryption_state`, `encryption_method`, `password_policy_state` (text);
`local_account_count`, `admin_account_count` (integer); `admin_issue_types`, `admin_account_names` (text array, names in
lower case); `admin_oldest_login_at` (timestamp); `facts_version` (integer).

- Written at ingest by the existing TypeScript helpers, which stay the definition. Generated columns do not fit: the
  admin parser accepts many shapes.
- `stale_account` is stored only when the agent said so; else it is read as `admin_oldest_login_at` older than 90 days.
- Existing rows, also of devices that are switched off, are filled by a small batch job that looks for a missing or old
  `facts_version`. Until a row is filled, the five values that exist today are read from the JSON as now, and the two
  admin fields count as not reported, so no negative filter finds the device.

**Migration 2, results** (one file per table, P9a and P9b): `is_latest boolean NOT NULL DEFAULT false` on both result
tables; `verdict` and `deviation_count` on `audit_baseline_results`; `measured` on `cis_baseline_results`. One partial
unique index per table, built last, on `(device_id, baseline_id) WHERE is_latest`.

- The writer clears the old mark and sets the new one in one **short transaction per device**, holding the device's row.
  The hourly evaluator runs its whole pass in one transaction today; that must be split first, or it would hold every
  device. Changes are announced after the commit (`requestDeviceGroupReevaluationAfterCommit`).
- A CIS scan that arrives late and is older than the marked one is stored without the mark.
- `deviation_count` counts real differences only. A check that proved nothing carries the last verdict and its count.
- Whether a baseline is active is read from the baseline, so switching one off needs no rewrite.
- CIS rows are marked in the migration, because the next scan may be weeks away. Audit rows are not: the hourly evaluator
  writes a marked row for every device it checks. Until its first pass the list says "Not checked".

**Both migrations:** the new columns are classified in the export policy; row security, cascade and merge registrations
exist. File names sort after the newest committed one (now `2027-03-02-135200-…`). The CIS marking elects system scope.

**Projections:** new `time`, `baseline`, `cis`; `securityStatus` reads the stored columns. **Existing endpoints stay**:
they are documented, and drawers, tiles, the history export and AI tools use them.

## 6. Cost of each field on a list of 10,000 devices

A filter is tested on every device in scope. A statement has a 500 ms limit, a request a 1,500 ms deadline.

| Field | What the filter reads | Stored value needed? |
|---|---|---|
| provider, antivirusStatus, realTimeProtection, threatsDetected, firewallEnabled, reported | one narrow row per device, by unique index | no, plain columns |
| recoveryKeyEscrowed | whether a key row exists, by device | no, an index on the device exists |
| encryptionStatus, encryptionMethod, passwordPolicyCompliant, localAccounts, adminAccounts | today up to 10,000 JSON documents | **yes**, migration 1 |
| adminIssues, adminAccountName | today impossible in SQL | **yes**, migration 1 |
| onedrive.* | one narrow row per device | no, done already |
| time.health, findings, role, source, domain, lastReportedAt | one row per device; indexes exist for health, domain and findings | no, done already |
| baseline.* | without a mark: the newest of a growing history per device. With it: one or two small index entries | **yes**, migration 2 |
| cis.* | the same, one entry per baseline of the device; the lowest is taken | **yes**, migration 2 |

- **Sort** reads the value for every matching device before it cuts a page. All sort keys above are plain values, except
  `cis.score`, one small aggregate over the marked rows (`candidateSortKeys` exists for that).
- Each API part records the query plan of its fields on 10,000 seeded devices in its PR. A field whose plan reads JSON or
  a whole history does not ship.

## 7. What goes away

No address, menu entry or table goes, so no page needs a redirect.

| Removed | Replaced by | Old links |
|---|---|---|
| the hand-drawn table in `security/AdminAuditPage.tsx` | the shared list and a Details drawer | hash keys translated (§4.3) |
| the device rows and "current" export in `devices/time/FleetTimeSyncReport.tsx` | the shared list and its export | hash keys translated (§4.4) |
| `cisHardening/CisComplianceTab.tsx`, `CisComplianceRow.tsx` (`useCisList.ts` stays, two other tabs use it) | the shared list and a Findings drawer | tab key unchanged; OS and search translated (§4.5) |
| column and field code in `antivirusDeviceList.tsx` and `onedriveDeviceList.tsx` | `components/devices/facts/` | none |

## 8. Parts

Each part is at most about 800 changed lines with tests. P3, P1 and P2 come first. P1 registers an empty fact file,
projection name, permission and locale file (`locales/*/facts<Family>.json`) for each family, and P2 an empty column
file. So the later parts never edit a shared index, catalog or locale file, and `main` can ship between any two parts.

| Part | What | Files it owns | After |
|---|---|---|---|
| **P1** API frame | fact files, permission per family, `MAX_PROJECTIONS` 8, plain security fields; catalogs and refused lists read the shared definitions | `packages/shared/src/deviceFacts/**`, `validators/deviceList.ts`, `services/deviceFacts/**`, `filterFieldCatalog.ts`, `filterEngine.ts`, `requestRule.ts` and its callers (`deviceGroupSave.ts`, `routes/filters.ts`, `routes/alerts/alerts.ts`, `aiToolsFleet.ts`), `deviceListQuery/{filter,run}.ts`, `projections/{index,securityStatus}.ts`, web `filterFields.ts` and `lib/executionRefusedFields.ts` with their parity tests, locale files | P3 |
| **P2** Web frame | column groups, `include` on demand, `show=`; Antivirus and Firewall use them | `components/devices/facts/**`, `DeviceListView.tsx`, `DevicesPage.tsx`, `DeviceFilterToolbar.tsx`, `security/securityDeviceList.tsx`, `AntivirusPage.tsx`, `antivirusDeviceList.tsx`, `FirewallPage.tsx` | P1 |
| **P3** Security values | migration 1, ingest, fill job, announcing changed security facts | migration, `db/schema/security.ts`, new `services/securityFacts/`, security part of `routes/agents/helpers.ts` | – |
| **P4** Security fields | JSON-based fields read the stored values; admin and recovery key fields | security fact files (shared, API), `projections/securityStatus*.ts`, `groupFilterRefs.ts`, `recoveryKeyEscrow.ts`, `services/securityFacts/` | P1 |
| **P5** Security pages | Admin audit on the list, with drawer; Encryption and Password policy use the shared columns | `AdminAuditPage.tsx`, new `AdminAuditDetailsDrawer.tsx`, `EncryptionPage.tsx`, `PasswordPolicyPage.tsx`, `securityDeviceList.tsx`, `facts/security.tsx`, table guard | P2, P4 |
| **P6** OneDrive | fields, announcing, page | onedrive fact files, `projections/onedrive.ts`, OneDrive part of `routes/agents/heartbeat.ts`, `components/onedrive/**` | P2 |
| **P7** Time API | projection, fields, announcing | time fact files, `projections/time.ts`, `services/timeSync/ingest.ts` | P1 |
| **P8** Time page | Devices tab on the list, commands as actions, old keys | `facts/time.tsx`, `components/devices/time/**` | P5, P7 |
| **P9a** Baseline API | its half of migration 2, evaluator, projection, fields, announcing | migration, `db/schema/auditBaselines.ts`, `auditBaselineService.ts`, `auditBaselineActivation.ts`, `aiToolsAuditBaselines.ts`, `jobs/auditBaselineJobs.ts`, `routes/auditBaselines.ts`, baseline fact files, `projections/baseline.ts` | P1 |
| **P9b** CIS API | the other half of migration 2, result writer, projection, fields, announcing | migration, `db/schema/cisHardening.ts`, new `services/cisResultWriter.ts` (moved out of `routes/agents/helpers.ts`), `routes/cisHardening.ts`, cis fact files, `projections/cis.ts` | P9a |
| **P10** Baseline pages | list, drawer, linked counts split in two | `facts/baseline.tsx`, `components/auditBaselines/**` | P2, P9a |
| **P11** CIS page, docs | list, picker, drawer; docs for all parts | `facts/cis.tsx`, `components/cisHardening/**`, docs pages `security.mdx` and `cis-hardening.mdx`, §7 of `docs/agents/ui-coherence.md` | P8, P9b |

Shared, always one after the other: `routes/agents/helpers.ts` (P3, P9b), `tenantExportPolicyRegistry.ts` (P3, P9a, P9b),
`services/securityFacts/` (P3, P4), the security fact files and `projections/securityStatus.ts` (P1, P4),
`facts/security.tsx` and `securityDeviceList.tsx` (P2, P5), and the table guard with its baseline file (P5, P8, P11). The
guard misses the tables of Admin audit, Device time and CIS today; P5 teaches it their pattern and lists the last two.

### Tests and browser walk per part

| Part | Tests (each seen red first) | Browser walk |
|---|---|---|
| P1 | each plain field finds the same devices as catalog field and as page field; "not X" never finds an unreported device; parity and refused-field tests; 403 without the family's permission at each caller of the rule check; contract suites | no visible change except new filter fields: filter `/devices` by "firewall is off" |
| P2 | no projection in the request until a column or sort needs it; `show=` does not write preferences; Save as group is offered | on `/devices` show Firewall, filter "firewall is off" and an OS, save as group, open the group; on Antivirus use "Open in Devices" |
| P3 | stored value equals helper value over the fixtures of the helper tests; the fill job stops and can run twice; an unchanged report announces nothing, a changed one only what changed; export-policy suite | Encryption page looks the same |
| P4 | integration, seeded: every field against the helpers, with filled and unfilled rows; stale account flips with the clock; a changed report moves the device into a group | filter `/devices` by an admin account name, save as group |
| P5 | old hash keys translated; drawer opens from the address | open an old `#issue=stale_account` link, tick two devices, see the bulk bar, open Details, reload, Back closes it |
| P6 | same devices as catalog field and page field; a changed report moves the group | on OneDrive filter by drift, "Open in Devices", save as group |
| P7 | the list's health equals the stored one; order critical, warning, healthy, unknown last; a report changes membership | filter `/devices` by time health |
| P8 | each old key translated; commands need `devices:execute`; By domain unchanged | open an old `#health=critical` link, tick a device, resync, follow a count in By domain, download both exports |
| P9a | two writers at once leave one mark; a pass holds one device at a time; `not_verified` is not `drifting`; a switched-off baseline stops counting; 403 without `audit:read`; merge, cascade and export suites | filter `/devices` by Drifting |
| P9b | as P9a; a late scan does not take the mark; a failed scan has no score; the lowest of two baselines wins | filter `/devices` by CIS score below 70 |
| P10 | each count equals the list it opens; nothing offered without `audit:read` | click Drifting on the dashboard; open a baseline, open Deviations, tick a device, open the script dialog, cancel |
| P11 | the picker's filter cannot be saved as a group (P10 tests the same for `baseline.thisResult`); Below 70 leaves out failed scans | on CIS use Below 70, pick one baseline, open Findings, tick a device |

## 9. Owner questions

1. **Do Antivirus and Firewall stay as pages?** Recommended: yes, all pages stay as prepared openings of the list. If
   nobody answers: they stay. Firewall would be the first to go, with a permanent redirect to `/devices#show=security`.
2. **Which CIS score counts when a device has several baselines?** Recommended: the lowest; an average hides a bad result.
   If nobody answers: the lowest.
3. **Should a baseline fact need `audit:read` on the Devices list?** Recommended: yes, as on the baseline API today. The
   other choice is `devices:read`, like CIS. If nobody answers: `audit:read`.
4. **May time health on the list be as old as the last report?** Recommended: yes, with the "Last report" column. Working it
   out again at each policy change would be a further part. If nobody answers: yes.
5. **Do we ship ready-made device groups** ("No disk encryption", "Below CIS 70")? Recommended: not now. Quick filters on
   the pages give the same start without adding groups to everybody's list. If nobody answers: none are shipped.
6. **May admin account names be stored as a searchable column?** They are already stored in the report; the column repeats
   them in lower case. Recommended: yes, else the search that Admin audit has today is lost. If nobody answers: yes.
