# Flows: the record and the page of a run

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/flows/runs/[runId]` | F1 approver shown as an id | fixed | By name; "you" for the reader; without a name "another user (name not available)", id on hover |
| 2 | `/flows/runs/[runId]` | F2 approval link opens approvals in general | fixed | `/approvals#intent-<id>`, an address the approvals page already reads |
| 3 | `/flows/runs/[runId]` | F3 Cancel run starts at once | fixed | The question lists steps already over, under way, and not to start |
| 4 | `/flows/runs/[runId]` | F4 failed run cannot be started again | fixed | Through the question and route of Run now. Filling in the old inputs and organization: left, other work (`FlowRunDialog.tsx`) |
| 5 | `/flows/runs/[runId]` | F5 devices and scripts only as ids | fixed | Links by name in an opened step, above the raw data; at most 20 devices for each group |
| 6 | `/flows/runs/[runId]` | F6 cost of an AI step | fixed | Reader's number format; "less than $0.01" |
| 7 | `/flows/runs/[runId]` | F7 opened step not in the address | fixed | `#step=<row id>`, several separated by commas |
| 8 | `/flows/[id]` | F3 channel name is plain text | fixed | A channel has an address now: `/alerts/delivery#channel=<id>` |
| 9 | `/flows/[id]` | F8 schedules without words | fixed | Several times a day, several weekdays, several month days, days 29 to 31; the rest stays as cron |
| 10 | `/flows/[id]` | F10 "Created in Breeze AI" opens no chat | needs the API | See below |

Was fixed already: none. All 10 were still open on `main` when the work began.

## Pull request

#15648, https://github.com/LanternOps/breeze/pull/15648 (branch `fix/flow-record-and-run-pages`, `Refs #14970, #14905`). Not merged.

## Needs the API

- **F10:** only the owner of a chat can open it, and a chat can be attached to a flow that somebody else made. The answer of the flow would have to say whether the reader can open the chat. Until then the text stays text, as an existing test asks.
- **F8, next run times:** the answer of the flow holds none, so an expression without words stands alone.

## Decisions for the owner

1. Start again is offered on failed, cancelled and expired runs, not on completed ones. Should completed runs have it too?
2. Start again opens an empty form. For a flow of all organizations the form proposes the organization in the header, so the page names the organization of the old run and asks to check it. Should the form be filled from the old run?
3. Opened steps replace the address and add no step to the history: Back leaves the page.
4. The page of a run keeps its present frame. No finding asked for `RecordPage`, so it was not moved.

## Look at in a browser

- `/flows/runs/[runId]`, running, with steps before and after the present one: Cancel run, its question, also at 390 px.
- The same page, waiting for approval: the link opens that request.
- The same page, failed: Start again and its hint; then with the flow disabled, the reason in its place.
- The same page with an opened `run_script_on_targets` step: script and device links; reload with `#step=...` in the address.
- `/flows/[id]`, Overview, with a notify step (channel link) and schedules such as `0 9,17 * * 1,3` and `0 2 31 * *`.

## Review

One in-session reviewer subagent: 7 findings (1 high, 4 medium, 2 low), all fixed. The main one: devices a script was only sent to were shown as "worked on". Details are in the PR comment.

## Checks

| Check | Result |
|---|---|
| Flows, automations, shared, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels.test.tsx`, after the last merge of `main` | 293 files, 4982 passed, 1 todo |
| `npx eslint src` (web) | no errors |
| `pnpm pre-pr`, after the last code change | 61 passed, 0 failed, 0 skipped; includes `astro check` for web and docs |
| Seen red first | 29 tests (page of a run), 23 (record, schedules), 8 (review fixes); all for the missing behaviour |
| First full run | 2 guards failed (hash link, scroll helper); fixed, green after |
| Size | 919 lines added, 58 removed, without locale files |

Docs: `features/flows.mdx` changed (channel link, schedules, new section on the page of a run).

Refused calls: none on GitHub.

## Not verified

- Nothing was opened in a browser; widths of 390, 1024 and 1280 px were not measured.
- No Playwright spec was run. None uses a changed control, so none was changed.
- Whole web suite, API unit suite and integration suites: left to CI. CI results were not waited for.
- Translations were not read by native speakers.

## Release note

Flows: the page of a run names who approved a step, links the script and devices, opens the exact approval request, asks before it cancels, and can start a failed run again. More schedules are shown in words.
