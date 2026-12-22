# Report builder, wave 2: third round

Pull request 15013, https://github.com/LanternOps/breeze/pull/15013, branch `fix/report-builder-honest`, tip `79bd6c8642`. Main with pull request 15011 is merged (merge commit).

## What changed

1. **Row limit.** A preview passes `previewRows` to the generator as `rowLimit`. The software report reads only those rows, the database counts the total, and the size limit does not apply. The route keeps its own cut for the types that ignore the option.
2. **Export after Preview** makes the whole report and saves that. The page then shows the whole report, so another format needs no new request. A preview that already holds every row is exported as it is.
3. **409.** Refresh and Export show the reason (`report_too_many_rows`; the message of other refusals too). "Try again" after a refused export brings the preview back.
4. **Conflicts.** Both texts are kept in the reports page of the docs and the docs index is generated again. The release notes draft is what main has; `CHANGELOG.md` is not edited.
5. **Not in the brief:** the software report applies `filters.siteIds` since 15011, so the form names it in "Also limited to" and a copy keeps it.

## Release note

- **The report builder shows only choices that change the report** (#14914, #14905). "Patches" is now called Software and "Activity" is called Performance; the reports are the same. The preview says how many rows the report has. Data source, filter rules, columns, grouping, charts, several formats and "save as template" are gone from the form: they changed the preview, never the report. Stored rules are kept, and the report's edit page says that they were never applied. Alerts and Performance reports now show their period. The severity of the Alert Summary template now limits the report: a report made from that template and saved again since then has lost its severity and still contains every alert. API: `POST /reports/generate` takes `previewRows` (1 to 50) and then returns only the first rows, with the full `rowCount`; with `reportId` as well, the preview of a saved report uses the sites stored with it. `config.filters.includeManualAssets` is now accepted when a report is saved. Browser Back with unsaved edits asks once.
API: a preview of the software report reads only its first rows. On the ad hoc page Export saves the whole report after a preview, and Refresh and Export show why a report is refused.

## Checks

Seen red first: 1 case of the route test, 6 web cases.

| Check | Result |
|---|---|
| Web report suites, locales, guards | 254 files, 3226 passed |
| API report suites | 65 files, 1259 passed |
| API contract tests | 284 files, 9464 passed, 3 skipped |
| Integration `report*` and the software source file | 28 files, 325 passed |
| Lint | both apps passed (part of `pre-pr`) |
| `pnpm pre-pr` | 59 checks passed, web lint and web typecheck included; 1 failed: the API typecheck (out of memory) |

## Not verified

- The full API typecheck ran out of memory, so it is left to CI. A typecheck of the 9 API files this pull request changes, tests and imports included, is clean.
- Main was merged once more after the suites. The web report, locale and guard suites and the API unit row were run again on the result and passed; the rest was not.
- The third round was not looked at in a browser.
- Whole API and web suites, e2e and the other integration shards: left to CI, whose result was not looked at.
- No reviewer subagent ran in this round.

Refused calls: none.

## Decisions for the owner

- The reason of a refusal is the API's own English text, as in the reports list.
- An export that needs the whole report waits 30 seconds at most, like every request of the page. A very large software report could take longer; how long one takes was not measured.

Private notes for the orchestrator: none from this round.
