# `/remote`: Remote access

- Component: `components/remote/RemoteAccessPage.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: nothing skipped; the page is four link cards and reads no data.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: shows no object | code |
| 2 | Everything named is a link | n/a: shows no object | code |
| 3 | An object carries its actions | n/a: shows no object | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no counts or lists | code |
| 6 | One filter language | n/a: no list | code |
| 7 | A view before a page | n/a: no list | code |
| 8 | One action, one dialog | n/a: only links | code |
| 9 | Every action answers | n/a: only links | code |
| 10 | The customer is the spine | n/a: shows no organization's data | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a: no state | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | n/a: reads no data | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF7 (rule 4).

## Findings

### F1. A search for "rdp" or "remote desktop" leads here, and the page offers no remote desktop.
- Rule: 11. Mark: Partial.
- Evidence: the words are in `lib/paletteIndex.ts:34`; the cards are terminal, files, sessions and quick support (`components/remote/RemoteAccessPage.tsx:16`, `:31`, `:46`, `:60`). Verified in code.
- Cost: B. Size: M.
- Fix: a remote desktop card that opens the device launcher with Connect. Filed: . Fixed: .
- Belongs to: this area.

### F2. The overview shows no sessions, neither open ones nor the last ones.
- Rule: 13. Mark: Partial.
- Evidence: four links and no read in the component (`components/remote/RemoteAccessPage.tsx:15-73`). Verified in code.
- Cost: B. Size: M.
- Fix: tiles for open sessions and waiting support sessions that open their list. Filed: . Fixed: .
- Belongs to: needs a spec.
