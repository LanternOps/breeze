# Handoff: Wave C4a (#14903), the ticket record

- **PR:** #15330, https://github.com/LanternOps/breeze/pull/15330
- **Branch:** `feature/14884-shared-ui-parts/wave-14903` (base `main`)
- **Premise check:** held. The ticket drew its own `role="tablist"`, answered 403 and 404 with one text, and `components/shared/record/` had the three parts.

## Release note

A ticket you may not open now says so.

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
| Back after Details and `j` shows the earlier ticket first | not changed, see the decisions |
| The subject is one line from 768 px up | the shared header's rule, stated in the PR |
| Retry in the notice that fails again changes nothing on screen | not changed: the same as `RecordPage` |
| A suggestion answered for A can clear the suggestion card of B until B is read again (`useTicketAiAssist.ts`) | on main already, not changed |
| A resolve of A that lands with B open gives no toast (`TicketsPage.tsx`, `resolveToastFor`) | on main already, not changed |

## Checks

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
3. After Details and then `j`, the browser's Back shows the earlier ticket's conversation before the board. Esc and the Back button go straight to the board.
4. Any failure other than 403 and 404 offers Retry, also a 400, as the brief says.
5. An unknown value of `tab=` is ignored and goes at the next write of the address.

## For the next wave

- The guard wants `<RecordHeader` in the record's root file. A record with its own controls passes a spec: see `ticketHeader()` in `TicketFocusHeader.tsx`.
- `stepsToBoard()` in `useTicketQueueHash.ts` counts the tab changes since the ticket was opened. Anything else that pushes an entry inside a ticket must count too.
- `currentTicketIdRef` in `TicketWorkbench.tsx` is null once the view is gone. A new action there checks it before it moves the page or closes a form.
- `ticketRecordTestHelpers.tsx` has the ticket and the two window widths for tests.
