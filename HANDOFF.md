# Handoff: tickets, the same actions in each list, search words, email review

Work branch: `fix/tickets-found-and-reviewed`, on top of `fix/shared-parts-joined-16`.

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | /tickets, Review queue | S8, "Nothing to review" while emails wait | fixed | `InboundReviewQueue.tsx`: shared `ListPager`; an empty page past the end steps back to the last page that exists. |
| 2 | /tickets, Review queue | S8, no way to the new ticket | fixed | The message has **Open ticket** (only with `tickets:read`). Its number needs the API: the convert route returns the ticket's id, not its number. |
| 3 | /tickets | S11, row actions | fixed | It had the actions; they now come from the one builder `ticketRowActions.ts`. Selection was there already. |
| 4 | device, Tickets tab | S11, row actions | fixed | Reply, Resolve and the link to the organization are new beside Open, Assign to me and Delete. |
| 5 | device, Tickets tab | S11, selection of many | left | Left, as the brief decides. |
| 6 | organization, Tickets tab | S11, row actions | left | The file belongs to somebody else. The exact lines are below. |
| 7 | organization, Tickets tab | S11, selection of many | left | Same file; the lines below give the row menu only. |
| 8 | /tickets | S16, the box does not say what it searches | fixed | "Search by number or subject", the words of the pickers, in 8 locales. |
| 9 | organization, Tickets tab | S16, the same box | fixed | The tab draws the same `TicketFilterBar.tsx`, which reads the same key. |
| 10 | email about a declined agreement, /agreements/signed | S17, opens a list without it | fixed | `agreementOutcomeNotify.ts`: `#status=closed`, button "View closed agreements". The email about a signed one is as before. |
| 11 | search box of Breeze | S17, "awaiting signature" opens the signed ones | fixed | `palettePages.ts`: new entry "Awaiting signature" with `#status=pending`; the word left the entry "Signed agreements". |
| 12 | /tickets, queue and Archived | S-short 2, due date not shown in its sort | fixed | `TicketRowSummary.tsx`: "Due <date>" or "No due date" while that sort is chosen. |
| 13 | organization, Tickets tab | S-short 2, the same rows and the same sort | left | It needs one wrapper in the file that belongs to somebody else; it is in the lines below. |
| 14 | /tickets | S-short 3, page not in the address | fixed | `ticketsPageHash.ts`, `useTicketQueueHash.ts`: `page=` and `size=`. |
| 15 | organization, Tickets tab | S-short 3 | was fixed already | `OrgTicketsTab.tsx:94` reads and writes `tickets.page`. |

## Pull request

None opened, as the brief says; the orchestrator opens it. Title and text are under "Pull request text".

## What was asked and where it stands

- Email review steps back to a page with emails, and links to the new ticket: done.
- One builder of row actions for the queue and the device's tab: done. The organization's tab: lines below.
- Words of the search box: done.
- Declined agreement email and palette entry: done.
- Due date in the row while sorted by it: done for /tickets.
- Page of the queue in the address: done.

## The lines for `components/organizations/record/OrgTicketsTab.tsx`

I applied these lines for a trial and took them out again: the web typecheck found no error, the 31 existing tests of the tab passed, and one scratch test saw the due date, Reply as a link, Assign to me and Delete with its question. `asked` is already a name in that file (its search), so the ticket to delete is `toDelete`.

Imports (the first replaces the present import of `TicketSummary`):

```tsx
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { ticketDisplayNumber, type TicketSummary } from '../../tickets/ticketConfig';
import { useTicketRowActions } from '../../tickets/ticketRowActions';
import { assignTicketToMe, deleteTicket } from '../../tickets/ticketRowRequests';
import { SortedByDueDate } from '../../tickets/TicketRowSummary';
```

Before `const newTicketHref`:

```tsx
  const { t: tTickets } = useTranslation('tickets');
  const rowActions = useTicketRowActions();
  const [toDelete, setToDelete] = useState<TicketSummary | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(new Set());
  const assignMe = async (ticket: TicketSummary) => {
    if (await assignTicketToMe(ticket, tTickets, { send: orgFetch })) void load();
  };
  const remove = async (ticket: TicketSummary) => {
    setDeletingIds((ids) => new Set(ids).add(ticket.id));
    const result = await deleteTicket(ticket, tTickets, orgFetch);
    setDeletingIds((ids) => new Set([...ids].filter((id) => id !== ticket.id)));
    // Not confirmed, it may be gone all the same.
    if (result !== 'signedOut') void load();
  };
```

Around and on the list (`SortedByDueDate` closes S-short 2 there):

```tsx
          <SortedByDueDate.Provider value={sort === 'due'}>
            <TicketQueueList
              rowActions={(ticket) => rowActions(ticket, {
                testIdPrefix: 'org-ticket',
                on: 'org',
                deletingIds,
                onAssignToMe: (row) => void assignMe(row),
                onAskDelete: setToDelete,
              })}
              /* … the props it has now … */
            />
          </SortedByDueDate.Provider>
```

Before the last `</div>` of the component:

```tsx
      <ConfirmDialog
        open={toDelete !== null}
        onClose={() => setToDelete(null)}
        onConfirm={() => { if (toDelete) void remove(toDelete); setToDelete(null); }}
        title={tTickets('ticketsPage.rowDeleteDialog.title', { number: toDelete ? ticketDisplayNumber(toDelete) : '' })}
        message={tTickets('ticketsPage.rowDeleteDialog.message', { subject: toDelete?.subject ?? '' })}
        confirmLabel={tTickets('ticketWorkbench.deleteDialog.confirm')}
        confirmTestId="org-ticket-delete-confirm"
      />
```

`load()` shows the loading state while it reads again. Whoever takes this should look whether the keyboard focus survives that; the device's tab writes the change into its rows for this reason.

## Gaps in shared parts

None that stopped this work. One in the API: `POST /email-inbound/:id/convert` (`routes/ticketConfig.ts`) returns no ticket number. With the number in its answer, the message could say "Ticket <number> created from email".

## Deviations

1. Files outside "Yours":
   - `apps/api/src/data/docsIndex.json` is generated from the docs; I rebuilt it with `npx tsx scripts/build-docs-index.ts`, because a test compares the two.
   - `apps/web/src/lib/paletteEntries.test.ts` walks every palette address. It did not know that /agreements/signed reads `#status=`, and failed on the new entry. It now reads the views from the page's own list.
   - `apps/docs/src/content/docs/features/ticketing.mdx`: two sentences that had become wrong.
2. The link to the ticket's page has a new form, `/tickets/<id>#do=reply` and `#do=resolve`. Reply and Resolve of the device's tab need it. It is used once and then leaves the address.
3. The page size is in the address too (`size=`), because a page number means nothing without it.
4. `TicketQueueList.tsx` needed no change.

## Checks

| check | result |
|---|---|
| Web: `components/tickets`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, the organization's Tickets tab, palette, and every web test that reads the source from disk | 423 files of 423 ran: 422 passed, 1 failed (8510 tests passed, 1 failed, 1 todo). The failure was `paletteEntries.test.ts`, deviation 1. |
| Web: `src/lib/palette*` after that fix (test file only, no product code changed after the run above) | 5 files of 5, 256 tests passed |
| API: `agreementOutcomeNotify.test.ts`, `aiToolsDocs.test.ts` | 2 files of 2, 67 tests passed |
| API: `npx vitest run contract` | 296 files of 296, 9716 tests passed, 3 skipped |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed. The first try of the first half ran out of Node's default heap; with the heap size that `pre-pr` and CI use, both halves pass. |
| `pnpm pre-pr`, complete, after the last code change | 68 passed, 0 failed, 0 skipped; it holds ESLint and typecheck of API and web (`astro check`), docs and shared |
| Docs search for the changed controls | two sentences changed, docs index rebuilt |

Left to CI: the whole API suite, the whole web suite, the integration suites, Playwright.

## Seen red

- Web tests, before the change: 39 failed. Most failed for the missing behaviour. Those of S8 failed first because the new pager's test ids did not exist, so I proved them apart: without the line that steps back, 2 tests fail and the page shows "Nothing to review."; with the stale page instead of the present one, 2 tests fail.
- API: the test of the declined email, 1 failed before the change.
- After the review: 9 tests failed before their fix.

## Review

Review run: in-session reviewer subagent. It found five cases, all of a page number that reached another list, or a ticket kept too long:

1. Back after "View in Closed" put the page of Open on Closed.
2. A view left for the archive or a site kept its page.
3. A link opened while a search waited kept the old page.
4. A letter typed and erased lost the page.
5. A `#do=` link could wait on a ticket that was no longer open.

All five are fixed, each with a test that was red first. Two of its suggested tests were not written: removing the site condition on a page above 1, and a ticket link over a *site* view (only the archive is tested).

## Refused calls

None.

## Not verified

- No browser was used: no layout at 390, 1024 and 1280 px, no look at the wrapped row with a due date.
- The email was not sent; its HTML and text are covered by tests.
- Playwright was not run. I searched the specs for the changed controls and found none that needs a change.
- The translations were not read by native speakers.

## What to look at in a browser

Each at 390, 1024 and 1280 px.

1. **Review queue, last page.** Data: 51 emails that wait. Open /tickets, Review queue, page 2, dismiss the only email. Page 1 must show its 50.
2. **Review queue, new ticket.** Data: one email from an unknown sender. Create a ticket; the message has **Open ticket**, which opens it.
3. **Device, Tickets tab.** Data: a device with an open, a closed and a merged ticket. Open each row menu. Open ticket: Open, Reply, Assign to me, Resolve, the organization, Delete. Closed: no Resolve. Merged: no Reply, Assign, Resolve, Delete.
4. **Reply and Resolve from there.** The ticket's page opens with the reply box ready, or with the resolve question. Reload: nothing opens again.
5. **Permissions.** The same menu as a person who may only read tickets: only links.
6. **Due date sort.** Data: tickets with and without a due date. Choose "Due date" in the queue and in Archived. Every row says "Due …" or "No due date"; at 390 px nothing is pushed sideways. Another sort: the text is gone.
7. **Page in the address.** Data: more than 100 open tickets, or page size 10. Go to page 2, reload, and copy the address to another tab: the same tickets. Change a filter: page 1. Open a ticket, go Back: page 2.
8. **Search box** of /tickets and of an organization's Tickets tab: "Search by number or subject", not cut off at 390 px in German and French.
9. **Ctrl+K**, "awaiting signature": opens the agreements that wait for a signature.
10. **Email about a declined agreement.** Data: a sent agreement that the customer declines. The button "View closed agreements" opens the list with it.

## For each point

- S8: **closed**
- S11: **open**: the organization's Tickets tab has no row actions until the lines above are added, and neither that tab nor the device's has a selection of many.
- S16: **closed**
- S17: **closed**
- S-short 2: **open**: the organization's Tickets tab has the same sort and shows no due date until the lines above are added.
- S-short 3: **closed**

## Decisions for the owner

1. **Should the search also look at requester and device?** Not done; the box now says what it searches. Recommend deciding it as its own package, because it changes the API.
2. **Search box of the device's Tickets tab** still says "Search this device's tickets", and it too compares number and subject. Recommend the same words there. S16 did not name that page.
3. **"View closed agreements"** in the email, while the page calls that list "Declined / voided / expired". Recommend keeping it: shorter, and the address opens the right list.
4. **Reply and Resolve on the device's tab** leave for the ticket's page. Recommend keeping it: one reply box and one resolve question for all.
5. **A change of page replaces the address** and adds no step for Back, as filters do. Recommend keeping it.
6. **The review queue's own page** is not in the address; S-short 3 speaks of the ticket queue. Recommend leaving it.
7. **French (fr-FR), "Due date"** in `ticketsPage.sort.due` and `ticketWorkbench.dueDate` is "Date d'accouchement", which is the due date of a birth. Recommend "Date d'échéance". Not changed: not my keys.

## What the next waves must know

- A new list of tickets takes its row menu from `useTicketRowActions()`. Without `openHere` its entries are links; `on` leaves out the record that the list stands on.
- `SortedByDueDate` around a `TicketQueueList` makes the rows show their due date.
- A palette entry for a view of /agreements/signed is now checked by `paletteEntries.test.ts`; a new view fails there until it is offered or named as left out.
- In `useTicketQueueHash.ts` a page belongs to one list: whatever changes the rows goes back to page 1. A new filter of the queue has to be part of `listOf()`.

## Release note

Tickets offer the same row actions, including Reply and Resolve, on a device's Tickets tab as in the ticket queue. The queue keeps its page in the address and shows due dates when sorted by them, email review links to the new ticket, and the email about a declined agreement opens the list that holds it.

## Pull request text

Title: `fix(web): tickets offer the same actions in the queue and on a device, and email review finds its emails`

~~~markdown
## Summary

- The ticket queue and the device's Tickets tab take their row actions from one builder, so the device's tab gains Reply and Resolve. Each entry asks for the permission of its route.
- Email review no longer says "Nothing to review" after the last email of the last page, and its message links to the new ticket.
- The search box says what it searches: number or subject.
- Rows show the due date while the list is sorted by it.
- The page of the queue is in the address.
- The email about a declined agreement opens the closed agreements. Ctrl+K "awaiting signature" opens those that wait.

## Linked Issues

Refs #14905

The organization's Tickets tab does not have the row actions or the due date yet; that file is changed elsewhere.

## Merge Danger

**Door:** two-way

**Blast radius:** the ticket lists, and one internal email

## Type of Change

- [x] Bug fix

## Testing

- Web: 423 test files ran (tickets, shared parts, locales, i18n, palette, and every test that reads the source from disk). 422 passed; `paletteEntries.test.ts` did not know the address form of the new palette entry, was corrected, and passes with the other palette tests (5 files, 256 tests).
- API: `agreementOutcomeNotify` and `aiToolsDocs`, 67 tests passed; `npx vitest run contract`, 296 files, 9716 tests passed.
- API typecheck in two halves: passed. `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
- New tests were seen red first.

Left to CI: the whole API and web suites, the integration suites, Playwright.

**Not verified:** no browser check at 390, 1024 and 1280 px; the email was not sent; Playwright was not run (no spec uses a changed control).

## UI statement (`docs/agents/ui-coherence.md`, section 6)

- Page type: the existing list page /tickets and the Tickets tab of a device's record. No new page.
- Shared parts: `ListPager`, `ActionMenu`, `ConfirmDialog`, `EntityLink`, `StateRegion`.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0. One hand-written pager is removed.
- New nouns: none.

## Checklist

- [x] No secrets, credentials, or personal data included
- [x] States the page type, the shared parts and the count of hand-written parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuunL4bKXqbvwQ7FCzy
~~~
