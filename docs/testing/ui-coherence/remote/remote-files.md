# `/remote/files`: Start file transfer, Start terminal session

- Component: `components/remote/RemoteDeviceLauncherPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself, marked on `/devices`; the older list in the same file, drawn only when the new one is not available. `/remote/terminal` is the same component in its terminal mode.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF7 (rule 4), SF8 (rule 11).

## Findings

### F1. A partner with no organizations is told "No online devices are available."
- Rule: 15. Mark: Partial.
- Evidence: the empty scope uses the same text as an empty list (`components/remote/RemoteDeviceLauncherPage.tsx:117-118`, `:122-136`). Verified in code.
- Cost: C. Size: S.
- Fix: `EmptyState` that says there is no organization yet, with the step to add one. Filed: . Fixed: .
- Belongs to: this area.
