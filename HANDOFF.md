# Handoff: page review, AI and Wisp, marks from code

- Pull request: #14984, https://github.com/LanternOps/breeze/pull/14984. Open, not merged. The issue is not closed.
- Branch: `feature/14905-ui-coherence-page-review/wave-14921`. Marked at `76e69a46d5`; `origin/main` was merged in before the last push (merge commit).
- Result: 20 page files, 114 findings, 9 shared faults. By cost and size: A/S 24, A/M 3, B/S 49, B/M 17, B/L 1, C/S 29 (shared faults included).
- No issue was filed. The "Filed" cells are empty.

## The five findings that matter most

1. `/ai-risk` F1: with all organizations in view, the page says there were no tool executions, no approvals and no denied actions, whatever happened.
2. `/settings/ai-usage` F1 and F2: a failed read shows a cost of zero; with all organizations in view the page says there are no conversations, under figures that count them.
3. `/approvals` F1: a link to a waiting request can say "That approval is no longer pending." when the request is not among the loaded rows.
4. `/ai-for-office` F4: a limit out of range is saved as another value (0 per minute becomes 10, a negative budget becomes no limit), and the message says it was saved.
5. `/ai/chat` F1: after a reload, a tab whose conversation could not be read opens as a new, empty chat.

Close behind: `/fleet` F1 and F2 (failed reads drawn as 0, figures that stop at the first page), `/ai-agents/runs` F1 and F2 (old status under "live", rows left out by Load more).

## Findings I was unsure about

- `/ai/wisp/thread/[threadId]` F1: hiding the history of an ended delegation may be intended.
- `/settings/wisp-memory` F3: Retract without a question may be intended.
- `/fleet` F2: size S holds for the lists that send a total; the count of active deployments needs a count by status.
- `/approvals` F2: cost A supposes that a technician often has more than 25 waiting requests.
- `/ai-agents/runs` F8: the name "Duration" may be known and accepted.
- `/ai-agents/runs` F9 and `/ai-agents/fleet-design` F13: both last only a moment; seen in code, not tried.
- `/settings/ai-script-authoring` F1: cost B, because an error line stands above the card that says something untrue.

## Review summary

Review run: in-session reviewer subagent, one round. No cost A finding was false. One false claim (`/approvals` F3) and two wrong shared-fault lines (`/ai-risk`, `/operator`) were corrected, three costs were lowered, two findings were added. The rest was wording and exact evidence. The reviewer did not reach most single citations under SF5, SF6, SF7 and SF9, nor every Pass and n/a mark.

One private note for the orchestrator: `docs/testing/ui-coherence/ai/fleet.md`.

## Checks

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | done |
| `pnpm pre-pr`, once, before `origin/main` was merged in | 55 passed, 0 failed, 0 skipped |
| Own script: 353 citations exist and are in range; each Partial or Fail has a finding or shared fault; no empty mark | no errors at the end |
| Cited lines printed beside the findings and read | done; wrong lines and claims corrected |
| Index check from the README (every page file listed once) | prints nothing |
| Changed files outside `docs/testing/ui-coherence/ai/` | none |

Seen red: only the own script while writing (a range past the end of a file, wrong citation syntax, one mark without its finding). All fixed.

## Refused calls

None.

## Not verified

- Nothing in a browser. "In the app" is "not run" on every page.
- Web and API suites: left to CI. CI results of the pull request were not waited for.
- What each page file lists under "Not looked at".
- `pnpm pre-pr` was not run again after the merge of `origin/main`.

## Decisions for the owner

- `/operator/tasks/[taskId]` F3 (stop or pause a running task) needs a spec. The route file says it is planned for a later wave.
- Fix order: the shared faults SF1 and SF2 belong to S1, and parts of S1 reached main during this work. The marks are from before that.
- Whether `/settings/ai-usage` and `/ai-risk` should ask for an organization or show figures across all. The findings leave both open.
