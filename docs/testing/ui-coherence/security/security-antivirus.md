# `/security/antivirus`: Antivirus

- Component: `components/security/AntivirusPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself, marked on `/devices`; the row and bulk actions while they run; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | n/a: no dialog of its own | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay of its own | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF4 (rule 11), SF6 (rule 5).

## Findings

### F1. When the tiles cannot be read they show dashes, and when the counts per provider cannot be read that block is missing; neither case shows an error.
- Rule: 15. Mark: Partial.
- Evidence: the failure is only logged (`components/security/AntivirusPage.tsx:48-51`, `:63`) and nothing below the tiles says so (`:162`), verified in code.
- Cost: B. Size: S.
- Fix: the error state with Retry beside the tiles, as on Encryption. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. With no device in the list, the page says so and offers no next step.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/securityDeviceList.tsx:298-301` passes text only, verified in code.
- Cost: C. Size: S.
- Fix: the shared empty state with a next step. Filed: . Fixed: #15224.
- Belongs to: S1.

### F3. Two providers can have the same colour in the bar, because the colours repeat after four.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/AntivirusPage.tsx:28` and `:171`, verified in code.
- Cost: C. Size: S.
- Fix: more colours, or one "other" slice after the fourth. Filed: . Fixed: .
- Belongs to: this area.

### F4. The page is the Devices list with three columns and a filter, at an address of its own.
- Rule: 7. Mark: Partial.
- Evidence: `components/security/AntivirusPage.tsx:117-157` draws the tiles, and the rest is `components/security/securityDeviceList.tsx`, verified in code.
- Cost: C. Size: M.
- Fix: offer it as a saved set of columns and a filter on Devices, and keep this page only for the split by provider. Filed: . Fixed: .
- Belongs to: needs a spec.
