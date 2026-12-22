# `/ai-for-office`: AI for Office

- Component: `components/clientAi/AiForOfficePage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the add-in itself.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, settings and logs | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Organizations | One row per organization, with a link to its policy. F9. |
| Policy | Opened from a row: an editor for one organization. F1 to F4. |
| Sessions | A log with filters and a transcript. F5 to F8. |
| Usage | Figures per organization and a CSV file. F5 and F6. |
| Templates | Prompts for all organizations or one. F6. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the transcript has no Retry: `components/clientAi/SessionsTab.tsx:555-560`.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: a bare spinner in the policy `components/clientAi/PolicyEditor.tsx:311-316` and in the usage `components/clientAi/UsageTab.tsx:259-262`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: plain text: `components/clientAi/OrgsTab.tsx:245`.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: the organizations have no search and no sorting; sessions and usage have their own controls: `components/clientAi/SessionsTab.tsx:325-400`, `components/clientAi/UsageTab.tsx:225-262`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: `components/clientAi/SessionsTab.tsx:155-167`; the open session too.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: header `components/clientAi/AiForOfficePage.tsx:86-93`, tabs `components/clientAi/AiForOfficePage.tsx:98-116`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: `components/clientAi/SessionsTab.tsx:115`, `components/clientAi/SessionsTab.tsx:629`, `components/clientAi/SessionsTab.tsx:646`; the date in `components/clientAi/TemplatesTab.tsx:314`.

## Findings

### F1. When the users cannot be read, the policy says that no users have signed in yet.
- Rule: 15. Mark: Fail.
- Evidence: a failed read is dropped `components/clientAi/PolicyEditor.tsx:189-191`; the empty text then stands `components/clientAi/PolicyEditor.tsx:462-464`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry in place of the empty text. Filed: . Fixed: .

### F2. The policy editor does not say which organization it changes.
- Rule: 10. Mark: Fail.
- Evidence: `components/clientAi/PolicyEditor.tsx:343-354`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the organization's name in the title. Filed: . Fixed: .

### F3. Going back with unsaved edits loses them without a warning.
- Rule: 9. Mark: Fail.
- Evidence: `components/clientAi/PolicyEditor.tsx:345` calls the way back at once; a search for `dirty` and `beforeunload` in the file finds nothing. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask first. Filed: . Fixed: .

### F4. A limit out of range is saved as another value, and the message says it was saved.
- Rule: 9. Mark: Fail.
- Evidence: zero per minute becomes 10 and zero per hour 500, a negative budget becomes no limit, zero days become 1: `components/clientAi/PolicyEditor.tsx:212-221`, `components/clientAi/PolicyEditor.tsx:239-243`. The message is the same as for any save `components/clientAi/PolicyEditor.tsx:275-283`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: refuse the value at the field. Filed: . Fixed: .

### F5. With an organization selected in the header, Sessions, Usage and the CSV file hold only that one, while the filter says "All organizations".
- Rule: 10. Mark: Fail.
- Evidence: the tabs send no organization `components/clientAi/UsageTab.tsx:96-98`, `components/clientAi/SessionsTab.tsx:223-229`, and the shared read adds the header's (`stores/auth.ts:1700-1701`); the filter's label `components/clientAi/UsageTab.tsx:232`, `components/clientAi/SessionsTab.tsx:340`; the file `components/clientAi/UsageTab.tsx:169-172`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: start the filter from the header's organization, or ask for all. Filed: . Fixed: .

### F6. When the organizations cannot be read, the filter offers only "All organizations", and a new template only all organizations.
- Rule: 15. Mark: Fail.
- Evidence: `components/clientAi/UsageTab.tsx:87`, `components/clientAi/SessionsTab.tsx:190`, `components/clientAi/SessionsTab.tsx:209`, `components/clientAi/TemplatesTab.tsx:187`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say so at the choice. Filed: . Fixed: .

### F7. The day filter of the sessions uses UTC days, while the times in the table are local.
- Rule: 6. Mark: Partial.
- Evidence: `components/clientAi/SessionsTab.tsx:223-229`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: send local day borders. Filed: . Fixed: .

### F8. A session opens only by a click on its row, not by keyboard or in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/clientAi/SessionsTab.tsx:457-459`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a link on the row's first cell. Filed: . Fixed: .

### F9. "Active" on an organization means only that consent was given; it is shown also where AI is off.
- Rule: 4. Mark: Partial.
- Evidence: `components/clientAi/OrgsTab.tsx:59-65`; the next column says whether AI is on `components/clientAi/OrgsTab.tsx:246-256`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one status from both facts, or the word Consent. Filed: . Fixed: .
