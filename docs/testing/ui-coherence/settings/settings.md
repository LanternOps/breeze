# `/settings`: All settings (also `/settings/ai`)

- Component: `components/settings/SettingsCatalog.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, which cards each role sees, narrow screens. `/settings/ai` is the same component with only the AI cards.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | n/a (the page lists pages, not objects) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts) | code |
| 6 | One filter language | n/a (one search field) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | n/a (no action on the page) | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Pass | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). Both pages. `pages/settings/index.astro:9-22`; `pages/settings/ai.astro:9-19`.
- 9, state that is not in the address (rule 12). The search, so Back from a setting loses it. `components/settings/SettingsCatalog.tsx:40-45`.
- 14, not found by common words (rule 11). The search here has the same limit: "UDF", "single sign-on", "password", "installer" and "passkey" find nothing. `components/settings/SettingsCatalog.tsx:55-70`; `lib/settingsSearch.ts:31-40`; `lib/settingsCatalog.ts:74-131`.

## Findings

### F1. "webhooks" and "psa" in the command palette lead to other pages: the notifications of Partner Settings, and Tickets.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:71,97`; `lib/settingsCatalog.ts:128`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: entries for the tabs of Integrations. Filed: . Fixed: .

### F2. The tabs of Integrations, Ticketing, Billing and an organization's settings cannot be found, apart from Payments and the checklists; the tabs of Partner Settings can.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:186-212`; `lib/settingsCatalog.ts:92-98,128`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: one entry per tab from the lists the pages already have. Filed: . Fixed: .

### F3. Eight of the cards reviewed here have no description, which also makes them harder to find.

- Rule: 11. Mark: Partial.
- Evidence: `lib/settingsCatalog.ts:84,87-89,103,106-107,128`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one sentence each, with the other words people use. Filed: . Fixed: .

### F4. On `/settings/ai`, "No settings match your search." also appears for settings that exist outside AI.

- Rule: 11. Mark: Partial.
- Evidence: `components/settings/SettingsCatalog.tsx:55-60,83-88`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: offer the search over all settings. Filed: . Fixed: .

### F5. The description says "Manage your organization settings, users, and sites.", but the page also lists billing, devices, AI and integrations.

- Rule: 4. Mark: Partial.
- Evidence: `pages/settings/index.astro:9-22`; `locales/en/pages.json:244`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: describe what is there. Filed: . Fixed: .
