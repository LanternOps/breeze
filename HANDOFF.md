# Handoff: report builder W1 and W2

- Pull request: #15013, https://github.com/LanternOps/breeze/pull/15013, branch `fix/report-builder-honest`, head `a1e2079a23` (former head `79bd6c8642`). Not merged, no issue closed.
- Merged in, never rebased: `main` (twice), wave A3 (#15387) and wave A1 (#15388). Neither was on `main` at the last fetch, so the diff on GitHub holds their commits too. **Merge #15387 and #15388 first.**
- Title, description, review comment and `@strix-security review` are posted. No branch `wave-15377` was pushed.

## Merge resolutions

| File | Taken |
|---|---|
| `ReportBuilderPage.tsx` | The branch's single request, plus `main`'s device groups in the exported file. The full page width of #15313 is kept |
| `useUnsavedGuard.ts` | `main`'s version. The branch's `useUnsavedGuard.history.test.ts` tested its own dropped code and is deleted; `main`'s `useUnsavedGuard.test.ts` covers Back and Forward |
| `reports/generate.ts` | A3's preview. The branch's `rowLimit` use and its second helper are gone; `reportId` and `storedScopeDiffers` are kept |
| `reports/schemas.ts` | Both fields. `generate.previewRows.test.ts` is deleted; A3's `generate.preview.test.ts` and `schemas.config.test.ts` cover it |

`savedReportAuthority` in `helpers.ts` is the one function for the preview and "Generate now". The run route tests of `main` are unchanged (`git diff origin/main` on `routes/reports/*.test.ts` lists only new files and A3's addition to `schemas.config.test.ts`) and pass.

## Plan against branch

Tests are in `apps/web/src/components/reports/` unless a path says otherwise. The plan is not on `main`, so it was not corrected; the file names below are the ones to put into it.

| Task | State | Proved by |
|---|---|---|
| W1.1 One config | Done. `builderReportConfig.ts`, not `builder/builderConfig.ts` | `ReportBuilder.honest.test.tsx` "sends exactly the config that Save stores, less the recipients", "a new report stores only what…"; `ReportEditPage.storedConfigs.test.tsx`. There is no separate unit test of the function |
| W1.2 True names | Done | `ReportBuilder.honest.test.tsx`, `reportTypeSurvivesBuilder.test.ts` |
| W1.3 Dead choices | Done; "sent by email as CSV" added now | `ReportBuilder.honest.test.tsx` "Excel says…", "a stored report with several ticked formats…" |
| W1.4 Server's preview | Done in `ReportLivePreview.tsx` and `previewRequest.ts`. Added now: the cut of an older server's answer, refusals in words with Retry, the full stop | `ReportBuilder.honest.test.tsx`, block "live preview" |
| W1.5 Templates | Done; card text and "New report" added now | `ReportTemplates.builderCopy.test.tsx` |
| W1.6 Guard | Built now | `ReportBuilder.choices.test.tsx` |
| W2.1 Period | Done in `ReportDateRangeField.tsx`. Differs: a performance report without a period shows "All time" and a line that says which days it covers, because its generator then uses 30 days | `ReportBuilder.honest.test.tsx`, `ReportBuilder.savedReport.test.tsx`, `series/SeriesEditPage.test.tsx` |
| W2.2 Fixed filters line | Done in `FixedFiltersLine.tsx` | `ReportBuilder.honest.test.tsx` |
| W2.3 Stored rules | Done in `UnappliedRulesNotice.tsx`, now with the shared function | `ReportBuilder.honest.test.tsx`; `packages/shared/src/reportSelection/unapplied.test.ts` |
| W2.4 Executive Summary | Done | `ReportBuilder.honest.test.tsx` "an Executive Summary has no preview…" |
| W3.1 One config, ad hoc | Done | `ReportBuilderPage.adhoc.test.tsx` |
| W3.2 No empty chart | **Missing**, left for W3 | |
| W3.3 The filter's words | **Missing**, left for W3 | |
| W3.4 Docs | Done: the promises about columns and sorting are gone, Compliance says what it checks, the tiles have their names. `docsIndex.json` is regenerated | |

`ReportEditPage.storedConfigs.test.tsx` passes on the merged result. Its list is typed by `ReportType`, so a new type without a case fails the typecheck; `main` gained none since.

Beyond the plan, found on the way: the ad hoc page no longer asks for a name that it never used, its Generate shows a refusal in words, and an open preview no longer pushes the form past the edge of a phone.

## The old web copy and `unappliedReportRules`

`unappliedRules.ts` is deleted. They read a stored config differently here:

| Stored config | Old web copy | Shared |
|---|---|---|
| Severities in the old list and in the data source | One line for each | One line, "critical, high, low" |
| The same severity as a rule and in the old list | Once | Twice: once as the rule, once in the list |
| Data source severity | On any type | Alerts only |
| Data source platform | On any type | Devices only |
| Platform already among several stored systems | Applied, not shown | Shown: the old preview had one platform, the report has several |
| A filter that works is stored (`selection.filter`) | Shown | Nothing left to decide, not shown |
| An unknown operator | Turned into "is" | Kept as stored; the notice prints "is" |
| A yes/no value | Dropped | Kept as text |
| How an old severity joins the rules | No word | "and" |

Test cases added: a value stored as a number (shared tests); an unknown operator, one list of severities, and a working filter (tests of the notice).

## Review

In-session reviewer subagent, one round, merge resolutions first: all resolutions sound.

1. The guard could miss a pressed, nameless or doubled control: fixed.
2. Generate on the ad hoc page showed a code: fixed.
3. The notice can name one severity twice: left, it is A1's reading (see decisions).

## Checks

| Check | Result |
|---|---|
| Web: reports, partner settings, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `unsavedWork` (on the final head) | 259 files, 3270 passed, 1 todo |
| API: `routes/reports`, `services/report*`, `aiToolsDocs`, all contract tests | 356 files, 10883 passed, 3 skipped |
| Shared: `reportSelection`, `reportFilterCases` | 5 files, 85 passed |
| Integration: `reportPreview`, `reportPreviewMatchesRun`, `reportStoredConfigRows`, `report-site-scope`, `reportSoftwareLimits`, `reportDateRangeWindow`, `reportDeviceGroupScope`, `reportHistoryRoutes`, `reportSeriesReconcile`, `reportsPartnerOwned`, `reportsDataSiteScope` | 11 files, 172 passed; stack removed afterwards |
| `pnpm pre-pr`, complete, after the last code change | **60 passed, 1 failed**: `typecheck @breeze/api` was killed for lack of memory. Lint, `astro check` and the web, shared and docs typechecks passed |
| API typecheck without the test files | Also out of memory |

The API and integration suites ran before the last merge of `main`, or on it, with no API change of this branch in between.

## Seen red

- 29 tests before the gaps were filled, for the missing behaviour or for old expectations of the harness that the guard then corrected; 3 of the notice before the shared function; 1 for the phone layout; 11 for the review fixes.
- **The guard with a dead control added for a moment and removed again:** a checkbox without a handler, 15 of 16 cases red, each naming it; a button that is always pressed, 15 of 16; a button without a name, 15 of 16. The 16th case walks only the type tiles.

## Seen in a browser

Chromium, mocked answers, 1280 and 375 px, light and dark. Screenshots were taken of all 44 combinations; a selection was read by eye in both themes and widths, and every page was measured for controls outside the screen.

- `/reports/new`, each of the five tiles: name and one-row sentence, period only on Alerts and Performance, device group on the others, "First 5 of 37 rows.", Excel "Sent by email as CSV".
- A refused preview: the server's sentence with Retry.
- An old alert report on its edit page: the notice with "Severity is critical", "or Device contains srv", "A filter that works will come in a later version." and Remove; its custom dates; "Also limited to: severity critical, high".
- The ad hoc page before and after Preview. At 375 px the open preview cut off Preview, Generate and the export buttons: fixed and seen again.
- The templates page and its "New report" dialog.

## Refused calls

None on GitHub.

## Not verified

- The API typecheck: CI has to prove it. CI was running when this was written; its result was not awaited.
- `report-series.spec.ts` and `business-reports.spec.ts`: no step uses a removed control, so neither was changed; the run is left to the orchestrator.
- Not seen in a browser: the notice of a series, removing the rules and saving, the seven other languages, a real API behind the pages, a downloaded file, a sent email.
- The unit, web and integration suites not named above.

## Release note

The report builder shows only choices that change the report. "Patches" is now called Software and "Activity" is called Performance; the reports are the same. The preview says how many rows the report has. New reports made from the Alert Summary template contain only critical and high alerts, as the template says. Alert and performance reports show their period.

## Decisions for the owner

1. The shared function names a severity twice when it was stored as a rule and in the old list. Recommend dropping the double in A1, so that every caller changes together.
2. "All time" on a performance report without a period, with the line about the days it really covers: kept as reviewed on the old branch.
3. `reports-adhoc.md` F3 stays open. `README.md` SF7 is marked fixed with the remark that a filter and columns that work come later.

One private note for the orchestrator: `apps/api/src/routes/reports/generate.ts`.
