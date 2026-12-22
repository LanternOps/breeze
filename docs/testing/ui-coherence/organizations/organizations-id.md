# `/organizations/[id]`: the organization record

- Component: `components/organizations/record/OrganizationRecordPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the sections of the Trust tab beyond their load states; the signed agreements and the billing dialogs on the Billing tab, whose lists belong to [billing](../billing/README.md); the caller-verification drawer; contact import; the deliverable forms; the send-message dialog; what each role sees; narrow screens.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a: one record, not a set | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Overview | rules 4, 10, 13 and 15: F2, F3, F4, F6, F12, F17 |
| Contacts | rules 2, 6, 12, 13, 14 and 15: F7, F8, F9, F16, F19, F20, F22 |
| Sites | the list of `/settings/sites`; a search without a match says there are no sites ([sites](settings-sites.md) F1), and Delete is offered for a site that will be refused ([sites](settings-sites.md) F2) |
| Devices | the shared device list. Its filter is lost on a tab switch: F30 |
| Tickets | rules 6 and 12: F14, F19. It says when it shows only the newest 100, and no access is a state of its own |
| Billing | rules 12 and 13: F1, F19. The invoice figures above the list count the same 50 rows |
| Service | rules 13 and 15: F10, F12 |
| Documents | rules 9, 12, 13, 14 and 15: F12, F15, F19, F20, F22 |
| Activity | rules 2, 12 and 13: F11, F16, F19, F23 |
| Trust | rule 15: F12. The page itself has loading, error and Retry |

## Findings

### F1. The Billing tab shows only the newest 50 contracts, invoices and quotes and does not say so, and the outstanding and overdue figures above the invoices count only those 50.
- Rule: 13. Mark: Partial.
- Evidence: `components/billing/InvoicesPage.tsx:227-233`, `components/billing/quotes/QuotesPage.tsx:193-200` and `components/contracts/ContractsList.tsx:153` send no limit; the default is 50 at `packages/shared/src/validators/invoices.ts:117`, `packages/shared/src/validators/quotes.ts:489` and `packages/shared/src/validators/contracts.ts:494`; the figures are computed from the loaded rows at `components/billing/InvoicesPage.tsx:489-497`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: page through the lists and take the figures from the API. The same components are the Billing pages, so the fix belongs with that area. Filed: . Fixed: .

### F2. The Overview counts every device that is not online as "Offline": devices in maintenance, updating, quarantined or pending too. The Devices tab tells them apart, so the two disagree.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/orgSummary.ts:129` counts `status <> 'online'`; it is drawn as Offline at `components/organizations/record/OrgOverviewTab.tsx:320`; the statuses are at `apps/api/src/db/schema/devices.ts:10`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count `offline` alone and show the rest under its own name. Filed: . Fixed: .

### F3. The Overview can say "No open critical alerts." next to a tile that counts one critical alert, because an acknowledged alert is in the tile and not in the list.
- Rule: 15. Mark: Partial.
- Evidence: the list asks for `status=active` at `components/organizations/record/OrgOverviewTab.tsx:102` and shows the text at `:532`; the tile counts active and acknowledged at `apps/api/src/services/orgSummary.ts:151`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask for `status=active,acknowledged`; the API takes a list (`apps/api/src/routes/alerts/alerts.ts:378-382`). Filed: . Fixed: .

### F4. The list of critical alerts on the Overview stops at 10 without saying so, and its link opens all alerts of the organization, not the critical ones.
- Rule: 13. Mark: Partial.
- Evidence: `limit=10` at `components/organizations/record/OrgOverviewTab.tsx:102`; the link is built at `:307` and drawn at `:515`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say how many there are and link to the critical alerts. Filed: . Fixed: .

### F5. "Customer since" shows the day the record was created in Breeze, also for an internal organization.
- Rule: 4. Mark: Partial.
- Evidence: `components/organizations/record/OrgRecordHeader.tsx:180` draws `createdAt` with the text `orgRecord.header.created`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C2.
- Fix: name it for what it is, for example "Added on". Filed: . Fixed: .

### F6. Outstanding invoices on the Overview adds up amounts in different currencies and shows the sum in the organization's own currency.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/orgSummary.ts:195` sums without a currency and `:203` sends the organization's; each invoice has its own at `apps/api/src/db/schema/invoices.ts:66`; drawn at `components/organizations/record/OrgOverviewTab.tsx:380-382`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: one sum per currency, as the invoice list already does (`components/billing/InvoicesPage.tsx:497`). Filed: . Fixed: .

### F7. A filter on the Contacts tab without a match says "No contacts yet. Add one, or import a CSV", and there is no way to clear it.
- Rule: 15. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:743-747` does not look at the filters at `:518-548`, verified in code.
- Cost: A. Size: S.
- Belongs to: wave S1.
- Fix: `NoMatchState` with Clear. Filed: . Fixed: .

### F8. On the Contacts tab the site choice stops at 100 sites, and a contact at a later site reads "Site unavailable".
- Rule: 13. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:280` asks for 100 once; the text is used at `:842` and `:876`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `fetchAllSites`, which the Sites tab already uses. Filed: . Fixed: .

### F9. Contacts cannot be searched by name, e-mail or phone; only site and role can be chosen.
- Rule: 6. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:518-548` holds the only two filters, verified in code.
- Cost: B. Size: M.
- Belongs to: wave F1.
- Fix: the shared filter bar with a search, over a search the contacts API takes. Filed: . Fixed: .

### F10. The contract choice for a new deliverable stops at 100 contracts and does not say so.
- Rule: 13. Mark: Partial.
- Evidence: `components/organizations/record/OrgServiceTab.tsx:34`, used at `:108`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: load all pages, or search on the server. Filed: . Fixed: .

### F11. Sorting the Activity tab by a column sorts only the 25 rows on screen, so the first row is not the first of the log.
- Rule: 13. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:176-186`, page size at `:123`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: sort on the server, or offer no sorting. The same component is the audit page. Filed: . Fixed: .

### F12. Documents, key dates, the Service tab, the summary on the Overview and the controls on the Trust tab show a load error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/record/OrgDocumentsTab.tsx:360-364`, `components/organizations/record/OrgKeyDatesCard.tsx:319-320`, `components/organizations/record/OrgServiceTab.tsx:190-191`, `components/deliverables/DeliverableTable.tsx:222-225`, `components/organizations/record/OrgOverviewTab.tsx:429-433`, `components/trustCenter/TrustControlsSection.tsx:154-155`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F13. When the check behind a missing record fails, for example on a server error, the page says "Organization not found" and offers no Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:214-216` counts every failure as not reachable; the text is drawn at `:391-399`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave C2.
- Fix: keep a failed check apart from a refused one and show the error state. Filed: . Fixed: .

### F14. The Tickets tab has three status choices and no search or filter, and tickets beyond the newest 100 cannot be reached from it.
- Rule: 6. Mark: Partial.
- Evidence: `components/organizations/record/OrgTicketsTab.tsx:30`, `:118-133` and `:170-174`, verified in code.
- Cost: B. Size: M.
- Belongs to: wave F3.
- Fix: the filter of the Tickets page, and a link to that page narrowed to this organization. Filed: . Fixed: .

### F15. One click on a checkbox in the Documents list changes whether the customer sees the document in the portal, without asking and without Undo.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/record/OrgDocumentsTab.tsx:414-420`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask before a document is shown to the customer, or offer Undo. Filed: . Fixed: .

### F16. On the record a contact's e-mail, phone and site, the actor and the resource of an activity, and the primary contact are plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:848-849` and `:873-877`; `components/audit/AuditLogViewer.tsx:433` and `:453`; `components/organizations/record/OrgRecordHeader.tsx:195` and `:218`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link each one; the header already links the e-mail and phone of the primary contact. Filed: . Fixed: .

### F17. The record has no way to the organization's custom fields, printers or backups.
- Rule: 10. Mark: Partial.
- Evidence: `components/organizations/record/OrgOverviewTab.tsx:269-305` links configuration policies, software, network assets and the network map only; a search for `custom.?field` in `components/organizations/record` finds nothing, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: add the links to the Overview; custom fields wait for their page. Filed: . Fixed: .

### F18. The number of sites in the header is plain text.
- Rule: 5. Mark: Partial.
- Evidence: `components/organizations/record/OrgRecordHeader.tsx:181-186`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C2.
- Fix: link it to the Sites tab. Filed: . Fixed: .

### F19. The status choice on Tickets, the filters on Billing, the filters and page on Contacts, the category on Documents, and the filters, page and sorting on Activity are lost on reload.
- Rule: 12. Mark: Partial.
- Evidence: `components/organizations/record/OrgTicketsTab.tsx:52`, `components/settings/ContactsCard.tsx:167-169`, `components/organizations/record/OrgDocumentsTab.tsx:57-58`, `components/audit/AuditLogViewer.tsx:109-121`; the billing lists skip the hash inside the record at `components/billing/InvoicesPage.tsx:261`, `components/billing/quotes/QuotesPage.tsx:226` and `components/contracts/ContractsList.tsx:182`, verified in code.
- Cost: B. Size: M.
- Belongs to: wave F1.
- Fix: keep them in the hash behind the tab name. Filed: . Fixed: .

### F20. The contacts and the documents are tables written by hand: no sorting and no choice of columns.
- Rule: 13. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:780`, `components/organizations/record/OrgDocumentsTab.tsx:379`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: `ObjectList`. Filed: . Fixed: .

### F21. After Restore the message is only "Restore", not that the organization was restored.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:282`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a sentence such as "Organization restored". Filed: . Fixed: .

### F22. Deleting a contact or a document uses the browser's own confirmation.
- Rule: 14. Mark: Partial.
- Evidence: `components/settings/ContactsCard.tsx:381`, `components/organizations/record/OrgDocumentsTab.tsx:190`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F23. The Activity tab shows a second page title inside the record.
- Rule: 13. Mark: Partial.
- Evidence: `components/audit/AuditLogViewer.tsx:316`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C2.
- Fix: no title when the viewer is inside a record. Filed: . Fixed: .

### F24. After a merge from the record the organization switcher in the header still lists the organization that is gone; after an archive it does not.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:506` does nothing, against `:490-497` for an archive, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: refresh the store after a merge too. Filed: . Fixed: .

### F25. When the figures cannot be read again after a change to a contact or a site, the header keeps the old values and nothing says so.
- Rule: 9. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:182-186` writes to the console only, verified in code.
- Cost: B. Size: S.
- Belongs to: wave S1.
- Fix: a line with Retry beside the old values. Filed: . Fixed: .

### F26. A user whose role cannot read organizations sees "Something went wrong" and "Check your connection" on the record.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:153` and `:323-334`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave C2.
- Fix: the state for no access; C2 plans it. Filed: . Fixed: .

### F27. Reports of an inactive organization stop at 50 definitions and 25 runs without saying so, and a failed read has no Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/organizations/record/OrgReportHistory.tsx:73` and `:133-138`; the default is at `apps/api/src/utils/pagination.ts:3`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say how many there are, and `ErrorState` with Retry. Filed: . Fixed: .

### F28. The record says "Work in this org" and "org-level" instead of organization.
- Rule: 4. Mark: Partial.
- Evidence: `components/organizations/record/OrgRecordHeader.tsx:215` and `:238`; the texts are `orgRecord.actions.workHere` and `orgRecord.header.noOrgPrimaryContact` in `locales/en/organizations.json`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: write "organization". Filed: . Fixed: .

### F29. The header is written by hand, Settings is a button instead of a link, and the More menu is not the shared menu.
- Rule: 13. Mark: Partial.
- Evidence: `components/organizations/record/OrgRecordHeader.tsx:315-323` and `:324-330`, verified in code.
- Cost: C. Size: M.
- Belongs to: wave C2.
- Fix: the record shell; C2 plans it. Filed: . Fixed: .

### F30. Going to another tab and back loses the filter of the Devices tab.
- Rule: 12. Mark: Partial.
- Evidence: `components/organizations/record/OrganizationRecordPage.tsx:232-237` replaces the whole hash; the list keeps its state there, `components/organizations/record/OrgDevicesTab.tsx:49`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave C2.
- Fix: keep the hash of the tab, as C1 plans for the site record. Filed: . Fixed: .
