# `/ai/wisp/thread/[threadId]`: Wisp thread

- Component: `components/wisp/WispThreadPage.tsx`. Type: None of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the settings of a delegation and the dialog that confirms it is you; the chat's own parts are marked on `/ai/chat`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, one thread | code |
| 6 | One filter language | n/a, no list to filter | code |
| 7 | A view before a page | n/a, one thread | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | n/a, a tool page | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/wisp/WispThreadPage.tsx:92`; Retry is there.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: an empty box, without a word: `components/wisp/WispThreadPage.tsx:176-178`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: blank when the name is not known: `components/wisp/WispThreadPage.tsx:195`.

## Findings

### F1. A thread whose delegation has ended shows none of what Wisp did or said; a paused one does.
- Rule: 15. Mark: Partial.
- Evidence: `components/wisp/WispHomeThread.tsx:393-398`; the rail leaves its panels out too `components/wisp/WispRail.tsx:100-103`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the history, to read only, as when paused. Filed: . Fixed: .

### F2. When the conversation cannot be opened, the posts and the history are hidden with it.
- Rule: 15. Mark: Partial.
- Evidence: `components/wisp/WispHomeThread.tsx:417-429`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the history above the error, as when AI is not set up. Filed: . Fixed: .

### F3. When the live activity cannot be read, Wisp looks idle.
- Rule: 15. Mark: Partial.
- Evidence: `components/wisp/WispThreadPage.tsx:74-79`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the state is not known. Filed: . Fixed: .
