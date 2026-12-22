# `/partner`: Partner Portal

- Component: `components/partner/PartnerDashboard.tsx`. Type: Overview.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the billing figures; what each role sees; whether anyone still has a bookmark to this page.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Fail | code |
| 8 | One action, one dialog | n/a, starts no action | code |
| 9 | Every action answers | n/a, changes nothing | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/partner/PartnerDashboard.tsx:339-341` and `:423-436`; Retry is there, no access is not told apart.
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: search, health filter and sorting (`components/partner/PartnerDashboard.tsx:330-332`).
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: devices and organizations in both tables (`components/partner/PartnerDashboard.tsx:627`, `:750-751`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/partner/PartnerDashboard.tsx:440-470`.

## Findings

### F1. Every organization card and "Add customer" lead to a page that does not exist.
- Rule: 2. Mark: Partial.
- Evidence: the links are `components/partner/PartnerDashboard.tsx:449` and `:532`; a search for `customers` under `pages/partner/` finds nothing, and `pages/partner/index.astro` is the only page there, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `/organizations/<id>`, and the page that adds an organization. Filed: . Fixed: .

### F2. Every organization is shown as "Needs attention", whatever its state, because the server sends no health.
- Rule: 15. Mark: Partial.
- Evidence: the answer has no health field (`apps/api/src/routes/partner.ts:293-306`), and the page then takes "warning" (`components/partner/PartnerDashboard.tsx:185-199`); the filters "Healthy" and "At risk" are always empty and the default sorting by health does nothing (`:371-386`). The card says "Health score unavailable" beside it (`:547`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: remove health from the page until the server has a rule for it. Filed: . Fixed: .

### F3. The page draws its own table of every device of every organization, all at once: no paging, search, sorting, selection or actions.
- Rule: 1. Mark: Fail. The same fault marks rules 3 and 6.
- Evidence: `components/partner/PartnerDashboard.tsx:733-776`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `DeviceListView`, or a link to the Devices list. Filed: . Fixed: .

### F4. None of the counts opens the list it counts.
- Rule: 5. Mark: Fail.
- Evidence: `components/partner/PartnerDashboard.tsx:560-571` and `:669-701`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: links to the devices and alerts of that organization. Filed: . Fixed: .

### F5. A device that never reported is shown as last seen in 1970.
- Rule: 15. Mark: Partial.
- Evidence: the server sends the first moment of 1970 for it (`apps/api/src/routes/partner.ts:282`), and the page formats it as a time (`components/partner/PartnerDashboard.tsx:262-267`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: send nothing and show "Never". Filed: . Fixed: .

### F6. A device that is pending, updating or in maintenance reads "Unknown".
- Rule: 15. Mark: Partial.
- Evidence: `components/partner/PartnerDashboard.tsx:252-260`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the status chip of the device list. Filed: . Fixed: .

### F7. When the alert counts are not available to the reader, the page shows 0 alerts.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/routes/partner.ts:231-237` and `:300`, drawn at `components/partner/PartnerDashboard.tsx:569-571` and `:695-699`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a dash. Filed: . Fixed: .

### F8. "Compliance" is the average security score, which other pages call the security score.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/partner.ts:248-263`, shown at `components/partner/PartnerDashboard.tsx:576-580`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the name the security pages use. Filed: . Fixed: .

### F9. The page is not in the navigation and search does not find it.
- Rule: 11. Mark: Fail.
- Evidence: listed as such in `lib/__tests__/baselines/no-orphan-pages.txt:35`; a search for `/partner` as a link in `components/layout/Sidebar.tsx` and `lib/paletteIndex.ts` finds nothing, verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: decide whether the page stays; see F10. Filed: . Fixed: .

### F10. The page repeats the Organizations list, with a revenue column and a device table added.
- Rule: 7. Mark: Fail.
- Evidence: `components/partner/PartnerDashboard.tsx:526-586`, `:608-640`; the home list is `pages/organizations/index.astro`, verified in code.
- Cost: C. Size: L.
- Belongs to: needs a spec.
- Fix: the revenue as a column of the Organizations list, and this address redirected there. Filed: . Fixed: .

### F11. An organization is called a "customer" everywhere, and the page "Partner Portal".
- Rule: 4. Mark: Partial.
- Evidence: `locales/en/common.json:2674-2698`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "Organization" in titles and columns. Filed: . Fixed: .

### F12. With no organization at all the page says "No customers match this filter yet."
- Rule: 15. Mark: Partial.
- Evidence: `components/partner/PartnerDashboard.tsx:588-592`; `locales/en/common.json:2698`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` for the empty case. Filed: . Fixed: .

### F13. A device is named by its hostname only, also when it has a display name.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/partner.ts:200-206` and `:278`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: send the display name and use `DeviceCell`. Filed: . Fixed: .

### F14. A score of 1 out of 100 is shown as 100%.
- Rule: 4. Mark: Partial.
- Evidence: `components/partner/PartnerDashboard.tsx:151-156`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: take the score as it is sent. Filed: . Fixed: .
