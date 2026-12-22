# Report builder, wave 2: second round

Pull request 15013, https://github.com/LanternOps/breeze/pull/15013, branch `fix/report-builder-honest`, tip `169cec8d0b`. Main is merged (merge commits only).

## The eight points

1. **Period "all time": done.** `null`, `all_time`, `custom` without dates and unknown presets are left out of the save and the preview. A date next to an unknown preset is kept.
2. **Preview scope: done.** The preview of a saved report runs with the stored sites, narrowed by the viewer's own. The page says in one sentence when they differ. A new report uses the sites that saving stores. API: `reportId` with `previewRows`; the answer has `storedScopeDiffers`.
3. **`includeManualAssets`: done.** Accepted on save, kept, and named in "Also limited to" when it is `false`.
4. **Custom dates: runs use UTC**, not the organization's zone. The form says "Dates are whole days in UTC."; other stored bounds are shown with their exact times.
5. **Ad hoc: done.** Another organization, type or period removes the result; Refresh asks for the current choice.
6. **Browser Back: asks once**, Forward too. The guard is shared with the partner settings and configuration policy pages.
7. **Tests: done.** Preview against run on Postgres, two organizations with two sites each. The stored configurations test goes through the `PUT` route's parser and checks schedule, format and recipients.
8. **Partly.** A replaced preview request is cancelled in the browser. Pull request 15011 was still open at the end, so `previewRows` still makes the whole software report and cuts it. Left: when 15011 is on main, pass its row limit from `previewRows` and use its count for `rowCount`.

## Checks

Seen red first: 8 cases of the route test, 10 of 10 in the integration test, 38 web cases.

| Check | Result |
|---|---|
| Web suites | 250 files, 3159 passed |
| API report suites | 63 files, 1242 passed |
| API contract tests | 284 files, 9464 passed, 3 skipped |
| Integration `report*` | 26 files, 312 passed |
| `pnpm pre-pr` | 58 passed, 2 failed: web lint (one comment, fixed; the changed files pass since) and API typecheck (out of memory) |
| Web typecheck on the final code | passed |
| Chromium with a local API and web app | points 1 to 6 looked at; passed |

## Not verified

- The API typecheck: out of memory, also alone. Left to CI.
- After the last merge of main, only the web and API unit suites, lint of the changed files and the web typecheck were run again.
- Whole API and web suites, e2e and the other integration shards: left to CI, whose result was not looked at.
- Firefox and Safari; the translations by native speakers.
- No reviewer subagent ran in this round.

Refused calls: none.

## Decisions for the owner

- A Performance report without a period covers 30 days, not all time. The form and the docs now say so; the report itself is unchanged.
- A new format alone does not remove an ad hoc result.
- `reportId` works only with `previewRows` and for a report of one organization. The preview of a multi-org series still uses the editor's sites, for the first organization.
- A saved report whose stored sites cannot be read gets the same refusal in the preview as in a run.
- The stored configurations test loads the API's parser from the web suite, so a change in the API alone may not start it in CI.

Private notes for the orchestrator: none from this round.
