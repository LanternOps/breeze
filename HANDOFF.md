# Handoff: scripts, versions, runs and proposals

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/scripts/[id]` | F4 earlier versions | fixed, in part | Listed from `GET /scripts/:id/versions`: number, date, origin, note, approver, and whether the text is that of the current version (from the digest). Seeing or comparing the text itself, and who saved a version: needs the API |
| 2 | `/scripts/[id]` | F6 unsaved edits ask in a browser window | fixed, in part | Cancel and Duplicate ask in `ConfirmDialog`; Duplicate asks before the copy is made. What is typed after that question is asked about in the browser's window. Links, the sidebar and Back: left, see "Left" |
| 3 | `/scripts/[id]` | F8 approver | fixed | Name with a link to the account, never an id; how it was approved in words |
| 4 | `/scripts/[id]/executions` | F8 stop several runs | fixed | Shared selection, one question with the number, one request each, one message with how many did not stop |
| 5 | `/scripts/[id]/executions` | F11 two tables of runs | left | The device tab cannot take the table without a change in `components/devices`; proposal below |
| 6 | `/ai-script-proposals/[proposalId]` | F4 two views of a proposal | fixed, in part | The page now also shows how the result is checked, which only the card did. The card: left: other work |
| 7 | several | SF4 organization | fixed, in part | Script page, runs page and details window of a run: name with a link. Proposal page and each run in the list: needs the API. Flow pages: left: other work |
| 8 | several | SF5 page header | fixed | Proposal page: `PageHeader` and breadcrumbs. The other script pages: was fixed already, seen in `ScriptEditPage.tsx` and `ScriptExecutionsPage.tsx` on `main`. Flow pages: left: other work |
| 9 | several | SF6 fixed English words and code names | fixed, in part | Form messages, approval methods, durations, touched areas, language, finding lines, tab title. Texts of the server or a model: see "Left" |

## Round 2

All eight points hold and are fixed. Paths are under `apps/web/src/components/scripts/` unless they say otherwise.

| Point | Result | Where | Test |
|---|---|---|---|
| 1. Edits made while a copy is made | fixed | `ScriptEditPage.tsx`: the form reports each edit, and "yes, leave" is good only for the edits it was given for. A later one is asked about, and the message then says "Copy created. It is in the list of scripts." | `ScriptEditPage.actions.test.tsx`: "the answer to the question is only for the changes it was given for", "a double click on the answer makes one copy" |
| 2. Cancel during Save | fixed | `ScriptForm.tsx`, `ScriptEditPage.tsx`: Cancel, Delete, Duplicate, Run and a second Save (also by keyboard) wait. What is typed during the save stays, with a line that says so. A new script then goes on as the script that was made, so the next save makes no second one | `ScriptForm.test.tsx`: "ScriptForm while it saves" (4). `ScriptEditPage.actions.test.tsx`: "while the script is saved" (3) |
| 3. Text about queued runs | fixed | `ExecutionHistory.tsx`, `ExecutionDetails.tsx`, `scripts.json` in 8 locales, `scripts.mdx`. The server does ask an offline device when it is back, but drops the request after 2 hours, and the text says so. "Not started yet" is now "Waiting for the device". The question about one run had the same fault and got the same text | `ScriptExecutionsPage.bulkStop.test.tsx`: "says what happens to a run that was not handed out, …" |
| 4. Force stop has the focus | fixed | `shared/ConfirmDialog.tsx`: new option `startOnCancel`, off by default; used by the three stop questions of the script pages | `ConfirmDialog.test.tsx`: "a dangerous control in its content" (2). `bulkStop`: "a second Enter stops nothing", "the question about one run opens on Cancel too" |
| 5. Number of stopped runs | fixed | `lib/cancelScriptExecution.ts`: the newest known status is read right before each request; a run that is being stopped is not sent again; counts go by the state in the answer; every reason is named; no answer is named apart from a refusal | `bulkStop`: "counts by the state in the answer, …" (8 different results), "a run that is being stopped by now …", "a run that ends while the requests before it are out …" |
| 6. Leaving during the stop | fixed | `ScriptExecutionsPage.tsx`: every request keeps the organization of the start, also when that was "all organizations"; the message names the script; the list is not read again for a page that is gone | `bulkStop`: "with the organization … at the start, every request keeps it, also once the page is left" (2) |
| 7. Links | fixed | `ScriptProvenancePanel.tsx`: the proposal itself is asked whether it opens for this person. `ScriptScope.tsx`: the link to an organization also needs `organizations:read` | `ScriptProvenancePanel.test.tsx`: "the link to the proposal" (5). `actions` and `bulkStop`: "… without the right to read organizations gets the name without a link" |
| 8. Names of approvers | fixed | `ScriptApprover.tsx`: a partner user needs access to all organizations, as in the users route; an answer that is not JSON or is empty costs only its own name | `ScriptProvenancePanel.test.tsx`: "is not asked for, nor linked, …" (3), "… for one name does not take the others away" (4) |

Found by the new tests as well: a double click on Force stop sent each request twice. Fixed; test "a double click on … sends each request once" (2).

Red first: 32 tests failed before the change, each for the behaviour it names.

A count that may surprise: when the device had already finished, but its result is still on the way, the server answers "running" with an unconfirmed stop. The message says "not confirmed as stopped" for it, not "already ended", because the answer does not tell the two apart.

## Pull request

PR #15649, https://github.com/LanternOps/breeze/pull/15649, branch `fix/script-record-and-runs-pages` to `main`, `Refs #14970, #14905`. Not merged.

## Needs the API

- The text of an earlier version. `GET /scripts/:id/versions` returns the digest and no text, and no other route returns it. Without it there is no line by line comparison and no way back to an earlier text.
- Who saved a version. The row has `created_by`; the answer does not.
- The name of the approver. `approverName` is always null in the answer, so the page reads `GET /users/:id`, only for a person with `users:read`. Others read "Name not available".
- The organization of a proposal in `GET /ai/script-proposals/:id`.
- The organization of the device in `GET /scripts/:id/executions` (the record of one run has it).
- Whether this person can open the proposal of a version, or who asked for it. Until then the page reads each proposal that it would link to.
- Whether a waiting run was already handed to its device (list of runs). Until then the question gives the rule for both cases.
- What a stop request did: the answer has the state of the run, but not whether this request, an earlier one or nothing caused it.

## Left

- **The app-wide question about unsaved work** (`lib/unsavedWork.ts`). Links, the sidebar, Back and an organization switch still ask with the browser's window. The answer is needed at once inside a click or a history step, and every page with a form shares it, so it is larger than this finding.
- **The approval card, the flow pages, the device tab:** left: other work. The stop question in the device tab (`DeviceScriptHistory.tsx`) still has the earlier text and starts on Force stop; `startOnCancel` and the text `executionHistory.actions.stopRules` are ready for it.
- **Server, protocol or model text:** names and explanations of security patterns, the reach that a reviewer names, the detail of a verification, reasons of a failed review.
- **`ScriptCategoryTree`, `ScriptTagManager`, `ScriptTemplateGallery`:** only exported from `components/scripts/index.ts`, mounted nowhere. Two of them have overlays written by hand.
- `docs/testing/ui-coherence/automations/scripts-id.md` still names `ScriptVersionHistory`. It is a dated record, so it was not changed.

## Proposal for finding 5

Let `DeviceScriptHistory` mount `ExecutionHistory` with the script column in place of the device column. `ExecutionHistory` has `showScriptName` already; it still needs a switch for the device column, and the tab has to take over its paging and hash keys.

## Look at in a browser

| page | state |
|---|---|
| `/scripts/[id]` | A script with three or more versions, one of them from a proposal: "Show … earlier versions" |
| `/scripts/[id]` | Change a field, then Cancel; change a field, then Duplicate |
| `/scripts/[id]` in German | Empty the name and save |
| `/scripts/[id]/executions` | Two running runs, one queued on an offline device, one finished: tick all, "Stop runs". Also at 390 px, where the bar is at the bottom and the row actions stay visible |
| `/scripts/[id]/executions` | Open a run: the organization of its device |
| `/ai-script-proposals/[proposalId]` | A reviewed proposal, also at 390 px with a long goal |
| `/scripts/[id]` | With a slow connection: Save, then type on. The text stays, and the line beside Save says so |
| `/scripts/new` | The same; the address becomes that of the new script |
| `/scripts/[id]` | As the person who asked for a proposal, without the right to decide: the link to it is there |

## Review

Round 1: Review run: in-session reviewer subagent. No high finding. Two medium and five low, all fixed:

- Edits typed while a copy was being made were lost without a question.
- The note of a version from a proposal showed ids.
- The proposal link goes by who can open the proposal.
- One name that could not be read took the others away.
- The own name is plain text.
- The bulk bar did not stay in view.
- The keyboard lost its place after a stop.

Round 2: the independent review above. No second in-session review was run on the fixes.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/scripts src/components/devices/pageFilterFieldLabels.test.tsx src/components/devices/DeviceScriptHistory src/lib/cancel` | 50 files, 1142 tests passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` | 107 files, 1859 passed, 1 todo |
| `vitest run src/components/shared` | 103 files, 1533 passed |
| `pnpm pre-pr` after the last code change (with eslint and `astro check` of the web app) | 61 passed, 0 failed, 0 skipped |

All on the last commit of the pull request. `main` had not moved since the merge of round 1.

Round 1, seen red first, for the missing behaviour: 19 tests of the script page and its form, 15 of the runs page, 12 of the proposal page, 6 for the review findings. Tests that passed before the change as well, and only guard: "Cancel without changes leaves at once", "is not offered without scripts:execute". The visible row actions have no unit test; they were seen in the browser.

Browser, round 2: the stop question at 390 × 667 and 1280 × 900 with mocked answers; it fits, starts on Cancel, and the page does not scroll sideways. It was seen in English only; other languages are longer.

Browser, round 1: the three pages in Chromium with mocked API answers at 390, 1024 and 1280 px. No page scrolls sideways. A page error without a message appears on the script form, also on `/scripts/new`, which has none of the new parts; its cause was not looked for.

## Not verified

- Against a running API, and with a real device that stops a script.
- Playwright specs were not run. `ai-script-proposals.spec.ts` reads the proposal link of the script page and `ScriptsPage.ts` the single stop; their test ids are unchanged.
- The whole web suite and the API suites: left to CI.
- The translations were not read by native speakers.

## Refused calls

None.

## Decisions for the owner

- Should an earlier version be restorable? The component that was removed offered it, but was mounted nowhere.
- While a script is saved, the links of the page still ask about unsaved changes in the browser's window (the app-wide guard).
- The page `/ai-script-proposals/…` or the card in Approvals: which one is the home of a proposal? The page is the fuller one now; the card could link to it.
- Remove the three script components that nothing mounts?
- One private note for the orchestrator: `apps/api/src/routes/scripts.ts`.

## Release note

Scripts: earlier versions are listed on the script page with who approved them and whether the text changed, and several runs of a script can be stopped at once.
