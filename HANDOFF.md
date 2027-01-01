| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Integrations, PSA tab: connections | `PsaConnectionList.tsx`: own search box and own table | fixed | `ObjectList` + `FilterBar`; search, status filter, sort, columns and page in the address. With more connections than the API sends at once it says so and offers no sort. |
| 2 | Integrations, PSA tab: alert tickets | `PsaTicketList.tsx`: own search box and table, dates formatted in the component | fixed | Server-paged `ObjectList`, status filter asked from the server, shared `formatDate`. The search covers the page on screen and is labelled so; a real search or sort over all tickets needs the API. |
| 3 | Partner overview | `PartnerDashboard.tsx`: own search box over the customers | fixed | Shared `SearchBox`; the address keys (`q`, `sort`) are the same as before. |
| 4 | Service deliverables (organization record, contract) | `DeliverableTable.tsx`: own ticks | fixed | `useListSelection` + `BulkBar`, Shift range, select all. |

Branch: `fix/small-lists-shared`. **No pull request was opened, as asked**; its title and text are below.

## What was asked for and where it stands

- Four findings: all four fixed. None was fixed already, none was left out.
- Baseline lines: removed from `no-handwritten-list-search.txt` (3), `no-locale-date-time.txt` (1) and `no-new-handwritten-selection.txt` (1). Each guard was seen red first, naming exactly these files.
- Requests, offered actions and incoming links written down first: `psa/psaLists.contract.test.tsx`, 14 tests, green on the old code and green now. The partner and deliverables pages already had such tests; they were green before the change.
- One reviewer subagent: run, see below.
- `origin/main` merged before the last push.

## Deviations

1. **Ticket page size.** It was fixed at 25; it is now the person's own choice, like every shared list (50 when nothing is chosen). The request is otherwise the same. The server gives 100 at most, so 200 a page is read as two requests.
2. **The ticket search is not in the address.** The server takes no search, so it covers the page on screen only. The list's own search goes back to page 1 on each change, which would leave the page that is being searched.
3. **The partner search uses `SearchBox`, not the whole `FilterBar`.** There are no fields to filter on, so the bar would show an empty "Add filter".
4. **Reschedule asks in a window** that names the deliverables and takes the date. Before, the date field stood in the hand-written bar. The requests are the same.
5. **Write controls of the deliverables table** (ticks, edit, deactivate, the portal switch) are offered with `contracts:write`, the permission that their routes ask for.
6. **Files outside the list in the brief:** `PsaConnectionsPage.tsx` (hands on the total, page history), `PsaTickets.tsx` (deleted, now part of `PsaTicketList.tsx`), `IntegrationsPage.tsx` (an address `#psa&…` opens the PSA tab), `RescheduleDeliverablesDialog.tsx` (new), two test lists that register filter fields and locale keys, and one docs page.

## Pages to look at in a browser

1. `/integrations#psa`: search "zen", add the filter Status; the address changes and a reload shows the same. Open the row menu: Import companies, Pause or Resume, Delete.
2. The same page with more than 50 connections: the note "Showing the first … of …", and no sort arrows.
3. `/integrations#psa`, alert tickets with more than one page: the search is called "Search this page"; go to page 2, open another tab of Integrations, press Back: page 2 is open again.
4. A ticket number with an `https` address opens the PSA in a new tab; "View alert" opens the alert.
5. `/partner#q=<part of a name>`: the cards are narrowed, the search box shows the text.
6. Organization record, tab Service: tick one, Shift-click another, "Reschedule selected": the window lists the names. While it is being sent, Cancel and Escape do nothing. "Move to contract…" works as before.
7. The same tab with a role that may only read contracts: no ticks, no edit or deactivate, the portal switch is off limits but readable.

## Review summary

Review run: in-session reviewer subagent. Six findings:

- Fixed, each with a test seen red first: Cancel during a reschedule did not stop it (the window now stays until it is done); a late answer of a former move closed the next window; Move went by the contract a row had when it was ticked.
- Ticket search not in the address: kept, see deviation 2; a wrong comment was corrected.
- A re-read of the tickets is skipped when it is asked for while a page is loading or the list shows an error: this is how the shared `useListData` works for every list. Left, see "What the next waves must know".
- The sixth is the private note below.
- Test gaps closed: both lists inside the real PSA tab keep the tab and each other in the address.

## Checks

| check | result |
|---|---|
| Changed folders, `contracts`, `organizations/record`, `integrations`, `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and all 200 web tests that read the source from disk | 485 of 3,321 web test files ran, all passed: 8,727 tests passed, 1 todo |
| Web typecheck (`tsc --noEmit`) | no error |
| Docs search for renamed controls | `features/psa-integrations.mdx` changed (actions are in the row menu) |
| Browser, dev server with a stub API, 390, 1024 and 1280 px: both PSA pages, partner overview, organization record tab Service | no page is wider than the window; row actions visible |
| `pnpm pre-pr`, complete, after the last code change (with eslint and `astro check` of the web app) | 62 passed, 0 failed, 0 skipped |

Seen red: the three guards; the address `#psa&…` (the page fell back to Overview); the three review fixes; the two guards on filter factories and on stale locale keys. The adapted tests of the old tables failed on the new markup, as expected.

Refused calls: none.

## Not verified

- No run against a real API or a real PSA; the browser check used made-up answers.
- The whole web suite and the API suites: left to CI. Nothing under `apps/api` or `packages/` was changed.
- Playwright: no spec uses these controls, so none was changed; none was run.
- Translations were not read by native speakers.

## Decisions for the owner

1. Ticket page size follows the person's choice (50 by default) in place of 25. Keep?
2. Should `GET /psa/tickets` take a search and an order, and `GET /psa/connections` a page from this list? Then the "this page" search and the note about the first connections can go.

## What the next waves must know

- In `useListData`, a changed `refreshToken` is used up when it arrives during a load or an error; a page that must not miss one has to wait for it. A change there touches every shared list.
- A list inside a tab of Integrations can keep its state behind the tab's key (`#psa&…`); `parseHashValue` needs a line for each such tab.
- A new filter bar needs an exported `…FilterFields(t)` factory that is listed in `pageFilterFieldLabels.test.tsx`.
- Ticked rows are kept as they were when ticked; read the current rows before acting on their fields.

One private note for the orchestrator: look at `apps/web/src/components/contracts/ContractDeliverablesSection.tsx` and `apps/web/src/components/deliverables/OccurrenceDrawer.tsx`.

## Release note

The PSA connections, the PSA alert tickets and the service deliverables now work like every other list: search, filters, columns and pages stay in the address, and several deliverables can be ticked with Shift. Rescheduling several deliverables now names them before it changes their due dates.

## Pull request text

Title: `fix(web): PSA lists, partner search and deliverables use the shared list parts`

```markdown
## Summary

- PSA connections and PSA alert tickets use `ObjectList` with `FilterBar`: search, status filter, columns and pages like every other list, cards on a phone, state in the address.
- The organization search on the partner overview is the shared search box; its address is unchanged.
- Service deliverables use `useListSelection` with the shared bulk bar. Rescheduling several asks in a window that names them.
- A list never offers an order, or a search that looks complete, over rows that are only a part: the connections say how many are shown, the ticket search is called "Search this page".
- `/integrations#psa&…` opens the PSA tab, so a reload and Back keep the lists as they were.

The ticket list now uses the person's page size (50 by default) where it always asked for 25. No other request changed.

## Linked Issues

Refs #14987, #14905

The four small lists named in this PR; the other parts of these issues are not in it.

## Merge Danger

**Door:** two-way

**Blast radius:** the PSA tab, the partner overview's search, the deliverables table

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## UI statement (ui-coherence, section 6)

- Page type: lists inside existing pages; no new page.
- Shared parts: `ObjectList`, `FilterBar`, `SearchBox`, `useListSelection`, `BulkBar`, `SelectPageBox`, `SelectRowBox`, `Dialog`, `EmptyState`, `NoMatchState`, `MissingValue`, `formatDate`.
- Hand-written parts added: 0 tables, 0 overlays, 0 tab strips, 0 search boxes, 0 formatters. Removed: 2 tables, 3 search boxes, 1 selection, 1 date formatter. Five baseline lines are gone.
- New nouns: none.

## Testing

- [x] Added new tests
- [x] Manual testing (described below)

- Requests, offered actions and links of the PSA lists were pinned first: 14 tests, green on the old code and now.
- 485 web test files: the changed folders, `contracts`, `organizations/record`, `integrations`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads the source from disk. 8,727 passed, 1 todo.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (with eslint and `astro check`).
- Browser at 390, 1024 and 1280 px against a stub API: PSA pages, partner overview, organization record tab Service. No page is wider than the window, row actions stay visible.

### Not verified

- No run against a real API or a real PSA.
- The whole web suite and the API suites are left to CI; nothing under `apps/api` or `packages/` changed.
- Playwright was not run; no spec uses the changed controls.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI statement for a changed list: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCuFsoKv586PFPZApB
```

## Round 2

Branch `fix/small-lists-shared`, on top of round 1. `main` was not merged. No pull request was opened.

| point | result | what changed | seen red first |
|---|---|---|---|
| 1. Open window, another organization or contract | fixed | One question is open at a time and it holds the organization and contract it was opened for. It closes in the same render in which either changes, and does not come back when the person returns. A deliverable that is gone after the list was read again leaves the window; with none left the window closes. Both windows. | 8 tests (4 for each window): the window stayed open, or still held the former rows |
| 2. Move while it is being sent | fixed | Cancel, Escape and a click outside do nothing until the answer is there; after a refusal the window can be left again. | the window closed; the test then reads the second request, which holds the second deliverable only |
| 3. Part of a reschedule refused | fixed | Each occurrence keeps the deliverable it belongs to. Only deliverables whose due date was moved are unticked; refused ones and ones without an open occurrence stay ticked. | 3 tests: nothing was ticked any more; one of them has the answers in another order than the request |
| 4. Import companies | fixed | Offered with `organizations:write`, `sites:write`, a partner or system sign-in, and the right to manage for all organizations, whoever owns the connection. Otherwise it is not there, also not as an action that is off. Not known yet counts as no. | 4 tests: the action was there |
| 5. "x of y match" | fixed | Shown only for the page whose rows are on screen: not while the next page is read, not over an error. | the sentence stayed while page 2 was being read |
| 6. Readers of a contract | fixed | `ContractDeliverablesSection`: Move here, Apply template and Add with `contracts:write`. `OccurrenceDrawer`: deliver, waive, reopen, reschedule, remove evidence and link a document with `contracts:write`; upload a file with `documents:write` as well; link a signed agreement with `agreements:read` as well. Evidence, notes and the checklist stay readable. | 7 tests: the controls were there |
| 7. `features/psa-integrations.mdx` | fixed | The first 50 connections when there are more, the order off then; which actions depend on what the person may do. | text only |

### Needs the API

- **The oldest open occurrence** for a reschedule is looked for among the newest 100 that the server answers for a deliverable, as before. An older open one beyond these is not found. The server would have to answer the oldest open one itself.
- The ticket search stays on the page on screen and out of the address (deviation 2 of round 1).

### Deviations and things to know

- **"Move deliverables here from…"** (`MoveHereDialog`) got the same rule as point 2: it shares the code that sends the move. It has its own test.
- **Shared list:** `ListToolbarApi` has one new field, `rowsSettled`: the rows shown are the answer to what is asked for now, the page included. `rowsCurrent` does not say that, because it stays true while only the page changes. Nothing else of the shared list changed.
- One test of round 1 ("a late answer for the former move leaves the next window open") went away: a move can no longer be left while it is being sent.
- The pinned contract test changed in one place, because of point 4: on a connection of all organizations that the person may not change, Import companies is no longer listed among the actions that are shown but off.
- Linking a document asks for `contracts:write` only, which is what its route asks for. The picker reads the document library, whose own route asks for `documents:read`; without it the picker says that the library could not be loaded, as before.
- Left: the **edit** window of a deliverable also stays open when the organization or contract changes. It holds typed text, so closing it is a decision of its own.

### Decision for the owner

Should the edit window of a deliverable close too when the organization or contract changes, or ask first because of the typed text?

### To look at in a browser

1. Organization record, tab Service: reschedule two deliverables of which one has no open occurrence. That one stays ticked, and the message counts it.
2. The same tab and a contract with a role that may only read contracts: no Add, Apply template or Move here; in the drawer no action and no upload, the evidence is still listed.
3. PSA tab as a partner user with selected organizations: Edit, Pause and Delete on a connection of one organization, no Import companies.
4. Alert tickets with a search on page 1, then the next page: the sentence goes and comes back with the new page's count.

### Checks

| check | result |
|---|---|
| `src/components/{deliverables,contracts,psa,integrations,organizations}` (168 test files), every web test that reads the source from disk, and `src/components/shared` because of the new field | 475 files, all passed: 8,663 tests passed, 1 todo |
| Web type check | no error |
| `pnpm pre-pr`, complete, after the last code change (with eslint and `astro check`) | 62 passed, 0 failed, 0 skipped |

Not verified: the changes of this round were not looked at in a browser, and not run against a real API. The whole web suite and the API suites are left to CI. Playwright was not run.

### Pull request text (replaces the one of round 1)

Title: `fix(web): PSA lists, partner search and deliverables use the shared list parts`

```markdown
## Summary

- PSA connections and PSA alert tickets use `ObjectList` with `FilterBar`: search, status filter, columns and pages like every other list, cards on a phone, state in the address.
- The organization search on the partner overview is the shared search box; its address is unchanged.
- Service deliverables use `useListSelection` with the shared bulk bar. Rescheduling several asks in a window that names them, and unticks only those whose due date was moved.
- An open reschedule or move window belongs to the organization and contract it was opened for: it closes with them, drops deliverables that are gone, and cannot be left while it is being sent.
- Company import, the deliverables section of a contract and the occurrence drawer offer each change with the permissions that its route asks for.
- A list never offers an order, or a search that looks complete, over rows that are only a part: the connections say how many are shown, the ticket search is called "Search this page".
- `/integrations#psa&…` opens the PSA tab, so a reload and Back keep the lists as they were.

The ticket list now uses the person's page size (50 by default) where it always asked for 25. No other request changed.

## Linked Issues

Refs #14987, #14905

The four small lists named in this PR; the other parts of these issues are not in it.

## Merge Danger

**Door:** two-way

**Blast radius:** the PSA tab, the partner overview's search, the deliverables table, its windows and the occurrence drawer

## Type of Change

- [x] Bug fix
- [ ] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## UI statement (ui-coherence, section 6)

- Page type: lists inside existing pages; no new page.
- Shared parts: `ObjectList`, `FilterBar`, `SearchBox`, `useListSelection`, `BulkBar`, `SelectPageBox`, `SelectRowBox`, `Dialog`, `EmptyState`, `NoMatchState`, `MissingValue`, `formatDate`.
- Hand-written parts added: 0 tables, 0 overlays, 0 tab strips, 0 search boxes, 0 formatters. Removed: 2 tables, 3 search boxes, 1 selection, 1 date formatter. Five baseline lines are gone.
- New nouns: none.

## Testing

- [x] Added new tests
- [x] Manual testing (described below)

- Requests, offered actions and links of the PSA lists were pinned first: 14 tests, green on the old code. One expectation was then changed on purpose: company import is not shown to people who may not import.
- 475 web test files: `components/{deliverables,contracts,psa,integrations,organizations,shared}` and every test that reads the source from disk. 8,663 passed, 1 todo. `lib/i18n`, `locales` and `lib/__tests__` ran completely before the last round of changes, which changed no locale text.
- `pnpm pre-pr`: 62 passed, 0 failed, 0 skipped (with eslint and `astro check`).
- Browser at 390, 1024 and 1280 px against a stub API, before the last round of changes: PSA pages, partner overview, organization record tab Service. No page is wider than the window, row actions stay visible.

### Not verified

- The last round (windows of the deliverables, permissions, import) was not looked at in a browser.
- No run against a real API or a real PSA.
- The whole web suite and the API suites are left to CI; nothing under `apps/api` or `packages/` changed.
- Playwright was not run; no spec uses the changed controls.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI statement for a changed list: see above

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
