# Handoff: the portal shows the resolution note of a resolved request

PR #15391, https://github.com/LanternOps/breeze/pull/15391, branch `feat/portal-resolution-note`, base `main`. Not merged. No issue closed.

The premise held on all four points.

## Release note line

- **Customer portal:** a resolved or closed request now shows the technician's resolution note, above the conversation. Notes written before the upgrade are not shown. Not seen in a browser with a real sign-in and a real API; seen with fixture data at 390 px and 1280 px.

## Every writer of `tickets.resolution_note`

"E-mailed" means the default resolved e-mail carries the note, when the ticket has a requester address and the partner's own template still uses `{{resolution_note}}`.

| Writer | Who writes | E-mailed to the requester today | Flag becomes |
|---|---|---|---|
| `POST /tickets/:id/status`, web resolve form | Technician; the label says "visible to requester" | Yes | true (blank: false) |
| Same route, mobile app | Technician; the field does not say it | Yes | true |
| Same route, `aiDraftId` on an already resolved ticket | Technician, same web form, AI draft possibly edited | No: this path sends no e-mail | true, as the brief asks for the path that changes a resolved ticket's note; blank: false |
| `manage_tickets` `update_status` (`services/aiToolsTicketing.ts`) | AI assistant | Yes | true |
| `POST /partner-api/tickets/:id/status` | Integration | Yes | true |
| `POST /ai/sessions/:id/ticket` (`routes/ai.ts`) | Technician, ticket created from an AI chat; the label says only "Resolution" | **No**: the new ticket has no requester address | **false** (`resolutionNoteStaffOnly`) |
| Ticket import (`services/ticketImport/importWriter.ts`) | Source helpdesk | No: an import sends nothing | **false** |
| Ticket merge (`services/ticketMerge/execute.ts`) | System text "Merged into ..." | No resolved e-mail | **false**, also when the source had a visible note |

No other code, job, extension or migration writes the column. The flag stays false for these writers, because the note is not e-mailed and its author was not told: the ticket created from an AI chat, the import and the merge.

A reopening writes no note but sets the flag to false. The note stays for staff.

## Mobile app

`apps/mobile/src/screens/tickets/TicketDetailScreen.tsx` has the field. Its placeholder is "Resolution note (required to resolve)" and its accessibility label "Resolution note". It does **not** say that the requester sees it. Not changed.

## Checks

| Check | Result |
|---|---|
| Integration: ticket, portal, import, merge, export, cascade, erasure, org merge | 225 files, 2430 passed |
| `portalResolutionNote` + `portalTicketMerge`, again after the last test change | 2 files, 20 passed |
| RLS coverage contract | 117 passed |
| `pnpm db:check-drift` | passed |
| `npx vitest run contract` (API) | 290 files, 9574 passed, 3 skipped |
| API unit: ticket, portal, merge, import, AI route, tenant, migration | 499 files, 10539 passed |
| Portal suite, complete | 160 files, 1827 passed |
| `pnpm pre-pr` | 58 passed, **1 failed**: `typecheck @breeze/api` was killed for lack of memory |
| API typecheck in parts | source half passed; the 7 changed test files passed; the complete test half was killed again |
| `astro check` (portal, docs), eslint on the changed API files | passed, inside `pre-pr` |
| Chromium, fixture API, 390 px and 1280 px | no sideways scroll; `<script>` shown as text, not run; no block without a note |

The integration, contract and portal suites ran before the last two merges of `main`, the API unit suites and `pre-pr` before the last one, which changed `apps/web` only.

## Seen red

- 18 API unit tests and 1 portal test, before the implementation, each on the missing flag, key or block.
- The database tests were written after the code. With the portal's flag check, the merge's false, the reopening's false and the import exception taken out, 6 failed on the expected assertions; all passed with them back.

## Review

Review run: in-session reviewer subagent. No blocking finding. Fixed: a test and a code comment for the reader whose request was merged into this one; the docs index regenerated. Accepted: the points under "Decisions for the owner".

## Refused calls

None from GitHub.

## Not verified

- The complete API unit and web suites and the test half of the API typecheck: left to CI. CI results were not waited for.
- The page against a real API and a real sign-in in a browser.
- The mobile app was read, not run.

## Notes on the brief

- The portal's ticket pages have no translations: their text is written in English in the components. The heading "Resolution" follows that, so no locale file changed.
- On a resolved ticket, a status call with a note but without a draft does not store the note. This was so before, and it was not changed.

## Decisions for the owner

1. **Reopening clears the flag.** The brief asks only that the note is not returned after a reopening. Without clearing it, reopen and then close directly would show the note of the earlier resolution. Taken: clear it.
2. **A requester whose ticket was merged into this one** reads the kept ticket's note, as they read its public replies. The e-mail went only to the kept ticket's requester. Taken: the brief's rule as written.
3. **A resolved ticket without a requester address** gets no e-mail, but its note is still visible if a portal user can open the ticket. The rule was applied per writer, not per ticket. The same holds when a partner's own e-mail template leaves the note out.
4. **The assistant and the partner API** set the flag to true because their notes are e-mailed today. Neither the tool description nor the API guide says that the requester sees the note. The tool also calls its resolution draft "internal resolution note". Consider changing those texts, and the mobile placeholder.
5. **Staff and assistant answers that return a whole ticket row** now carry `resolutionNotePortalVisible`. No tool definition changed.
