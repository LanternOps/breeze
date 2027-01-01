# Handoff: `fix/org-tickets-same-actions`

Base: `origin/fix/shared-parts-joined-22` (99a0e6ac). Branch tip: 1246266d5c. No pull request was opened, as asked; title and text are at "Pull request text".

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Organization record, Tickets tab (native service management) | O1, no row menu | fixed | `components/organizations/record/OrgTicketsTab.tsx`, `useTicketRowActions()` with `on: 'org'`, test ids `org-ticket-*` |
| 2 | Organization record, Tickets tab (tickets in an external PSA) | O1, no row menu | left | By the brief's decision: the tab shows there what it showed |
| 3 | `/tickets` | O1, the menu to match | was fixed already | `components/tickets/TicketsPage.tsx`, `rowActionsOf` and `rowActionHost` |
| 4 | Device record, Tickets tab | O1, the menu to match | was fixed already | `components/tickets/DeviceTicketsTab.tsx`, `rowActions` |
| 5 | Organization record, Tickets tab (native) | O2, sorted by the due date, rows do not say it | fixed | `SortedByDueDate` stands around the list |
| 6 | `/tickets` | O2, the rows to match | was fixed already | `TicketsPage.tsx`, `<SortedByDueDate.Provider value={sort === 'due'}>` |
| 7 | Device record, Tickets tab | O3, words of the search box | fixed | Uses `ticketsPage.searchPlaceholder`; `deviceTicketsTab.searchLabel` removed in 8 languages |
| 8 | `/tickets` and the organization's Tickets tab | O3, the words to match | was fixed already | `components/tickets/TicketFilterBar.tsx`, the same key |
| 9 | Every page with a ticket's due date, fr-FR | O4, "Date d’accouchement" | fixed | `locales/fr-FR/tickets.json`, `ticketsPage.sort.due` and `ticketWorkbench.dueDate` |
| 10 | Deliverables, fr-CA | O4, other due dates with a wrong word | fixed | `locales/fr-CA/deliverables.json`, `upcoming.empty`: "Rien n'est dû…" (as if money were owed) is now "Aucune échéance au cours des 90 prochains jours." |

## What was asked for and where it stands

- **O1: closed**
- **O2: closed**
- **O3: closed**
- **O4: closed**

"Closed" for O1 and O2 counts an organization with an external PSA as settled by the decision in the brief, not as open.

What the tab does now:
- Row menu: Open ticket, Reply, Assign to me, Resolve, Open device, Delete ticket, each only when the person's permission and the ticket allow it. A merged ticket offers only Open ticket; a closed one offers no Resolve. Reply, Resolve and Open are links to the ticket's page.
- Assign and delete are sent with the tab's `orgFetch`. Delete asks with the texts of `/tickets`.
- The row changes in place, then the list is read again quietly. The focus stays on the row's menu; when the row goes, the next row has it, else the one before, else the list's heading.
- After the last ticket of the last page, the page steps back. While that page is read, the list shows its skeleton, not "no tickets".
- A read from before the action is dropped, also while a typed search is still waiting.
- When the quiet read fails, the rows stay with the shared notice "This could not be refreshed" and Retry. When the rows on screen are of another tab or filter, the usual error shows.

An archived organization: the list route refuses it, so the tab has no rows there and no menu, as before.

## Lines for a file that is not mine

`OrgTicketsTab` has a new optional `onChanged`. The open-tickets number on the record's Overview comes from a summary that the page keeps, so until this is wired it stays old after a deletion, until a reload. In `components/organizations/record/OrganizationRecordPage.tsx`:

```tsx
case 'tickets':
  return <OrgTicketsTab orgId={orgId} orgFetch={orgFetch} mode={mode} onChanged={() => void refreshSummary()} />;
```

The text of the warning in `refreshSummary` ("after a contact or site change") should then name tickets too; a test in `OrganizationRecordPage.test.tsx` asserts that text. A page test like the one for contacts is worth adding.

The docs (`apps/docs/src/content/docs/features/ticketing.mdx`, "Tickets on a Device") already say "Search by number or subject". Nothing there is wrong now. One sentence could be added: "The **Tickets** tab of an organization has the same row menu."

## Deviations

- A hidden (screen reader) heading "Tickets" was added to the list in native mode, because the tab had none to take the focus.
- The warning about rows that are not fresh uses the shared `ReadFailed` and its common text, so no new string was needed.
- The test id of the menu button itself is `ticket-row-menu-<id>`: the shared list sets it. Only the entries and the confirm button start with `org-ticket`.
- The tab is now keyed by organization, so nothing of a former one stays.

## What to look at in a browser

1. Data: an organization with native service management and three open tickets, one with a device, one with a due date; a person with tickets read, write and manage. Open the organization, Tickets. Each row has a menu at its right end. Check at 390, 1024 and 1280 px that the page does not move sideways and the menu button stays visible.
2. Choose "Assign to me" in a row. The name appears in the row without a skeleton, and a message names the ticket.
3. With the keyboard, open a row's menu, choose "Delete ticket", confirm. The question names number and subject; the next row has the focus.
4. Choose Reply, then (back) Resolve. Each opens the ticket and starts there.
5. Sort by "Due date". Each row says its due date or "No due date". With another sort it does not.
6. Data: 51 open tickets. Go to page 2 and delete the only ticket there. Page 1 opens.
7. Data: a closed and a merged ticket. Tab Closed, "Show merged" on. The closed one has no Resolve; the merged one has only Open ticket.
8. Data: a partner whose service management is external. The tab has no menus and no "New ticket", as before.
9. Open a device, Tickets. The search box says "Search by number or subject".
10. Language French (France): `/tickets`, the sort list, and the details of a ticket say "Date d’échéance".

## Checks

| Check | Result |
|---|---|
| Web tests: `components/organizations`, `components/tickets`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and the 212 test files that read the source from disk | 477 of 477 files, 9730 passed, 1 todo |
| Lint (web) | passed |
| `astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 68 passed, 1 failed: the typecheck of `@breeze/api` was stopped for lack of memory (its second half, `tsconfig.tests.json`), so it did not pass and is left to CI; nothing under `apps/api` changed |
| API tests | not run: nothing under `apps/api` changed |

Seen red first: 14 new tests of the organization's tab (no menu, no due date), the search box of the device's tab, and the French word in `wrongWords.test.ts`. After the review three more (notice above a held filter, focus after a refusal, the heading in external mode). The tests for an external PSA (menu and due date part), for a read that fails after a switch of the tab, and for a deletion on its way passed at once; they guard what was right.

## Review

Review run: in-session reviewer subagent. It read the diff only. Four findings:
1. `onChanged` is not wired on the record page: that file is not mine, see the lines above.
2. The notice about old rows stood above a filter that holds the list: fixed, with a test.
3. Focus: lost when the list is refused after an action: fixed, with a test. Lost when a person opens the menu of the very row whose deletion is on its way: left; `/tickets` does the same, and the shared list would have to report its open menu.
4. The hidden heading stood in external mode too: fixed, with a test.

## Not verified

- Nothing was looked at in a browser; widths and focus were checked only by tests in jsdom.
- No Playwright spec uses a control that changed; none was run.
- The full web and API suites are left to CI.

Refused calls: none.

## Decisions for the owner

1. **Should the tab say the due date in an organization with an external PSA?** "Keeps what the tab shows there today" was taken literally: neither menu nor due date. Recommendation: show the due date there too; it only explains the order. One word to change: `value={native && sort === 'due'}`.
2. **"Rien de trop attendu"** (both French files, `backup.json`, `backupOverviewContent.allDevicesAreOnScheduleNothingOverdue`) is a poor "Nothing overdue". It is no due date, so it was left. Recommendation: "Aucun retard."

## What the next waves must know

- `OrgTicketsTab` takes `onChanged`; pass it where the record page is changed next.
- `deviceTicketsTab.searchLabel` no longer exists.

## Release note

The Tickets tab of an organization now has the same row menu as the Tickets page: reply, assign to yourself, resolve or delete a ticket without opening it first. Sorted by due date, each row shows its date. In French, the due date of a ticket now has the right name.

## Pull request text

Title: `fix(web): an organization's tickets have the row menu and the due date of the Tickets page`

```markdown
Refs #14905

## What changes

- **Tickets tab of an organization:** each row has the menu of the Tickets page (Open, Reply, Assign to me, Resolve, Open device, Delete ticket), with what the person's permissions and the ticket allow. Assign and delete are sent for the organization of the record. The row changes in place, the list is read again without a loading state, and the keyboard focus stays in the list. With tickets in an external PSA the tab is as it was.
- **Sorted by the due date,** each row of that tab says its date.
- **Tickets tab of a device:** the search box says "Search by number or subject", which is what it compares.
- **French:** the due date of a ticket is "Date d’échéance". One more text about due deliverables (fr-CA) is corrected.

No API change, no migration, no new setting.

## Evidence

- Web tests (`organizations`, `tickets`, `shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every test that reads the source from disk): 477 of 477 files, 9730 passed, 1 todo
- Web lint passed; `astro check`: 0 errors
- `pnpm pre-pr`: 68 passed, 1 failed: the typecheck of `@breeze/api` was stopped for lack of memory (its second half, `tsconfig.tests.json`), so it did not pass and is left to CI; nothing under `apps/api` changed
- Review run: in-session reviewer subagent

## Not verified

- Not looked at in a browser; Playwright specs were not run
- The full web and API suites are left to CI
- The open-tickets number on the organization's Overview is read again only once `OrganizationRecordPage` passes `onChanged`

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
