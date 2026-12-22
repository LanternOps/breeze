# `/organizations`: Organizations

- Component: `components/organizations/board/OrganizationsBoardPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the form that adds an organization; the steps of the import after the preview; the view for system users with a partner choice; dragging to reorder; what each role sees; narrow screens.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. When some organizations could not be checked, the figures and the filter counts leave them out without a mark on the numbers, and a filter on them can say that no organization matches.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:258` treats a partial read as known, the counts follow at `:314-319`, the text is at `:630-638`; the filters drop unchecked rows at `lib/orgReadiness.ts:362-369`. One line in the band says that some could not be checked, with Retry, `components/organizations/board/RollupBand.tsx:89-96`, verified in code.
- Cost: A. Size: S.
- Belongs to: wave S1.
- Fix: show the counts as incomplete, and say in the empty result how many were not checked, with Retry. Filed: . Fixed: .

### F2. A shared link with a filter first says that no organization matches, while the check is still running.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:243-252` filters rows without data and `:630-638` does not look at the state of the check, verified in code.
- Cost: B. Size: S.
- Belongs to: wave S1.
- Fix: `LoadingState` until the check is done. Filed: . Fixed: .

### F3. An organization that the check did not return reads "Unavailable", with no notice above the list and no Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/board/useAccountReadiness.ts:115-120` marks the row as failed, but `:154` calls the whole read ready and `:142-143` retries nothing, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count missing organizations as a partial read. Filed: . Fixed: .

### F4. The line under the list says "active accounts" but counts every listed organization, also trial ones and, for system users, suspended and churned ones.
- Rule: 4. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:546` and `:550`; the texts are `orgBoard.footer.summary` and `orgBoard.footer.summaryWithTickets` in `locales/en/organizations.json`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count the active ones, or write "organizations". Filed: . Fixed: .

### F5. The number on the Archived filter is the number of loaded rows: during a search it counts only the matches, and it stops at the page limit.
- Rule: 5. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:321`; the limit is described at `apps/api/src/routes/orgs.ts:2260-2263`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: a total from the API, or no number. Filed: . Fixed: .

### F6. "No backup configured" says it opens backup for the organization, and "No policy assigned" is meant for it, but both links open the page without the organization.
- Rule: 10. Mark: Partial.
- Evidence: `lib/orgReadiness.ts:168-171`; the promise is `orgBoard.repair.backup` in `locales/en/organizations.json`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `orgConfigPolicies` (`lib/orgLinks.ts:16-19`) for policies, and switch the header to the organization before Backup opens, as the record does for software. Filed: . Fixed: .

### F7. After a merge the organization switcher in the header still lists the organization that is gone, and after an import it lacks the new ones.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:415` and `:682` leave the store alone, against `:402-409` for an archive, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: refresh the store, as `refreshOrgs` at `:212-216` does. Filed: . Fixed: .

### F8. If the progress of a merge cannot be read, the dialog asks again without end, says nothing, and cannot be closed.
- Rule: 9. Mark: Partial.
- Evidence: `components/settings/MergeOrgModal.tsx:250-253` tries again on every error, Escape is off at `:342-343`, and the progress step at `:508-513` has no button, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: after a few failures say so, with Retry and Close; the merge runs on the server anyway. Filed: . Fixed: .

### F9. The preview of a merge lists the names of database tables.
- Rule: 4. Mark: Partial.
- Evidence: `components/settings/MergeOrgModal.tsx:452-458` prints `row.table`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: names a technician knows, such as devices, tickets and invoices. Filed: . Fixed: .

### F10. If the preview of a merge fails, only a passing message says so: the dialog shows the choice of organization again, without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/settings/MergeOrgModal.tsx:210-217`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave S1.
- Fix: `ErrorState` with Retry in the dialog. Filed: . Fixed: .

### F11. The archived organizations show a load error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:576-578`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F12. The search is lost on reload, and the search and the sorting are not in a shared link.
- Rule: 12. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:143` for the search and `:285-288` for the sorting, which only this browser remembers, verified in code.
- Cost: B. Size: S.
- Belongs to: wave F1.
- Fix: keep both in the hash, beside the filter that is there already. Filed: . Fixed: .

### F13. The list is drawn by hand instead of `ObjectList`: only the name and the open tickets can be sorted, each in one direction, and there is no paging and no choice of columns.
- Rule: 13. Mark: Partial.
- Evidence: `components/organizations/board/AccountBoardTable.tsx:215-251`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: `ObjectList`; no wave plans it yet. Filed: . Fixed: .

### F14. Search, filters and sorting are controls of this page alone, and two filters cannot be combined.
- Rule: 6. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:708-763`; the state holds one filter at `:267-273`, verified in code.
- Cost: B. Size: M.
- Belongs to: wave F1.
- Fix: the shared filter bar. Filed: . Fixed: .

### F15. The numbers of devices, sites and open tickets in a row are plain text.
- Rule: 5. Mark: Partial.
- Evidence: `components/organizations/board/AccountBoardTable.tsx:148-149` and `:163-165`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link them to the tabs of the record. Filed: . Fixed: .

### F16. An integration in a row is not a link, and why it needs attention is only in a hover title.
- Rule: 2. Mark: Partial.
- Evidence: `components/organizations/board/IntegrationBadges.tsx:92-119`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link to the integration's settings, with the reason as text. Filed: . Fixed: .

### F17. The page calls the same thing organization and account: "Accounts", "Account readiness", "active accounts". The row menu says "Work in this org".
- Rule: 4. Mark: Partial.
- Evidence: `orgBoard.band.label`, `orgBoard.band.all`, `orgBoard.footer.summary` and `orgBoard.footer.summaryWithTickets` in `locales/en/organizations.json`, drawn at `components/organizations/board/OrganizationsBoardPage.tsx:545-550`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: write "organization". Filed: . Fixed: .

### F18. The import drops rows that have no organization name and does not say how many.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/BulkOrgImport.tsx:124`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say how many rows were left out, and which. Filed: . Fixed: .

### F19. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/organizations/board/OrganizationsBoardPage.tsx:664-679`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .
