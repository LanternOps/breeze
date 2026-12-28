# `/dns-security`: DNS Security

- Component: `components/dnsSecurity/DnsSecurityPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: a real provider and its sync; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: the object has no other home | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF5 (rule 12), SF6 (rule 5), SF7 (rule 10).

## Tabs

| Tab | Where it differs |
|---|---|
| Overview | Tiles and top domains, none of them linked (F5). No period is named (F4). |
| Events | Says "N of total" and loads more. Its filters are not in the address. |
| Integrations | Says clearly what is syncing or being removed. Does not name the organization (F3). |
| Policies | Does not say whether a list reached the provider (F2). |

## Findings

### F1. When only one of the two reads fails, the Overview shows no error: the tiles read 0, or it says that no domain was blocked.
- Rule: 15. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityOverviewTab.tsx:57`, `:71` and `:76-78`; the zeros at `:104-127`, the text at `:152-155`, verified in code.
- Cost: A. Size: S.
- Fix: `PartialFailureNotice`, and a dash for a number that was not read. Filed: . Fixed: .
- Belongs to: S1.

### F2. A policy that did not reach the provider looks like one that did.
- Rule: 15. Mark: Fail.
- Evidence: the page reads `syncStatus` and `lastSynced` (`components/dnsSecurity/DnsSecurityPoliciesTab.tsx:32-33`) and draws neither, verified in code.
- Cost: A. Size: S.
- Fix: the sync state and its time on each policy. Filed: . Fixed: .
- Belongs to: this area.

### F3. Neither the integrations nor the policies say which organization they are for, and no page shows which organizations and sites are covered (S11).
- Rule: 10. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:300-308`, though the row has it (`:34`); `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:22`. The organization is chosen once, in `components/dnsSecurity/AddDnsIntegrationModal.tsx:203-222`, verified in code.
- Cost: A. Size: L.
- Fix: an organization column first; a view of covered and uncovered organizations needs a spec. Filed: . Fixed: .
- Belongs to: needs a spec.

### F4. The Overview does not name its period: it counts all events, while Events opens on the last seven days, so the two can disagree.
- Rule: 4. Mark: Partial.
- Evidence: `components/dnsSecurity/DnsSecurityOverviewTab.tsx:48-49` asks without a period; `components/dnsSecurity/DnsSecurityEventsTab.tsx:68`, verified in code.
- Cost: B. Size: S.
- Fix: one period choice for both tabs. Filed: . Fixed: .
- Belongs to: this area.

### F5. The tiles and the most blocked domains do not open the events behind them.
- Rule: 5. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityOverviewTab.tsx:102-131` and `:157-171`, verified in code.
- Cost: B. Size: S.
- Fix: links to Events with the filter set. Filed: . Fixed: .
- Belongs to: this area.

### F6. The dialog says up to 500 domains, but drops the rest and any over-long name without a message.
- Rule: 9. Mark: Partial.
- Evidence: `components/dnsSecurity/AddDnsPolicyModal.tsx:92-101`, verified in code.
- Cost: B. Size: S.
- Fix: say how many were left out. Filed: . Fixed: .
- Belongs to: this area.

### F7. When adding domains fails, the text that was typed is gone.
- Rule: 9. Mark: Partial.
- Evidence: `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:120-123`, verified in code.
- Cost: B. Size: S.
- Fix: clear the field only after it worked. Filed: . Fixed: .
- Belongs to: this area.

### F8. A policy cannot be deleted, renamed or switched off.
- Rule: 3. Mark: Partial.
- Evidence: the only changes in `components/dnsSecurity/DnsSecurityPoliciesTab.tsx` are adding and removing a domain (`:116-123`, `:215`), verified in code.
- Cost: B. Size: M.
- Fix: the three actions on the policy. Filed: . Fixed: .
- Belongs to: this area.

### F9. Events cannot be searched, nor filtered by device, domain or integration.
- Rule: 6. Mark: Partial.
- Evidence: `components/dnsSecurity/DnsSecurityEventsTab.tsx:81` keeps one filter beside the period, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar. Filed: . Fixed: .
- Belongs to: this area.

### F10. A blocked domain cannot be allowed, or a seen one blocked, from its event.
- Rule: 3. Mark: Partial.
- Evidence: the row at `components/dnsSecurity/DnsSecurityEventsTab.tsx:241-262` has no action, verified in code.
- Cost: B. Size: M.
- Fix: "Add to a list" on the event. Filed: . Fixed: .
- Belongs to: this area.

### F11. A domain is removed from a policy without a confirmation or an undo.
- Rule: 9. Mark: Partial.
- Evidence: `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:215`, verified in code.
- Cost: C. Size: S.
- Fix: undo in the message. Filed: . Fixed: .
- Belongs to: this area.

### F12. Deleting an integration asks with the browser's own box.
- Rule: 14. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:242`, verified in code.
- Cost: C. Size: S.
- Fix: `ConfirmDialog`. Filed: . Fixed: .
- Belongs to: this area.

### F13. The integration a policy belongs to is plain text.
- Rule: 2. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:192`, verified in code.
- Cost: C. Size: S.
- Fix: a link to the integration. Filed: . Fixed: .
- Belongs to: this area.

### F14. The reason for a partial sync shows only on hover.
- Rule: 15. Mark: Fail.
- Evidence: `components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:335` and `:346`, verified in code.
- Cost: C. Size: S.
- Fix: the reason in the row. Filed: . Fixed: .
- Belongs to: this area.

### F15. When integrations cannot be read, the policy dialog shows the error and also "No integrations configured".
- Rule: 15. Mark: Fail.
- Evidence: `components/dnsSecurity/AddDnsPolicyModal.tsx:156-159`; the error is at `:238-240`, verified in code.
- Cost: C. Size: S.
- Fix: the error only. Filed: . Fixed: #15224.
- Belongs to: S1.
