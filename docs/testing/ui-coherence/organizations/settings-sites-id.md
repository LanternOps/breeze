# `/settings/sites/[id]`: the site record

- Component: `components/sites/record/SiteRecordPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the Devices tab beyond how it mounts the shared list; the send-message dialog; what each role sees; narrow screens. `SiteDetailPage`, which the README names, only draws this component.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Pass | code |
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
| Overview | rules 2, 5 and 10: F5, F6, F7 |
| Devices | no difference: the shared device list. Its filter is lost on a tab switch (F3) |
| Policies | rules 9, 13 and 15: F1, F2, F11. The list of assigned policies is `ObjectList` with Retry |
| Details | rules 4, 9, 14 and 15: F8, F9, F10, F12 |

## Findings

### F1. The choice of policies to assign offers only the first 25 active policies, and is empty without a word when they cannot be read.
- Rule: 15. Mark: Partial.
- Evidence: `components/sites/record/SitePoliciesTab.tsx:86` sends no limit and `:87-95` only writes to the console; the default is 25 at `apps/api/src/routes/configurationPolicies/crud.ts:68`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: load all pages, and show an error with Retry. Filed: . Fixed: .

### F2. The Policies tab lists only policies assigned to the site itself; those that reach it from the organization or the partner are not listed, and only the title and a link hint at it.
- Rule: 13. Mark: Partial.
- Evidence: `components/sites/record/SitePoliciesTab.tsx:257-266` has the title and a link to the organization's policies; a search for `inherit` in that file finds nothing, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: list the inherited ones with where they come from, or say that they are not listed. Filed: . Fixed: .

### F3. Going to another tab and back loses the filter of the Devices tab.
- Rule: 12. Mark: Partial.
- Evidence: `components/sites/record/SiteRecordPage.tsx:94-99` replaces the whole hash, verified in code.
- Cost: B. Size: S.
- Belongs to: wave C1.
- Fix: C1 plans it. Filed: . Fixed: .

### F4. The record has no Delete; only the lists of sites have it.
- Rule: 3. Mark: Partial.
- Evidence: `components/sites/record/SiteRecordHeader.tsx:107-151` holds every action of the record, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C1.
- Fix: Delete under More, with the dialog of the list. Filed: . Fixed: .

### F5. The contact's e-mail and phone on the Overview are plain text; the list of sites links the phone.
- Rule: 2. Mark: Partial.
- Evidence: `components/sites/record/SiteOverviewTab.tsx:219-225`, against `components/settings/SiteList.tsx:136-145`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C1.
- Fix: links in `RecordFacts`. Filed: . Fixed: .

### F6. The site's custom fields cannot be reached from its record.
- Rule: 10. Mark: Partial.
- Evidence: a search for `custom.?field` in `components/sites/record` finds nothing; the links are at `components/sites/record/SiteOverviewTab.tsx:110-204`, verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: part of scenario S2; waits for the custom fields page. Filed: . Fixed: .

### F7. Tickets, printers, network baselines, network changes and software have a link without a number on the Overview; the others, except the network map, have one.
- Rule: 5. Mark: Partial.
- Evidence: `components/sites/record/SiteOverviewTab.tsx:133-147` and `:175-203`, verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: add the counts to the site summary. Filed: . Fixed: .

### F8. The time in "Saved at" ignores the language of the user: only the 12 or 24 hour choice is followed.
- Rule: 4. Mark: Partial.
- Evidence: `components/sites/record/SiteDetailsTab.tsx:18-19` fixes the locale, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the user's own format. Filed: . Fixed: .

### F9. Without the right to edit, Details is a form that is switched off and does not say why.
- Rule: 9. Mark: Partial.
- Evidence: `components/sites/record/SiteDetailsTab.tsx:91` and `:236`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: show the facts as text, or say who can edit them. Filed: . Fixed: .

### F10. Leaving the page with unsaved changes in Details loses them without a warning; a tab switch keeps them.
- Rule: 14. Mark: Partial.
- Evidence: a search for `beforeunload` and `useUnsaved` in `components/sites` finds nothing; the draft lives at `components/sites/record/SiteRecordPage.tsx:65`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: warn before leaving, with `useUnsavedGuard` (`components/settings/partnerSettings/useUnsavedGuard.ts:12`). Filed: . Fixed: .

### F11. After assigning or removing a policy the message is only "Saved", and the field "Priority" does not say what a number does.
- Rule: 9. Mark: Partial.
- Evidence: `components/sites/record/SitePoliciesTab.tsx:128`, `:150` and `:310-320`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: name the policy in the message and explain the field. Filed: . Fixed: .

### F12. The responsible contacts on Details show a load error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/shared/ContactResponsibilitiesCard.tsx:58`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F13. The header is written by hand and has a back arrow beside the breadcrumbs.
- Rule: 13. Mark: Partial.
- Evidence: `components/sites/record/SiteRecordHeader.tsx:68-86`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave C1.
- Fix: the record shell; C1 plans it. Filed: . Fixed: .
