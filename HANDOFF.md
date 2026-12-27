# Handoff: Unread replies also lists resolved and closed tickets

**PR:** #15410, https://github.com/LanternOps/breeze/pull/15410 (branch `feat/unread-replies-resolved`, base `main`, head `db53518e99`). Not merged. CI was not watched.

## Premise

Holds. The list route added `unreadRepliesCondition(...)` and, separately, `inArray(tickets.status, OPEN_STATUSES)` for `statusGroup === 'open'`.

## What changed

- `apps/api/src/routes/tickets/tickets.ts`: the open-status condition is skipped when `unreadReplies=true`. One condition and a comment.
- Tests: four integration cases in `ticketReplyNotifications.integration.test.ts` (matrix with totals and pages; assignee, deleted, merged, read; organization and site scope; a portal reply through the route) and one page test in `TicketsPage.test.tsx`.
- Docs: one sentence each in `ticketing.mdx`, `mobile.mdx` and `reference/api.mdx`.
- `docsIndex.json` was **not** rebuilt: no test asks for it.

## Answers the brief asks for

**The page: no change needed.**
- Status chip: says Resolved.
- Empty state: "No tickets have unread replies.", right in every tab.
- Tab counts: hidden under any filter.
- Live update: patches the row and never removes it; the reconcile brings the server's rows.
- Next ticket: the offer after a resolve skips resolved and closed tickets. Stepping with j/k walks every listed row, resolved ones too, and does not call them open.

**The phone: no change needed.** The row's label says Resolved, the unread dot shows, the empty text is right. `syncTicketFromDetail` never removes a row. `applyStatusChange` removes a row only after the person's own status change, and by then opening the ticket has marked it read.

## Review

Review run: in-session reviewer subagent. No high or medium findings, four low ones:
1. The "Resolved — now under Closed" band can show for a ticket that was already resolved when opened. Left (decision 1).
2. SLA mark on resolved rows. Left (decision 2).
3. Docs wording. Fixed.
4. The page test did not wait for the reconcile. Fixed.

## Checks

| Check | Result |
|---|---|
| Integration, 3 files, merged tree | 18 passed |
| API ticket and portal routes, ticket jobs, docs index, merged tree | 99 files, 2,518 passed |
| Web tickets, layout, `lib/__tests__`, merged tree | 167 files, 3,082 passed, 1 todo |
| Mobile ticket files, merged tree | 11 files, 284 passed |
| API source typecheck, and the changed API test file | passed |
| `pnpm pre-pr`, merged tree | 60 passed, 1 failed (API typecheck, out of memory) |
| Web suite, 4 shards, before the last merge of `main` | all passed, 45,915 tests |
| API suite, 8 shards, before the last merge of `main` | 4 shards passed, 4 had 485 failures in 6 files |

The 485 API failures, none in ticket code:
- 482 in `validate`, `proxyTrustBootCheckWiring` and `ipAllowlistMode.config` come from how the run was set up. In a clean shell all three files pass, `ipAllowlistMode.config` with a longer test timeout.
- 3 (`discovery-report`, `logForwarding.socket`, `quotePdf.classicRegression`) fail the same way on `origin/main`.

## Seen red

- With the old condition: all four new integration tests; in the matrix only the `unreadReplies=true&statusGroup=open` cell differs.
- The page test was green from the start, as the page was right. Two deliberate breaks (dropping resolved rows, hiding the Resolved chip) turned it red.
- The integration suite map refused the portal case in `portalReplyEvent`; it moved to the ticket suite, so the map is unchanged.
- The scoped typecheck found a type error in the new portal test; fixed.

## Refused calls

None on GitHub.

## Not verified

- The full typecheck of the API test files (out of memory; CI runs it).
- The whole API and web suites after the last merge of `main`.
- The page in a browser and the app on a phone.
- The queue hop between the outbox and the notify worker.

## Decisions for the owner

1. **"Now under Closed" band.** After reading an already resolved ticket opened from Unread replies, the band can say "Resolved — now under Closed" once the list reloads. The place it names is right, but nothing moved just now, and "View in Closed" keeps the Unread replies filter. Default taken: left as is, since the band predates this change.
2. **SLA on resolved rows.** The Breaching tab with Unread replies can list a resolved ticket that once breached, without an SLA chip; the phone shows its "SLA" mark, as it does under Closed. Default taken: left as is, because every other condition should apply as before.
3. **`waitingForTechnician=false` with both other parameters** now also returns resolved and closed tickets with unread replies, as they are not waiting. This follows from the rule in the brief; neither the page nor the phone sends it.
