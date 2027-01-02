# The ticket page, second step

Branch `fix/ticket-page-second-step`, from `origin/fix/shared-parts-joined-44`. Web and documentation only. No pull request is open.

| Point | State | Where |
|---|---|---|
| I10 | fixed now | `TicketWorkbench.tsx`: the open ticket is read again when the window comes back; what is typed stays |
| I11 | fixed now | `TicketComposerZone.tsx`: one line and **Stop timer** in the resolve form |
| I13 | fixed now | `TicketPartsCard.tsx`: **Invoiced** on a billed part, no Delete for it |
| I14 | fixed now | `TimesheetPage.tsx`: the ticket in the edit form, with `TicketChoice` |
| I18 | fixed now, one way in left out | `CreateTicketFromAlertDialog.tsx`: **Add to an existing ticket**; the resolve form counts the open alerts and leads to them. Not offered from the groups of correlated alerts, see "Lines for files of others" |
| I19 | fixed now | `TicketMoveOrgDialog.tsx`: names the losses; the workbench calls `onChanged` after a move |
| S1 | fixed now | the picker stays with a warning mark, says what failed and offers **Retry** |
| S2 | fixed now, all 9 lines | see the commits; the line of `MissingRateList.tsx` changes no behaviour |
| S3 | fixed now | `TicketTimeBilling.tsx`, measurements below |
| Added later: width of the technician choice | fixed now | `TimesheetPage.tsx`: `max-w-48`. With a name of 57 characters the choice was 429 px wide, now 192 px. "Log time" stood 41 px lower, on a second line, in a window of 1024 px (English and German); now on the first line. At 1280 px it was on the first line before and after in my measurement, so the German case at 1280 px was not reproduced with this name. At 768 and 360 px it is still on a lower line |

## Deviations

- **"Active" alerts** in the resolve form are the active and the acknowledged ones: both are still open. Suppressed ones are not counted.
- **I14, work type.** The API gives a moved entry the default work type of the new ticket when none is sent. The form sends the work type it shows, so what the person sees is what is saved. With "No work type" nothing is sent and the default applies.
- **I14, billing.** The API prices a moved entry by the new ticket, unless the billing was set by hand. The form says so in place of the old figures. No rule of billing was changed.
- **I14, an emptied choice** does not take the ticket away: the form says that the time stays where it is.
- **I14, prepaid hours.** The sheet does not tell which entries were taken from a block of prepaid hours. The choice is offered there, the server refuses, and the page says why.
- **I18** needs `tickets:read` besides `tickets:write`, because the person searches tickets.
- **S1** is not shown to a person limited to some organizations: the API refuses them the canned responses.
- **I19** does not name two smaller losses: the site of the time entries, and drafts of the assistant.
- **S2, intake forms.** `ticketing.mdx` has no part about intake forms. The sentence stands where the tab is named, with "In **Intake Forms**," before it.
- **S2, `RecordHeader.tsx`.** Ten tests of other parts had to grant the rights to view organizations and sites. Only their permission mocks changed. `AlertDetails.ticket.test.tsx` needed one more name in its mock for I18.

## Checks

| Check | Result |
|---|---|
| `tickets`, `time`, `shared/record` | 114 of 114 files, 2760 tests passed |
| `settings`, `alerts`, `billing` | 572 of 572 files, 9445 passed, 1 skipped |
| Folders of the tests whose mocks changed (`aiAgents`, `aiOperator`, `configurationPolicies/page`, `contracts`, `flows`, `incidents`, `sites/record`) | 189 of 189 files, 3125 passed |
| Web tests that read the source from disk, and the translation tests | 235 of 236 files passed. `keyUsage.test.ts` failed on one line of `TimesheetPage.tsx`; the line was corrected |
| Run again after that correction: `lib/i18n`, `time`, `lib/__tests__` | 102 of 102 files, 2080 passed |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 79 of 80 passed. `golangci-lint` failed, because the machine has no `pcap.h`; no file of the agent changed |

No file under `apps/api` changed, so no API, contract or integration test was due.

**Measured in a browser** (Chromium, the real components with made-up answers, not a running product):

- The Time & Billing card at 360, 768 and 1024 px. Before: in German at 360 and 1024 px the write-off and delete buttons of held time left the card by 34 to 59 px, the figures of a row lay over its date, and names were cut to about 33 px. Two texts had 11 px. The source badge had 4.25 to 1 in the light theme. After: nothing leaves the card, no text is below 12 px, and the lowest contrast is 4.54 (light) and 4.76 (dark).
- After the change, the state "could not be loaded" was measured in German only; English was measured before it.
- A long name with its note is still cut with "…" on one line, as intended.

**Review:** one reviewer read the difference and reported nine points. Seven are fixed in the last commits. One is in a file of others (below). One does not apply: links that a person limited to some sites cannot see are not counted in the move window, but such a person cannot move a ticket.

## Seen red

Every behaviour above had a test that failed first, for the reason it names. Exceptions: the `MissingRateList.tsx` line is a pure refactoring, and its existing tests hold the address. The tests for the width and for the narrow card check class names only, because the test environment lays nothing out; the layout itself was measured.

Of the review round: time moved by somebody else was taken back, the work type was lost, a missing ticket closed the form, a choice was dropped after invoicing or approval, Edit opened with the old ticket, the radio buttons lost the focus, and the failed picker had the name of the working one.

## To look at in a browser

1. Two people open the same ticket. One changes the priority; the other has a half-written reply, goes to another window and comes back. The new priority is there, the reply too.
2. A ticket with your running timer: open the resolve form, press **Stop timer**, save. The focus is in the note, and the line is gone.
3. A ticket with one active, one acknowledged and one resolved alert: the resolve form says 2. **Show linked alerts** leads to them, also on a phone.
4. A ticket with an invoiced and an open part: only the open one has Delete.
5. `/timesheet`, an entry on ticket A with a work type: move it to ticket B of a customer with other rates. The work type stays, the amount is that of B.
6. The same with a ticket of a customer billed in another currency: refused in words, the form stays.
7. An alert: **Create ticket**, **Add to an existing ticket**, search, add. The alert is on the ticket.
8. A ticket with a device, a contact and two related tickets: **Move to another org…** names all three. Back in the list, the row has the new customer.
9. Block the address of the canned responses in the browser's tools and open a ticket: warning mark, **Retry**.
10. Time & Billing in German on a phone, with an entry that waits for the customer.
11. `/timesheet` in German at 1280 px with a very long technician name: **Zeit erfassen** is on the first line.

## Decisions for the owner

- **Should a stale page be refused when it overwrites newer work?** Recommended, as a next package: it needs the API. Today a description that was opened before a colleague changed it can still overwrite the newer one.

## Lines for files of others

- `W/tickets/TicketChoice.tsx`: the focus is lost when a ticket is picked and when **Change** is pressed, because the pressed button goes. Used now in two more places. Add, and give the outer element of both branches `ref={root}`:
  ```tsx
  const root = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    root.current?.querySelector<HTMLElement>('input, button:last-of-type')?.focus();
  }, [value]);
  ```
  and set `moveFocus.current = true;` before `onChange(hit)` and before `onChange(null)`.
- `W/alerts/CorrelatedAlertGroups.tsx`: its window carries a note on the cause and reports the new ticket as used feedback (`onCreated`). Adding to an existing ticket would lose the note and report something untrue, so the choice is not offered there. It needs an own `onLinked` and a way to put the note on the ticket.
- `L/lib/ticketResponseTemplatesApi.ts`, `listCannedResponses`: the error has no status, so "not allowed" and "failed" look the same. `if (!res.ok) throw Object.assign(new Error('Failed to load canned responses'), { status: res.status });`
- `apps/api/src/data/docsIndex.json`: the search index of the documentation is generated. Run `npx tsx scripts/build-docs-index.ts` after the merge.

## Release note

- An open ticket is read again when you come back to its window. What you are typing stays.
- The resolve form tells you when your timer still runs on the ticket, and how many linked alerts are still open.
- An alert can be added to an existing ticket.
- Time logged on the wrong ticket can be moved to another one on the timesheet.
- Moving a ticket to another organization names what it loses. Invoiced parts are marked and cannot be deleted.
- Time & Billing is readable in a narrow window, and canned responses that could not be loaded can be tried again.

## Pull request text

**fix(tickets): the ticket page says what is still open, and nobody's typing is lost**

Refs #14905

- An open ticket is read again when its window comes back; everything being typed stays.
- The resolve form names a timer of yours that still runs on the ticket, with a button to stop it, and the linked alerts that are still open, with a way to them. Resolving stops no timer and closes no alert.
- "Add to an existing ticket" in the window that makes a ticket from an alert.
- The edit form of the timesheet can move an entry to another ticket. Approved and invoiced time stays locked. The work type shown is kept; the server prices the entry by the new ticket as before.
- Moving a ticket to another organization names the device, the contact and the related tickets it loses, and the list is read again.
- Invoiced parts say so and have no Delete.
- Canned responses that could not be loaded are said and can be tried again.
- Links to devices, organizations and sites only for people who may open them.
- Time & Billing in a narrow window: nothing covers the date or leaves the card, and all text has at least 4.5 to 1.
- The choice of the technician on the timesheet has a greatest width.

Web and documentation only: no API change, no migration, no new setting. Every new text is there in all 8 languages.
