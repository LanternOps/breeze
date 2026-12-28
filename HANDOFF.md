# Handoff: scripts, a script, its runs

PR: https://github.com/LanternOps/breeze/pull/15502 (#15502), branch `fix/script-pages-say-more`, open, not merged. Refs #14970, #14905.

## Findings

| # | Finding | State |
|---|---|---|
| 1 | Search, period, sort and "Stopping" of the runs look only at the page on screen | needs the API |
| 2 | A proposal does not link the script saved from it | fixed |
| 3 | A change of only the operating system is not an unsaved change | fixed |
| 4 | Categories typed in the list are not offered in the form | fixed, with a notice and Retry when they cannot be read |
| 5 | Tenant variables that cannot be read are silent | fixed, with Retry; without permission a line says so |
| 6 | A failed run does not say why | fixed, on the row and in the details |
| 7 | The period leaves out waiting runs | fixed, they count by the time they were asked for |
| 8 | No Run again on the row | fixed |
| 9 | The page is left although a part of the devices was refused | fixed, the dialog stays |
| 10 | Sites that cannot be read are silent in the run dialog | fixed, with Retry |
| 11 | Devices hidden by the status filter are not mentioned | fixed; a script for several systems gets the line without a number |
| 12 | The last run is no link, no way to the runs from the row | fixed |
| 13 | No Run on devices and no Delete on the page of a script | fixed |
| 14 | Earlier versions cannot be read | needs the API |
| 15 | Select and stop many runs | left: there is no bulk request, and a partly done stop needs a design |
| 16 | Search, period, sort and the open run are not in the address | fixed |
| 17 | Save is not sent through `runAction`, a refusal is shown far from Save | fixed |
| 18 | Sessions of the test device that cannot be read are silent | fixed, with Retry |
| 19 | An unknown exit code reads as 0 | fixed, a dash |
| 20 | The device of a run is plain text | fixed, a link |
| 21 | Run details are a handwritten overlay | fixed, `Dialog` |
| 22 | The name in the list is no link | fixed |
| 23 | No organization in the list while all are on screen | fixed, a sortable column |
| 24 | An import that skipped or failed looks like a success | fixed |
| 25 | Library, export, import and run dialogs have no address | fixed: `#open=library`, `#open=export`, `#open=import`, `#run=<id>` |
| 26 | Export and import are handwritten overlays | fixed, `Dialog` |
| 27 | Two views of a proposal | left: larger than its label |
| 28 | The browser's own question on leaving | left: it is the guard of the whole app |
| 29 | The approver is an id or plain text | needs the API |
| 30 | Two tables for runs | left: the other one is on the device record |
| 31 | A delete that waits for Undo is lost when the page is left | fixed, sent once on leaving |

"Was fixed already": none. The handwritten headers of the runs page and the page of a script are now `PageHeader`; the breadcrumb leads back.

## Needs the API

- 1: search, period, sort and a "Stopping" filter as parameters of the list of runs.
- 14: the content of an earlier version.
- 29: the name of the approver; the answer always has it empty.

## Look at in a browser (390, 1024, 1280 px)

- `/scripts/<id>/executions`: a failed run (reason on the row), a waiting run with a period set, one run open and the page reloaded, Run again on a row.
- `/scripts`: all organizations on screen (new column, width at 1024), the run dialog with devices offline (line above the list), an import with an existing name, `#open=library` and Back.
- `/scripts/<id>`: the header with five parts at 390, one operating system toggled (Run is off, a line says why), a refused save (reason beside Save), Delete.
- `/ai-script-proposals/<id>`: a proposal saved to the library (link).

## Review

Review run: in-session reviewer subagent. 8 defects reported, 8 fixed. The list is in a comment on the PR.

## Checks

| Check | Result |
|---|---|
| `src/components/scripts/Script*` | 33 files, 644 passed |
| other script components, `DeviceScriptHistory`, `src/lib/i18n`, `src/locales`, `src/lib/__tests__` | 123 files, 2179 passed, 1 todo |
| `src/components/shared`, `src/components/software`, `src/lib/tenantVariableTokens` | 2744 passed; run before the review fixes, which touch none of them |
| `pnpm pre-pr`, after the last code change | 59 passed, 0 failed, 0 skipped (contracts, eslint of the changed web files, `astro check` of web and docs) |
| Docs search | `features/scripts.mdx` changed |

Seen red first, on the old code: 20 tests for the runs page, 28 for the list, 12 for the page of a script, 1 for the proposal, 10 for the findings of the review.

Refused calls: none.

## Not verified

- No browser. No layout was measured.
- No Playwright spec was run; a search found none that uses a changed control.
- Whole web and API unit suites and integration suites: left to CI, whose result was not awaited.
- `eslint` ran on the changed files, not on all of `src`.
- A waiting delete, sent while the page is left at the moment the session must be renewed, may not arrive.
- Translations were written here, not read by a native speaker.

## Decisions for the owner

- Delete on the page of a script takes effect at once after the question, without Undo; the list keeps its Undo. Recommended as is: the page is left at once.
- Run on devices is off while there are unsaved changes. The other way is "Save and run", as the test run does.
- The Organization column is shown only while all organizations are on screen.
- Finding 15: is stopping many runs wanted? It then needs one request for many.

## Release note

Scripts: a failed run now shows its reason in the list, runs and script dialogs can be shared by link, a script can be run and deleted from its own page, and the run dialog says which devices its filter leaves out.
