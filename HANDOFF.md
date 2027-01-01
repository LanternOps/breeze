# Second look before 1.0: tickets, time, billing, reports
## State
Working: /tickets, /tickets/new, /tickets/[id], /tickets/import, /settings/ticketing, /settings/ticket-checklist-templates, /settings/deliverable-templates, /contracts, /contracts/[id], /agreements/templates (list, one), /agreements/signed, /approvals

Start commit: `edf514efbf` (`origin/fix/shared-parts-joined-15`). Read from code; nothing was run in the real app.

First findings. They are **not yet through the refuting review** and can still change or go. Full proof follows in the final version.

| Page | What a technician stumbles over |
|---|---|
| /settings/ticketing (forms, categories, canned responses) | Typed text is lost without a question; the other tabs of the same page ask. |
| /settings/ticketing (categories) | "4h" is saved as 4 minutes; the Priorities tab reads it as four hours. |
| /tickets, email review | After the last email of page 2 is handled, the page says "Nothing to review" while others wait. |
| /contracts/new, /contracts/[id] | The form loses typed work without a question; invoices and quotes ask. |
| /agreements/signed | The "customer declined" email opens a list that does not hold the declined agreement. |
| /agreements/templates/[id] | A person who may only read sees every edit button, and the server refuses each. |
| /approvals | Filter, search and order are lost on Back; device and customer names are not links. |
| /tickets and the ticket lists on customer and device | The same ticket offers other actions in each list and names its device by hostname. |
| Menu, Tickets | The number counts tickets assigned to you; the click opens everyone's open tickets. |
