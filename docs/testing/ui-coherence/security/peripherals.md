# `/peripherals`: Peripheral Control

- Component: `components/peripherals/PeripheralPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: part of the policy form (lines 345 to 562 were read quickly); a real device being blocked; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF5 (rule 12), SF7 (rule 10), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| Policies | At most 100, without a word (F2). No organization column. |
| Activity | Pages with "from–to of total". Its filters are not in the address and most have no label (F6). The same part is on the device record. |

## Findings

### F1. A policy cannot be aimed: a new one covers a whole organization or all organizations, and the form offers no site, group or device.
- Rule: 5. Mark: Fail.
- Evidence: `components/peripherals/PeripheralPolicyForm.tsx:38-40` and `:151-155`; on editing, the target is only shown (`:309-324`), verified in code.
- Cost: A. Size: M.
- Fix: the shared target picker. Filed: . Fixed: .
- Belongs to: this area.

### F2. The list shows at most 100 policies and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/peripherals/PeripheralPoliciesList.tsx:65-73`; the server sends a total (`apps/api/src/routes/peripheralControl.ts:621-625`), verified in code.
- Cost: B. Size: S.
- Fix: pages with the total. Filed: . Fixed: .
- Belongs to: this area.

### F3. An exception without a vendor, product or serial number is dropped on saving, without a message.
- Rule: 9. Mark: Partial.
- Evidence: `components/peripherals/PeripheralPolicyForm.tsx:136-137`, verified in code.
- Cost: B. Size: S.
- Fix: mark the row and stop the save. Filed: . Fixed: .
- Belongs to: this area.

### F4. A policy cannot be switched off or deleted from the list.
- Rule: 3. Mark: Fail.
- Evidence: `components/peripherals/PeripheralPoliciesList.tsx:215-222` only opens the form; the server can (`apps/api/src/routes/peripheralControl.ts:856`), verified in code.
- Cost: B. Size: S.
- Fix: a row menu. Filed: . Fixed: .
- Belongs to: this area.

### F5. The policy of an event is plain text, and a policy in the list is a click on the row, not a link.
- Rule: 2. Mark: Fail.
- Evidence: `components/peripherals/PeripheralActivityLog.tsx:292-295`; `components/peripherals/PeripheralPoliciesList.tsx:215-222`, verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F6. The two date filters of the activity have no label, type and vendor have only a placeholder, and the type of device is typed freely.
- Rule: 6. Mark: Partial.
- Evidence: `components/peripherals/PeripheralActivityLog.tsx:151-186`, verified in code.
- Cost: B. Size: S.
- Fix: the shared filter bar with a list of types. Filed: . Fixed: .
- Belongs to: this area.

### F7. A blocked device cannot be allowed from its event; the technician opens the policy and types the numbers.
- Rule: 3. Mark: Fail.
- Evidence: the row at `components/peripherals/PeripheralActivityLog.tsx:246-304` has no action; the server has one (`apps/api/src/routes/peripheralControl.ts:920`), verified in code.
- Cost: B. Size: M.
- Fix: "Allow this device" on the event. Filed: . Fixed: .
- Belongs to: this area.

### F8. With no policy matching the filter, the list says "Create one to get started."
- Rule: 15. Mark: Fail.
- Evidence: `components/peripherals/PeripheralPoliciesList.tsx:183-191`, verified in code.
- Cost: C. Size: S.
- Fix: `NoMatchState`. Filed: . Fixed: #15224.
- Belongs to: S1.

### F9. The policy form is a hand-made panel, and its close button has no name.
- Rule: 14. Mark: Fail.
- Evidence: `components/peripherals/PeripheralPolicyForm.tsx:212` and `:220-226`, verified in code.
- Cost: C. Size: S.
- Fix: the shared `Dialog`. Filed: . Fixed: .
- Belongs to: this area.

### F10. Dates are written with the browser's own format.
- Rule: 4. Mark: Partial.
- Evidence: `components/peripherals/PeripheralPoliciesList.tsx:272`, verified in code.
- Cost: C. Size: S.
- Fix: the shared date format. Filed: . Fixed: .
- Belongs to: this area.

### F11. The device of an event is a link made by the page, without its state or actions.
- Rule: 1. Mark: Partial.
- Evidence: `components/peripherals/PeripheralActivityLog.tsx:274-290`, verified in code.
- Cost: C. Size: S.
- Fix: `DeviceCell`. Filed: . Fixed: .
- Belongs to: this area.
