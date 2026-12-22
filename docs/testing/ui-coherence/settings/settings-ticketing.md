# `/settings/ticketing`: Ticketing

- Component: `components/settings/TicketingHubPage.tsx`, `components/settings/TicketingSettingsTabs.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, mail that comes in, the route that connects a Gmail mailbox, the part of the API that stores routing rules, an organization user who opens the address directly, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow and no action on several rows) | code |
| 6 | One filter language | n/a (the lists are short and have no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Statuses, `#statuses` | One table per core state, edited in the row: F6, F10. |
| Priorities & SLAs, `#priorities` | One form with one Save, plus business hours: F3. |
| Categories, `#categories` | Two-level list, edited in the row; its title reads "Ticketing": F9. |
| Routing, `#routing` | Lists per owner, a rule editor below them, a test panel, the fallback assignee: F4, F8, F16. |
| Templates, `#templates` | Canned responses and checklist templates: F2, F13, F15. |
| Intake Forms, `#forms` | List with the editor in the row: F14. |
| Email, `#email` | One card per way mail comes in: F1, F5, F7, F11, F12. Partner users only. |
| Time capture, `#timeTracking` | One form. When the approval settings cannot be read it shows switched-off values marked "Default" (shared fault 7). |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). Two tabs add a second page title below it. `components/settings/TicketingHubPage.tsx:12-15`; `components/settings/TicketCategoriesPage.tsx:254-262`; `components/settings/TicketChecklistTemplatesPage.tsx:283`.
- 2, hand-written overlays (rule 14). The windows for checklist templates. `components/settings/TicketChecklistTemplatesPage.tsx:441,578`.
- 3, the browser's own question box (rule 14). The change of the inbound address. `components/settings/InboundEmailCard.tsx:123`.
- 5, english text or stored codes (rule 4). Canned responses: the messages. Intake forms: the kinds of field. `lib/ticketResponseTemplatesApi.ts:34-35,47-48,57-58`; `components/settings/TicketFormsCard.tsx:324-331`.
- 6, an error without Retry (rule 15). Gmail, time capture and checklists. `components/settings/GmailMailboxCard.tsx:408-414`; `components/settings/TimeTrackingSettingsCard.tsx:284-288,369-373`; `components/settings/TicketChecklistTemplatesPage.tsx:297-303`.
- 7, a failed read drawn as empty (rule 15). The Microsoft 365 card says "No mailbox connected yet." `components/settings/M365MailboxCard.tsx:261-286,505-512`.
- 8, no access shown as a failed load (rule 15). A technician limited to some organizations gets a failed load with Retry on Statuses and Priorities. `components/settings/TicketStatusesTab.tsx:283-293`; `components/settings/TicketPrioritiesTab.tsx:139-149`; `apps/api/src/routes/ticketConfig.ts:38-43,64`.
- 9, state that is not in the address (rule 12). The tab, the routing rule and the calendar are in the address; the other open forms are not. `components/settings/TicketingSettingsTabs.tsx:82-104`.
- 10, rows without their organization (rule 10). Checklist templates and intake forms. `components/settings/TicketChecklistTemplatesPage.tsx:318-339`; `components/settings/TicketFormsCard.tsx:900-938`.
- 11, names that are plain text (rule 2). Customer domains and the headings of the routing lists. `components/settings/CustomerDomainsCard.tsx:109`; `components/settings/TicketRoutingTab.tsx:196-204`.
- 12, no sorting, no pages (rule 13). `components/settings/TicketStatusesTab.tsx:193-200`.
- 14, not found by common words (rule 11). "routing", "canned responses", "intake form" and "business hours" find nothing; only the checklists have an entry of their own. `lib/settingsCatalog.ts:97-98`; `lib/settingsSearch.ts:35-38`.
- 15, "This organization only" without a picker (rule 10). Checklist templates. `components/settings/TicketChecklistTemplatesPage.tsx:155-172`; `apps/api/src/services/ticketChecklistTemplateService.ts:313-320`.

## Findings

### F1. Changing the inbound address a second time cuts off the address customers were using, though the question says "Customers using your current address will still reach you."

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/InboundEmailCard.tsx:123-125`; `apps/api/src/routes/orgs.ts:1516-1536`; `apps/api/src/services/inboundEmail/resolvePartner.ts:21-28`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say in a `ConfirmDialog` that the old address stops working; keeping old addresses can follow. Filed: . Fixed: .

### F2. A checklist template that was switched off wears a badge that reads "Active".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/TicketChecklistTemplatesPage.tsx:328-335`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an "Inactive" label. Filed: . Fixed: .

### F3. Typing "4h" as an SLA target saves 4 minutes, and "abc" clears the target; both say "Priorities and SLAs saved".

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TicketPrioritiesTab.tsx:56-66,177-196`; `apps/api/src/services/ticketSla.ts:39-47`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: accept whole numbers only, as the Categories tab does. Filed: . Fixed: .

### F4. A routing rule that uses a switched-off category shows "Any" or "No change", though the rule still has it.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/TicketRoutingRuleDrawer.tsx:344-358,440-454`; `components/settings/useTicketRoutingLookups.ts:66-80`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an option "Unavailable category", as people and statuses have. Filed: . Fixed: .

### F5. The default triage organization shows "None" when the organizations cannot be read, though one is set (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/InboundEmailCard.tsx:52-59,203-217`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: keep the stored value as an option and show the error. Filed: . Fixed: .

### F6. The arrows that order statuses often appear to do nothing: they swap with the next status of all, which may be in another table.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TicketStatusesTab.tsx:36-48,328-350`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: move within the table. Filed: . Fixed: .

### F7. "Re-test" on a Microsoft 365 mailbox says nothing about its result, good or bad.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/M365MailboxCard.tsx:351-365`; `apps/api/src/routes/tickets/mailboxConnect.ts:846-858`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message made from the result. Filed: . Fixed: .

### F8. The fallback assignee reads "Unavailable user" when only the list of people failed to load.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/inboundEmailConfig.ts:54-66`; `components/settings/InboundFallbackAssigneeEditor.tsx:32-36,100-112`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: let the failure reach the error with Retry that is already there. Filed: . Fixed: .

### F9. The Categories tab says "SLA enforcement arrives with the SLA engine", but category targets already count.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/TicketCategoriesPage.tsx:259-260`; `apps/api/src/services/ticketSla.ts:39-47`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: drop the sentence. Filed: . Fixed: .

### F10. Reordering or switching a status, a category or a checklist template gives no message when it works.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TicketStatusesTab.tsx:148-200`; `components/settings/TicketCategoriesPage.tsx:160-176`; `components/settings/TicketChecklistTemplatesPage.tsx:141-150,190-192`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `successMessage` in `runAction`. Filed: . Fixed: .

### F11. "Inbound address copied" appears also when nothing was copied.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/InboundEmailCard.tsx:149-154`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: wait for the clipboard, then report. Filed: . Fixed: .

### F12. Disconnecting a support mailbox happens on one click, without a question.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/M365MailboxCard.tsx:367-382,495-501`; `components/settings/GmailMailboxCard.tsx:351-372,471-479`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names the mailbox. Filed: . Fixed: .

### F13. A canned response and a checklist step are deleted on one click.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CannedResponsesCard.tsx:72-82,211-217`; `components/settings/TicketChecklistTemplatesPage.tsx:260-269,384-392`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`, or undo. Filed: . Fixed: .

### F14. Correcting the label of an intake field changes its key, so a title template that uses it is refused on save.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/TicketFormsCard.tsx:103-128,333-346`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: keep the key of fields that exist. Filed: . Fixed: .

### F15. A step in a checklist template cannot be renamed or moved; it has to be deleted and typed again, though the API can do both.

- Rule: 3. Mark: Partial.
- Evidence: `components/settings/TicketChecklistTemplatesPage.tsx:376-395`; `apps/api/src/services/ticketChecklistTemplateService.ts:620,660`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: edit in the row, and move buttons. Filed: . Fixed: .

### F16. Clicking a routing rule opens its editor below all the rules, where it can be off screen.

- Rule: 14. Mark: Partial.
- Evidence: `components/settings/TicketRoutingTab.tsx:311-328`; `components/settings/TicketRoutingRuleDrawer.tsx:153-162`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the shared `Drawer`; the rule is already in the address. Filed: . Fixed: .

### F17. The tab strip is written by hand.

- Rule: 13. Mark: Partial.
- Evidence: `components/settings/TicketingSettingsTabs.tsx:108-125`. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: `OverflowTabs`. Filed: . Fixed: .
