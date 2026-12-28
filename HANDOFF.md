# AI: impact, design, threads, usage, tools and risk

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/ai-agents/impact` | F1 figures cannot be opened | needs the API | No list can show exactly the counted runs, alerts, drafts or fixes. |
| 2 | `/ai-agents/impact` | F5 tiles are not the shared ones | left | `components/shared` has no such tile, and without F1 there is nothing for it to open. |
| 3 | `/ai-agents/fleet-design` | F10 devices of a role cannot be opened | fixed | The number opens to those devices by name, in place. |
| 4 | `/ai-agents/fix-memory` | F3 name of a fix is plain text | needs the API | Scripts: was fixed already, `FixMemoryPage.tsx` renders `EntityLink kind="script"`. Playbooks: their id is not sent. |
| 5 | `/ai/wisp/thread/[threadId]` | F1 ended thread shows nothing | fixed | In part: your own conversations are listed and open. Wisp's posts and activity need the API. |
| 6 | `/settings/ai-usage` | F5 conversation without owner, cannot be opened | fixed | Your own open, and the flag reason is text. Owner: was fixed already (#15559, the person column in `AiUsageSessions.tsx`). Another person's conversation needs the API. |
| 7 | `/settings/tool-sources/[id]` | F3 tools cannot be selected | fixed | Tick, one question, then one request per tool. |
| 8 | `/ai-risk` | F6 conversation is eight characters of an id | fixed | Title shown, your own opens. Another person's needs the API. |
| 9 | `/ai-risk` | F7 running actions wear the waiting badge | fixed | Own badge for running, neutral badge for an unknown status. |
| 10 | several pages | SF4 device names are plain text | fixed | The last one found in these folders: a refused role change in Fleet Design. |

## Needs the API

- **Impact F1**: filters on the runs, alerts and tickets lists that select exactly the rows each figure counts.
- **Fix memory F3**: the id of the playbook or instruction behind a fix, in the answer of `routes/fixMemory.ts`.
- **Another person's conversation** (AI usage F5, AI risk F6): `GET /ai/sessions/:id` answers only its owner.
- **AI risk F6**: the conversation title with each action. The page now looks through the newest 500 conversations.
- **Wisp thread F1**: Wisp's posts and activity in a thread whose delegation has ended.

## Look at these in a browser

| Page | State that shows the change |
|---|---|
| `/ai-risk` | An action that is running, and an action from one of your own conversations: click its title. |
| `/settings/ai-usage` | One of your own conversations that is flagged. |
| `/ai/wisp/thread/[threadId]` | A thread whose delegation was revoked or has expired, with at least one conversation of yours. |
| `/settings/tool-sources/[id]` | A source with reading and changing tools that are off. Tick several, also at 390 px. |
| `/ai-agents/fleet-design` | A design with roles: open the number of devices of a role. |

## Pull request

- Branch `fix/ai-impact-usage-and-risk-pages`, PR #15641, https://github.com/LanternOps/breeze/pull/15641
- Review: in-session reviewer subagent, six findings. Three fixed, one fixed in part (a failed read is logged), two left with the reason in the PR comment.

## Checks

- `pnpm pre-pr` after the last code change: 61 passed, 0 failed, 0 skipped (with `astro check` of web and docs, and lint)
- Changed folders, `components/aiAgents`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels`: 297 files, 5187 tests passed, 1 todo
- After the review fixes, `components/toolSources` and `components/ai-risk`: 268 passed
- After merging `main` again, `pageFilterFieldLabels`, `lib/__tests__`, `lib/i18n`, `locales`, `toolSources`, `fleetDesign`: 121 files, 2225 tests passed, 1 todo
- The merge of `main` came after `pre-pr`. It brought no change to the files of this PR, and `pre-pr` was not run again.
- An earlier `pre-pr` run ended early because I had piped its output into `head`. It does not count.
- Docs: searched for the changed controls. `wisp.mdx` and `tool-sources.mdx` were updated.

## Seen red first

- AI risk: 2 badge tests, 4 conversation tests (run against the former components)
- AI usage: 2
- Wisp thread: 3
- Tool sources: 5 of the first 6 (the sixth guards that nothing is offered without the right), then 2 after the review
- Fleet Design: 4 (the fifth, no link for a device that is gone, is a guard)
- Who may select tools (`ToolSourceDetail.test.tsx`, 3 cases): written after the code. With the check taken out, the case that must offer nothing failed, 1 of 3 as expected.

## Not verified

- Nothing was looked at in a browser. Layouts at 390, 1024 and 1280 px were checked in code only.
- No Playwright spec was run. None uses a changed control, so none was adapted.
- The complete API unit, web unit and integration suites were left to CI.

## Refused calls

None. The PR and both comments went through on the first try.

## Mistake to know about

The commit titled `x` holds the tool sources change. I ran the commit helper with placeholder text and it pushed. History is not rewritten under the brief, so it stands. If the merge keeps single commits, its title goes with it.

## Decisions for the owner

1. An ended Wisp thread now lists your own conversations. The docs said they are no longer shown, so I changed that text in `wisp.mdx`.
2. Conversation names on AI risk come from the newest 500 conversations. Is that enough until the API sends the title?
3. "Can change something" follows the risk tier that is set for the tool, not the one proposed by discovery.
4. A specialist run inside an opened conversation keeps its live approve and deny buttons, as in the chat. Should they be hidden there?
5. **Disable all** on a tool source still acts without a question. It was not in the findings.

One private note for the orchestrator: `apps/api/src/routes/wispThreads.ts`.

## Release note

AI pages: open your own conversations from AI risk, AI usage and ended Wisp threads, see which actions are still running, enable several tools of a tool source at once, and open the devices behind a role in Fleet Design.
