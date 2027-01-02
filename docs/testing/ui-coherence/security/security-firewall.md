# `/security/firewall`: Firewall

- Component: `components/security/FirewallPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself, marked on `/devices`; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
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

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF4 (rule 11), SF6 (rule 5).

## Findings

### F1. With no device in the list, the page says so and offers no next step.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/securityDeviceList.tsx:298-301` passes text only, verified in code.
- Cost: C. Size: S.
- Fix: the shared empty state with a next step. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. The page is the Devices list with a firewall column and a filter, at an address of its own.
- Rule: 7. Mark: Partial.
- Evidence: `components/security/FirewallPage.tsx:160-200` draws the tiles, and the rest is `components/security/securityDeviceList.tsx`, verified in code.
- Cost: C. Size: M.
- Fix: offer it as a saved set of columns and a filter on Devices. Filed: . Fixed: .
- Belongs to: needs a spec.
