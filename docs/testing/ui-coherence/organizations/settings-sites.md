# `/settings/sites`: Sites

- Component: `components/settings/SitesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the add and edit forms field by field; whether the first read asks for every organization while the header's choice is still loading; what each role sees; narrow screens.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. A search without a match says "No sites yet. Add a site to an organization to get started.", and offers no Clear.
- Rule: 15. Mark: Partial.
- Evidence: `components/settings/SiteList.tsx:79` has one text for both cases, drawn at `:255-260` and `:283-288`; the page passes it at `components/settings/SitesPage.tsx:109`, verified in code.
- Cost: A. Size: S.
- Belongs to: wave S1.
- Fix: `NoMatchState` with Clear. The Sites tab of an organization has the same list. Filed: . Fixed: .

### F2. Delete is offered for a site that still has removed devices, and is then refused.
- Rule: 9. Mark: Partial.
- Evidence: `components/settings/SiteModals.tsx:195-202` looks at `deviceCount` only; the API sends `removedDeviceCount` at `apps/api/src/routes/orgs.ts:3573` and refuses at `:3901-3903`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say before the click that removed devices must be deleted for good first, with a link to them. Filed: . Fixed: .

### F3. With all organizations in view, a failed read says "Couldn't load sites for this organization."
- Rule: 15. Mark: Partial.
- Evidence: `components/settings/SitesPage.tsx:93`; the text is `organizationsPage.errors.loadSites` in `locales/en/settings.json`, verified in code.
- Cost: C. Size: S.
- Belongs to: wave S1.
- Fix: `ErrorState` with a text for both views. Filed: . Fixed: .

### F4. Before the first read starts, the page says "No sites yet" for a moment.
- Rule: 15. Mark: Partial.
- Evidence: `sitesLoading` starts as false at `components/settings/useSiteCrud.ts:129`, and `components/settings/SitesPage.tsx:85-110` then draws the empty list, verified in code.
- Cost: C. Size: S.
- Belongs to: wave S1.
- Fix: start in the loading state. Filed: . Fixed: .

### F5. The names of the site and the organization in a row are plain text, so neither opens in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/settings/SiteList.tsx:98` and `:125`, drawn at `:269-270`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: links to the two records. Filed: . Fixed: .

### F6. The search finds only the name of the site or organization, not the address or the contact, and it is there only from six sites up.
- Rule: 6. Mark: Partial.
- Evidence: `components/settings/SiteList.tsx:44`, `:78` and `:91-95`, verified in code.
- Cost: B. Size: M.
- Belongs to: wave F1.
- Fix: the shared filter bar. Filed: . Fixed: .

### F7. The search is lost on reload and is not in a shared link.
- Rule: 12. Mark: Partial.
- Evidence: `components/settings/SiteList.tsx:77`, verified in code.
- Cost: B. Size: S.
- Belongs to: wave F1.
- Fix: keep it in the hash. Filed: . Fixed: .

### F8. The table is written by hand: no sorting, no paging and no choice of columns.
- Rule: 13. Mark: Partial.
- Evidence: `components/settings/SiteList.tsx:242-280`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `ObjectList`; no wave plans it yet. Filed: . Fixed: .

### F9. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/settings/SitesPage.tsx:78-81`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .
