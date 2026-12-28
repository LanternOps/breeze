# `/incidents/[id]`: Security incident

- Component: `components/incidents/IncidentDetailPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: network isolation while it runs; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no list of objects with actions | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF3 (rule 4), SF8 (rule 13).

## Tabs

| Tab | Where it differs |
|---|---|
| Overview | The first tab: the summary, what was learned, the affected devices (F1) and their isolation. |
| Timeline | In the order it happened, oldest first. It names who wrote a note, changed the status or closed; for the other steps it says Technician, Breeze AI or System. Notes are added from the header. |
| Evidence | Kind and collector in words. The hash is cut, and a button copies all of it (F6). |
| Actions | A reversed action says so (F4). |

## Findings

### F1. The record does not list the affected devices; at most it shows those that were isolated.
- Rule: 2. Mark: Fail.
- Evidence: `components/incidents/IncidentDetailPage.tsx:220` and `components/devices/networkIsolation/IncidentIsolation.tsx:29-49`, verified in code.
- Cost: A. Size: S.
- Fix: a list of the devices, each a link with its actions. Filed: . Fixed: the devices are listed on the Overview tab, each a link.
- Belongs to: this area.

### F2. An incident cannot be worked on: its record has no way to change the status, close it, assign it, add a note or get the report.
- Rule: 3. Mark: Fail.
- Evidence: the server closes and reports (`apps/api/src/routes/incidents.ts:408`, `:508`); a search for `/close` and `/report` in `components/incidents/IncidentDetailPage.tsx` finds nothing, verified in code.
- Cost: A. Size: M.
- Fix: the actions in the record header. Filed: . Fixed: the steps, Close, Add note and Report are in the header. Assigning a person is still open.
- Belongs to: C1.

### F3. The record does not say whose incident it is.
- Rule: 10. Mark: Fail.
- Evidence: the facts at `components/incidents/IncidentDetailPage.tsx:200-218` have no organization, verified in code.
- Cost: B. Size: S.
- Fix: the organization, as a link. Filed: . Fixed: the organization is in the header, as a link.
- Belongs to: C1.

### F4. An action that was reversed looks as if it is still in force.
- Rule: 15. Mark: Partial.
- Evidence: `components/incidents/IncidentDetailPage.tsx:47-48` reads it, `:341-363` does not draw it, verified in code.
- Cost: B. Size: S.
- Fix: "Reversed" with its time. Filed: . Fixed: "Reversed", with its time where the timeline has it.
- Belongs to: this area.

### F5. The open tab is not in the address.
- Rule: 12. Mark: Fail.
- Evidence: `components/incidents/IncidentDetailPage.tsx:108` and `:251`, verified in code.
- Cost: B. Size: S.
- Fix: `useHashState`; comes with the record shell. Filed: . Fixed: with the record layout.
- Belongs to: C1.

### F6. The hash of a piece of evidence is cut to twelve characters and cannot be copied.
- Rule: 4. Mark: Partial.
- Evidence: `components/incidents/IncidentDetailPage.tsx:408`, verified in code.
- Cost: B. Size: S.
- Fix: a copy button for the whole hash. Filed: . Fixed: a copy button for the whole hash.
- Belongs to: this area.

### F7. An incident that does not exist says "Incident not found" and offers "Try again", which cannot help.
- Rule: 15. Mark: Partial.
- Evidence: `components/incidents/IncidentDetailPage.tsx:120-123` and `:162-171`, verified in code.
- Cost: B. Size: S.
- Fix: `NotFoundState`. Filed: . Fixed: with the record layout.
- Belongs to: S1.

### F8. The finding that started the incident is not linked.
- Rule: 2. Mark: Fail.
- Evidence: the facts at `components/incidents/IncidentDetailPage.tsx:200-218` have no source, verified in code.
- Cost: B. Size: M.
- Fix: a link to the source finding. Filed: . Fixed: .
- Belongs to: this area.

### F9. The record is built by hand: tabs, header and facts are not the record shell.
- Rule: 13. Mark: Partial.
- Evidence: `components/incidents/IncidentDetailPage.tsx:246-266`, verified in code.
- Cost: C. Size: M.
- Fix: the record shell. Filed: . Fixed: with the record layout.
- Belongs to: C1.
