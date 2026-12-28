# `/incidents`: Security Response

- Component: `components/incidents/IncidentsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a real provider's findings; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no action on the page | code |
| 9 | Every action answers | n/a: no action on the page | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF5 (rule 12), SF7 (rule 10).

## Findings

### F1. A notice about caller verification links to a page that does not exist.
- Rule: 11. Mark: Partial.
- Evidence: `apps/api/src/jobs/callerVerificationPublisher.ts:126` and `:176` link to `/security/incidents`; `pages/security/` has no such page, verified in code.
- Cost: A. Size: S.
- Fix: link to `/incidents`, or to the incident. Filed: . Fixed: .
- Belongs to: this area.

### F2. The list does not show which device a finding is about, though the data has it.
- Rule: 2. Mark: Fail.
- Evidence: the row type has `deviceId` (`components/incidents/IncidentsPage.tsx:31`); the columns are at `:219-227`, verified in code.
- Cost: A. Size: S.
- Fix: a `DeviceCell` column. Filed: . Fixed: .
- Belongs to: this area.

### F3. A finding cannot be acted on here: it links either to the provider's own portal or to the general EDR page, never to the finding in Breeze.
- Rule: 3. Mark: Fail.
- Evidence: `components/incidents/IncidentsPage.tsx:271-289`, verified in code.
- Cost: A. Size: M.
- Fix: promote it in place, or link to the finding. Filed: . Fixed: .
- Belongs to: this area.

### F4. The title of an incident is not a link, so it cannot be opened in a new tab; a click on the row works only for some rows.
- Rule: 2. Mark: Fail.
- Evidence: `components/incidents/IncidentsPage.tsx:127-131` and `:232-239`, verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F5. Every filter or page change replaces the whole page with a spinner.
- Rule: 15. Mark: Partial.
- Evidence: `components/incidents/IncidentsPage.tsx:142-151`, verified in code.
- Cost: B. Size: S.
- Fix: keep the rows while loading. Filed: . Fixed: #15224.
- Belongs to: S1.

### F6. An incident can be neither created nor closed from this page.
- Rule: 3. Mark: Fail.
- Evidence: the server has both (`apps/api/src/routes/incidents.ts:73`, `:408`); a search for `POST` in `components/incidents/IncidentsPage.tsx` finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: New incident in the header, Close on the row. Filed: . Fixed: .
- Belongs to: this area.

### F7. The list can be filtered only by kind, not by severity, status, source or text.
- Rule: 6. Mark: Partial.
- Evidence: `components/incidents/IncidentsPage.tsx:189-214`; the server also takes a source (`apps/api/src/routes/incidents.ts:343`), verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.

### F8. Several incidents cannot be selected or closed together.
- Rule: 5. Mark: Fail.
- Evidence: `components/incidents/IncidentsPage.tsx:219-239` has no selection, verified in code.
- Cost: B. Size: M.
- Fix: the shared list selection. Filed: . Fixed: .
- Belongs to: this area.

### F9. EDR findings are listed here and on the EDR page, with other columns.
- Rule: 1. Mark: Partial.
- Evidence: `components/incidents/IncidentsPage.tsx:219-227` against `components/security/S1ThreatList.tsx:344-365`, verified in code.
- Cost: B. Size: L.
- Fix: one list of findings. Filed: . Fixed: .
- Belongs to: needs a spec.
