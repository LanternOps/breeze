# Handoff: configuration policies and audit baselines

PR: #15473, https://github.com/LanternOps/breeze/pull/15473
Branch: `fix/policy-and-baseline-pages`

## Findings

| # | Page | Finding | Result | Note |
|---|---|---|---|---|
| 1 | baseline record | F4 steps look like buttons; earlier requests | fixed | "3. Approval" opens the requests made before; Preview is a button only with a dry run to show |
| 2 | baselines | F4 activating switches another off in silence | fixed | question names the other one; the form says it before Save |
| 3 | baselines | F6 "Devices Evaluated" | fixed | reads "Results", one for each device and baseline; a count of devices needs the API |
| 4 | baselines | F9 whose baseline or request | fixed | Organization column in baselines and requests; the dashboard table needs the API |
| 5 | baselines | F10 new baseline refused after the form | fixed | the form asks for the organization |
| 6 | policy | F12 library picker, first 100 sites | fixed | says so; listing more needs the API |
| 7 | policy | F13 comma in Exclude fields | fixed | |
| 8 | policy | F15 tested destination stays green | fixed | |
| 9 | policy | F17 Override value | fixed | |
| 10 | policy | F18 old values after Remove | fixed | |
| 11 | policy | F19 Save and last choice say nothing | fixed | |
| 12 | policy | F20 unreadable stored settings | fixed | notice above the form (hardware monitoring, time sync, workload inventory) |
| 13 | policy | F23 number fields change while typing | fixed | |
| 14 | policy | F24 "path or process" | fixed | the standalone security policy editor is another page and was not changed |
| 15 | policy | F25 "above" a version | fixed | shown as "at least" |
| 16 | policy | F27 plain text names | fixed in part | organizations, sites, devices, scripts, wake status link; groups, linked policies and rule sets have no address of their own |
| 17 | policy | F29 target choice stops at 50 | fixed | |
| 18 | defaults | F1 six settings | fixed | |
| 19 | defaults | F2 group of settings dropped | fixed | |
| 20 | defaults | F3 Privileged Access "Active default" | fixed | "Off by default" |
| 21 | policies | F2 plain text names | fixed in part | device groups have no address of their own |
| 22 | policies | F3 cards and status filter | fixed | |
| 23 | policies | F8 delete question | fixed | |
| 24 | policies | F11 state actions on the row | fixed | |
| 25 | baseline record | F3 numbers open their devices | needs the API | |
| 26 | baselines | F11 old settings JSON | fixed | |
| 27 | policy | F31 English texts | left | larger than its label |
| 28 | policy | F33 own device tables | left | wake status names link now; no shared list |
| 29 | defaults | F5 English names | left | names and descriptions come from the API in English |
| 30 | policies | F4 numbers and cards | fixed in part | cards are links; the device number needs the API |
| 31 | policies | F5 sort and page size | fixed in part | 25, 50, 100; sort needs the API |
| 32 | baseline record | F12 stored codes | fixed | |
| 33 | baselines | F13 two names | fixed | "Compliance Baselines", as in the menu |
| 34 | baselines | F14 date format | fixed | |
| 35 | baselines | F16 header and tables | fixed in part | shared header; tables still hand-written |
| 36 | policy | F36 pickers | fixed | shared `Dialog` |
| 37 | defaults | F7 header, way back | fixed | |
| 38 | policies | F12 owner column | fixed | |
| 39 | policies | F13 date, pager text | fixed | |
| 40 | policies | F14 header and table | fixed in part | shared header and pager; table still hand-written |
| 41 | policies | F15 delete overlay | fixed | |
| 42 | baselines | F12 search, filter, sort | left | size limit reached |
| 43 | baseline record | F6 tab lost on reload | fixed | |
| 44 | baseline record | F8 header actions | fixed | Edit is in the header |
| 45 | baseline record | F7 whose, "not found" | fixed | |
| 46 | policies | F6 filter by feature | needs the API | |
| 47 | policy | F30 delete on the record | fixed | |
| 48 | baseline record | F13 hand-written header | fixed | `RecordPage` |
| 49 | policy | F32 new-policy header | left | a comment in the code says it is on purpose |
| 50 | defaults | F6 no search | fixed | |

None of the 50 was already fixed in full on `main`.

## Needs the API

- The number of distinct devices behind the baselines dashboard, and the organization in its table (3, 4).
- The devices behind a baseline's compliant and non-compliant numbers (25).
- A device list address for "devices a policy applies to" (30).
- Sort and a feature filter for the policy list (31, 46).
- More than 100 SharePoint sites in the library picker (6).
- Translatable names and descriptions of the Breeze defaults (29).

## Look at in a browser

| Page | State that shows the change |
|---|---|
| `/configuration-policies` | status filter "Inactive"; row menu of an active and of an inactive policy; delete a policy that another one is based on; more than 25 policies; widths 390, 1024, 1280 |
| `/configuration-policies/[id]` | More actions, Delete; Patches: clear a number and type 14; Backup: test a destination, then change it; Monitors: override of different kinds; Compliance: script picker |
| `/configuration-policies/defaults` | Remote Access, Privileged Access and Time Sync cards; search |
| `/audit-baselines#baselines` | two baselines of one system in one organization, activate the second; all organizations in view, New Baseline |
| `/audit-baselines#approvals` | all organizations in view |
| `/audit-baselines/[id]#apply` | "3. Approval"; reload; another organization selected in the header |

## Review

Review run: in-session reviewer subagent. 5 medium and 3 low findings; all 8 fixed. Two of the low ones (the loading state of the Total card, cancelling an old read) have no test of their own. One weak test was made stronger.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` | 59 passed, 0 failed, 0 skipped |
| `configurationPolicies/featureTabs` | 64 files, 1221 tests passed |
| rest of `configurationPolicies`, `auditBaselines` | 55 files, 706 tests passed |
| `src/components/shared` | 101 files, 1497 tests passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 107 files, 1855 tests passed, 1 todo |
| `eslint` on both component folders | no findings |

`pnpm pre-pr` includes the typecheck of web and docs. After it, only a docs change from `main` was merged.

The `eslint` run was before the review fixes; `pnpm pre-pr`, which lints changed files, ran after them. #15420 was not on `main` at the last merge.

## Seen red

- 20 tests of the feature tabs, target picker and editor on the old code.
- 3 of the defaults page, 14 of the baselines, 8 of the review fixes.
- 22 of the policy list and record on the old code; some of these only because a test id or label is new.
- The tests of the two new components (delete dialog, row menu) were not seen red: there was no old code to run them on.

## Refused calls

None.

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was not measured.
- Playwright specs were not run. No spec was found that uses a renamed control.
- The full web and API suites and the integration suites are left to CI.

## Decisions for the owner

- The branch is over the 2,500 lines planned (about 1,970 added, 1,000 removed). It crossed the limit with the baseline record; only review fixes and docs came after.
- "Compliance Baselines" won over "Audit Baselines" because the menu says so. The docs page keeps the title "Audit Baselines".
- A policy that applies nowhere is not activated from the list: the row leads to its page, which asks where first.
- Deactivating a baseline does not ask, only activating one that replaces another.
- One private note for the orchestrator: `apps/web/src/components/configurationPolicies/ConfigurationPoliciesPage.tsx`.

## Release note

Configuration policies and compliance baselines: policies can be deleted from their own page and activated, deactivated or archived from the list; the Breeze defaults show every setting; activating a baseline says which one it replaces; and forms keep what you type.
