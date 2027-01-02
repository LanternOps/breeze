# `/security/user-risk`: User Risk

- Component: `components/security/UserRiskPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: how the score is made; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no dialog | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF3 (rule 4), SF5 (rule 12), SF7 (rule 10).

## Findings

### F1. While another person's detail loads, the page still shows the previous person, and the two feedback buttons already count for the new one.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:250-253` and `:292-296`; the buttons use the new choice at `:298-312`, verified in code.
- Cost: A. Size: S.
- Fix: clear the detail when the choice changes. Filed: . Fixed: .
- Belongs to: this area.

### F2. The list holds the 25 highest scores from 50 up and does not say that there are more.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:162`; the total the server sends is not used, verified in code.
- Cost: B. Size: S.
- Fix: page the list, and say the limit of 50. Filed: . Fixed: .
- Belongs to: this area.

### F3. The user's name is plain text.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/UserRiskPage.tsx:466-471` and `:502-508`, verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F4. Nothing can be done about a risky user from here but to rate the finding.
- Rule: 3. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:298-312` are the only actions, verified in code.
- Cost: B. Size: M.
- Fix: links to the user's devices, sessions and tickets. Filed: . Fixed: .
- Belongs to: this area.

### F5. The list cannot be searched or filtered.
- Rule: 6. Mark: Fail.
- Evidence: `components/security/UserRiskPage.tsx:461-471` draws the rows, and a search for `<input` and `<select` in the file finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.

### F6. The detail shows the last six events and does not say that it is cut.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:619`, verified in code.
- Cost: C. Size: S.
- Fix: say how many there are. Filed: . Fixed: .
- Belongs to: this area.

### F7. The tiles do not open a list.
- Rule: 5. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:426-441`, verified in code.
- Cost: C. Size: S.
- Fix: comes with the change above. Filed: . Fixed: .
- Belongs to: this area.

### F8. The tiles are statistics about the model, not about users to look at.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/UserRiskPage.tsx:426-441`, verified in code.
- Cost: C. Size: M.
- Fix: lead with how many users are at high risk. Filed: . Fixed: .
- Belongs to: this area.
