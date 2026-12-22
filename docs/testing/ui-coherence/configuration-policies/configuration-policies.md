# `/configuration-policies`: Configuration Policies

- Component: `components/configurationPolicies/ConfigurationPoliciesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser and the read-only role. The Copy dialog is marked with the record, `configuration-policies-id.md`.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. The name of a policy is plain text; the only way to open it is the small pencil at the end of the row.

- Rule: 2. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:473,566-575`; `components/configurationPolicies/ConfigurationPoliciesPage.tsx:223-225`. The pencil is a button, so a policy cannot be opened in a new browser tab. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` on the name. Filed: . Fixed: .

### F2. The groups, sites and organizations a policy applies to are plain text, and so are the policies that block a delete.

- Rule: 2. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:139-146,476-491`; `components/configurationPolicies/ConfigurationPoliciesPage.tsx:491-493`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` on each. Filed: . Fixed: .

### F3. The Active and Inactive cards ignore the status filter, while the Total beside them follows it: filtered on Active, the page can say Total 4, Active 4, Inactive 9.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigurationPoliciesPage.tsx:101-111,376-405`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one basis for the three numbers. Filed: . Fixed: .

### F4. The number of devices a policy reaches is plain text, and the three cards are not links.

- Rule: 5. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:151`; `components/configurationPolicies/appliesTo/ReachCount.tsx:27-31`; `components/configurationPolicies/ConfigurationPoliciesPage.tsx:376-405`. The Applies-to panel links the same number (`components/configurationPolicies/appliesTo/AssignmentPreview.tsx:33-42`). Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link the number to the Devices list; let a card set the status filter. Filed: . Fixed: .

### F5. The list cannot be sorted and has no page-size choice.

- Rule: 13. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:405-425,608-640`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `SortableTh` with sorting on the server; the shared pager. Filed: . Fixed: .

### F6. Policies cannot be filtered by feature, though the list has a Features column: "which policies set patching" means reading every page.

- Rule: 6. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:328-401,416-419`. Verified in code.
- Cost: B. Size: M.
- Belongs to: F1 to F4.
- Fix: `FilterBar` with a feature filter. Filed: . Fixed: .

### F7. When the device counts cannot be read, they disappear without a word.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:287-295`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `MissingValue` with the reason. Filed: . Fixed: .

### F8. The delete question does not say how many devices lose their settings, and a delete that worked says nothing.

- Rule: 9. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigurationPoliciesPage.tsx:253-270,471-479`; Deactivate on the record does say it (`components/configurationPolicies/page/PolicyStateActions.tsx:103-125`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the reach in the question, and a success message. Filed: . Fixed: .

### F9. When the list cannot be read, the whole page is replaced, header and New policy button included.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigurationPoliciesPage.tsx:306-321`; Retry is there. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` in the place of the table. Filed: . Fixed: .

### F10. With no match, the text says to change the search, but there is no Clear button.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:455-458`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `NoMatchState`. Filed: . Fixed: .

### F11. Activate, Deactivate and Archive are not on the row; the record must be opened first.

- Rule: 3. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:564-599`: Edit, Copy and Delete as three icons. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ActionMenu` with the actions of the record. Filed: . Fixed: .

### F12. Whose policy it is stands in small print under the name, not in a column.

- Rule: 10. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:476-491`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: an Organization column while all organizations are in view. Filed: . Fixed: .

### F13. The sidebar says "Config Policies", the page "Configuration Policies".

- Rule: 4. Mark: Partial.
- Evidence: `components/layout/Sidebar.tsx:410`; `components/configurationPolicies/ConfigurationPoliciesPage.tsx:326-330`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Configuration policies", as the glossary has it. Filed: . Fixed: .

### F14. The date, "Page 1 of 2" and one error text are written in the component (shared faults 2 and 6).

- Rule: 4. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigPolicyList.tsx:198-203,610-615`; `components/configurationPolicies/ConfigurationPoliciesPage.tsx:204`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `formatDateTime`, one translated sentence. Filed: . Fixed: .

### F15. The header and the table are written by hand (shared faults 1 and 4).

- Rule: 13. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigurationPoliciesPage.tsx:324-357`; `components/configurationPolicies/ConfigPolicyList.tsx:404-606`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`, `ObjectList`. Filed: . Fixed: .

### F16. The delete question is an overlay written by hand (shared fault 4).

- Rule: 14. Mark: Partial.
- Evidence: `components/configurationPolicies/ConfigurationPoliciesPage.tsx:459-522`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .
