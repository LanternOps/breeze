# Handoff: size limits of the software report (round 2)

- PR: 15011, https://github.com/LanternOps/breeze/pull/15011
- Branch: `fix/software-report-source`, base `main`. Not merged, no issue closed.
- `origin/main` is merged in (merge commits only). Last pushed commit: `a86cb14e4f`.

## The points of the brief

| Point | Result |
|---|---|
| 1. PDF up to 4,000 rows | Done. The email decides from the row count before the document is built; the browser's export does the same. The numbers and the check are in `packages/shared/src/reportLimits.ts`. |
| 2. Download of a larger run | Done. No format or PDF gives CSV with the header `X-Breeze-Report-Note: pdf_too_large`, and the Reports page shows a note. "No format" means a report whose own format is PDF; an Excel report still gives Excel. |
| 3. Row limit in the generator | Done, see the next section. |
| 4. Ceiling of 300,000 rows | Done. Counted in SQL first. The reason is in the run list, in the email and in the answer of Generate (409, `report_too_many_rows`). The scheduled job is not retried, so there is one failed run and one email per occurrence, and the schedule goes on. |
| 5. Assistant's export | Done. `maxRows + 1` goes into the query. |
| 6. `filters.siteIds` | Done. It is combined with the sites that the caller may see. |
| 7. Tests and measurements | Done, see below. |

No point was wrong. One detail of point 1 to know: a PDF of 4,000 rows with typical titles is 5.7 MB, and an email attachment may be 5 MB. So from about 3,500 rows the email already holds only the link, with the older sentence ("Open Breeze to view and download the formatted report."). The download as PDF works up to 4,000.

## What `fix/report-builder-honest` has to pass

In `routes/reports/generate.ts`, in the options of `generateReport`:

```ts
{ origin: 'on_demand', ...(data.previewRows === undefined ? {} : { rowLimit: data.previewRows }) }
```

- `software_inventory` then reads only those rows, and `rowCount` is the total that the database counts. Every other type ignores `rowLimit` and returns all rows, so that branch keeps its `previewOf` cut, which works on both.
- The ceiling does not apply to a read with `rowLimit`: a preview of a report that is too large shows its first rows and the total.
- Its test "previewRows never reaches the generator" has to change.
- A trial merge of the two branches conflicts in two files: `apps/docs/src/content/docs/features/reports.mdx`, and the docs index `apps/api/src/data/docsIndex.json`, which is generated (`npx tsx scripts/build-docs-index.ts`).
- On the ad-hoc page of that branch, Export after Preview saves only the preview's rows (at most 50). Refresh there shows a general error, not the reason of a 409.

## The addition: order of the paged query

The CI failure is real for the guard, but the order was already unique: it ends in `rowId`, the smallest `software_inventory.id` of each folded row, and a stored row is in one group only. The guard looks for a literal `.id` and cannot see that. So the query is unchanged, and it is named in the guard's exception list with this reason. A new case pages ten devices with one name, two versions and two vendors, by 1 and by 7 rows, and pins the order. It fails when the last key is taken away.

## Measurements (one run each, typical titles)

| Case | Time | Output | More heap |
|---|---|---|---|
| 4,000 rows as PDF | 0.8 s | 5.7 MB | about 51 MB |
| 300,000 rows as CSV | 0.35 s | 30.9 MB | about 129 MB |
| 300,000 rows, count and read from Postgres | 4.5 s | | about 117 MB |
| First 5 of 300,000 rows, with the total | 2.0 s | | about 1 MB |
| 300,000 rows as Excel | 4.7 s | 7.8 MB | about 250 MB more process memory |

## Review summary

Review run: in-session reviewer subagent. No blocking finding.

1. The failure email also said "run it manually, or wait for the next occurrence", which cannot help here. Fixed: the reason replaces that sentence.
2. The note could stay on the page when another report was opened. Fixed.
3. No test held the note header in the CORS list. Added.
4. A full export of a person's software list that reaches its cap also runs a count that nobody reads. Kept: one extra query, only at the cap.
5. Refresh on the ad-hoc page shows a general error. Left to the other branch, which rewrites that page.
6. After a refused Generate the "last generated" date in the list is updated on the next load only. Kept, as for every failed run.

## Checks

| Check | Result |
|---|---|
| Red first: limits, email, worker, download, export cap, browser PDF, notes | each failed for the missing behaviour |
| 30 integration files: reports, software report, exports, schedule | 437 passed |
| After the last merge of main: `softwareReportSource`, `reportSoftwareLimits`, `reportsDataSiteScope` | 36 passed |
| `apps/api/src/db` | 200 files, 5,408 passed |
| `npx vitest run contract`, after the last merge of main | 284 files, 9,464 passed, 3 skipped |
| Unit: report generation, delivery, schedule worker, report routes, exports, portal, evidence | 162 files, 3,327 passed |
| Web: report pages, locales, Fleet Design, assistant pages, lib guards | 202 files, 2,698 passed |
| Report suites again, on the last merge of main | 67 files, 1,381 passed |
| Docs index rebuilt; its tests | 54 passed |
| Web typecheck | 0 errors |
| Typecheck of every changed API file with its imports | clean |
| `pnpm pre-pr` | 59 passed, 2 failed: the API typecheck was stopped for lack of memory (left to CI); the web typecheck found one test mock, fixed and run again clean |

Refused calls: none.

## Not verified

- The full API typecheck in one run.
- No browser check. The scheduled emails were checked at the mail service, not in an inbox.
- The full API unit suite, the web suite and the other integration shards: left to CI.

## Decisions for the owner

1. PDF limit and attachment limit do not match (4,000 rows against about 3,500). Kept as the brief says. The alternatives are a limit of 3,500 rows or compressed PDFs, which would change every report type.
2. The ceiling does not apply to the assistant's export. It keeps its own cap (200,000 rows by default, 1,000,000 at most).
3. The reason of a refused run is English text in the list, like the other stored reasons. The note about the CSV file is translated into all eight languages.
