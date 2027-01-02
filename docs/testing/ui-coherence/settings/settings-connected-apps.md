# `/settings/connected-apps`: Connected apps

- Component: `components/shared/McpUrlCard.tsx`, `components/settings/ConnectedAppsList.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real AI client, which tools a client may see, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `pages/settings/connected-apps.astro:11-27`.
- 5, english text or stored codes (rule 4). "Never". `components/settings/ConnectedAppsList.tsx:24-32`.
- 6, an error without Retry (rule 15). `components/settings/ConnectedAppsList.tsx:127-133`.
- 8, no access shown as a failed load (rule 15). Without full partner access the page shows a sentence from the server. `components/settings/ConnectedAppsList.tsx:50-60,127-133`; `apps/api/src/routes/connectedApps.ts:26-41`.
- 12, no sorting, no pages (rule 13). `components/settings/ConnectedAppsList.tsx:145-165`.
- 13, buttons the server refuses (rule 9). Revoke. `components/settings/ConnectedAppsList.tsx:178-190`; `apps/api/src/routes/connectedApps.ts:78-82`.
- 14, not found by common words (rule 11). "MCP" finds nothing. `lib/settingsCatalog.ts:129`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. The address for connecting an AI client disappears without a word when its check fails; a failed copy is silent too.

- Rule: 15. Mark: Partial.
- Evidence: `components/shared/McpUrlCard.tsx:28-60`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: an error with Retry in the card, and a message for the copy. Filed: . Fixed: .

### F2. The list does not say who authorized an app, so the person who revokes it does not know who is affected.

- Rule: 9. Mark: Partial.
- Evidence: `apps/api/src/routes/connectedApps.ts:49-76`; `components/settings/ConnectedAppsList.tsx:145-190`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return the names, or the number of people. Filed: . Fixed: .

### F3. The texts say "your tenant" where the product says organization or partner.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/pages.json:276,336`; `locales/en/settings.json:5858`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the words of the glossary. Filed: . Fixed: .
