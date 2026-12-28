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

## Round 2

All seven points held when checked against the code. All are fixed.

| Point | Result | Where | Test |
|---|---|---|---|
| 1. The question can be out of date | fixed | `toolSources/useEnableSelected.tsx`, `enable` and `changeOf` | `DiscoveredToolsTable.selection.test.tsx`: "sends nothing and asks again when somebody changed ..." (4 cases), "asks again with the new facts ...", "has nothing to confirm when the only tool is gone", "sends nothing when the tools cannot be read again ..." |
| 2. The question promises too much | fixed | `useEnableSelected.tsx`, 8 `toolSources.json`, `tool-sources.mdx` | same file: "asks once, says how many ...", "shows the method of a tool that is set to read-only" |
| 3. Leaving does not stop the rest, a 401 drops the result | fixed | `useEnableSelected.tsx`, `stillHere` and `report` | same file: "stops before the next request when ..." (page left, organization changed), "says what was enabled before the session ended" |
| 4. Enabled tools shown as off after a failed read | fixed | `useEnableSelected.tsx`, `DiscoveredToolsTable.tsx`, `ToolSourceDetail.tsx` (`updateTools`) | `ToolSourceDetail.test.tsx`: "shows enabled tools as on, and only the refused one ticked, when the read after it fails" |
| 5. Page 2 of the conversations fails | fixed | `ai-risk/useConversations.tsx`, `RejectionDenialLog.tsx` | `AiRiskDashboard.trueStates.test.tsx`: "keeps the titles of the first page ...", "keeps the titles it has when Retry fails too" |
| 6. The former design can still be opened | fixed | `fleetDesign/FleetDesignPage.tsx`, `shownDesign` | `FleetDesignPage.test.tsx`: "shows nothing of the former design while the chosen one loads", "takes the buttons of the open design away ...", "does not carry the open Apply drawer over ..." |
| 7. Back leaves the conversation open | fixed | `useConversations.tsx`, `AiRiskDashboard.tsx` | `AiRiskDashboard.trueStates.test.tsx`: "is in the address while it is open, and Back closes it ...", "takes its history entry back ...", "opens from a link when it is the viewer's own ..." |

What to know about them:

- **Point 1:** a change between the second read and the request can still slip through, because the server takes no condition. After the question changes, Enable stays off for 0.7 seconds, so a double click cannot answer it unread.
- **Point 3:** the request already on its way when the page is left is finished and counted. The rest are not sent.
- **Point 4:** the switch and the tier of a single row now take the answer in at once too. A read that began before a change can no longer undo it on screen.
- **Point 5:** a search without a match says when titles are missing, also when a conversation is older than the newest 500.
- **Point 6:** an old test expected the former design's buttons to be switched off while the next one loads. They are now gone, and the test says so.
- **Point 7:** only AI risk keeps the open conversation in its address. AI usage and the Wisp thread open the same drawer without it. Those pages were not in the finding, so I left them.

The other missing tests:

| Test | Seen red |
|---|---|
| Double click on Enable | Only because the tools were not read again before. Each request already went out once. |
| Refusal because of MFA | No. It passed before the change and is a guard. |
| Closing the conversation takes its history entry back | No. Without an address there was no entry to take back. |

## Needs the API

- **Impact F1**: filters on the runs, alerts and tickets lists that select exactly the rows each figure counts.
- **Fix memory F3**: the id of the playbook or instruction behind a fix, in the answer of `routes/fixMemory.ts`.
- **Another person's conversation** (AI usage F5, AI risk F6): `GET /ai/sessions/:id` answers only its owner.
- **AI risk F6**: the conversation title with each action. The page now looks through the newest 500 conversations.
- **Wisp thread F1**: Wisp's posts and activity in a thread whose delegation has ended.

## Look at these in a browser

| Page | State that shows the change |
|---|---|
| `/ai-risk` | An action that is running, and an action from one of your own conversations: click its title, then Back. |
| `/settings/ai-usage` | One of your own conversations that is flagged. |
| `/ai/wisp/thread/[threadId]` | A thread whose delegation was revoked or has expired, with at least one conversation of yours. |
| `/settings/tool-sources/[id]` | A source with reading and changing tools that are off. Tick several, also at 390 px. With the question open, change the tier of one of them in a second window, then confirm. |
| `/ai-agents/fleet-design` | A design with roles: open the number of devices of a role, then choose another design. |

## Pull request

- Branch `fix/ai-impact-usage-and-risk-pages`, PR #15641, https://github.com/LanternOps/breeze/pull/15641
- Round 1 review: in-session reviewer subagent, six findings. Three fixed, one fixed in part (a failed read is logged), two left with the reason in the PR comment.
- Round 2: the independent review's seven points, see above. No further reviewer was run on the fixes.

## Checks

- `pnpm pre-pr` on the last commit: 61 passed, 0 failed, 0 skipped (with `astro check` of web and docs, and lint)
- On the same commit, the changed folders, `lib/__tests__`, `lib/i18n`, `locales`, `usePageHistory`, `paletteEntries` and `pageFilterFieldLabels`: 179 files, 3083 tests passed, 1 todo
- `components/shared` and `components/aiAgents` were run in round 1 and have not changed since
- `main` had not moved since the last merge, so there was nothing to merge in round 2.

## Seen red first

Round 2: 19 tests before the fixes, and the Apply drawer test on its own later. Round 1:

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

## Decisions for the owner

1. An ended Wisp thread now lists your own conversations. The docs said they are no longer shown, so I changed that text in `wisp.mdx`.
2. Conversation names on AI risk come from the newest 500 conversations. Is that enough until the API sends the title?
3. "Can change something" follows the risk tier that is set for the tool, not the one proposed by discovery.
4. A specialist run inside an opened conversation keeps its live approve and deny buttons, as in the chat. Should they be hidden there?
5. **Disable all** on a tool source still acts without a question. It was not in the findings.

One private note for the orchestrator: `apps/api/src/routes/wispThreads.ts`.

## Release note

AI pages: open your own conversations from AI risk, AI usage and ended Wisp threads, see which actions are still running, enable several tools of a tool source at once, and open the devices behind a role in Fleet Design.
