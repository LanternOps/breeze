# Handoff: Wave C4a (#14903), the ticket record

- **PR:** #15330, https://github.com/LanternOps/breeze/pull/15330
- **Branch:** `feature/14884-shared-ui-parts/wave-14903` (base `main`)
- **Premise check:** held. The ticket drew its own `role="tablist"`, answered 403 and 404 with one text, and `components/shared/record/` had the three parts.

## Release note

A ticket you may not open now says so.

## Round 3

Commit: `5838e893c7`. Both points held in the code. 13 tests failed before the change, each for the missing behaviour.

**1. Keyboard focus**

| After | Focus goes to | What changed |
|---|---|---|
| Esc in the subject field | the button that opened it | `TicketFocusHeader.tsx`. Enter lost focus in the same way and is fixed with it. Leaving the field with the mouse or Tab changes nothing |
| A merge | the subject of the ticket shown then, once it is loaded | `TicketsPage.tsx`, `onWorkbenchMerged` |
| A delete | the row that takes the place of the deleted one; after the last row, the one that is last now; the queue's heading when no row is left | `TicketsPage.tsx`. The deleted row goes at once and no longer waits for the next read of the list |

**2. Link by number**

| The ticket | Shows now |
|---|---|
| Does not exist, or the server does not name it | "This ticket was not found", with the same sentence as by id and "Back to queue". The number in it is the one from the link |
| May not be opened (the look-up is refused) | "Access denied", "Back to queue" and Retry, as by id; nothing of the server's reason |
| Merged | the merged ticket with its banner and the link to the ticket it went into, as by id |

- A person without access is told the same for a missing and for an inaccessible ticket.
- The look-up now asks for merged tickets too, and for 100 matches in place of 5: other tickets can name the number in their subject, and "not found" must not be said because of them.
- Under a site the look-up covers only that site's tickets. There the sentence stays "Ticket ... is not in this view", now with the way back.
- No new text: the sentences exist in all 8 locales.
- The test id `tickets-deeplink-absent` is gone; the states have `tickets-deeplink-not-found` and `tickets-deeplink-forbidden`. No Playwright spec used the old one.

### Checks

| Check | Result |
|---|---|
| Web suites named in the brief, in two shards | 263 files, 4957 passed, 1 todo |
| `eslint src` (web) | clean |
| `astro check` (types) | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped |

Chromium at 1366 px, mocked API, real dialogs: Esc and Enter in the subject, a merge, a delete of the first and of the only ticket, a number that does not exist and its way back, a merged ticket by number.

### Not verified

- A real API, Firefox and Safari, a screen reader, the Playwright specs. "Access denied" by number was seen in tests only.
- The API contract tests were not run again: this round changes nothing in the API.
- If the row that has focus after a delete goes too at the next read of the list (another person deleted it), focus falls to the page body, as for any row of the queue.

## Round 2

The review of `43cb33f9cc`: all nine points held in the code and are fixed.

| Point | What changed | Red first |
|---|---|---|
| 1 Back lands on an earlier ticket | `useTicketQueueHash.ts`: when another ticket opens, the page goes back over the tab entries and then replaces that entry. Writes made meanwhile wait and are applied in order. Tests with real history: `j`, Next, a row, a merge, several tickets in a row, a tab or Esc pressed before the browser has gone back | yes; "Esc pressed before the browser has gone back" passed before and guards the new code |
| 2 Late delete or merge | The workbench always reports the id, for a merge the source's too; `TicketsPage.tsx` moves only when that ticket is in focus | yes |
| 3 Very many tab changes | Goes back only when that many entries can exist (`navigation.currentEntry.index`, else `history.length`); otherwise closes or replaces in place. If the browser does not go back at all, the same after about a second | yes |
| 4 Ticket opened by link | Closing goes over its tab entries first, by the same path | yes |
| 5 Resolve or pending that lands late | No warning while the request runs; the success message names the ticket; after a refusal on screen the form counts as unsaved again | yes; the last part passed before and is a guard |
| 6 Late failure messages | `ticketActionContext.ts` gives the workbench, its cards and dialogs a `runAction` that names the ticket once it is off screen ("Ticket T-1: …", 8 locales); new option `toastText` in `lib/runAction.ts` | yes |
| 7 `useTicketAiAssist.ts` | Late answers and busy flags belong to their own ticket or draft | yes |
| 8 Subject on a phone | Option `heading.compact` in the shared header, set by the ticket only | yes |
| 9 Tests | Internal note after 403 and Retry; composer and draft over a live width change; organization and requester each on its own line | they guard what was right already; the width test only failed because the mock could not fire `change` |

In point 6, a source test checks that each card uses the ticket's action. The behaviour itself is tested for the status forms, priority, assign, delete, reply, a refused file and Assign to me; not card by card.

### Second local review

Review run: in-session reviewer subagent. No high finding.

| Finding | Result |
|---|---|
| After giving up on going back, the old count of entries stayed | fixed, test seen red |
| Esc twice, or Esc and then `j`, could go back too far | fixed: a second press is dropped. Esc then `j` was seen red; Esc twice did not fail in the test environment and is a guard |
| A busy page could give up just before the browser's step arrived | fixed: it counts looks and not time. No test of its own |
| "Result not known" messages, the checklist, time entries and timer, refused files and the hour block notice did not name the ticket | fixed, tests seen red for the refused file and by source check for the cards |
| A ticket resolved while closed and opened again said so twice (message and offer) | fixed; its test fails with the fix taken out |
| Text typed in the search box in the instant after a ticket opened by link is closed from Details can be lost | not changed: only while the browser goes back |
| A link clicked, or the page left, in that same instant | not changed: not seen, suspected by reading |

### Checks

| Check | Result |
|---|---|
| Web suites named in the brief, plus `src/components/time` and the tests of the changed helpers, in two shards | 273 files, 5218 passed, 1 todo |
| `vitest run contract` (API) | 287 files, 9511 passed, 3 skipped |
| `eslint src` (web) | clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped |

Chromium, mocked API, 375 px: Details, Next, Back is the board; Esc from Details; Esc twice; Esc then `j`; a ticket opened by link, Details, Esc, Back stays on the board; 61 tab changes (the browser keeps 50 entries), then Esc closes; the subject is 16 px.

### Not verified

- Firefox and Safari. Where the browser does not tell the position in the history, the length is used.
- A real API, the Playwright specs, the full unit suites and the integration suites, as in round 1.

### For the owner

- After the browser has gone back, its Forward button can still lead to the tabs of the earlier ticket. A page cannot remove those entries without adding one.
- Still without the ticket's name when late: the caller check, the AI run card and the device panel. They are shared with other pages.
- On main already, not changed: "Create invoice" that succeeds after the person moved to another ticket still opens the invoice (`TicketInvoiceAction.tsx`).

## Before and after

| | Before | Now |
|---|---|---|
| Filter fields, quick filters, chips | as on main | unchanged: this wave does not touch the bar |
| 403 / 404 / other failure | one "not found" text / the same / an error box | access denied / not found / could not be read, with Retry |
| A reload that fails | replaced the ticket | keeps the ticket and the draft, with a notice and Retry (403 and 404 still replace it) |
| Title | `h2` beside the queue's `h1` | one `h1`: the subject in focus, the queue's title on the board |
| Tabs below 1024 px | own strip, lost on reload | `OverflowTabs`, `tab=details` in the address |

## Link forms, each with its test

`TicketsPage.record.test.tsx`, "every link form, with and without the tab" opens each form twice and compares the ticket and all list requests:
`#<number>`, `#<id>`, `queue=mine`, `sort=due`, `filters=` (priority), `q=`, `merged=1`, the old `type=` and `unreadReplies=`, and a `filters=` that cannot be read.

| Rule | Test |
|---|---|
| `tab=` is never a ticket number | `ticketsPageHash.test.ts`, "the tab of the open ticket"; page: "a tab key without a ticket opens no ticket" |
| Details survives a reload | "Details is written, and a reload opens it again" |
| `comment=` wins | "a link to a comment opens the conversation…" |
| Another ticket starts at the conversation | "another ticket starts at the conversation: by j, by a row, and by a link" |
| A wide screen ignores and keeps the key | "a wide screen ignores the tab and does not remove it" |
| Back, Esc, the Back button | the block "Back over the tabs", also from `/tickets/<id>` |

## Review summary

Review run: in-session reviewer subagent. No high finding, four medium.

| Finding | Result |
|---|---|
| Skeleton for good after going away from a ticket and back while a change was being saved | fixed, test seen red |
| An older read brought back a ticket that had been refused since | fixed, test seen red |
| A late answer for A took B off the screen when B was not in the list | fixed, test seen red |
| A late merge or delete of A moved the page while B was open | fixed, two tests seen red |
| No test for the pending form, for Esc after Details and `j`, for a reload on Details | tests added |
| Back after Details and `j` shows the earlier ticket first | fixed in round 2, point 1 |
| The subject is one line from 768 px up | the shared header's rule, stated in the PR |
| Retry in the notice that fails again changes nothing on screen | not changed: the same as `RecordPage` |
| A suggestion answered for A can clear the suggestion card of B until B is read again (`useTicketAiAssist.ts`) | fixed in round 2, point 7 |
| A resolve of A that lands with B open gives no toast (`TicketsPage.tsx`, `resolveToastFor`) | fixed in round 2, point 5 |

## Checks (round 1; round 2 has its own table)

| Check | Result |
|---|---|
| `vitest run src/components/tickets src/components/layout/replyToast src/components/shared src/lib/__tests__ src/lib/i18n src/locales` | 262 files, 4884 passed, 1 todo |
| `vitest run contract` (API) | 287 files, 9511 passed, 3 skipped |
| `eslint src` (web) | clean |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr`, complete, after the last code change | 57 passed, 0 failed, 0 skipped |

## Seen red

- `ticketsPageHash.test.ts` against the old hash code: 20 failed.
- `TicketWorkbench.record.test.tsx` against the old workbench: 12 failed. The refused assign, status and priority tests and the gate tests passed there too: they guard what was right already.
- `TicketsPage.record.test.tsx` against the old page, hook and hash code: 25 of 28 failed.
- The five tests for the review's findings: failed before the fixes.
- Guards for a reload asked before a change, and for the resolve and pending forms: each failed with the guard taken out.

## Browser

Chromium with a mocked API. Seen: the ticket at 375 px and 1366 px, Details in the address, Back, Forward and reload, a draft that survives them, the Back button from Details to the board, one `h1`, access denied and its link to the queue, the More menu.

Not seen in a browser: the not-found and error states, the notice of a failed reload, the edit of the subject, merge and delete, dark mode, other languages.

## Refused calls

None.

## Not verified

- A real API. The Playwright specs `tickets.spec.ts` and `ticket-merge.spec.ts` were not run; every test id they use is kept.
- The full web and API unit suites and the integration suites: left to CI.
- On a phone the edit button of a long subject stands on its own row under the title; that comes from the shared header.

## Decisions for the owner

1. `RecordTabs` unmounts the hidden panel, so the ticket uses `OverflowTabs` directly to keep the draft. Alternative: a "keep mounted" option in `RecordTabs`.
2. A reload that the person or the page starts and that is answered 403 or 404 replaces the ticket; a silent background read never does. The draft is kept per ticket.
3. Decided by the owner in round 2: Back never walks through the tickets seen. See "Round 2", point 1.
4. Any failure other than 403 and 404 offers Retry, also a 400, as the brief says.
5. An unknown value of `tab=` is ignored and goes at the next write of the address.

## For the next wave

- The guard wants `<RecordHeader` in the record's root file. A record with its own controls passes a spec: see `ticketHeader()` in `TicketFocusHeader.tsx`.
- `stepsToBoard()` in `useTicketQueueHash.ts` counts the tab changes since the ticket was opened. Anything else that pushes an entry inside a ticket must count too. Going back is asynchronous: write the address only through `writeHash`, which waits for it.
- A card in the ticket uses `useTicketAction()` in place of `runAction`, and `useTicketMessageText()` for a toast of its own (`ticketActionContext.ts`).
- `currentTicketIdRef` in `TicketWorkbench.tsx` is null once the view is gone. A new action there checks it before it moves the page or closes a form.
- `ticketRecordTestHelpers.tsx` has the ticket and the two window widths for tests.
