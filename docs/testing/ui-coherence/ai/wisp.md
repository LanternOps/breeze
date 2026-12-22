# `/wisp`: Wisp

- Component: `components/wisp/WispHomePage.tsx`. Type: None of the four.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: talking by voice, the picker that attaches an object, and the settings of a delegation.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a conversation | code |
| 6 | One filter language | n/a, no list to filter | code |
| 7 | A view before a page | Pass | code |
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

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the workers `components/wisp/WispWorkersPanel.tsx:77-78`, the concerns `components/ai/WispConcernsPanel.tsx:566-567` and the activity `components/wisp/WispActivityPanel.tsx:64-75`; no Retry.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: times in `components/ai/WispConcernsPanel.tsx:391` and `components/wisp/WispCheckInChip.tsx:6-7`.

## Findings

### F1. "No specialists running" is said after looking only at the newest 50 activities.
- Rule: 15. Mark: Partial.
- Evidence: `components/wisp/WispWorkersPanel.tsx:7-8`, `components/wisp/WispWorkersPanel.tsx:55-58`, `components/wisp/WispWorkersPanel.tsx:80-81`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask the server for the running ones. Filed: . Fixed: .

### F2. A concern does not say which organization it is about, though the panel holds all of them.
- Rule: 10. Mark: Partial.
- Evidence: `components/ai/WispConcernsPanel.tsx:346-395`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the organization's name on each concern. Filed: . Fixed: .

### F3. The device or ticket a concern is about is not a link.
- Rule: 2. Mark: Partial.
- Evidence: `components/ai/WispConcernsPanel.tsx:381-384`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` for the subject. Filed: . Fixed: .
