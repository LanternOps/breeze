# Handoff: Office add-ins, the server: stop an answer, and say whether one is running

Branch `feat/addins-stop-and-running`, from `origin/main` at `e9c57f19c6`. No pull request is open. No migration.

| Point | State | Where |
|---|---|---|
| 1. `POST /client-ai/sessions/:id/stop` | fixed now | `apps/api/src/routes/clientAi/sessions.ts`, `sessionTurn.ts` (new), `services/clientAiSessions.ts` (`checkClientStopRateLimit`) |
| 2. `running: true \| false \| null` on `GET /client-ai/sessions/:id` | fixed now | `sessions.ts`, `readTurnRunning` in `sessionTurn.ts` |
| 3. `toolStatus` on each row with a tool | fixed now | `sessions.ts`, `toolStatus.ts` (new) |

All three findings were true in the code. The two contract lines under A were put in in round 2. What changed since the first report is in "## Round 2" at the end.

## What the server does now

**Stop.** Checks: the middleware of all routes here (sign-in, switch of the organization, entitlement), then the person's own session in their own organization; anything else answers 404 as the other routes do.

| Answer | When |
|---|---|
| `200 { stopped: true }` | A running answer was stopped, also for a second press while it is still ending |
| `200 { stopped: false, reason: 'not_running' }` | Nothing runs, it ended meanwhile, or the chat is closed |
| `404` | Not this person's chat |
| `429 { error }` | Too many stops in a minute. Never for a second press on the same answer |
| `500 { error: 'stop_failed' }` | The assistant refused, or did not confirm within 10 seconds. The waiting change is closed all the same. After a refusal the next press tries again; after 10 seconds without an answer the next press waits for the same interrupt |

The waiting change is closed first, then the answer is interrupted. An Apply that arrives afterwards gets the existing `404 unknown_tool_request`. Until the next message starts, a change that the stopped answer still asks for is closed at once and is not sent to the add-in. The text so far stays in the history, and the cost is booked on the same path as for every other answer. The stream ends the answer with the usual `turn_complete`.

**Running.** `true`: it runs in the process that answers. `false`: no budget reservation of this chat is open, so no process is making an answer. `null`: a reservation is open but this process does not hold the answer.

**Tool status.** The chat rows do not store the outcome; the ledger `ai_tool_executions` does. Both are written in one transaction, so session, tool name and exact time identify the same call. No text from the ledger is returned. Both rows of a call keep `toolUseId` and carry the same status. A call that is still open, or that cannot be matched, gets `null`.

## Deviations and limits

1. **Limits of a stop.** A stop has its own bucket, as large as the person's messages a minute. The hourly message limit of the organization and the budget are not applied: a person who has used up their messages must still be able to stop an answer that costs money.
2. A change that Stop closed reads `failed`. There is no separate value for it.
3. A change refused by the read-only policy reads `rejected`, because the ledger stores both the same way. A change that ran but whose result was blocked by data protection reads `failed`, like the live event.
4. `timed_out` is recognised by the sentence that the tool bridge itself writes, since the ledger stores a timeout as a failure. A test drives the real bridge, so a new wording turns it red.
5. A stop pressed in the moment in which an answer finishes by itself can answer `stopped: true`. Nothing is lost.
6. After a stop, the row of the closed change can be written just after `running` has become `false`. The next read has it.
7. `running: false` rests on the shared `noTurnInFlight()`, which ignores reservations older than 61 minutes. An answer that runs longer than that in another process would read `false`. All routes for these chats run on one process, so this needs that arrangement to be broken first.
8. After a process dies in the middle of an answer, `running` stays `null` until the reservation is settled or too old.
9. A tool call of a stopped answer that is published only after the next message has started is handled like one of the new answer. It still needs the person's approval under "Ask".
10. `/stop` waits at most 10 seconds for the assistant. Since round 2 it holds no database transaction while it waits.
11. A stop pressed while a message is still being saved keeps the message in the history and never sends it to the assistant.

## Checks

Of round 1, on `6b586ce4f6`. Those of round 2 are at the end.

| Check | Files run | Result |
|---|---|---|
| `apps/api/src/routes/clientAi` | 23 of 23 | 340 tests passed |
| That folder, all of `services/clientAi*` and `streamingSessionManager*`, and the sign-in, process and budget tests near them | 77 of 77 | 1735 passed |
| `apps/api/src/__tests__` without `integration` and `multiApi` (the contract tests) | 70 of 70 | **1281 passed, 2 failed**: both need the two lines under A. With these lines put in for a try, both files pass (19 tests). They were taken out again |
| Integration tests of this area on a real Postgres | 7 of 2405 | 63 passed |
| RLS coverage, strict | 1 of 1 | 117 passed |
| `pnpm pre-pr`, which includes the type check of `apps/api` | 61 checks | 61 passed |

Not run: the rest of the integration tests, `multiApi` (it needs two API processes), the full suite of `apps/api`, and any browser or real Office.

**Seen red**
- Before the code: 32 of 88 tests in 5 files, because the route was not there, the fields were `undefined` and the outcome was missing.
- On real Postgres: `running` was a wrong `false` while a reservation was open. The mocked tests could not show it. The condition is now in the `WHERE`, and the integration test keeps it there.
- Before the corrections after the review: 11 of 51 tests. Some of these were timeouts that followed from another failing test.
- Taken out for a try, each turned tests red: the comparison of the time in the join, closing the change before the interrupt, and closing changes that arrive after the stop.

**Review** (one round, seven corrections): a change asked for after the end of the turn, a message the assistant had not begun yet, a wait without a limit, a second press during the cleanup, a press that could stop the next answer, a comment that was not true, and a stop while the message is being saved. What was left is in points 5 to 9 above. Afterwards, while the tests were being finished, one more case was corrected: a stream that is read slowly when the chat goes away.

## To look at in a browser

No pane calls the new route yet. Steps 1 to 4 work with the browser's network tools; 5 to 8 need the lines below to be in.

Data: an organization with AI for Office switched on, write mode read/write, write approval "Ask", and an end user `user@example.com` with a sheet that has some filled cells.

1. Ask for a long text. While it is written, call `GET /client-ai/sessions/:id`: `running` is `true`. After the end: `false`.
2. Ask for a long text and call `POST …/stop` in the middle: `{ "stopped": true }`, the text ends, `turn_complete` arrives. Call it again: `not_running`. Read the chat: the text so far is there.
3. Ask for a change in the sheet, leave the card open and call stop. Then press Apply. The server answers 404. The pane of today can still have written the change locally (see B), which is why it must drop the card.
4. Ask for three changes: apply one, reject one, leave one until it times out. Read the chat: `completed`, `rejected`, `timed_out`.
5. Press Stop with the mouse, then with the keyboard only (Tab, Enter). The focus lands in the message field.
6. With a screen reader: the button is called "Stop answer", and "Answer stopped" is read once.
7. In the narrowest pane (320 px): Stop is fully visible and nothing jumps when it replaces Send.
8. Cut the connection in the middle of an answer, restore it: the pane is still busy and Stop still works. Reload the pane: the rejected change reads as rejected.

## Decisions for the owner

1. **Organization message limit on Stop.** Recommendation: leave it off, as built.
2. **A separate word for a change that Stop closed.** Recommendation: not now; `failed` is true, and the chat can show "Answer stopped" beside it.
3. **Store `toolUseId` in `ai_tool_executions`** from the add-in tools. Recommendation: yes, in a later change to `clientAiTools.ts`. The match by time is exact, but a stored id is plainer.

## Lines for files of others

### A. Done in round 2: two lines in `apps/api/src/__tests__`

`writeRoutePermissionGate.contract.test.ts`, after the line for `/:id/messages`:

```ts
  'POST /api/v1/client-ai/sessions/:id/stop': 'portal session: clientAiAuthMiddleware portal-user session',
```

`processLocalState.registry.ts`, before the line for `routes/clientAi/sessions.ts#setInterval@<module>`:

```ts
  'apps/api/src/routes/clientAi/sessionTurn.ts#stops': aiPinned('WeakMap keyed by the in-memory ActiveSession object, which exists only on the process that owns that AI session'),
```

### `packages/office-addin-core/src/api/types.ts`

After `SendMessageAccepted`:

```ts
/** POST /client-ai/sessions/:id/stop. Pressing it twice, or with nothing running, is no error. */
export type SessionStopped = { stopped: true } | { stopped: false; reason: 'not_running' };

/** How a tool call ended, from the stored record. null: still open, or not known. */
export type StoredToolStatus = 'completed' | 'rejected' | 'timed_out' | 'failed';
```

In `SessionMessage`, after `toolUseId`:

```ts
  /** Absent from older servers; treat that as null. The request and its result carry the same value. */
  toolStatus?: StoredToolStatus | null;
```

In `SessionHistory`, after `writeApproval`:

```ts
  /** Is an answer being made? null, or absent from older servers: not known. */
  running?: boolean | null;
```

### `packages/office-addin-core/src/api/client.ts`

Add `SessionStopped` to the type import, and after `closeSession`:

```ts
/** POST /client-ai/sessions/:id/stop: end the running answer; the chat stays open. */
export async function stopSession(sessionId: string, fetchImpl?: FetchLike): Promise<SessionStopped> {
  return (await expectOk(
    await apiFetch(`/client-ai/sessions/${sessionId}/stop`, { method: 'POST', body: '{}' }, fetchImpl),
  )) as SessionStopped;
}
```

`getSession` needs no change.

### B. What the chat should do (`chat/chatController.ts`, `approval/approvalStore.ts`)

**When to offer Stop**
- Offer Stop only after `POST …/messages` has answered. Before that the server may not have a running answer yet, and a stop says `not_running` although the answer then starts.
- Keep Send off while a stop is on its way, until the stop has answered and the answer has ended.

**On Stop**
- Call `approvals.discardPending()` at once, before the request. **This matters:** the pane applies a change locally and only then tells the server, so a card left open could still change the document after the stop.
- Ignore every `tool_request` from then on until `turn_complete`.
- A change that was already being applied when Stop was pressed stays applied; show it as applied. Its result gets a 404, which `handlePostError` already ignores.
- `stopped: true`: stay busy until `turn_complete` arrives on the stream; that is the real end.
- `stopped: false`: read the history again with `getSession`, and take `running` from there.
- 429, 500 or no connection: say "The answer could not be stopped. Try again.", stay busy and leave Stop usable. Do not bring the cards back.
- 404 from an older server: say that stopping is not available, and stay busy as today.
- Disable Stop only while its own request is under way.

**On `tool_completed`**: remove a card that is still open with that `toolUseId`. `ApprovalStore` has no such call yet, only `discardPending()` for all.

**After a lost connection or on resume**
- Open the stream first, then read the history, so that an end between the two is not missed.
- `running: true`: busy, Stop shown, wait for `turn_complete`. The text written before the reconnect is stored only when it is complete, so the running paragraph may begin in the middle; read the history once more at `turn_complete`.
- `running: false`: not busy; drop open cards.
- `running: null` or absent: not known. Read again after about 3, 10 and 30 seconds, then stop asking and leave the message field usable. The server refuses a second message while one is being answered.

**Cards in the history** (`resync()` marks every row as `success` today)

| `toolStatus` | `ToolCompletedStatus` of the card |
|---|---|
| `completed` | `success` |
| `rejected` | `rejected` |
| `timed_out` | `timeout` |
| `failed` | `error` |
| `null` or absent | neutral, "Result not known"; never `success` |

Each call has two rows, the request and the result. Show one card for each `toolUseId`; today there are two.

**The button**: a real `<button>` with the name "Stop answer" in the place of Send, the same size. Put the focus in the message field when the answer has ended, and announce "Answer stopped" in the existing live region.

### Documentation: `apps/docs/src/content/docs/features/ai-for-office.mdx`

Only together with the button in the pane. After the paragraph that ends "the assistant proposes the edit again for the current target.":

```mdx
A user can stop an answer while it is being written. The text so far stays in the conversation, an edit that was still waiting for approval is closed and can no longer be applied, and the usage up to that point counts toward the budget. Edits that were already applied stay in the document.
```

`reference/api.mdx` does not list the routes of the add-ins; nothing to add.

## Release note

None that a user can see yet: this is the server side. With the button in the pane: "AI for Office: an answer can be stopped while it is being written. After a lost connection the pane knows whether an answer is still being made, and a rejected edit is shown as rejected."

## Pull request text

Replaced by the text at the end of "## Round 2".

## Round 2

On the same branch, commits `18d2e84671` and `9f8b1121f9`. The second changes only the fixture of the integration test.

| Point | State | Where |
|---|---|---|
| 1. `/stop` manages its own database context | fixed now | `middleware/selfManagedDbContextRoutes.ts`, `routes/clientAi/sessions.ts`, the comment at `INTERRUPT_WAIT_MS` in `sessionTurn.ts` |
| 2. The two contract lines under A | put in | `writeRoutePermissionGate.contract.test.ts`, `processLocalState.registry.ts` |

The route reads the chat in one short context, like `/messages`. The limit, the wait for the assistant and the audit entry run after it, outside of a request transaction.

**Integration test.** It now signs in through the real middleware instead of a stand-in, because the stand-in always opened a request transaction. New: the stop works on a real Postgres and is audited; while it waits, Postgres shows no open transaction of the API; another person of the same organization and a person of another organization get 404, and the answer runs on. The live answer itself is a stand-in there; `sessions.stop-roundtrip.test.ts` has the real session manager.

**Seen red before the change**
- The registry test, for both forms of the path.
- The route test: the chat was read in no context of its own.
- The integration test: a transaction was open during the wait (`true`, 1 instead of `false`, 0).
- The 404 cases were green from the start: access was right already. They guard it.

**Corrected in the text above**: what a press after a 500 does, point 10 of the limits, and two lines in B on when to offer Stop and Send.

**Deviation**: the pull request text now has the headings of the repository's template, as the merged pull requests have. The corrections you asked for are in it.

### Checks of round 2

| Check | Files run | Result |
|---|---|---|
| `src/routes/clientAi`, `src/services/clientAi*`, `src/middleware` | 107 of 107 (23, 16 and 68) | passed: 106 files with 2708 tests in the unit setup, and `provenSecondFactor.integration.test.ts` on a real Postgres |
| `src/__tests__` without `integration` and `multiApi` (the contract tests) | 70 of 70 | 1283 passed, also the two that were red in round 1 |
| Integration tests of this area on a real Postgres | 7 of the 7 of round 1 | 67 passed |
| `pnpm pre-pr`, which includes the type check of `apps/api` | 61 checks | 61 passed |

The first `pre-pr` was red in the type check: a helper in the integration test allowed an organization that is not set. That is the second commit. After it, the changed file passed again (10 tests), and `pre-pr` ran again in full. The other suites ran before that commit, which touches no code they use.

Not run, as in round 1: the rest of the integration tests, `multiApi`, the full suite of `apps/api`, and any browser or real Office.

### Pull request text, complete

Title:

```text
feat(api): stop an AI for Office answer, and say whether one is running
```

Body:

```markdown
## Summary

The chat of the Office add-ins gets three additions on the server. Older add-ins work as before.

- `POST /client-ai/sessions/:id/stop` ends the running answer. A change that waits for approval is closed first, so the server no longer accepts it. The text so far and the cost are kept as for every other answer.
- `GET /client-ai/sessions/:id` returns `running`: `true`, `false`, or `null` when the process that answers cannot know.
- Each row with a tool returns `toolStatus`: `completed`, `rejected`, `timed_out`, `failed`, or `null` when the stored record does not say.

Answers of the stop route:

- `200 { stopped: true }`, or `200 { stopped: false, reason: 'not_running' }` when nothing runs.
- `429` when a person stops too many answers in a minute. A second press on the same answer is not refused by this limit.
- `500 { error: 'stop_failed' }` when the assistant refuses the stop or does not confirm it within 10 seconds. A second press can get this answer like the first.

A stop has its own rate limit, as large as the person's message limit, so a used-up message limit never keeps an answer running. The route manages its own database context, like sending a message. No migration and no new setting.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the chat of the Office add-ins

## Type of Change

- [x] New feature

## Testing

- The routes of the add-in chat, and the stop from end to end with the real session manager and tool bridge.
- On a real Postgres, behind the real sign-in: the two history fields, the stop, no open transaction while it waits, and 404 for another person and another organization.
- The contract tests, the type check of the API and `pnpm pre-pr`.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mj9HBvVkvM2R5TBL4J
```
