# `/security/detection-rules`: Detection Rules

- Component: `components/security/detectionRules/DetectionRulesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: publishing a rule set to a device; importing a large file; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no bulk action | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF8 (rule 13).

## Findings

### F1. A rule set that no longer exists shows a general error with Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/detectionRules/RuleSetEditor.tsx:138-149`, verified in code.
- Cost: B. Size: S.
- Fix: `NotFoundState`. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. What automatic quarantine does is explained only on hover.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/detectionRules/RuleSetEditor.tsx:339-341`, verified in code.
- Cost: B. Size: S.
- Fix: the text below the switch. Filed: . Fixed: .
- Belongs to: this area.

### F3. The description of a rule set cannot be changed after it was created.
- Rule: 3. Mark: Partial.
- Evidence: `components/security/detectionRules/RuleSetEditor.tsx:298` only shows it, verified in code.
- Cost: B. Size: S.
- Fix: edit it with the name. Filed: . Fixed: .
- Belongs to: this area.

### F4. The rule sets cannot be searched, filtered or sorted.
- Rule: 6. Mark: Fail.
- Evidence: `components/security/detectionRules/RuleSetList.tsx:49-72` draws them in the order they came, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar and `SortableTh`. Filed: . Fixed: .
- Belongs to: this area.

### F5. A rule set does not lead to what it found: there is no link to its sweeps or threats.
- Rule: 3. Mark: Partial.
- Evidence: a search for `/security/scans` in `components/security/detectionRules/` finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: a link to the sweeps and threats of this set. Filed: . Fixed: .
- Belongs to: this area.

### F6. A rule set in the list is not a link, so it cannot be opened in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/security/detectionRules/RuleSetList.tsx:49-61`, verified in code.
- Cost: C. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F7. The severity of a match in a test is shown as a code.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/detectionRules/RuleTestPanel.tsx:251`, verified in code.
- Cost: C. Size: S.
- Fix: the shared severity label. Filed: . Fixed: .
- Belongs to: this area.
