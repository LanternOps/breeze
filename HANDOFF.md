# Handoff: the assistant changes many tickets by the same rules as the ticket list

Branch: `fix/assistant-ticket-bulk-rules`, on top of `fix/shared-parts-joined-17`. **No pull request was opened**, as the brief says; its text is below.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | assistant / MCP: `manage_tickets` `bulk_update` | rule 1: each ticket in its own savepoint, the lookup too | fixed | `services/aiToolsTicketBulk.ts`, both loops use `withDbTransactionAndItsCommitWork`; a failed ticket is `failed`, the others stay |
| 2 | same | rule 2: one fixed order | fixed | by id in lower case, each once; `total` counts the same ids |
| 3 | same | rule 3: unchanged is not updated | fixed | priority compared before the write, status through `refuseUnchanged` |
| 4 | same | header comment and description of the action | fixed | header; `ticketIds` description in `services/aiToolsTicketing.ts` |
| 5 | docs `features/ai.mdx` | the row of `bulk_update` | fixed | `features/mcp-server.mdx` names the action too and is still true: not changed |

None of the three rules was there before: neither on `main` nor on the base.

The point (`POST /tickets/bulk` and `bulk_update` by the same three rules): **closed**

## What was asked for and where it stands
- The three rules exactly as the route has them: done.
- What stays (one organization, at most 50 ids, `resolved` refused, no delete / category / type, assignee check before the first write, permission and scope checks): unchanged, existing tests green.
- Route and `ticketService.ts` only read: not in the diff.
- Assigning the person who is assigned already: the route does **not** count it as `UNCHANGED` (`routes/tickets/tickets.test.ts`, "assigning a person a ticket has already is still sent"), so the tool does not either.
- Integration tests on a real database, seen red first: done.
- Nothing for the web: no web file changed, no web test run.

## Deviations
- **Two lookups for each ticket.** The rule "one organization, refused before any write" needs all tickets looked up first. The route looks a ticket up when its turn comes. The tool does both: the first lookup decides the organization, the second, inside the savepoint of the write, decides scope and `UNCHANGED`. A ticket that moved to another organization in between is skipped as `CONCURRENT_MODIFICATION`.
- `docsIndex.json` is not rebuilt: it is not under "Yours", and a rebuild also takes in the text of other packages. **To do for the orchestrator:** `npx tsx scripts/build-docs-index.ts` after joining.
- The description of `ticketIds` says only "Same value already: skipped (UNCHANGED)". A contract test limits it to 160 characters, so that a failed ticket does not undo the others stands in the docs page and not there.
- "unchanged values" was tested for status and priority; the same assignee in the unit test.

## One function for both (proposal, nothing changed)
The loop could move to a new `services/ticketBulkLoop.ts`:
`forEachTicketOnce(ids, change: (id) => Promise<string | null>, on: { skip(id, code), fail(id, err), done(id) })`. It would hold the order, the savepoint and the sorting of errors into skipped and failed. The tool can use it without a change of the route, but it has one user until `routes/tickets/bulk.ts` uses it too, so I did not add it. In the route it would replace the line `const ticketIds = …` and the `try/catch` of the loop; the tallies for the audit rows stay there in the three callbacks.

## For the next waves
- Code that calls `bulkUpdateTickets` must hold a DB context; the reviewer read every caller of the tool and all do.
- `ticketBulkFields.integration.test.ts`, "a ticket that cannot be looked up counts as failed", failed once in a run of four files and passed in the four later runs. Cause: `failReadsOfRow` (`caughtQueryFaults.ts`) raises for every row that the plan visits, and with a sequential scan other tickets' statements visit that row too. The new test avoids it with `SET LOCAL enable_seqscan = off` in its own transaction. The same would fit the route's test. Not changed, as it is not under "Yours".

## What to look at in a browser
Needs a stack with a live model and a technician who may write tickets.
1. One organization with three open tickets, one of them with priority High. Ask the assistant "set these three tickets to high priority" and name them. Expected: it reports 2 updated and 1 skipped as unchanged; the feed of the third ticket has no new entry.
2. The same three tickets, one of them with the status Pending already: "set them to pending". Expected: 2 updated, 1 unchanged.
3. One ticket each in two organizations: "set both to low priority" in one call. Expected: refused, nothing changed.
4. A ticket with a custom status of the kind pending, "set it to pending". Expected: updated, the custom status is replaced by Pending, as in the ticket list.

## Decisions for the owner
1. Assigning the person who is assigned already is written again (a feed entry and an event), in the list and in the assistant. Recommendation: make it `UNCHANGED` in both at once, in a change of its own.

## Release note
When the assistant changes the status, priority or assignee of several tickets, a problem with one ticket no longer undoes the others, and tickets that have the status or priority already are left alone and reported as unchanged.

## Review summary
Review run: in-session reviewer subagent. No fault in the production code. Findings:
- The test "is read when the turn of the ticket comes" could not fail: fixed (it now checks the counts), and seen red with the comparison moved to the first lookup.
- That both lookups run inside a savepoint was not tested: fixed in the unit test.
- Wording for custom statuses, and the list of differences in the header: fixed (header, docs).
- `docsIndex.json` not rebuilt: left, see Deviations.

## Checks
| check | result |
|---|---|
| Integration on real Postgres: the new `ticketBulkAssistant`, and `ticketBulkFields`, `ticketBulkAuditPerOrg`, `aiToolsTicketOpsWritesSiteScope` | 4 files, 45 tests passed on the last commit |
| Unit: `aiToolsTicketBulk`, all `aiToolsTicketing*`, `aiToolSchemas.ticketOps` | 16 files, 367 tests passed on the last commit |
| All contract tests (`npx vitest run contract`) | 296 files, 9716 tests passed, 3 skipped. Run before the last two commits, which change only a call and the name of the new test and one comment |
| API typecheck, first half (`tsconfig.src.json`) | passed, with the heap size that CI sets; with the default size it ran out of memory |
| API typecheck, second half (`tsconfig.tests.json`) | found one error in the new test; fixed, then passed inside `pnpm pre-pr` |
| `pnpm pre-pr`, complete, on the last commit | 68 passed, 0 failed, 0 skipped (with the typecheck of api, docs, web and shared) |

## Seen red
- Integration, old code: 13 of 14 red. Failed statement (6), queue jobs (2) and failed lookup (1): the whole request rejected with the forced database error. Ids sent twice: `updated: 4` instead of 3. Opposite orders: `deadlock detected`. Unchanged priority and status: counted as updated.
- The 14th (value read when the turn comes) was green on the old code; it guards the new second lookup and was seen red by a mutation (6 updated instead of at most 4).
- Unit, new tests on the old code: 6 of 16 red, among them all three new ones.
- `integration-suites.test.mjs` was red for the first name of the new test (`aiTools*` is the AI suite, the test uses a source of the ticket suite); renamed to `ticket*`.
- `aiTools.descriptionBudget.contract.test.ts` was red for my first description text (over 160 characters); shortened.

## Not verified
- A live model that calls the action; the browser steps above.
- The whole API unit suite and the whole integration suite: left to CI.
- No Playwright spec uses this action; none was changed or run.

Refused calls: none.

## Pull request text

Title: `fix(ai): the assistant changes many tickets by the same rules as the ticket list`

```markdown
Refs #14905

`manage_tickets` `bulk_update` now works by the three rules of `POST /tickets/bulk`:

1. **Each ticket in its own savepoint**, the lookup too. A statement that fails for one ticket counts it as `failed`, takes back only that ticket with its outbox rows and queue jobs, and the others stay changed.
2. **One fixed order**: by id in lower case, each once. Two calls for the same tickets lock their rows in the same order. `total` counts the same ids.
3. **Unchanged is not updated**: a ticket that has the status or priority already is `skipped` with `UNCHANGED` and not written.

As before: one organization for a batch, at most 50 ids, `resolved` refused, no delete, category or type, and the assignee is checked before the first write. Assigning the person who is assigned already is written again, as the route does it.

Every ticket is looked up before the first write (the one-organization rule) and again when its turn comes, inside its savepoint. The tool's description, the file header and the docs page say what is true now. The route and `ticketService.ts` are not changed.

## Evidence
- New `ticketBulkAssistant.integration.test.ts` (14 tests, real Postgres) with `ticketBulkFields`, `ticketBulkAuditPerOrg` and `aiToolsTicketOpsWritesSiteScope`: 4 files, 45 tests passed. 13 of the 14 new tests were seen red first (a request rejected as a whole, a deadlock, ids counted twice, unchanged values counted as updated), the last one by a mutation.
- Unit tests of the tool: 16 files, 367 tests passed.
- `npx vitest run contract`: 296 files, 9716 tests passed, 3 skipped.
- `pnpm pre-pr`: 68 passed, 0 failed, with the API typecheck.

## Not verified
- A live model calling the action.
- The whole API unit and integration suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
