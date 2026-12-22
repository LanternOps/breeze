# Handoff: the software report reads the software that agents report (wave 1)

- PR: 15011, https://github.com/LanternOps/breeze/pull/15011
- Branch: `fix/software-report-source`, base `main`. Not merged, no issue closed.
- Specification: read from `spec/report-builder-real-filters` (it was not on main); not added to the PR.

## Answers this brief asks for

**Which rows count as installed now.** Every row of `software_inventory` for the device. This is what the device's Software tab (`routes/devices/software.ts`) and the Titles list (`services/softwareInventoryReads.ts`) read. Ingest (`replaceSoftwareInventoryProjection`) deletes and replaces a device's rows on each accepted report, so removed titles and older observations are not in the table, and a refused report changes nothing.

**Per-user installs and duplicates.** Rows fold on device, name and vendor without case (the Titles list's key) and version. The earliest known install date is shown. The code is `services/installedSoftwareRows.ts`, used by the report, the assistant's export and the data route.

**Device conditions.** Unchanged expressions on `devices` in each reader. The data route never left out decommissioned devices, and still does not; the report does. A test holds both.

**Size** (real Postgres, read as the app role)

| Devices x titles | Rows | JSON | Extra heap while reading |
|---|---|---|---|
| 1,000 x 200 | 200,000 | 34 MB | about 80 MB |
| 3,000 x 200 | 600,000 | 102 MB | about 216 MB |

About 177 bytes a row, and growth is linear. A very large organization: a finished run is stored as one JSON value in `report_runs.result`. PostgreSQL limits the elements of one JSON array to 256 MB, so by calculation (not tested) a run stops fitting somewhere above one million rows, roughly 7,000 devices with 200 titles. Kept limits: 1,000 rows a page on the data route; the assistant's row, byte and time caps; email attachments above 5 MB become a link (about 50,000 CSV rows, by calculation).

## Every other reader of `device_software` (not changed)

| Place | What it does |
|---|---|
| `services/policyEvaluationService.ts`, two reads (batch and one device) | Policy evaluation reads `device_software` and `software_inventory` and joins the two lists. The first adds nothing on a current installation, but a row left from an old version still counts as installed. |
| `db/seedE2eFixtures.ts` and `e2e-tests/seed-fixtures.sql` | Check for a row, then insert it. These fixture rows no longer show in the software report; no e2e spec that I found expects them there. |
| `services/filterEngine.ts`, `routes/monitoring.ts` | Only an unused import; no query. |
| `services/deviceCascadeTables.ts`, `services/deviceInstallBoundary/classification.ts`, `routes/devices/core.ts` (comment) | Lists of tables for deletion and reinstall; they do not read titles. |
| Integration tests: `configComplianceAlerts`, `configComplianceAlertDelivery`, `configComplianceScanBatches`, `policyComplianceAlertDelivery`, `tenantCascadeFkChildren`, `rls-coverage`, `setup` | Seed the table, clean it, or name it. |

## Review summary

Review run: in-session reviewer subagent. Findings and what was done:

1. High: the new test imports two files that the `software` suite did not own in `.github/scripts/integration-suites.txt`. Fixed.
2. Low: the data route's `summary` groups without vendor. Kept (its answer has no vendor); a comment says so.
3. Low: one tie left in the report's order. Fixed (publisher added).
4. Low: the heap assertion of the size case is loose. Kept as a wide bound; the row count and JSON size are the strict checks.
5. Low: no case for one name from two vendors. Added.

## Checks

| Check | Result |
|---|---|
| Red on the old code: `softwareReportSource`, `reportsDataSiteScope` | 15 failed, 16 passed. All 7 new cases, and the 8 software cases of `reportsDataSiteScope` once seeded through ingest: the old table was still read |
| 21 integration files: reports, software inventory, exports, cascade | 320 passed |
| `softwareReportSource` again after the review fixes | 7 passed |
| `test:rls-coverage` | 117 passed |
| `npx vitest run contract` | 284 files, 9,464 passed, 3 skipped |
| Unit: reports routes, report generation, managed device scope, assistant export | 49 files, 1,227 passed |
| Unit, wider: also software inventory, report delivery, schedule worker, portal reports | 78 of 79 files passed on the first run; the failing file (`reports.test.ts`, 2 cases, a mock of the new query) was fixed and is in the row above |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck was stopped for lack of memory. It did not pass here; left to CI |
| Typecheck of the three changed source files and the two integration files, with their imports | clean |

Refused calls: none.

## Not verified

- The full API typecheck, including the three changed unit test files.
- No browser check, no scheduled run delivered by email.
- The full API unit suite, the web suite and the other integration shards: left to CI.
- Nothing measured above 3,000 devices; the two "by calculation" figures above were not tested.

## Decisions for the owner

1. One name from two vendors on one device is two rows, as in the Titles list. The alternative is one row by name alone.
2. `device_software` now has one real reader left, policy evaluation. Remove that read and the table in a later change?
3. The specification leaves a row limit for this report out of scope. With real rows, decide whether it needs one.

One private note for the orchestrator: `apps/api/src/services/reportDelivery.ts`.
One private note for the orchestrator: `apps/api/src/services/aiToolsExportDatasets.ts`.
