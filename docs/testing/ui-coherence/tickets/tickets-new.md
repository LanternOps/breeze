# `/tickets/new`: Create ticket

- Component: `apps/web/src/components/tickets/CreateTicketPage.tsx`. Type: Editor.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser; every field type of an intake form in use. The create dialogs of Alerts, AI chat and Vulnerabilities were read only for the fields they offer; they belong to those areas.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, lists no object | code |
| 2 | Everything named is a link | n/a, names appear only as choices in the form | code |
| 3 | An object carries its actions | n/a, no object row or card | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no list | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, a form | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Pass | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

Paths below start at `apps/web/src/` unless they name another folder.

What the marks without a finding rest on:

- Rule 10: the header's organization is the default (`components/tickets/CreateTicketPage.tsx:145-149`), and the field is first on the form.
- Rule 12: `#orgId=` and `#deviceId=` prefill the form (`components/tickets/CreateTicketPage.tsx:40-50`).
- Rule 13: one form and one Save. The rule asks for `PageHeader` only on lists.

## Findings

### F1. Leaving the form throws away what was typed, without asking
- Rule: 14. Mark: Partial.
- Evidence: Cancel is a plain link (`components/tickets/CreateTicketPage.tsx:486`), and a search of the file for `beforeunload`, `useUnsavedGuard` and `useRegisterDirtyForm` finds nothing, so a sidebar link does the same. The guard exists: `components/settings/partnerSettings/useUnsavedGuard.ts:12`. Verified in code.
- Cost: B. Size: M.
- Fix: `useUnsavedGuard`, once it asks with `ConfirmDialog`: today it uses `window.confirm` and is on that rule's list of debt (`apps/web/src/lib/__tests__/baselines/no-window-confirm.txt`). Filed: . Fixed: .

### F2. Changing the organization silently clears the device, the requester and the answers of an intake form
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/CreateTicketPage.tsx:160-165`, `:194-197`, `:209-210`; the reset is right, but nothing says it happened. Verified in code.
- Cost: B. Size: S.
- Fix: one line under the organization, or a question once a form has answers. Filed: . Fixed: .

### F3. A ticket started from an alert, a chat or a vulnerability gets a different form
- Rule: 8. Mark: Partial.
- Evidence: the alert's form has subject, description, priority and category (`components/alerts/CreateTicketFromAlertDialog.tsx:148-211`): no requester, type or intake form. Chat has its own (`components/ai/CreateTicketFromChatModal.tsx:96-194`), and so do vulnerabilities (`components/vulnerabilities/CreateVulnTicketModal.tsx:60-98`). The rest is filled in afterwards on the ticket. Verified in code.
- Cost: B. Size: L.
- Fix: decide which fields every start of a ticket carries, then one shared form that is prefilled. Filed: . Fixed: .

### F4. When categories, requesters or intake forms fail to load, the form just looks shorter
- Rule: 15. Mark: Partial.
- Evidence: categories, when the server answers with an error: `components/tickets/CreateTicketPage.tsx:124-136`; intake forms: `:217-228`; requesters: `lib/ticketRequesters.ts:28-31`. The last two only log to the console. The alert's form already says so and offers Retry for categories (`components/alerts/CreateTicketFromAlertDialog.tsx:201-207`). Verified in code.
- Cost: B. Size: S.
- Fix: a line at the field with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the category, the requester and the intake forms each say at the field what could not be loaded, with Retry, and the ticket can still be saved.

### F5. Create ticket is grey without saying what is missing
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/CreateTicketPage.tsx:487`; with no organization chosen the other fields are grey too (`:391`, `:446`, `:450`). Verified in code.
- Cost: C. Size: S.
- Fix: a title naming the missing field; a hint when no organization is chosen. Filed: . Fixed: .

### F6. The device is chosen with a search box above a plain select, not with the picker the open ticket uses
- Rule: 6. Mark: Partial.
- Evidence: `components/tickets/CreateTicketPage.tsx:441-455`; the open ticket uses `DeviceOptionPicker` (`components/tickets/TicketDeviceEditor.tsx:54-66`). Verified in code.
- Cost: C. Size: S.
- Fix: `DeviceOptionPicker` in single mode. Filed: . Fixed: .

### F7. Some words on the form are always English
- Rule: 4. Mark: Partial.
- Evidence: "This field is required" (`components/tickets/CreateTicketPage.tsx:250`), "Some responses are invalid…" (`:255`), "Search devices" (`:443`, `:447`), "Load more" (`:455`). Verified in code.
- Cost: C. Size: S.
- Fix: translation keys. The shared picker has the same two English words (`components/filters/DeviceOptionPicker.tsx:67`, `:158`). Filed: . Fixed: .

### F8. The palette has no "New ticket"
- Rule: 11. Mark: Partial.
- Evidence: the quick actions are new device, run script, alert rules and shortcuts (`components/layout/CommandPalette.tsx:165-170`). The page is reached from the queue or by the key chord (`lib/keyboard/goToShortcuts.ts:50`). Verified in code.
- Cost: C. Size: S.
- Fix: a quick action. Filed: . Fixed: .
