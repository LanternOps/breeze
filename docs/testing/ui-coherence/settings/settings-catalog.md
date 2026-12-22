# `/settings/catalog`: Product catalog

- Component: `components/settings/CatalogSettingsPage.tsx`, `components/settings/CatalogItemsTab.tsx`, `components/settings/CatalogItemEditorDrawer.tsx`, `components/settings/CatalogDefaultsCard.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real distributor, the buttons that enrich or rewrite a text, the routes for prices and bundles, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | n/a (one search field, a type filter and a view) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/CatalogSettingsPage.tsx:33-43`.
- 2, hand-written overlays (rule 14). The item editor, both import windows and the row menu. `components/settings/CatalogItemEditorDrawer.tsx:614-630`; `components/settings/CatalogDistributorDrawer.tsx:94-100`; `components/settings/CatalogItemsTab.tsx:597-610`.
- 5, english text or stored codes (rule 4). Some messages about bundles and saving. `components/settings/CatalogItemEditorDrawer.tsx:64-80`.
- 9, state that is not in the address (rule 12). View, type, search, sort and open item. `components/settings/CatalogItemsTab.tsx:42-56`.
- 11, names that are plain text (rule 2). The organizations with their own price; one that is not loaded shows a raw ID. `components/settings/CatalogItemEditorDrawer.tsx:320-323,1087-1088`.
- 13, buttons the server refuses (rule 9). "Catalog defaults" and, for people who can only read, every field of an item. `components/settings/CatalogDefaultsCard.tsx:88-108`; `apps/api/src/routes/invoices/settings.ts:37-44`; `components/settings/CatalogItemsTab.tsx:408-416`.

## Findings

### F1. "Default markup" is explained as the start price for imports, but the import windows on this page ignore it and fill in the list price.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CatalogDefaultsCard.tsx:88-98`; `components/billing/quotes/DistributorLookup.tsx:70-84`; `lib/api/distributors.ts:72-75`; `components/billing/quotes/Pax8ProductLookup.tsx:24-32`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: use the markup in both lookups. Filed: . Fixed: .

### F2. Turning off "Auto-tax hardware items" has no effect on imports from this page: the items are always taxable.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/CatalogDefaultsCard.tsx:99-108`; `components/settings/CatalogDistributorDrawer.tsx:58-65`; `apps/api/src/services/tdSynnexEcExpress.ts:584-594`; `apps/api/src/services/pax8CatalogService.ts:178-187`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the setting in the import service. Filed: . Fixed: .

### F3. Whether an item is taxable cannot be seen or changed here, every new item is taxable, and the value goes onto quote lines.

- Rule: 3. Mark: Partial.
- Evidence: `components/settings/CatalogItemEditorDrawer.tsx:499-518`; `packages/shared/src/validators/catalog.ts:72`; `apps/api/src/services/quoteService.ts:1891`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: add the checkbox and a mark in the list. Filed: . Fixed: .

### F4. At 200 items the page says "Use search to narrow the list", but the search looks only at those 200.

- Rule: 13. Mark: Partial.
- Evidence: `components/settings/CatalogItemsTab.tsx:88,209-215,538-545`; `lib/api/catalog.ts:168-192`; `apps/api/src/routes/catalog/catalog.ts:38-56`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search, sort and pages on the server. Filed: . Fixed: .

### F5. When an item's details cannot be read, a short message appears, but the editor goes on to say no organization has its own price: "every organization is billed the base price" (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/CatalogItemEditorDrawer.tsx:191-202,1076-1078`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: an error with Retry in the editor. Filed: . Fixed: .

### F6. After an import made in the view Archived, active items appear under "Archived" with a Restore action.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/CatalogItemsTab.tsx:286-296,556-565`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: load the current view again. Filed: . Fixed: .

### F7. When the partner's currency cannot be read, every price and margin shows "—", as if no price was set.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/CatalogItemsTab.tsx:70-78,440-455`; `lib/usePartnerCurrency.ts:60-109`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: use its `failed` and `retry`. Filed: . Fixed: .

### F8. A part of a bundle that is archived, or beyond the first 200 items, is shown as "Unknown item", and the picker offers only loaded items.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/CatalogItemsTab.tsx:196-203,494-502`; `components/settings/CatalogItemEditorDrawer.tsx:286-294`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: names from the server and a picker that searches. Filed: . Fixed: .

### F9. Escape, Cancel or a click outside closes the item editor and drops unsaved changes without asking.

- Rule: 14. Mark: Partial.
- Evidence: `components/settings/CatalogItemEditorDrawer.tsx:264-282`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the shared `Drawer` with its guard. Filed: . Fixed: .

### F10. In the item editor, prices for an organization and the image save at once while everything else waits for Save.

- Rule: 14. Mark: Partial.
- Evidence: `components/settings/CatalogItemEditorDrawer.tsx:132-134,341-384,387-441`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: one Save for the drawer. Filed: . Fixed: .

### F11. A price for one organization is written "USD 12.5", not as an amount, and cannot be opened from the customer's side here.

- Rule: 10. Mark: Partial.
- Evidence: `components/settings/CatalogItemEditorDrawer.tsx:1087-1088`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `formatMoney` and `EntityLink`. Filed: . Fixed: .
