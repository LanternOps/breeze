# Handoff: scripts, versions, runs and proposals

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/scripts/[id]` | F4 earlier versions | fixed, in part | Listed from `GET /scripts/:id/versions`: number, date, origin, note, approver, and whether the text is that of the current version (from the digest). Seeing or comparing the text itself, and who saved a version: needs the API |
| 2 | `/scripts/[id]` | F6 unsaved edits ask in a browser window | fixed, in part | Cancel and Duplicate ask in `ConfirmDialog`; Duplicate asks before the copy is made. Links, the sidebar and Back: left, see "Left" |
| 3 | `/scripts/[id]` | F8 approver | fixed | Name with a link to the account, never an id; how it was approved in words |
| 4 | `/scripts/[id]/executions` | F8 stop several runs | fixed | Shared selection, one question with the number, one request each, one message with how many did not stop |
| 5 | `/scripts/[id]/executions` | F11 two tables of runs | left | The device tab cannot take the table without a change in `components/devices`; proposal below |
| 6 | `/ai-script-proposals/[proposalId]` | F4 two views of a proposal | fixed, in part | The page now also shows how the result is checked, which only the card did. The card: left: other work |
| 7 | several | SF4 organization | fixed, in part | Script page, runs page and details window of a run: name with a link. Proposal page and each run in the list: needs the API. Flow pages: left: other work |
| 8 | several | SF5 page header | fixed | Proposal page: `PageHeader` and breadcrumbs. The other script pages: was fixed already, seen in `ScriptEditPage.tsx` and `ScriptExecutionsPage.tsx` on `main`. Flow pages: left: other work |
| 9 | several | SF6 fixed English words and code names | fixed, in part | Form messages, approval methods, durations, touched areas, language, finding lines, tab title. Texts of the server or a model: see "Left" |

## Pull request

PR #15649, https://github.com/LanternOps/breeze/pull/15649, branch `fix/script-record-and-runs-pages` to `main`, `Refs #14970, #14905`. Not merged.

## Needs the API

- The text of an earlier version. `GET /scripts/:id/versions` returns the digest and no text, and no other route returns it. Without it there is no line by line comparison and no way back to an earlier text.
- Who saved a version. The row has `created_by`; the answer does not.
- The name of the approver. `approverName` is always null in the answer, so the page reads `GET /users/:id`, only for a person with `users:read`. Others read "Name not available".
- The organization of a proposal in `GET /ai/script-proposals/:id`.
- The organization of the device in `GET /scripts/:id/executions` (the record of one run has it).
- Whether this person can open the proposal of a version. The page offers the link to people with `approvals:decide`. A requester without it can open the proposal too, but gets no link here.

## Left

- **The app-wide question about unsaved work** (`lib/unsavedWork.ts`). Links, the sidebar, Back and an organization switch still ask with the browser's window. The answer is needed at once inside a click or a history step, and every page with a form shares it, so it is larger than this finding.
- **The approval card, the flow pages, the device tab:** left: other work.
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

## Review

Review run: in-session reviewer subagent. No high finding. Two medium and five low, all fixed:

- Edits typed while a copy was being made were lost without a question.
- The note of a version from a proposal showed ids.
- The proposal link is offered to people who decide on approvals.
- One name that could not be read took the others away.
- The own name is plain text.
- The bulk bar did not stay in view.
- The keyboard lost its place after a stop.

## Checks

| Check | Result |
|---|---|
| `vitest run src/components/scripts src/components/devices/pageFilterFieldLabels.test.tsx src/lib/cancel` | 47 files, 1040 tests passed |
| `vitest run src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `vitest run src/lib/i18n src/locales` | 53 files, 990 passed |
| `vitest run src/components/shared` | 103 files, 1531 passed |
| `pnpm pre-pr` after the last code change (with eslint and `astro check` of the web app) | 61 passed, 0 failed, 0 skipped |

The i18n, locales and shared suites ran before the last merge of `main` and the last commit, which changed only classes of the runs table. The other three ran after it.

Seen red first, for the missing behaviour: 19 tests of the script page and its form, 15 of the runs page, 12 of the proposal page, 6 for the review findings. Tests that passed before the change as well, and only guard: "Cancel without changes leaves at once", "is not offered without scripts:execute". The visible row actions have no unit test; they were seen in the browser.

Browser: the three pages in Chromium with mocked API answers at 390, 1024 and 1280 px. No page scrolls sideways. A page error without a message appears on the script form, also on `/scripts/new`, which has none of the new parts; its cause was not looked for.

## Not verified

- Against a running API, and with a real device that stops a script.
- Playwright specs were not run. `ai-script-proposals.spec.ts` reads the proposal link of the script page and `ScriptsPage.ts` the single stop; their test ids are unchanged.
- The whole web suite and the API suites: left to CI.
- The translations were not read by native speakers.

## Refused calls

None. The pull request and both comments were accepted at the first try.

## Decisions for the owner

- Should an earlier version be restorable? The component that was removed offered it, but was mounted nowhere.
- The proposal link is offered only with `approvals:decide` until the API says who can open a proposal.
- The page `/ai-script-proposals/…` or the card in Approvals: which one is the home of a proposal? The page is the fuller one now; the card could link to it.
- Remove the three script components that nothing mounts?
- One private note for the orchestrator: `apps/api/src/routes/scripts.ts`.

## Release note

Scripts: earlier versions are listed on the script page with who approved them and whether the text changed, and several runs of a script can be stopped at once.
