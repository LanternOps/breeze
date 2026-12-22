# `/endpoint-messages`: Endpoint messages

- Component: `components/endpointMessages/EndpointMessagesPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the Send message dialog, which opens from a device and not from this page; how a device shows the message.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no bulk action on messages | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF5 (rule 4), SF6 (rule 10).

## Findings

### F1. "Message retracted." appears while the retract still waits for the device.
- Rule: 9. Mark: Partial.
- Evidence: the page shows `retractSuccess` unless a result is `failed` (`components/endpointMessages/EndpointMessagesPage.tsx:127-132`); the answer says `retracted` with `via: 'command'` for a retract that is only queued (`lib/endpointMessages.ts:203-211`, `apps/api/src/services/endpointMessaging/retract.ts:10-15`). A retract that fails later is recorded as `retract_failed` (`apps/api/src/services/endpointMessaging/commandResults.ts:102-115`) and shows only as that code in the Error column (`components/endpointMessages/EndpointMessageDetailView.tsx:108`). Verified in code.
- Cost: A. Size: S.
- Fix: say "retract sent, waiting for N devices" when `via` is `command`, and put a sentence in place of the code. Filed: . Fixed: .
- Belongs to: this area.

### F2. The list cannot be searched or filtered, not even by severity or date.
- Rule: 6. Mark: Fail.
- Evidence: `components/endpointMessages/EndpointMessagesPage.tsx:179-214` draws the rows and a load-more button; no filter control in the file. Verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar with severity, status and date. Filed: . Fixed: .
- Belongs to: F1.

### F3. Who sent a message is not shown.
- Rule: 2. Mark: Partial.
- Evidence: `createdBy` is in the list type (`lib/endpointMessages.ts:159`); the row shows only a badge for messages sent by AI (`components/endpointMessages/EndpointMessagesPage.tsx:205`). Verified in code.
- Cost: B. Size: M.
- Fix: show the sender by name in the row and in the detail; the API sends only an id today. Filed: . Fixed: .
- Belongs to: this area.

### F4. A new message cannot be started here, and the empty list does not say where it is started.
- Rule: 3. Mark: Partial.
- Evidence: the empty state is one sentence (`components/endpointMessages/EndpointMessagesPage.tsx:190`); no send action in the file. Verified in code.
- Cost: B. Size: S.
- Fix: `EmptyState` with the way to Send message; the same action in the header. Filed: . Fixed: .
- Belongs to: this area.

### F5. The menu says "Messages", the page says "Endpoint messages"; everywhere else the thing is a device.
- Rule: 4. Mark: Partial.
- Evidence: `locales/en/common.json:120`, `locales/en/pages.json:183`. Verified in code.
- Cost: C. Size: S.
- Fix: one name in the menu, the title and the palette. Filed: . Fixed: .
- Belongs to: this area.
