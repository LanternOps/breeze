# `/settings/partner`: Partner settings

- Component: `components/settings/PartnerSettingsPage.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the side panel for inheritance, the routes for models, templates and caller verification, a real sending domain, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a (the lists have no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Company, Regional, Defaults, Event logs, Remote access, Security, Notifications, AI budgets, AI approvals, Branding | One record with the Save in the header: F1, F2, F3, F6, F7, F8, F9, F10, F11. |
| Caller verification, Login branding, Trust center, Customer portal | A record each, the same Save. |
| Modules, the switches in AI features, residency | Save at once: F18. |
| Known guests | Rows that save themselves (shared fault 7). |
| Email templates | List and editor: F5, F12. |
| Sender Addresses | List and form: F4, F13, F14. |
| AI provider | Connections and models: F15, F16, F17. |
| Ticketing | Only a link to `/settings/ticketing`. |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/PartnerSettingsPage.tsx:284-299`.
- 3, the browser's own question box (rule 14). Leaving with unsaved changes, and the warning about locking yourself out. `components/settings/partnerSettings/useUnsavedGuard.ts:42,54`; `components/settings/partnerSettings/usePartnersMeUnit.ts:359-365`.
- 6, an error without Retry (rule 15). The AI data policy card disappears instead. `components/settings/PartnerAiDataPolicyCard.tsx:33-34`.
- 7, a failed read drawn as empty (rule 15). Known guests says there are none; Sender Addresses says "This server has no inbound email address". `components/settings/KnownGuestsSettings.tsx:41-56,115-117,170-171`; `components/settings/PartnerSendingDomainTab.tsx:85-91`; `components/settings/sendingDomains/SenderIdentitiesForm.tsx:68-70`.
- 9, state that is not in the address (rule 12). The tab is in the address; an open template, model or connection is not. `components/settings/EmailTemplatesTab.tsx:58,107-116`; `components/settings/aiModels/OfferingDrawer.tsx:336`; `components/settings/aiModels/ConnectionDrawer.tsx:317`.
- 11, names that are plain text (rule 2). Organizations in the question about residency and in the portal requests. `components/settings/aiModels/ResidencySwitch.tsx:111-118`; `components/settings/partnerSettings/PartnerCustomerPortalTab.tsx:69-74`.
- 13, buttons the server refuses (rule 9). The AI switches, for a person without full partner access. `components/settings/PartnerSettingsPage.tsx:74,197,205`; `components/settings/PartnerMlFeaturesCard.tsx:92-97`; `apps/api/src/routes/orgs.ts:1234-1239`.
- 14, not found by common words (rule 11). Only Sender Addresses and Caller verification are left out; the other tabs are found. `lib/paletteIndex.ts:186-212`.

## Findings

### F1. Notifications saves a sender, a reply address, a mail server and a Slack channel, but nothing uses them; mail always goes through the server's own settings.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerNotificationsTab.tsx:20-125`; `apps/api/src/routes/orgs.ts:907-932`; `apps/api/src/services/email.ts:1174`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: remove the dead fields and link to Sender Addresses. Filed: . Fixed: .

### F2. An emptied company name, marked required, is saved with a success message, and the old name stays.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerCompanyTab.tsx:61-71`; `components/settings/partnerSettings/usePartnersMeUnit.ts:185-186,294-302`; `apps/api/src/routes/orgs.ts:1512`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: treat it as an invalid field. Filed: . Fixed: .

### F3. The AI budget fields rewrite the amount to two decimals at every key, so typing 50 does not give 50.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerAiBudgetsTab.tsx:34-39,112-121`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: format when the field is left. Filed: . Fixed: .

### F4. On a server that manages domains itself, a waiting domain says it "becomes usable once your mail server accepts a test message", but the button for the test is hidden until the domain is verified.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/sendingDomains/DomainStatusPanel.tsx:57,95-99,135`; `apps/api/src/routes/partnerSendingDomains.ts:261-293`; `apps/api/src/jobs/sendingDomainsWorker.ts:343-345`; `apps/api/src/services/emailDomains/domainSync.ts:505-522`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: show the button for a waiting domain. Filed: . Fixed: .

### F5. "Reset to default" on an e-mail template erases the saved text at once, without a question.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EmailTemplateEditor.tsx:253-254,361-369`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F6. In the box for allowed addresses Enter does nothing, so a second address can only be pasted.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerSecurityTab.tsx:40-42,243-251`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: keep the text as typed and read it at Save. Filed: . Fixed: .

### F7. Date format and time format change only the PDF of a report; no page and no e-mail was found that uses them, and the tab does not say so.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerRegionalTab.tsx:55-76`; `packages/shared/src/reportPdf/reportLocale.ts:96-112`; `apps/api/src/services/reportBranding.ts:120-135`; `components/reports/reportExport.ts:185-188`; `components/settings/ThemingSettings.tsx:78-82`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: say so on the tab, or make them the default for people without a choice. Filed: . Fixed: .

### F8. A wrong remote tool, AI limit or number of devices does not stop Save; the server then refuses all ten tabs at once.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerRemoteAccessTab.tsx:22-35`; `components/settings/partnerSettings/usePartnersMeUnit.ts:294-302`; `components/settings/PartnerDefaultsTab.tsx:187-199`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: check every tab before Save and mark the field. Filed: . Fixed: .

### F9. The Save in the header sends all ten tabs, so it undoes a colleague's change on another tab without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/partnerSettings/usePartnersMeUnit.ts:134-191`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send only the changed tabs. Filed: . Fixed: .

### F10. Any Save writes UTC, MM/DD/YYYY, 12 hours and English as chosen values, though nobody chose them; the PDFs of reports then change their date format.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/partnerSettings/usePartnersMeUnit.ts:116-119,136-140`; `packages/shared/src/reportPdf/reportPdf.ts:180-183`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: send only chosen values. Filed: . Fixed: .

### F11. The choice of a theme (Light, Dark, System) on Branding is saved, but nothing reads it.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerBrandingTab.tsx:176-181`; `apps/api/src/services/partnerDocumentBrand.ts:37-47`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: remove it. Filed: . Fixed: .

### F12. "Back to list" drops unsaved edits of an e-mail template without a question.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/EmailTemplateEditor.tsx:262-269`; `components/settings/EmailTemplatesTab.tsx:107-116`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask when something was changed. Filed: . Fixed: .

### F13. A failed refresh in the background replaces Sender Addresses with an error and drops what was typed.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/PartnerSendingDomainTab.tsx:72-74,109,181-195`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: keep the page when it has data. Filed: . Fixed: .

### F14. "Copied" appears also when the copy failed; a domain that is refused is cleared from its field.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/sendingDomains/DnsRecordsTable.tsx:28-31`; `components/settings/sendingDomains/AddDomainForm.tsx:32-34`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: report and clear only after success. Filed: . Fixed: .

### F15. Prices of a model are typed in cents, while the list of models shows dollars.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/aiModels/OfferingDrawer.tsx:53-58`; `components/settings/aiModels/ModelsCard.tsx:23-28`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: dollars in both. Filed: . Fixed: .

### F16. The drawers for a model and a connection drop what was typed on close, without a question.

- Rule: 14. Mark: Partial.
- Evidence: `components/settings/aiModels/OfferingDrawer.tsx:336,492`; `components/settings/aiModels/ConnectionDrawer.tsx:317,435`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the guard of the shared `Drawer`. Filed: . Fixed: .

### F17. The number of organizations with their own AI default opens the list of all organizations; switching off a model in use names none of them.

- Rule: 5. Mark: Partial.
- Evidence: `components/settings/aiModels/FeatureDefaultsCard.tsx:184-192`; `components/settings/aiModels/ModelsCard.tsx:258-266`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: open the list with only those organizations. Filed: . Fixed: .

### F18. Network Topology is labelled "Beta".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/PartnerModulesCard.tsx:285-287`; `locales/en/settings.json:1290`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Preview feature". Filed: . Fixed: .
