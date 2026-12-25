# `/security/recommendations`: Security Recommendations

- Component: `components/security/RecommendationsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the paging with many recommendations; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the object has no other home | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a: one card per advice not per object | code |
| 8 | One action, one dialog | n/a: no dialog | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF4 (rule 11), SF5 (rule 12), SF6 (rule 5).

## Findings

### F1. When no device has been measured, the page looks as if nothing needs fixing.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/helpers.ts:1125-1128` answers an empty list, drawn as "no recommendations match your filters" at `components/security/RecommendationsPage.tsx:336-339`, verified in code.
- Cost: A. Size: S.
- Fix: an empty state that says no data has arrived yet. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. Devices that sent no reading are counted as affected, so the page asks to fix what nobody measured.
- Rule: 15. Mark: Fail.
- Evidence: missing data scores 50 to 70 (`apps/api/src/services/securityPosture.ts:216-221`, `:265-270`, `:302-310`, `:374-383`), under every limit at `apps/api/src/routes/security/helpers.ts:1163-1167`, verified in code.
- Cost: A. Size: M.
- Fix: leave out a factor with no data, and show "no data" as its own number. Filed: . Fixed: .
- Belongs to: this area.

### F3. The number of affected devices is plain text; the technician cannot open those devices.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/RecommendationsPage.tsx:392-396`, verified in code.
- Cost: A. Size: M.
- Fix: a link that opens the Devices list on that set. Filed: . Fixed: .
- Belongs to: this area.

### F4. "Mark complete" gives no message when it worked.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/RecommendationsPage.tsx:161-177` sets no success message, verified in code.
- Cost: B. Size: S.
- Fix: a success message in `runAction`. Filed: . Fixed: .
- Belongs to: this area.

### F5. A completed recommendation opens again at the next reading that still shows the problem, and the page does not say so.
- Rule: 9. Mark: Partial.
- Evidence: `apps/api/src/routes/security/helpers.ts:461-478`, verified in code.
- Cost: B. Size: S.
- Fix: say on the button that it opens again when the devices still report it. Filed: . Fixed: .
- Belongs to: this area.

### F6. "Critical & high" also counts what was completed or dismissed.
- Rule: 5. Mark: Fail.
- Evidence: `apps/api/src/routes/security/recommendations.ts:94`, verified in code.
- Cost: B. Size: S.
- Fix: count open ones only. Filed: . Fixed: .
- Belongs to: this area.

### F7. When only one organization is affected, the card does not name it.
- Rule: 10. Mark: Partial.
- Evidence: `components/security/RecommendationsPage.tsx:427-443` names organizations only when there are several, verified in code.
- Cost: B. Size: S.
- Fix: always name it, with a link. Filed: . Fixed: .
- Belongs to: this area.

### F8. A recommendation cannot be acted on: it lists steps, and no step leads to the policy or the devices.
- Rule: 3. Mark: Partial.
- Evidence: `components/security/RecommendationsPage.tsx:399-425`, verified in code.
- Cost: B. Size: M.
- Fix: a link per category to the page that fixes it. Filed: . Fixed: .
- Belongs to: this area.

### F9. One category mixes threats, open ports and old operating systems under one number.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/security/helpers.ts:1156-1181`, verified in code.
- Cost: B. Size: M.
- Fix: one recommendation per cause. Filed: . Fixed: .
- Belongs to: this area.

### F10. With no filter set, an empty page still says that nothing matches the filters.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/RecommendationsPage.tsx:336-339`, verified in code.
- Cost: C. Size: S.
- Fix: `NoMatchState` only when a filter is set. Filed: . Fixed: #15224.
- Belongs to: S1.

### F11. The three filters are drawn on the page and are not the shared filter bar.
- Rule: 6. Mark: Partial.
- Evidence: `components/security/RecommendationsPage.tsx:266-333`, verified in code.
- Cost: C. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.
