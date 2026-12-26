---
title: The report builder's filters, columns and grouping reach the report
status: approved 2026-12-26
date: 2026-12-22
issues: "#14914 (this spec)"
plan: "docs/superpowers/plans/web-ui/2026-12-26-report-builder-real-filters.md"
epics: "#14905 (UI coherence, page review)"
related: "SF7 and SF8 of the dashboard and reports page review"
---

# The report builder's filters, columns and grouping reach the report

**Ruled.** The owner approved this spec on 2026-12-26 with option A on all nine decisions (§8).

**Evidence.** Facts are from reading `origin/main` at `ae4f50eb71`. Every cited `path:line` is **verified** (the
author read it) unless marked **inferred**. API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`,
unless they start with `apps/`, `packages/` or `docs/`. "Builder" is `components/reports/ReportBuilder.tsx` and
"generators" is `services/reportGenerationService.ts`. SF7, SF8 and F1 to F13 are findings of the page review, in
`docs/testing/ui-coherence/dashboard-reports/`. Nothing was checked in a browser and nothing was run.

**Binding rules** (`docs/agents/ui-coherence.md`): 4 (one name per thing) and 6 (one filter language) are the contract;
5, 9, 13 and 15 also bind.

## 1. Problem

A technician builds a report, adds the rule "Severity is critical", sees the short table in the preview, and saves.
The customer receives every alert.

The builder saves a data source, columns, filter rules, grouping, aggregation and a chart (builder `:1659-1678`). The
generators read none of them. The preview applies them in two places. It first turns the platform, the severity and some
"is" rules into server filters that are never saved (builder `:1106-1134`). Then the browser filters, picks columns and
groups (builder `:1198-1262`). So the preview and the report differ. Two report types make something other than their
name says, and the preview fills some of their columns with invented values (builder `:654-713`).

## 2. What exists

### 2.1 What each report really has

The builder's five tiles make these five types (builder `:210-216`). The registry marks all five uncapped
(`services/reportRegistry.ts:146`, `:151-211`). Only the software report has size limits
(`packages/shared/src/reportLimits.ts`): above 300,000 rows it is refused before a row is read, and above 4,000 rows no
PDF is made and the CSV takes its place.

| Type (tile) | Fields of a row | Fixed filters read today |
|---|---|---|
| `device_inventory` (Devices) | device id, hostname, display name, OS type, OS version, agent version, status, last seen, enrolled, CPU model, RAM, disk size, serial number, product SKU (generators `:400-415`) | devices, sites, groups, OS types; hand-entered assets on or off (`:462-501`) |
| `software_inventory` (Patches) | software name, version, publisher, install date, device hostname (`:561-577`) | devices, sites, groups (`:604-616`) |
| `alert_summary` (Alerts) | title, severity, status, triggered, acknowledged, resolved, device hostname, rule name (`:668-683`) | period, severity (`:648-654`) |
| `compliance` (Compliance) | hostname, OS type, OS version, agent version, status, last seen, `isCompliant`, issues (`:733-760`) | sites, groups (`:710-717`) |
| `performance` (Activity) | hostname, average and highest CPU, RAM and disk (`:808-816`) | period only (`:799-807`) |

Which filters could run in SQL, and which only over the made rows:

| Type | SQL could filter | Only over the made rows | What a row limit would do |
|---|---|---|---|
| Devices | Every field of an agent device. Hand-entered assets come from a second query and are merged and sorted in code (`:499-552`), so each condition needs a second form. | The status `unknown` that code gives such an asset (`:542`) | Cut the merged list, not either query. A limit in each query is wrong. |
| Software | Every field | None | Cut titles late in the alphabet. The largest type: one row per title and version per device. |
| Alerts | Every field. The counts per severity are a second statement (`:685-693`) and need the same condition. | None | Cut the oldest alerts while the counts still cover all. |
| Compliance | The six device fields | `isCompliant` and `issues`, made in code (`:751-760`) | Make the totals wrong, because they count the made rows (`:762-772`). |
| Performance | Hostname; the averages only after grouping per device | The rounded averages that the reader sees (`:808-816`) | Cut devices late in the alphabet. A device without samples has no row at all. |

A limit that cuts rows is therefore safe only **after** the filter, with the total counted before it. This design adds no
such limit. The software report's ceiling of 300,000 cuts nothing, it refuses; it counts the rows **before** this filter.
Its PDF limit of 4,000 looks at the rows of the finished report, so a filter can bring a report back under it.

### 2.2 Choices that change nothing, and facts found on the way

- **Data source.** No generator reads it. Defaults are saved with every report, for example alerts "last 7 days" and
  status "open" (builder `:528-559`). No alert has the status "open" (`db/schema/alerts.ts:31`).
- **Period.** The builder shows no period. Without one, alerts and performance cover all time. The edit page reads a
  missing period as 30 days (`components/reports/ReportEditPage.tsx:372-375`, the same for a series in
  `components/reports/series/seriesConfig.ts:177`), and the builder saves it (`:1677`). So opening and saving such a
  report changes its period without a word.
- **Several formats.** The first ticked format is the report's one format (builder `:1485`, `:1634`). The table has one
  column for it (`db/schema/reports.ts:149-160`).
- **Save as template.** No server code reads the flag. The templates list returns every saved report already
  (`routes/reports/core.ts:499-543`).
- **The Alert Summary template loses its filter.** The template sets severity critical and high
  (`components/reports/ReportTemplates.tsx:509-516`). The builder writes it under `legacyFilters`, and under `filters`
  only for a type with a device group scope (builder `:1675-1676`), which alerts does not have
  (`services/reportRegistry.ts:178-188`). The report then holds every severity.
- **The software report reads the right table (done).** Since #15011 it reads `software_inventory`, one row per title,
  version and device (generators `:561-577`, `services/installedSoftwareRows.ts`), and so does
  `GET /reports/data/software-inventory`. That was D8 of this spec.
- **The ad hoc page has two buttons with two requests.** `/reports/adhoc` uses the same builder. Preview sends only the
  period and the fixed filters, and no organization (`components/reports/ReportBuilderPage.tsx:35-45`); Generate sends
  the whole config (builder `:1688-1701`).
- **Series.** Editing a series does not load its stored columns, rules or grouping
  (`components/reports/series/seriesConfig.ts:169-185`), so a save replaces them with the defaults. Keys that the builder
  does not know come back unchanged (`components/reports/series/SeriesEditPage.tsx:92-97`, builder `:1662`).
- **Email.** A scheduled report in the Excel format is attached as CSV (`services/reportDelivery.ts:194-205`).

### 2.3 What can be reused

- The shared filter format `FilterConditionGroup` (`packages/shared/src/types/filters.ts:123`) with its size limits
  (`packages/shared/src/validators/filterBounds.ts:15-25`), and the shared `FilterBar`
  (`components/shared/filter/FilterBar.tsx`), which reads no catalog of its own: it takes its field list and its state as
  props. A row that is still being built stays inside the bar and never reaches the filter
  (`components/shared/filter/AdvancedFilter.tsx:14-25`), so the form needs one new signal to know that such a row exists.
- The shared **device** catalog compiles to SQL on the `devices` table (`services/filterFieldCatalog.ts:47`). It has no
  field for an alert's severity, a software title or an average. So the format fits reports; that catalog does not.
- Device groups already reach three of the five reports (`filters.groupIds`). They show the pattern to copy: refuse a
  key the type does not support (`routes/reports/schemas.ts:113-128`), check it at every run, and name the scope in the
  preview, the PDF, the email (`services/reportDelivery.ts:173`, `:221`), and in every CSV and Excel file
  (`reportDeviceGroupNotes`, `packages/shared/src/utils/reportRunCsv.ts`).
- Every report run goes through one function, `dispatchReportGeneration` (generators `:1101-1166`). Only the assistant's
  dataset export calls two generators directly (`services/aiToolsExportDatasets.ts:351`, `:374`); it carries no such key.
- The builder's live preview already calls `POST /reports/generate`, the report's own code path. Wrong are the
  extra filters it sends and the work done in the browser afterwards.
- `ReportRunOptions.rowLimit` (generators `:1074`) is **not** for the preview: it reads the first rows before any filter,
  and it skips the 300,000 ceiling, so a preview could show rows of a report whose run is refused.

## 3. Design

One sentence: **the server makes the rows as today, then one function filters them and picks the columns, and the
preview shows the first five rows of that same result.**

### 3.1 One new config key

```text
config.selection = { version: 1, filter?: FilterConditionGroup, columns?: string[] }
```

- The old keys (`filterConditions`, `columns`, `groupBy`, `aggregation`, `chartType`, `dataSource`, `exportFormats`,
  `saveTemplate`, `templateName`, `legacyFilters`) are never read for these five types. A stored report without `selection`
  gives exactly the rows, columns and summary it gives today. That is why the key is new and `columns` is not reused.
- The fixed filters (`filters.*`), the period and the device group stay where they are and keep working.
- `selection` is accepted only for the five types. Any other type refuses it with a 400, as it refuses `groupIds`.
- An empty list of values is refused, not read as "matches everything".

### 3.2 One field list per type

Each of the five types gets a list `rowFields`: key, type, operators and, for a closed set, its values. The keys are
exactly the keys of the row in §2.1. The list lives in `packages/shared`, because the API checks against it and the web
draws it.

- A contract test compares each list with the row type of its generator. A field the report does not have cannot be offered.
- `deviceId` can be a column but not a filter field. Choosing devices is the job of the device group.
- Fields that the builder offers today and the reports lack are gone: site, owner, CPU, memory and disk **usage**, patch
  level, alert ID, source, duration, and every patch and activity field.
- **A device condition that is not in the row** ("tag is server", "warranty expired") is a device group (rule 6). The
  filter card says so and links to the Device group card, for the three types that have one.
- A published key is never renamed: stored filters name it.

### 3.3 One evaluator

`applyReportSelection(result, type, selection, now)`, on the server only. `dispatchReportGeneration` calls it after the
generator returns and before anyone sees the result. It evaluates the filter on the made rows, then keeps the chosen
columns, in the chosen order.

- **Same meaning as the Devices list** (`services/filterEngine.ts:967-1055`): "contains" ignores case, "equals" does not,
  and a missing value matches only "has no value". A negative operator does not match a missing value either.
- "Within the last N days" uses one `now` for the whole run, and calendar days and months in UTC.
- **No regular expressions.** `matches` is refused.
- "Issues" is a list: contains, does not contain, is empty, is not empty.
- **The summary describes the rows in the report.** With a filter, the counts per severity (alerts) and the totals
  (compliance) are counted again from the filtered rows, and the compliance rate is left out. Without a filter the
  generator's own summary is used, unchanged.
- **Cost.** The generators already read every row into memory, so the filter adds one pass over them. If a type ever
  needs its filter in SQL, the evaluator stays the definition and the SQL must pass the same tests.

### 3.4 The preview

- `POST /reports/generate` accepts `previewRows` (1 to 50). The report is made in full by the same path; the answer then
  holds the first rows, `rowCount` (after the filter) and `rowCountBeforeFilter`. Without `previewRows` nothing changes
  for a script that calls the route.
- The builder shows **"First 5 of 37 rows. 214 before the filter."** The browser stops renaming, filtering and grouping.
- The preview sends exactly the config that Save would store, less the recipients, and nothing more.
- The preview asks again only when every condition is complete. An unfinished condition blocks Save with a message under
  the filter; it is never saved as "matches everything", which is what an empty rule means today (builder `:716-720`).
- No match: "No rows match this filter. The report would be empty." Saving is allowed. A scheduled run with no rows then
  says "No rows matched the filter of this report" in the email. Today an empty CSV email has no attachment and gives no
  reason (`services/reportDelivery.ts:194-218`). The refusal to download an empty file stays, with the same words.
- **The ad hoc page** sends one and the same config from Preview, Refresh and Generate.
- The edit page of an Executive Summary draws this builder and previews a performance report. It gets no preview, no
  filter card and no column card.
- A report that its run would refuse is refused in the preview too, with the same words.
- The preview and the report can differ only by time: new data, or a period that moves.

### 3.5 What each choice becomes

| Choice | Decision | Note |
|---|---|---|
| Report type | Keep, true names (§3.7) | |
| Period | **Add**, for alerts and performance | New reports start at 30 days. A stored report without one shows "All time", and saving keeps it so. |
| Device group | Keep | |
| Filter rules | **Build** | |
| Columns | **Build** | For all three formats. No choice means all columns. |
| Data source | Remove | Platform, severity and status become filter fields, the time window becomes the period. |
| Grouping, sum, average | Remove | |
| Chart | Remove | The PDF of these types is a plain table (`packages/shared/src/reportPdf/reportPdf.ts:2578-2616`). |
| Several formats | One choice | Any finished run can be downloaded in another format (`routes/reports/runs.ts:519-524`). |
| Save as template | Remove | Every saved report is already offered as a template. |

Fixed filters set by a script stay in force. The builder shows those that the type really reads (§2.1) as one line ("Also
limited to: severity critical, high"), so that no filter that works is invisible and none is shown that does nothing.

**A saved report used as a template** must carry `selection` and a missing period into the copy. Today only the period and
the fixed filters are copied, and a missing period becomes 30 days (`ReportTemplates.tsx:584-606`).

### 3.6 Reports that already hold rules

A stored rule is **unapplied** when the report has no `selection.filter` and holds at least one of: a `filterConditions`
entry with a value; a severity in `legacyFilters` that is not in `filters`; a data source platform or alert severity other
than "all". Choices that did not even change the preview (alert status, time window, region) do not count, and nor do
stored columns: every report has them by default, so they say nothing about what the user wanted.

Nothing happens to such a report until a person decides (D1).

**In the reports list**, a mark beside the name, linking to the edit page: **"Filter not applied"**.

**On the edit page**, above the empty filter card:

> **This report's filter was never applied**
> The preview used to show filtered rows, but the report has always contained every row. These rules were saved with it:
> *Severity is critical*, *or Device contains srv*.
> To use them, add them to the filter below, check the preview and save. The report changes from its next run on.
> [Remove these rules]

- **The old rules are shown as text and never converted.** The two do not mean the same: the old "is" ignores case and
  the new "equals" does not; the old "is not" matches a missing value (builder `:716-739`); the old preview sent some rules
  to the server as "and" even when they were joined by "or"; some fields never had the value they were named after.
- **Saving with a filter** drops the old rules. The preview has shown both row counts before that.
- **Remove these rules** drops them on the next save, with "The report stays as it is: every row."
- **Saving without either** keeps the old rules, still unapplied, and the notice stays. A technician who only changes a
  recipient or a column cannot lose them or change the rows by accident.
- **A limit.** The old edit page overwrites `legacyFilters` with the report's empty `filters`
  (`ReportEditPage.tsx:376`, builder `:1675`). An Alert Summary made from the template and saved again since has lost its
  severity and cannot be marked. The release note names that template. Wave W1 stops the overwriting.
- **A series** shows the same mark and notice on the series. Its reports are locked for editing, so there is one decision
  for all of them. The text adds: "This applies to every organization in the series."

### 3.7 Names

| Tile today | Name | Text on the tile |
|---|---|---|
| Devices | Devices | One row per device: system, agent, hardware and last contact |
| Alerts | Alerts | One row per alert in the period, with counts per severity |
| Patches | **Software** | One row per installed application per device |
| Compliance | Compliance (D7) | Which devices were in contact in the last 7 days. No policy is checked. |
| Activity | **Performance** | Average and highest CPU, memory and disk use per device in the period |

The reports list already says "Software Inventory" and "Performance Report" (`locales/en/reports.json:553-565`). The
template "Device Health Report" promises "uptime trends with device health scoring" and makes the performance report
(`ReportTemplates.tsx:486-495`). Its text changes to match.

### 3.8 Who else runs or stores a report

| Reader or writer | What it does with `selection` |
|---|---|
| Schedule worker | Applies it through the common path. A `selection` that is not valid is a failed run with the reason `selection_invalid`, recorded before anything is generated, like a missing device group (`jobs/reportScheduleWorker.ts:1003-1024`). No recipient gets a message, and never "every row". |
| The other callers of the preflight | Today they turn every preflight error into an access message (`routes/reports/generate.ts:172-175`, `routes/reports/runs.ts:207-212`, `services/deliverableAutoEvidence.ts:347-348`). `selection` gets its own error class, and each caller maps it to `selection_invalid` with words the user can act on. |
| Email and contact recipients | They receive what the run holds. The email and the PDF print the filter in words below the device groups ("Filter: Severity is critical or high"), and CSV and Excel files carry the same line where they name the device groups. So the customer can read the rule's text; the filter card says this. |
| Stored runs | Hold the filtered rows, the chosen columns and **the filter's words as applied**, so an old run never shows today's filter. Old runs do not change. |
| PDF made in the browser | Prints the stored words. `exportReport` already names the device groups in every format (`components/reports/reportExport.ts:88-138`); the filter line goes beside them. |
| Series | Children copy the config. None of the new filter fields holds an id, so none names one organization's object; hostnames and titles are plain text and allowed. The series check (`services/reportSeries/validation.ts:112-118`) keeps its list, also walks `selection.filter`, and so refuses a later id field. The web copy changes with it. |
| Combine | `selection` is part of the comparison, and `selection.columns` joins the paths where order counts (`services/reportSeries/combineKey.ts:45`). The dead old keys leave the comparison, otherwise reports saved before and after wave W1 would never match. A report with an unapplied rule is not offered for Combine until someone decides, so no rule is lost. `COMBINE_KEY_VERSION` goes up (`:24`). |
| Customer portal | Nothing. It generates three other types from its own fixed definitions (`services/portal/reportsSelfService.ts:40-71`; generators `:1125-1134`) and shows only runs of self-service definitions (`:443-456`), none of them of the five types. |
| Assistant `generate_report` | **To build:** `create` and `update` run the route's `parseStoredReportConfig` before they store a config (today they store it as sent, `services/aiToolsFleet.ts:3715-3721`, `:3755-3761`). `update` replaces the config and `list` does not show it, so an update that names no `selection` keeps the stored one, as it does for recipients. An explicit `null` removes it. `generate` passes the report type to the preflight. `data` runs its own small queries (`services/aiToolsFleet.ts:3572-3604`) and does not take one: it refuses a `selection` with a clear message. The tool text lists the field keys. |
| Service deliverables | Run the saved definition by the same path (`services/deliverableAutoEvidence.ts:352`), so evidence has the filter that the report has. |
| Partner API | It has no report routes (**verified** by search in `routes/partnerApi/`). Nothing to do. |
| Scripts on `/reports` | May send `selection`. As today, a PUT replaces the whole config, so leaving it out removes it. The docs say so. |

## 4. Tenant and permission rules it must keep

1. Organization, site, device group and hidden-device conditions stay in the generators' SQL, unchanged. They run first.
2. `selection` only removes rows and columns from what those conditions let through. It adds no query, no join and no
   field, so it cannot reach another organization, another site or a value the report did not hold.
3. No condition of the filter, "or" included, is ever joined to a scope condition. The evaluator receives rows, not SQL.
4. The refusals come first, in today's order (generators `:1111-1160`): type, owner, authority, groups, then an authority
   with no sites. The shape of `selection` is checked in the preflight, after the authority, so all callers share it and a
   caller without access learns nothing new.
5. Every existing route keeps its permission, its authority and its audit record. The preview is still an export and
   still needs the export permission; its audit record says it was a preview.
6. `rowCountBeforeFilter` counts only rows inside the caller's own scope. It is returned to the preview, not stored and
   not sent to recipients.
7. Fail closed: an unknown field, a wrong operator or a damaged stored `selection` is an error, never "no filter".

No table, column or migration is added, so there is nothing to register for cascade or export.

## 5. Tests

- **Evaluator (API), over a table of cases in `packages/shared`:** the evaluator for every operator and type,
  missing values, nested groups, an empty group, `now` at the edge of a window. One table of cases runs against both this evaluator and the Devices list's SQL, to prove the meaning is equal.
- **Contract:** `rowFields` equals the generator's row keys, for each type. A snapshot of published keys that only grows.
- **API unit:** `selection` refused on every other type; a bad field, operator or `matches` is a 400; a damaged stored one
  fails the scheduled run with `selection_invalid` and sends nothing; the summary equals the filtered rows.
- **Unchanged reports:** a stored config with every old key and no `selection` gives the same result, byte for byte.
- **Integration (real Postgres):** two organizations and two sites; a filter with "or" that would match everything returns
  nothing from the other organization or, for a site-limited user, the other site. The preview's rows are the first rows of
  the run made from the same config.
- **Series and Combine:** a nested id field is refused; column order splits a group; children carry `selection`; dead old keys
  do not split a group; a report with an unapplied rule is not offered.
- **Assistant:** a bad `selection` is refused on create and update; an update that leaves it out keeps it.
- **Web:** no choice is drawn that the server does not read; the preview sentence; the notice, its button and a save without
  a decision; a missing period stays missing; the series form, the ad hoc page and a report used as a template carry
  `selection`; the severity of the Alert Summary template arrives; a new condition starts on a field of the type; all eight
  locales.
- **End to end:** build, filter, save, run and download; the file has the number of rows that the preview named.

## 6. Rollout and release notes

The plan names the waves, their files and their tests. In short:

| Step | Content | Waves of the plan |
|---|---|---|
| Done | The software report and the software data route read `software_inventory` (#15011, after v0.133.0) | — |
| Release 1, server | Field lists, evaluator, preview rows and totals, error class and its mappings, words in the run and its files, series, Combine, assistant. **Every write and the generate route still refuse `selection`.** | A1 to A6 |
| Release 1, web | Honest builder: true names, dead choices removed, one format, the period, the template's severity, one config on the ad hoc page, no preview for the Executive Summary, the notice of §3.6, whose third line reads: "A filter that works will come in a later version." Stored old keys are kept. | W1 to W3 |
| Release 2 | Opens `selection` on the routes and the assistant. Filter and column cards, the list mark, series editing, copies from templates, the docs. | A7, W4, W5 |

- Release 2 ships **after** release 1: an API or worker from before release 1 ignores `selection` and would send every row.
  For the same reason, a rollback goes at most to release 1; there, runs stay right and only editing such a report is
  refused. The builder stores no `selection` before release 2. One that a script stored earlier did nothing until then; from
  release 1 on it is applied if it is valid, and fails the run if not. The release notes name the key as reserved.
- A browser tab from before release 2 keeps a stored `selection` when it saves (builder `:1662`).
- Between the releases the builder has no filter rules.
- No flag and no new environment variable. No setting is added (settings rule 9).

Release notes, one for each step the user can see:

- The software source (#15011): "The Software report lists the applications that Breeze's agents report now. It could be
  empty or out of date before. **Scheduled software reports will contain more rows from their next run on.**"
- Release 1: "The report builder shows only choices that change the report. 'Patches' is now called Software and 'Activity'
  is called Performance; the reports are the same. The preview says how many rows the report has."
- Release 2: "Report filters and columns now apply to the report itself. **Your existing reports do not change.** Reports
  with a filter that was never applied are marked in the list. Open one to add its rules to the new filter or remove
  them. If you made a report from the Alert Summary template, check its severity: the report contains every severity."

## 7. Out of scope

- A real patch report and a real activity report (D6), and compliance against policies (D7).
- New fields in the rows, such as the site name. A new field adds a column to every stored report and needs its own decision.
- Grouping, charts, a designed PDF for the five types, and a new row limit.
- A real Excel attachment in the email. Until then the Excel choice says "sent by email as CSV".
- F5, F6, F7 and F9 to F11 of the page review, and an options form of its own for the Executive Summary. Wave W2 only makes
  sure that a save there writes no builder keys.

## 8. Decisions

**D1. What happens to reports that hold rules that were never applied?**
- A: apply only after a person opens the report, adds the rules to the new filter and saves; mark such reports in the list.
- B: ask in the list, with a button per report or for all.
- C: apply all on the day of the release.
- **Ruled: A**

**D2. Which filter format?**
- A: the shared condition format and controls, with a field list per report, and a second evaluator held equal by a
  shared test.
- B: the builder's own rules.
- C: the shared device catalog itself.
- **Ruled: A**

**D3. Where does the filter run?**
- A: in the API, over the made rows. One evaluator for all types, made fields included.
- B: in SQL, with a form per type, two for devices, and row filtering for compliance and performance.
- **Ruled: A**

**D4. Which other choices stay?**
- A: build columns; remove grouping, aggregation, charts, the data source and "save as template".
- B: also build "count per value".
- C: remove columns too.
- **Ruled: A**

**D5. Several formats for one report?**
- A: one format. Another format is one click on a finished run.
- B: make each ticked format, with more attachments and a new column or table.
- **Ruled: A**

**D6. "Patches" and "Activity": real reports, or true names?** They make the software and the performance report.
- A: true names now. No patch report yet.
- B: build both, as new types with their own rules and review.
- **Ruled: A**

**D7. Is "Compliance" the right name?** The report only checks contact within 7 days (generators `:751-755`).
- A: keep the name, and say on the tile and in the docs what it checks. No customer document changes its title.
- B: rename it, for example to "Device contact", everywhere, also on documents that customers already know.
- **Ruled: A**

**D8. When does the software report change its source?**
- A: at once, in its own release step with its own note.
- B: ask per report, as in D1.
- **Ruled: A** (done on main by #15011)

**D9. What about the other API keys that nothing reads?** The config schema declares `columns`, `sortBy`, `sortOrder` and
`filters.status` (`services/reportConfigSchemas.ts:52-58`). The docs promise column selection, sorting and the status
filter (`apps/docs/src/content/docs/features/reports.mdx:55`, `:79`).
- A: keep accepting them, correct the docs, and point to `selection`.
- B: refuse them with a 400.
- C: start to apply them.
- **Ruled: A**
