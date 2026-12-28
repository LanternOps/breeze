# `/tickets/[id]`: the open ticket

- Component: `apps/web/src/components/tickets/TicketsPage.tsx`, which mounts `TicketWorkbench.tsx`. Type: Record, inside the queue.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, below 1024 px or with a live agent; the reply dock and live chat with a person on the other side; caller verification beyond where it is mounted.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set of objects to select | code |
| 6 | One filter language | n/a, no list to filter | code |
| 7 | A view before a page | n/a, a record | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

Paths below start at `apps/web/src/` unless they name another folder.

What the marks without a finding rest on:

- Rule 8: Log time is one component in both places that offer it (`components/tickets/TicketComposerZone.tsx:316`, `components/tickets/TicketTimeBilling.tsx:359`); Remote in is the shared button (`components/tickets/TicketEndpointPanel.tsx:137`).
- Rule 10: the header links the organization (`components/tickets/TicketFocusHeader.tsx:146`).
- Rule 11: a ticket has one address, and `#<number>` opens it too. Finding a ticket from the global search is in progress in another pull request.

## Findings

### F1. Logged time always ends now, so yesterday's work lands on today's timesheet
- Rule: 13. Mark: Partial.
- Evidence: `components/tickets/TicketQuickTimeEntry.tsx:96-105` counts back from the current time; the form has minutes, description, work type, rate and billable, and no date (`:135-197`). The timesheet's Edit has no date either (`components/time/TimesheetPage.tsx:608-669`). A search of the web app for a POST to `/time-entries` finds only this form; the timer is the other way, and it also records the moment. Verified in code.
- Cost: A. Size: M.
- Fix: a date (default today) in `TicketQuickTimeEntry`; the API already takes the start and end. Filed: . Fixed: .

### F2. When parts fail to load, the ticket says it has no parts
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketPartsCard.tsx:75-81` drops the failure and `:245-247` then prints "No parts.". Verified in code.
- Cost: A. Size: S.
- Fix: `ErrorState` with Retry in the section. Filed: . Fixed: .

### F3. When time and billing fail to load, the totals and entries are simply missing
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketTimeBilling.tsx:164-185` handles only a refusal; any other failure leaves the block without totals, entries, message or Retry. Verified in code.
- Cost: A. Size: S.
- Fix: `ErrorState` with Retry in the section. Filed: . Fixed: .

### F4. "Set rate" on a refused invoice opens the technician's own current week, not the entry
- Rule: 2. Mark: Partial.
- Evidence: `components/tickets/TicketInvoiceAction.tsx:147-149` links to plain `/timesheet`, which can open a week and a technician (`components/time/TimesheetPage.tsx:155-159`). The answer names the entry but not its day or technician (`apps/api/src/services/invoiceAssembly.ts:39-48`). Verified in code.
- Cost: A. Size: M.
- Fix: return the day and the technician with each entry and link each line to `/timesheet#week=…&tech=…`. Filed: . Fixed: .

### F5. The device on a ticket offers only Remote in, and its alerts offer nothing
- Rules: 1 and 3. Mark: Partial.
- Evidence: `components/tickets/TicketEndpointPanel.tsx:105-147` has no device menu, so running a script means opening the device; alerts are drawn by hand twice, without Acknowledge (`components/tickets/TicketEndpointPanel.tsx:201-212`, `components/tickets/TicketSituationColumn.tsx:111-133`). A search of `components/tickets` for `acknowledge` finds nothing. Verified in code.
- Cost: A. Size: M.
- Fix: the device's action menu (`components/devices/DeviceActionMenuItems.tsx`) beside Remote in, and one alert row with its menu for both lists. Filed: . Fixed: .

### F6. Add part and Log time do nothing when a required value is missing
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/TicketPartsCard.tsx:153-158` with the button enabled at `:433-441`; `components/tickets/TicketQuickTimeEntry.tsx:86-87` with the button at `:208-216`. Verified in code.
- Cost: B. Size: S.
- Fix: an inline message at the field. Filed: . Fixed: .

### F7. A checklist step is deleted on one click; a part and a time entry each ask, in two different ways
- Rules: 9 and 14. Mark: Partial.
- Evidence: `components/tickets/TicketChecklistCard.tsx:524-533` and `:245-260` (no question, no success message); part: words in the row (`components/tickets/TicketPartsCard.tsx:285-308`); time entry: `ConfirmDialog` (`components/tickets/TicketTimeBilling.tsx:427-445`). Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` for all three. Filed: . Fixed: .

### F8. Without a user list, the assignee control is a name that unassigns the ticket when clicked
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/TicketFocusHeader.tsx:253-262`: the label is the assignee, the action is unassign. Verified in code.
- Cost: B. Size: S.
- Fix: show the name as text and put Unassign in the More menu. Filed: . Fixed: .

### F9. Moving a ticket to another organization gives no confirmation that it moved
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/TicketMoveOrgDialog.tsx:54-66` passes no success message, and the ticket reloads in the background (`components/tickets/TicketWorkbench.tsx:959`). Verified in code.
- Cost: C. Size: S.
- Fix: a success message naming the organization. Filed: . Fixed: .

### F10. Time & billing lists five entries and does not say there are more
- Rule: 13. Mark: Partial.
- Evidence: `components/tickets/TicketTimeBilling.tsx:170` asks for five; the list at `:368-423` has no count and no "show all". An older entry can be deleted only from the timesheet of its week. Verified in code.
- Cost: B. Size: S.
- Fix: "5 of N" with Show more. Filed: . Fixed: .

### F11. The record header, and below 1024 px the tab strip, are the ticket's own
- Rule: 13. Mark: Partial.
- Evidence: tab strip at `components/tickets/TicketWorkbench.tsx:837-861` (listed in the baseline `no-handwritten-tablist.txt`); the subject is an `h2` (`components/tickets/TicketFocusHeader.tsx:121`). Verified in code.
- Cost: C. Size: M.
- Fix: plan wave C4a: the record header and `OverflowTabs`. Filed: . Fixed: .

### F12. Below 1024 px the Details tab is not in the link
- Rule: 12. Mark: Partial.
- Evidence: `components/tickets/TicketWorkbench.tsx:129` keeps the tab in memory. On a wider screen both parts are visible. The queue tab is finding F3 of [tickets.md](tickets.md). Verified in code.
- Cost: C. Size: S.
- Fix: plan wave C4a adds `tab=details`. Filed: . Fixed: .

### F13. A refusal (403) is shown as "Ticket not found"
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketWorkbench.tsx:216-221`. Verified in code.
- Cost: C. Size: S.
- Fix: plan wave C4a: `AccessDenied` for a 403; the text for a 404 stays as it is. Filed: . Fixed: .

### F14. A link by ticket number that fails for a moment says the ticket "is not in this view"
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketsPage.tsx:599-626` treats a network error like a ticket that was not found; the notice at `:1192-1193` has no Retry. Verified in code.
- Cost: B. Size: S.
- Fix: `ErrorState` with Retry when the lookup failed, `NotFoundState` when it found nothing. Filed: . Fixed: .

### F15. Smaller failures on the ticket have no Retry, and a failed sign-in check can read "Nobody signed in"
- Rule: 15. Mark: Partial.
- Evidence: device and its alerts (`components/tickets/TicketEndpointPanel.tsx:155-157`, `:196-197`), signed-in user (`:170-176`), merge search and preview (`components/tickets/MergeTicketDialog.tsx:329-330`, `:373-375`), attachments (`components/tickets/TicketAttachments.tsx:61-70`, `:119-128`). Verified in code.
- Cost: C. Size: S.
- Fix: `ErrorState` in its compact form. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the device, its alerts, the signed-in user, the merge search and preview, and attachments each have Retry; a failed sign-in check reads "Unknown", also on the narrow line.

### F16. Canned responses are a hand-made menu that Escape or a click outside does not close
- Rule: 14. Mark: Partial.
- Evidence: `components/tickets/CannedResponsePicker.tsx:23-55`; there is no search in the list either. Verified in code.
- Cost: C. Size: S.
- Fix: `ActionMenu`, or a searchable picker once a partner has many. Filed: . Fixed: .

### F17. The requester is plain text, and other records are raw links instead of `EntityLink`
- Rule: 2. Mark: Partial.
- Evidence: requester: `components/tickets/TicketFocusHeader.tsx:150`, `components/tickets/TicketRequesterBlock.tsx:222-224`; raw links: `components/tickets/TicketEndpointPanel.tsx:109`, `:209`, `components/tickets/TicketSituationColumn.tsx:127`, `components/tickets/TicketLinksCard.tsx:353-362`, `components/tickets/TicketConversation.tsx:48`. Verified in code.
- Cost: C. Size: M.
- Fix: `EntityLink` for device, alert and ticket is a swap; it has no contact kind (`components/shared/EntityLink.tsx:5`). Filed: . Fixed: .

### F18. Approval dates use the browser's format, not the one the rest of the ticket uses
- Rule: 4. Mark: Partial.
- Evidence: `components/tickets/TicketApprovalsPanel.tsx:32-35` calls `toLocaleString()`. Verified in code.
- Cost: C. Size: S.
- Fix: `formatDateTime`. Filed: . Fixed: .
