# A walk through the product in a real browser: tickets, requests and working time

## State

Working: the stack is up and seeded (on `fix/shared-parts-joined-36`, `aca5a18af0`; it ran before `…-38` was named, so the walk stays on 36). Walked: `ticket-bulk-fields`, `small-tickets`, `keys-tickets` (without 3), `tickets-found-and-reviewed`, `org-tickets-same-actions`, `first-weeks-support-mail`, `keys-ticket-settings`, `small-timesheet`, `typed-work-time-contracts`. Left: `keys-search-chat-timer`, `windows-and-notes-keep-their-text`, `assistant-ticket-bulk-rules` (needs a live model).

## Findings so far (not final, numbers will change)

1. **The tab strip is measured before its labels are complete, and the page then runs out to the right.** `/tickets`: 108 px too wide at 1024 px in German, 100 px in French, 13 px at 768 px and 28 px at 360 px in English; "Archived" is cut off. The organization record too: 15 px at 1280 px in German. `apps/web/src/components/shared/OverflowTabs.tsx`: `primaryKey` holds the id and the count, not the label, so a translation or a number inside the label that arrives later is never measured. Repair, tried and taken back: `` `${t.id}:${t.label}:${t.count ?? 0}` ``. With it `/tickets` is 0 px too wide in English at every width from 360 to 1440. Size S; 41 files use the strip.
2. **The filter bar of `/tickets` does not wrap between 640 and 1024 px in German and French** (up to 130 px too wide at 640 px). `apps/web/src/components/shared/filter/FilterBar.tsx:207` and `:216`. Repair, tried and taken back: add `sm:flex-wrap` in 207 and drop `shrink-0` in 216. Size S.
3. **On a phone the bar for several tickets hides the list.** At 390 px in German no row is left to see (bar 161 px), at 360 px in English about one line. `components/tickets/TicketBulkBar.tsx`. Size S to M.
4. **After Apply, Send or Discard on an AI card of a ticket, the keyboard focus is gone** (on `body`). `components/tickets/TicketAiCards.tsx`. Size S.
5. **At 200 % zoom a ticket has two scroll areas, one in the other**; at the very end the tabs leave the top. `components/tickets/TicketWorkbench.tsx`, `TicketsPage.tsx`. Size S.
6. **Review queue on a phone: "Dismiss" stands outside the card** (up to 52 px past the edge at 360 px, 69 px in German at 390). `components/tickets/InboundReviewQueue.tsx:313`: `whitespace-nowrap` to `sm:whitespace-nowrap`; tried, fits everywhere. Size S.
7. **Ticket categories: with one long category name the field for the new name is 60 px wide**, and at 360 px the page is 463 px too wide, "Add" and the row buttons off the page. `components/settings/TicketCategoriesPage.tsx:375, 376, 399, 421`; tried. Size S.
8. **Contract on a phone: the row of the deliverables does not wrap** (73 px too wide in German at 360). `components/contracts/ContractDeliverablesSection.tsx:42, 44`; tried. Size S.
9. **French: "contravention" (a parking ticket) for a ticket**, `locales/fr-FR/tickets.json:83, 357`. Size S.
