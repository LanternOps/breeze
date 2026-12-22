# Handoff: page review, Dashboard and reports (#14914)

Pull request: #14981, https://github.com/LanternOps/breeze/pull/14981. Open, not merged. Documents only: 13 page files and the area README, 116 findings and nine shared faults.

## The five findings that matter most

1. SF7: most choices of the report builder change only the preview. A technician filters, sees the filtered table, saves, and the customer receives every row. SF8 belongs with it: "Patches" and "Activity" make other reports than their names say, and the preview fills columns with invented values.
2. `/analytics` F1 and F2: when a read fails the page shows 0 sessions, 0.00% online and a green compliance gauge at 0%.
3. `/devices/posture` F1 and F2: a device with no antivirus or backup detected counts as "verified clean", and every ScreenConnect or Splashtop is called orphaned.
4. `/reports` F1 and F2: the list stops at 50 reports without saying so, and a failed read of the runs says that there are none.
5. `/partner` F1 and F2: every organization card leads to a page that does not exist, and every organization reads "Needs attention" because the server sends no health.

Close behind: `/logs` F1 to F3, `/audit` F1 to F4, `/reports/builder` F1 (Compliance means "seen in the last 7 days"), `/reports/templates` F1 (the severity filter is lost).

## Findings I am unsure about

- `/reports/builder` F6, no Cancel on `/reports/new`: follows from how the page passes the function; needs a look in a browser.
- `/reports/adhoc` F3, the empty Chart view: from the fields that are returned; needs a look in a browser.
- `/analytics`, a time without a value drawn as 0 in the query builder: the code allows it; how often the server sends such a point was not checked.
- `/partner` F9 and F10: whether the page should exist at all is a product decision.
- Costs: SF9 (unsaved edits) and `/reports/templates` F7 (cut at 50) could be B instead of A.

## Review

Review run: in-session reviewer subagent. It checked all page findings and shared faults against the code. One wrong statement, about twelve inexact ones and five gaps were corrected; one wording suggestion was not taken over. It stopped once on a permission prompt that nobody could answer, and was resumed with read and search tools only.

## Checks

- Script over the page files: 13 files, 15 marks each, no empty cell, each Partial or Fail has a finding or shared fault, no Pass has one; 376 distinct citations in range.
- Every citation opened and read again before the push.
- Check that no page is missing (from the index): prints nothing.
- `pnpm pre-pr`, run once: 55 passed, 0 failed, 0 skipped. After it only wording in the area's folder changed, and main was merged once more.
- `origin/main` was merged twice, without conflicts; none of the cited files changed in either merge.
- Seen red: the script, on marks without a finding and on wrong citation ranges, until they were put right. No test failed.
- Refused calls to GitHub: none.

## Not verified

- Nothing was run in the app.
- What each role sees on these pages.
- Web, API and agent suites: left to CI. CI of the pull request was not awaited.
- What each page file lists under "Not looked at".

## Decisions for the owner

- Report builder (SF7): remove the choices that do nothing, or make the reports read them. The marks propose the first as the next step (size M); the second needs a spec.
- `/partner`: keep, or redirect to Organizations.
- `/devices/time`: keep as a page, or make its columns part of the Devices list.
- Taken without asking: the shared builder form is marked once, on `/reports/builder`, and the other pages name the findings that hold there too.
