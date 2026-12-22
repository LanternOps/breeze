# `/settings/billing`: Billing settings

- Component: `components/billing/PartnerBillingSettingsPage.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the confirmation with a second factor, the route for payment settings, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a (no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Defaults, Documents, Agreements | One Save for the three: F8, F9, F10. |
| Rates | Billing profiles with a drawer, and work types that save themselves: F1, F2, F5, F6, F7, F12, F13. |
| Payments | A Save of its own, after a second factor: F3, F4, F11. |
| Connections | Only links, without the state of a connection. |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `pages/settings/billing.astro:11-16`.
- 2, hand-written overlays (rule 14). The menus of a billing profile and of a work type. `components/billing/BillingRatesTab.tsx:169-190`.
- 6, an error without Retry (rule 15). Payments, with "Could not complete this action. Please try again." `components/billing/PaymentsSettingsTab.tsx:264-272`; `locales/en/billing.json:2739`.
- 8, no access shown as a failed load (rule 15). Payments shows disabled fields without a reason; the other tabs have the state. `components/billing/PaymentsSettingsTab.tsx:264-285`; `components/billing/PartnerBillingSettingsPage.tsx:247-257`.
- 9, state that is not in the address (rule 12). The tab is in the address; an open billing profile is not. `components/billing/PartnerBillingSettingsPage.tsx:75`; `components/billing/BillingRatesTab.tsx:193`.
- 11, names that are plain text (rule 2). Payments sends the person to "that client's Billing page" without a link. `locales/en/billing.json:2898`; `components/billing/PaymentsSettingsTab.tsx:68-82`.
- 12, no sorting, no pages (rule 13). `components/billing/BillingRatesTab.tsx:169-190`.
- 14, not found by common words (rule 11). Only Payments has an entry of its own, not Rates, Agreements or Documents. `lib/settingsCatalog.ts:92-95`.

## Findings

### F1. A billing profile is archived on one click, and organizations that use it move to the default rates without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/BillingRatesTab.tsx:117-124,184-190`; `apps/api/src/routes/billingProfiles.ts:197-211`; `apps/api/src/services/billingProfileService.ts:280-287`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names the organizations. Filed: . Fixed: .

### F2. The menu of every billing profile says "Organization usage is unavailable." as a fixed text; nothing is looked up.

- Rule: 5. Mark: Partial.
- Evidence: `components/billing/BillingRatesTab.tsx:184-190`; `locales/en/billing.json:2673`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: show the organizations that use it, or remove the line. Filed: . Fixed: .

### F3. Every wrong value on Payments gives the same message about days and a cap amount, also when a reminder or a fee is wrong.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/PaymentsSettingsTab.tsx:182-188,264-285`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the message at the field. Filed: . Fixed: .

### F4. Saving fees or automatic payment says "Reminder settings saved", and a failure "Could not save reminder settings".

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/PaymentsSettingsTab.tsx:189-202`; `locales/en/billing.json:2988-2989`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Payment settings saved". Filed: . Fixed: .

### F5. When the work types cannot be read, the table of rates loses their columns; the error is only in the card below (shared fault 7).

- Rule: 15. Mark: Partial.
- Evidence: `components/billing/BillingRatesTab.tsx:51,169-183`; `components/settings/WorkTypesCard.tsx:141-145`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: say in the table that work types are missing. Filed: . Fixed: .

### F6. A work type is archived on one click, though that also removes it as the default of ticket categories; the person learns it afterwards.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/WorkTypesCard.tsx:37,76-89,158-163`; `apps/api/src/routes/billingProfiles.ts:128-142`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with the number of categories. Filed: . Fixed: .

### F7. Archived billing profiles are not shown, and neither they nor archived work types can be restored.

- Rule: 3. Mark: Partial.
- Evidence: `components/billing/BillingRatesTab.tsx:169-190`; `components/settings/WorkTypesCard.tsx:158-163`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a filter "Archived", and Restore. Filed: . Fixed: .

### F8. Leaving the page drops unsaved changes without a warning.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/PartnerBillingSettingsPage.tsx:75-103,348-356`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `useUnsavedGuard`. Filed: . Fixed: .

### F9. A wrong website on Documents disables Save on Defaults and Agreements, where no reason is shown.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/PartnerBillingSettingsPage.tsx:169-184,348-356`; `components/billing/BillingDocumentsTab.tsx:287-291`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the tab with the wrong field. Filed: . Fixed: .

### F10. Save sends every field of three tabs, so it undoes a colleague's change without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/PartnerBillingSettingsPage.tsx:190-228`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send only changed fields. Filed: . Fixed: .

### F11. Payments says "clients" for organizations, and the card fee is typed in hundredths of a percent.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/billing.json:2898-2901`; `components/billing/PaymentsSettingsTab.tsx:76-82`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "organizations", and a percentage. Filed: . Fixed: .

### F12. The drawer of a billing profile drops edits on close without a question.

- Rule: 14. Mark: Partial.
- Evidence: `components/billing/BillingRatesTab.tsx:193,208`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the guard of the shared `Drawer`. Filed: . Fixed: .

### F13. Archive and "Set as default" both answer "Billing profile saved."; on the default profile Archive is disabled without a reason.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/BillingRatesTab.tsx:94-97,117-124,187`; `apps/api/src/services/billingProfileService.ts:145-147`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a message per action, and the reason. Filed: . Fixed: .
