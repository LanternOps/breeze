# Handoff: work on an incident from its record, second round

PR #15215, branch `feat/incident-record-actions`. `origin/main` was merged first, and once more before the last push, with merge commits. The second merge brought `script` and `notificationChannel` in `EntityLink.tsx`: both sides are kept, with `flow` and `incident`, their paths and `LISTED_ONLY`, and the test of the paths has a line for `incident`.

## Points

| # | Point | State |
|---|---|---|
| 1 | Baseline of humanized keys | Done. The line of `tryAgain` is out. |
| 2 | `tool_in_later_wave` names its issue | Done. The note of `incidentWorkflow.ts` names #14905. |
| 3 | "Mark as contained" asks first, the button shows that it is busy | Done, in 8 languages, from the button and from **More**. `RecordAction` has a new optional `busy`. While a step is sent and the record is read again, the button in front has `aria-busy`, keeps focus and takes no press; the steps in the menu are off. |
| 4 | Limit for notes, timeline sent once | Done. 4,000 characters, 500 notes, counted under the row lock. The next one answers 400 with `INCIDENT_NOTE_LIMIT`, and the dialog shows the reason and keeps the text. For the timeline see below. |
| 5 | Evidence is checked under the lock | Done. The path and the hash are checked before the transaction, so that the row is not held for them. |
| 6 | Events of `/close` and `/contain` after the commit | Done with `runAfterDbContextCommit`. |
| 7 | NUL and half of a surrogate pair | Done. They are removed, in the note and in both texts of a close. Whole emoji stay. A text of nothing else is refused with 400. |
| 8 | Report and text file | Done. Times name their zone. Title, facts and authors are one line each; everything that people wrote is indented. |
| 9 | `/close` | Done. A summary of spaces is refused, and so is `resolvedAt` in the future. |
| 10 | `get_incident_timeline` | Done. Newest 100 in the order of time, and `olderTimelineEntries` when there are more. The step that shortens a result for the chat kept the first entries of a list; for this tool it now keeps the newest. |
| 11 | Docs and the comment on locks | Done, also in `reference/api.mdx` and `features/ai.mdx`. |
| 12 | `incidents-id.md` | Done. The table describes the tabs of now; F1 is marked. |
| 13 | OpenAPI 403 | Done for status, notes and close. |
| 14 | Tests for single faults | Done, see "Planted faults". |

Left as it is, as asked: no form for evidence or containment by hand.

## Who reads the timeline

- `GET /incidents/:id`: only the web page, released and new, and both read the `timeline` beside `incident`. It is sent there, and no longer inside `incident`.
- `GET /incidents`: no reader in web, mobile, portal, helper, viewer or agent (the web list uses `/incidents/feed`). It is left out, and not read from the database.
- `POST /:id/status` and `/:id/notes`: the page does not use the answer beyond its success. Left out.
- `POST /:id/close` and `/:id/contain`: answers unchanged, with the timeline.
- `GET /:id/report` has a `report.timeline` of its own. The AI tools and the tenant export read the database directly.

An API client outside this repository that read `incident.timeline` or the timelines of the list has to read `timeline` of `GET /incidents/:id`.

## Tests seen red before the fix

- Baseline of point 1: "no stale entries" names the key.
- API units: note length and limit, answers without the timeline, unstorable characters, evidence on the locked row, events held until the commit, summary of spaces, future `resolvedAt`, detail and list without a second timeline, newest 100 entries, shortening for the chat, OpenAPI 403 and schemas, MCP coverage.
- Real Postgres: evidence behind a close, two notes for the last free place, a subscriber that reads at once (close, contain), a rollback that publishes nothing (close, contain), a note and a close with unstorable characters.
- Web: the question before a containment with a second press after the first step, the same from the menu, the busy button, the refusal in the dialog, the length of a note, time zones in the report, the text file.
- From the review: a refusal that stayed in a reopened dialog, a question that is open when its action comes under way, one more kind of line break in a title.

Green from the start: evidence ahead of a close (the other order), and the same event tests for `/status`, which already published after the commit.

## Planted faults (point 14)

| Fault | Test that went red |
|---|---|
| "What was learned" not drawn on the Overview | shows what was learned on the first tab |
| dialog closes while sending | cannot be left or changed while it is being sent |
| text can be edited while sending | the same |
| Cancel not disabled while sending | the same |
| time of the first reversal in place of the last | says that an action was reversed, and when the timeline knows it |
| page without its key per incident | starts anew for another incident |
| a note does not set `updatedAt` | says when the incident was last changed |
| all entries count against the limit, not only notes | takes 500 notes and refuses the next one |

## Checks

| Check | Result |
|---|---|
| Contract tests, all | 286 files, 9491 passed, 3 skipped |
| API: incident routes, jobs, services, OpenAPI, AI tools, MCP coverage | 460 files, 10139 passed, 1 skipped |
| Real Postgres, the six `incident*` suites | 53 passed |
| Web: incidents, shared components, locales, `src/lib/__tests__`, `src/lib/i18n` | 205 files, 3102 passed, 1 todo |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` after the last code change and the last merge | 60 passed, 1 failed: the API typecheck was stopped for lack of memory |
| API typecheck, source half, last commit | passed |
| API typecheck, test half | only the nine API test files of this PR, before the last merge: passed |

The first five ran before the last merge of `main`. After it, the web tests of incidents, locales and `EntityLink` ran again (727 passed). An earlier `pre-pr` found one type error in the web part, which is fixed.

Left to CI: the API typecheck of the other test files, the whole API and web unit suites, the other integration suites, and the contract tests on the merged state. The page was not opened in a browser, and the translations were not read by a native reader.

The PR text was corrected once, right after the push: it named the old note length and the old place of the timeline.

## Review

One review by a subagent, of the new commits only: nothing important, nine small findings. Seven are fixed. Two are left, below.

## Decisions for the owner

1. **Clock of the caller.** `resolvedAt` is held strictly to the clock of the server, as asked. A client whose clock runs a little ahead and sends "now" gets 400. A small tolerance would avoid it.
2. **`generate_incident_report`** (AI tool) still returns the whole timeline, and the chat keeps its first entries. The point named only `get_incident_timeline`. The same treatment would fit.
3. **"It cannot be taken back"** was not used in the question: a recovering incident can be set to contained and back. The question says that you cannot go back to the analysis, which holds from every status.
4. The text field stops at 4,000 characters, so a longer paste is cut there without a message.
5. Titles, and the texts of a containment or evidence by hand, did not get the treatment of point 7.
