# Handoff: wave F3 (#14889), the ticket queue on the shared filter bar

PR: #15141, https://github.com/LanternOps/breeze/pull/15141
Branch: `feature/14884-shared-ui-parts/wave-14889`

## Release note
Ticket filters stay when you reload or share the link.

## Before and after
| | Before | After |
|---|---|---|
| Fields | selects: priority, category, type (one value), assignee | conditions: priority, type (one or several), category, assignee, imported, wants a person, unread replies, waiting for technician |
| Quick filters | five checkboxes, Show merged among them | Unread replies, Waiting for technician, Wants a person, Imported only; Show merged is a toggle at the end of the bar |
| Chips | none | one for each condition, with an editor, a remove button and the reason when it cannot be sent |
| Kept over a reload | type, sort, site and the checkboxes | also priority, category, assignee, search and the queue tab |
| Clear | not the search | the filter and the search |

The request for the same filter is the same as before; the PR body has one line for each condition.

## Every link form and its test
| Link | Test |
|---|---|
| `#type=<type>` | `ticketsPageHash.test.ts`: translates type=…; `Sidebar.tickettypes.test.tsx`: lights Incidents for #type=incident and for the filter it becomes |
| `#<number>`, `#<id>` | `TicketsPage.focus.test.tsx`: opens by number and by id |
| `#<ticket>&comment=<id>` | `TicketsPage.focus.test.tsx`: scrolls to the comment; a reply toast link opens the ticket at the comment |
| `/tickets/<id>` | `TicketsPage.focus.test.tsx`: renders the same focus view for the route id |
| `#site=<id>`, malformed, empty | `TicketsPage.site.test.tsx`; `ticketsPageHash.test.ts`: site key |
| `#sort=<sort>` | `ticketsPageHash.test.ts`: reads sort=…, and writes it back |
| `#merged=1` | `ticketsPageHash.test.ts`: reads merged=1 |
| `#imported=1`, `#wantsPerson=1`, `#unreadReplies=1`, `#waitingForTechnician=1` | `ticketsPageHash.test.ts`: translates …=1, and takes 0 for off |
| `#queue=<tab>` (new) | `TicketsPage.filterBar.test.tsx`: #queue=… opens that tab with one request |

## The six points of the later note
Each has a test in `TicketsPage.filterBar.test.tsx`.
1. Names: the page reads categories and users itself, and again when the header mounts it for another organization. It takes no list from `useOrgStore`. An id without a name yet says so.
2. One bar component; text typed before the permissions arrive stays.
3. The error goes when the same filter is read again.
4. **Was a gap, fixed:** a linked ticket (by number) opens also when the list failed or the permissions are not known. When the look-up fails too, the page shows the error with Retry, not "not in this view".
5. A refusal hides the rows, never the bar.
6. **Was a gap, fixed:** the counts on the tabs are of the whole tab, so they are hidden while a filter or a search is set.

`FilterBar.tsx` and `filterGroup.ts` were not touched. No file was taken from the alerts branch.

## Review (in-session reviewer subagent)
Nine findings. Fixed, each with a test unless noted: Esc after a ticket link lost the filter of the board; a tab the page had left came back with a later link; an Archived or Review link that could not be checked showed nothing or the wrong queue; "View in Closed" then Back had no test; a French text (no test).
Left, with the reason:
- `queue=` and `sort=` values nobody knows are ignored (as `sort` always was); `filters=` beside an old key wins (shared translation).
- Add filter offers a type or priority that is already set and replaces it with the first value at once (shared bar).
- Clicking the sidebar type that is already on adds a history entry, because the address is now in its long form.
- Back to an entry without `queue=` keeps the tab, as before, and writes it into that entry.
- The new guard looks for the search box and the list in one file; it would not have found `TicketQueueFilters.tsx`, which had only the box.

## Checks
Last code change first, then these runs (web tests in two shards each):

| Check | Result |
|---|---|
| `vitest run src/components/tickets src/components/layout/Sidebar src/components/layout/replyToast src/lib/siteLinks` | 85 files, 1619 tests passed |
| `vitest run src/lib/i18n src/locales src/lib/__tests__ src/components/devices/pageFilterFieldLabels` | 103 files, 1890 passed, 1 todo |
| `vitest run src/components/shared` (before the last fixes, which touch only the tickets folder and one French text) | 94 files, 1161 tests passed |
| `apps/api`: `vitest run contract` (before the last fixes; nothing in `apps/api` changed) | 9479 passed, 3 skipped, 1 timed out while other checks ran beside it: `aiModelRegistry.contract.test.ts`; that file alone afterwards: 9 passed |
| `eslint src` | clean |
| `astro check` | 0 errors |
| `pnpm pre-pr` | 58 passed, 0 failed, 0 skipped |
| `e2e-tests`: `tsc --noEmit` | no error in the two changed files; 3 errors in files this change does not touch |

Seen red first: the hash and sidebar tests against the old code; the guard against an empty baseline; the tests for points 4 and 6 and for the review findings before their fixes. "View in Closed" was checked by taking the fix out. Most tests in `TicketsPage.filterBar.test.tsx` were written together with the page and were not each seen red.

## Not verified
- Playwright specs: adapted (`ticket-import.spec.ts`, page object) and type checked, not run.
- Browser: seen only against made-up API answers (1366 and 390 px, English, light). Not seen: a ticket with its detail loaded, the Review and Archived tabs, dark mode, other languages.
- The whole web suite, the whole API unit suite and the integration suites are left to CI.

## For whoever merges, and the next wave
- **#15136 was still open at the last push.** When it is merged first, merge `origin/main` here and delete `components/alerts/AlertList.tsx` from `baselines/no-handwritten-list-search.txt` if the guard calls it stale. A trial merge with that branch had no conflict; the tests were not run on it.
- `useTicketQueueHash.ts` is the one place that writes the ticket hash. `ticketFilterQuery.ts` has the one rule (`ticketFilterSupports`) for the bar and the list. A new field goes into the catalog, `isSendable` and `ticketListQuery`.
- Status and device are still not offered (finding F5 in `docs/testing/ui-coherence/tickets/tickets.md`); the endpoint takes both.
- `TicketsPage.tsx` is still far above the size guideline, though smaller than before.

## Decisions for the owner
1. An assignee filter and then My tickets or Unassigned: the list is held with "Tab already filters by assignee". Before, the filter was silently left out. The alternative is to drop the condition on the tab change.
2. `type=` or yes/no values nobody can read hold the list; they were ignored before.
3. Advanced is not offered, because the endpoint takes one flat list.
4. A sidebar link or a ticket link replaces the address, so the filter goes with it. From a ticket link, going back restores the queue as it was left, but not the ticked rows.
5. The counts on the tabs are hidden under a filter or a search. The alternative needs counts from the API for the filter.
6. A category no longer in use has its name on a chip but cannot be chosen.

## Refused calls
None.
