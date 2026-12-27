# Handoff: report builder A3, a preview with true counts

**PR:** #15387, https://github.com/LanternOps/breeze/pull/15387 (open, not merged). Branch `feature/15370-report-builder-choices/wave-15373`.

## What it does

`POST /reports/generate` takes `previewRows` (whole number, 1 to 50), on the organization and the partner path. The report is made in full, then `data.rows` is cut. `rowCount` and `rowCountBeforeFilter` are the counts of the whole report, equal until A4. The audit record of a preview says `preview: true`. The order of the checks is unchanged.

## Answers the brief asks for

- **Unchanged without `previewRows`:** the test `without previewRows the answer is unchanged` compares the whole body as text, and the audit record as text. It passes against the route file of `main` too.
- **What a preview reads:** the same as a Generate of that report, in full. It saves only the size of the answer.
- **Existing limit on requests:** yes, the general one covers the route: the per-user budget (600 a minute by default) and the per-address ceiling for sessions.
- **Plan against code:** no conflict. Only line numbers had moved. The plan and spec were read from `spec/report-builder-real-filters` and are not on the PR branch.

## Release note line

The plan puts the release note in W1, where a user first sees the preview. If one is wanted now:

> `POST /reports/generate` accepts `previewRows` (1 to 50) and answers with the first rows of the report and its true row counts.

Not seen in a browser: nothing. No page sends `previewRows` yet.

## Checks

| Check | Result |
|---|---|
| Reports routes, report generation, route permission and guardrail route tests, after the last merge of `main` | 35 files, 2009 passed |
| `npx vitest run contract` | 290 files, 9574 passed, 3 skipped. The route file was edited for a short time during this run; the contract tests that read routes were in the run above again |
| Integration: `reportPreview`, `softwareReportSource`, `reportDeviceGroupScope`, `reportsPartnerOwned`, `report-site-scope` | 5 files, 94 passed (before the review fixes, which changed one comment and unit tests only) |
| ESLint on the changed folders | clean |
| `pnpm pre-pr`, after the last code change, before the merge of `main` | 56 passed, 1 failed: the typecheck of `@breeze/api` was killed for lack of memory |
| Typecheck of the API source project, after the merge | clean |
| Typecheck of this PR's three test files, after the merge | clean; a planted type error was reported |

## Seen red

- Schema: both `previewRows` tests.
- Route: the first rows and both counts, fewer rows than asked for, an empty report, `preview: true`.
- Integration: all three tests. Their first red was a fixture error (the test role lacked `reports:read`); after that fix they failed on the missing cut and counts.
- By breaking the route on purpose: `never passes a rowLimit`, `without previewRows the answer is unchanged`, `needs the export permission`.
- Never seen red: `a report with too many rows is refused in the preview with the same words` on its own (it fails only when the permission is changed), and the two tests added after the review (partner-wide preview, report without rows), which were written after the code.

## Review

Review run: in-session reviewer subagent. No correctness finding, four minor ones. Three fixed: a partner-wide route test, a strict comparison of the audit record, a test for a report without rows. One kept, see the first decision below.

## Not verified

- The API typecheck of all test files, the whole API unit suite, the web suite and the other integration suites: left to CI. CI was not watched.
- `pre-pr`, the contract suite and the integration suites were not run again after the merge of `main`.

## Refused calls

None. The review summary and the `@strix-security review` comment are posted.

## Decisions for the owner

1. Some report types keep their table inside `summary` too (for example backup status and hardware lifecycle). A preview does not cut that one, because the plan says that the summary describes the whole report. None of the five builder types does this. Fine to leave?
2. An executive summary has no rows, so its preview answers `rows: []` and two zeros beside its summary. The builder gets no preview for it (spec 3.4), so only scripts see this.
3. `apps/api/src/openapi.ts` and the docs page do not name `previewRows`. They are not in this wave's files; W3 has the docs page, no wave has `openapi.ts`.

## Private note

One private note for the orchestrator: `apps/api/src/services/reportGenerationService.ts`.
