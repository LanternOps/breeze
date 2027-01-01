# Handoff: agent runs, AI tasks, script proposals, tool sources and flow runs on the shared record page

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Agent run, `/ai-agents/runs/<id>` | 1 · `RunDetailPage.tsx` draws its own layout | fixed | On `RecordPage`, no tabs. The sections stay in the file; only the header, the summary card and the facts are functions of their own. No part needed a file of its own for the layout. |
| 2 | AI task, `/operator/tasks/<id>` | 2 · `OperatorTaskDetail.tsx` draws its own layout | fixed | On `RecordPage` with the tabs Steps, Plan, Timeline, Accounts. `#panel=` is as before. |
| 3 | Script proposal, `/ai-script-proposals/<id>` | 3 · `ScriptProposalDetail.tsx` draws its own layout | fixed | On `RecordPage`, no tabs. |
| 4 | Tool source, `/settings/tool-sources/<id>` | 4 · `ToolSourceDetail.tsx` draws its own layout | fixed | On `RecordPage`, no tabs. |
| 5 | Flow run, `/flows/runs/<id>` | 5 · `FlowRunPage.tsx` draws its own layout | fixed | On `RecordPage`, no tabs. Only this file (and its tests) changed in `components/flows`. |

- **Pull request:** none, as asked. Branch: `fix/record-pages-layout`, tip `659cdb179e`. It contains `origin/main` as of the last push.
- **Needs the API:** nothing. Nothing under `apps/api` or `packages/` changed.

## Release note

The pages of an agent run, an AI task, a script proposal, a tool source and a flow run now look and work like the other record pages: the way back, the name with its state, the organization and the actions stand in the same places. Each says whether the record is gone, closed to you or could not be read, with a way on.

## Decisions for the owner

1. **Operations and Linked runs of an AI task** stood below every panel. They now stand in the Steps tab, because the shared layout has nothing below its tabs. Should they get a tab of their own instead?
2. **Stop (agent run) and Cancel run (flow run)** are in the More actions menu, because the shared header never puts a destructive action in front. They are one click further away than before. Is that right for a run that must be stopped quickly?
3. **Retry after a refusal** exists on all pages except the flow run, which goes on asking by itself as before. Same everywhere?
4. **An organization whose name is not known** reads "Organization" in the shared badge. The agent run and the AI task used to say "Unknown organization". Should the shared badge say so?

## What moved, and where to

| Page | Was | Is now |
|---|---|---|
| all | own "Back to …" link | breadcrumb at the top |
| all | organization as a fact or a text | badge beside the title, a link for people who may open the organization |
| Agent run | Stop button beside the title | More actions → Stop |
| Agent run | status badge in the row under the title | status pill beside the title; a hidden line still reads a change out |
| Agent run | summary, facts and anomaly link in the header card | first card under the header |
| Agent run | reason of a failure inside the header card | notice under the header |
| Agent run | browser tab "Triage · date · Run" | "Triage run · date · Run Detail" |
| AI task | state as a fact, with the phase beside it | state beside the title; "Phase" is a fact with its own label |
| AI task | operations and linked runs below all panels | in the Steps tab, under the steps |
| AI task | tab strip named "Task views" for screen readers | the name of the shared strip, "Sections of this record" |
| Script proposal | state and expiry in the page | state beside the title, expiry under it |
| Script proposal | link to the request in the page | button "Review in Approvals" in the header |
| Tool source | Edit and Delete as buttons | More actions → Edit, Delete; Re-discover stays in front |
| Tool source | slug, endpoint, specification address, last discovery in the page | line under the title |
| Tool source | last error, "still discovering", warnings in the page | notices under the header |
| Flow run | flow name in the title was the link to the flow | the breadcrumb is the link |
| Flow run | Cancel run button | More actions → Cancel run |

## Deviations

- `components/shared/record/recordRoots.ts` is not in the list "Yours". Rule 13 asks each record page without tabs to name its variant there, so four lines changed.
- `lib/i18n/translationCoverage.test.ts`: two limits went down by 1 (a key that went away); `aiOperator.json` went up by 1 in fr-FR, fr-CA and de-DE, because "Phase" is the same word there.
- `apps/docs`: two sentences (`features/ai-agents.mdx`, `features/flows.mdx`) now name More actions.
- Re-discover, Edit and Delete of a tool source are offered to people who may change the source, as in the list of sources.
- After a tool source is deleted the page goes to the list without a full page load.
- A 403 or 404 on a later read takes the record from the screen and ends the polling (agent run, AI task, tool source). An error without an answer keeps the record and says so.
- A single failed update of a flow run now says so at once; the pause after three failures is as before.
- Beside the five page commits there are three small ones: documentation, findings of the review, an unused import.

## What was asked for and where it stands

- Five pages on `RecordPage`, one commit for each page: done.
- Baseline lines taken out first, guard seen red, then the page changed: done for all five.
- Requests, polling, actions, address keys and anchors pinned by tests before the change: done; they stayed the same except for what stands under Deviations.
- Gone, no access and could not be read as three answers, each with a way on: done, tested on each page.
- A failed refresh keeps the screen and says so: done, tested.
- 390, 1024 and 1280 px: measured in a browser, see below.
- 8 locales, unused keys removed: done.
- Server render test for each page: done (`*.ssr.test.tsx`, node environment).
- Documentation search: done, two sentences changed.
- Playwright specs: none uses a control that moved, so none was changed. They were not run.
- No pull request opened, no issue read: as asked.

## Look at in a browser

1. Agent run that is running: open **More actions**, choose **Stop**, confirm. The state changes and the reason stands under the title.
2. Agent run that failed: the notice with the reason, and **Run again** in the header.
3. AI task that waits for approval: **Approve in Approvals** in the header; switch to Plan, reload, press Back.
4. Tool source: **Re-discover tools**, then More actions → Edit and Delete. The question names the source.
5. Script proposal that waits for a decision: **Review in Approvals**.
6. Flow run that is running: More actions → **Cancel run**; the question lists the steps.
7. Each page with an id that does not exist, and each at 390 px.

## Review

Review run: in-session reviewer subagent. Five findings, none about lost data or a wrong request.

| Finding | Result |
|---|---|
| A long ticket title could make the AI task page wider than a phone | fixed (the overflow itself was not reproduced in the browser) |
| The question before Stop stayed open after the run was gone | fixed, test seen red first |
| Actions of a tool source are offered to fewer people than before | on purpose, see Deviations |
| "Unknown organization" became "Organization" | left, decision 4 |
| Unused text `taskPanels.tabsLabel` | removed in 8 locales |

The browser check found one more: a long path in a run's summary made the page 313 px too wide at 390 px. Fixed, measured 0 afterwards.

## Checks

All on `659cdb179e`, after the last code change, unless a line says otherwise.

| Check | Result |
|---|---|
| `aiAgents`, `aiOperator`, `toolSources`, `src/lib/__tests__` | 105 files passed, 2052 tests passed, 1 todo |
| `flows`, `scripts`, `src/lib/i18n`, `src/locales` | 160 files, 3314 tests passed |
| `src/components/shared` and the remaining tests that read source from disk | 228 files, 4336 tests passed |
| Together | 493 of 3324 web test files; all 200 files that read source from disk are among them |
| `pnpm pre-pr`, complete | 62 passed, 0 failed, 0 skipped; with eslint for web and `astro check` for web and docs |
| Browser, five pages at 390, 1024, 1280 px (one commit earlier; since then only an unused import went away) | no sideways overflow, actions and open menu inside the window, one `h1` |
| Search of `apps/docs/src/content/docs` | two sentences changed |
| API typecheck and API suites | not needed: nothing there changed |

A first `pnpm pre-pr` failed in the web type check (killed for lack of memory) because a second `astro check` ran beside it. The numbers above are of the complete second run, alone.

### Seen red

- The guard `record-pages-use-record-layout` after each of the five baseline lines was taken out.
- Before each page was changed: flow run 16 of 47; proposal with the guard 37 failed (some only because left-over mock answers ran on in the old code); tool source with the guard 16 of 72; AI task with the guard 7 of 73; agent run with the guard 11 of 258.
- The test "takes the question away when the run is gone by the next update", with the fix taken out.

## NOT verified

- Nothing ran against a real API. The browser check used the development server with made-up answers; only the ready state was looked at there, not the states gone, no access and failed.
- Playwright specs were not run.
- The whole web suite and every API suite were left to CI.
- The translations were not read by a native speaker.

## Refused calls

None for git. No GitHub API call was made.

## For the next waves

- Still in the baseline: account deletion request, invoice, quote, contract, network device.
- Actions in tests are behind the menu: open `<testId>-more` first.
- The shared refresh notice has no time in it. A page that says "as of …" passes its own notice as a banner and leaves `refreshFailed` off.
- `<testId>-scope` is the id of the badge block in the shared header. The agent run had that id already, so it sets another one.
- Facts in the header are items of a flex row: a block in it needs `min-w-0`.

## Pull request text

fix(web): agent runs, AI tasks, script proposals, tool sources and flow runs use the shared record page

```markdown
## Summary

- The pages of an agent run, an AI task, a script proposal, a tool source and a flow run are drawn by the shared `RecordPage`: breadcrumbs, name with state, organization, actions, notices and content stand where they do on every other record page.
- "Gone", "no access" and "could not be read" are three different answers on each of them, each with a way on. A failed update keeps what is on the screen and says so.
- At 390 px the actions stay reachable and long names or paths no longer push the page sideways.

## Linked Issues

Refs #15008, #14905

Five of the record pages that had a layout of their own. Account deletion request, invoice, quote, contract and network device are still in the baseline.

## Merge Danger

**Door:** two-way

**Blast radius:** five record pages of the web app

## Type of Change

- [x] Bug fix

## What changed for a person

- **Stop** (agent run), **Cancel run** (flow run), **Edit** and **Delete** (tool source) are under **More actions**. **Re-discover tools** and **Review in Approvals** are the button in front.
- The way back is the breadcrumb. The organization is a badge beside the title.
- On an AI task, Operations and Linked runs stand in the Steps tab. `#panel=` in the address works as before.
- On a tool source, Re-discover, Edit and Delete are offered to people who may change the source.
- When a later read says that the record is gone or closed, it goes from the screen and the polling ends.

Requests, polling intervals, address keys and anchors are the same as before.

**Page type and shared parts** (`docs/agents/ui-coherence.md`, section 6): record pages; `RecordPage`, `RecordFacts`, `ReadFailed`, `StateRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Testing

- [x] Added new tests
- [x] Manual testing (below)

On the last commit:

- Folders `aiAgents`, `aiOperator`, `toolSources` and `src/lib/__tests__`: 105 files, 2052 tests passed, 1 todo.
- Folders `flows`, `scripts`, `src/lib/i18n`, `src/locales`: 160 files, 3314 tests passed.
- `src/components/shared` and every other web test that reads source from disk: 228 files, 4336 tests passed.
- Together 493 of 3324 web test files. The rest of the web suite and the API suites are left to CI.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (with `astro check` for web and docs, and eslint).
- Seen red first: the guard `record-pages-use-record-layout` after each baseline line was taken out, and the new tests of each page on the old page.
- In a browser with made-up answers of the API, at 390, 1024 and 1280 px: no sideways overflow, the actions and the open menu inside the window, one `h1` on each page.

Review run: in-session reviewer subagent. Its two layout and dialog findings are fixed.

### Not verified

- No run against a real API.
- Playwright specs were not run. None uses a control that moved.
- The states gone, no access and failed are covered by tests, not looked at in a browser.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: see "Page type and shared parts"

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuqu3HJAymKGNq91o6a
```

## Round 2

All seven points are on `fix/record-pages-layout`, tip `288f72a32e`, in four commits. `main` was not merged, no pull request was opened. Only files of the five pages changed, and `RecordHeader.tsx` with two new test files.

| Point | Result | What changed | Seen red on the code of round 1 |
|---|---|---|---|
| 1. A refused flow run comes back | fixed | `useFlowRunPolling`: a 403 or 404 throws the run away and ends the updates; neither a return to the tab nor the read after a Cancel starts them again, only Retry. The page closes the question. | 4 tests of the hook, 2 of the page (404 and 403, then faults of the server): the page showed something else than the refusal |
| 2. Tool source after a refusal | fixed | `ToolSourceDetail`: a refusal from any read closes the edit form and the test drawer and ends the wait for a discovery, also one that is only being queued. A late answer of a save or of a switch of a tool changes nothing and reads nothing. | 6 tests: form and drawer stayed open, reads went on, the button stayed busy after Retry |
| 3. Agent run, slow answers | fixed | `RunDetailPage`: a tick does nothing while a read is under way. The read after a Stop goes at once and wins. | 4 tests: 3 reads in place of 1, and no answer shown |
| 4. The Stop question | fixed | `useStopRun` takes the present run as an option (`current`). The page passes it; the list does not and keeps what it does. | 2 tests: the question stayed open at the end of the run, and had no sentence about the approver |
| 5. People limited to certain sites | fixed with what exists | See below. | 2 tests: Cancel and Start again were offered |
| 6. The organization of a flow run | fixed | The header passes the name, or the id when the lookup does not know it, as the page did before. The sentence "another organization" stays away while only the id is known. | 1 test |
| 7. A change of state is read out | fixed | Once, in `RecordHeader`: a hidden live line, empty at first, also for the next record and for another language. The agent run's own line is gone. | 5 tests of the header (one rendered on the server), 1 on each of agent run, AI task, flow run and tool source |

### Point 5: how the web learns about the limit

- `components/aiAgents/useSiteLimit.ts` exists, and the impact page of the AI agents uses it. The flow run page uses it too.
- **It sends one `GET /users/me`**, because the signed-in person in the store does not carry the limit. So this page now sends one request more. It does so only for a person with `automations:write`, and only for a run that has Cancel or Start again. If no request at all was meant, take out the `useSiteLimit` line and its tests in `FlowRunPage`.
- Until the answer is there, or when it cannot be read, the actions are offered and the server decides, as before.

### To know

- **Retry after a 404 of a flow run** works in the hook and is tested there, but no button leads to it: the shared "not found" state has no Retry, on all record pages. It may not be changed here, so the page offers the way back to the flows. Reloading the page reads the run again.
- **After a 403 the flow run page no longer asks by itself.** It has no Retry either, as decided, so a person whose access comes back has to reload the page. This changes the ground for decision 3 of the first round.
- Point 7 holds for every page with the shared header (devices, tickets, sites and others). A change that the person makes there is read out as well, beside the message that it was saved.
- The line has no test id but `data-status-change`: a test of the header demands that a page can name every test id in it.
- The old test "discards a stale poll response" made two updates overlap, which no longer happens. It is replaced by the one in which the read after a Stop wins over an update that is under way.

### Checks, all on `288f72a32e`

| Check | Result |
|---|---|
| `aiAgents`, `aiOperator`, `toolSources`, `src/lib/__tests__` | 105 files passed, 2066 tests passed, 1 todo |
| `flows`, `scripts`, `src/lib/i18n`, `src/locales` | 160 files, 3327 tests passed |
| `src/components/shared` | 116 files, 1785 tests passed |
| the remaining tests that read source from disk | 114 files, 2556 tests passed |
| tests of the other pages with the shared record header (not asked for; 7 of these files are also in the row above) | 117 files, 2121 tests passed |
| Together | 605 of 3326 web test files; all 200 files that read source from disk are among them |
| `pnpm pre-pr`, complete, with the web type check | 62 passed, 0 failed, 0 skipped |

### NOT verified in this round

- Nothing was looked at in a browser, and no screen reader was used. Nothing visible in the layout changed.
- No run against a real API; no Playwright spec was run.
- No second reviewer subagent ran.

### Pull request text, round 2 (replaces the one above)

fix(web): agent runs, AI tasks, script proposals, tool sources and flow runs use the shared record page

```markdown
## Summary

- The pages of an agent run, an AI task, a script proposal, a tool source and a flow run are drawn by the shared `RecordPage`: breadcrumbs, name with state, organization, actions, notices and content stand where they do on every other record page.
- "Gone", "no access" and "could not be read" are three different answers on each of them, each with a way on. A failed update keeps what is on the screen and says so.
- At 390 px the actions stay reachable and long names or paths no longer push the page sideways.

## Linked Issues

Refs #15008, #14905

Five of the record pages that had a layout of their own. Account deletion request, invoice, quote, contract and network device are still in the baseline.

## Merge Danger

**Door:** two-way

**Blast radius:** five record pages of the web app; one hidden line in the header of all record pages

## Type of Change

- [x] Bug fix

## What changed for a person

- **Stop** (agent run), **Cancel run** (flow run), **Edit** and **Delete** (tool source) are under **More actions**. **Re-discover tools** and **Review in Approvals** are the button in front.
- The way back is the breadcrumb. The organization is a badge beside the title.
- On an AI task, Operations and Linked runs stand in the Steps tab. `#panel=` in the address works as before.
- On a tool source, Re-discover, Edit and Delete are offered to people who may change the source.
- When a later read says that the record is gone or closed, it goes from the screen with its open question or form, and the polling ends. A late answer does not bring it back.
- A state that changes while a record is open is read out by screen readers, on every page with the shared header. The first state is not.
- **Agent run:** an answer that takes longer than the time between two updates is shown. The question before Stop follows the run: it closes when the run ends, and speaks of the approver once the run waits for an approval.
- **Flow run:** Cancel run and Start again are offered to people who are not limited to certain sites. An organization whose name is not known is shown by its id.

Polling intervals, address keys and anchors are the same as before. Two things differ in the requests: an update of an agent run waits for the read before it, and the flow run page asks once whether the person is limited to certain sites (`useSiteLimit`, as the AI agents impact page does), only where it has an action to offer.

**Page type and shared parts** (`docs/agents/ui-coherence.md`, section 6): record pages; `RecordPage`, `RecordFacts`, `ReadFailed`, `StateRegion`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Testing

- [x] Added new tests
- [x] Manual testing (below)

On the last commit:

- Folders `aiAgents`, `aiOperator`, `toolSources` and `src/lib/__tests__`: 105 files, 2066 tests passed, 1 todo.
- Folders `flows`, `scripts`, `src/lib/i18n`, `src/locales`: 160 files, 3327 tests passed.
- `src/components/shared` and every other web test that reads source from disk: 230 files, 4341 tests passed.
- The tests of the other pages with the shared record header: 110 more files, all passed.
- Together 605 of 3326 web test files. The rest of the web suite and the API suites are left to CI.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (with `astro check` for web and docs, and eslint).
- Seen red first: the guard `record-pages-use-record-layout` after each baseline line was taken out, and the new tests of each page on the old page.
- In a browser, before the last four commits, with made-up answers of the API, at 390, 1024 and 1280 px: no sideways overflow, the actions and the open menu inside the window, one `h1` on each page.

Review run: in-session reviewer subagent. Its two layout and dialog findings are fixed.

### Not verified

- No run against a real API, and none with a screen reader.
- Playwright specs were not run. None uses a control that moved.
- The states gone, no access and failed are covered by tests, not looked at in a browser.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] If this PR adds or changes a page, list, table, filter, tab strip or overlay in `apps/web`: see "Page type and shared parts"

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbuqu3HJAymKGNq91o6a
```
