# `/settings/partner-service-principals`: Service principals

- Component: `components/settings/PartnerServicePrincipalsPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a call with a real key, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/PartnerServicePrincipalsPage.tsx:292-295`.
- 2, hand-written overlays (rule 14). `components/settings/PartnerServicePrincipalsPage.tsx:286,320,340`.
- 5, english text or stored codes (rule 4). The words for a status. `components/settings/PartnerServicePrincipalsPage.tsx:300,316`.
- 8, no access shown as a failed load (rule 15). `components/settings/PartnerServicePrincipalsPage.tsx:149,289`.
- 9, state that is not in the address (rule 12). An open principal. `components/settings/PartnerServicePrincipalsPage.tsx:88-110`.
- 12, no sorting, no pages (rule 13). No search either. `components/settings/PartnerServicePrincipalsPage.tsx:298-318`.
- 13, buttons the server refuses (rule 9). Without access to all organizations every button is refused; the SSO page already checks this. `components/settings/PartnerServicePrincipalsPage.tsx:294,310-316`; `apps/api/src/routes/partnerServicePrincipals.ts:92-96`; `components/settings/SsoProvidersPage.tsx:86-92`.
- 14, not found by common words (rule 11). The entry has no description. `lib/settingsCatalog.ts:89`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. Disable works at the first click, without asking, and the page has no way to enable the principal again, though the server accepts it.

- Rule: 3. Mark: Partial.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:204-220,311`; `apps/api/src/routes/partnerServicePrincipals.ts:50-56`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`, and an Enable button. Filed: . Fixed: .

### F2. Rotate and Revoke cut a key off at the first click, without asking; the same two actions on the API keys page do ask.

- Rule: 14. Mark: Fail.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:247-279,316`; `components/settings/ApiKeysPage.tsx:421-425,453-457`; `apps/api/src/services/partnerServicePrincipalKeys.ts:255-269`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with the name of the key. Filed: . Fixed: .

### F3. An expired principal or key still reads "active", and expiry, last use and rate limit are not shown, though all are loaded.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:18-45,300,315-316`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show them, and derive "expired" from the date. Filed: . Fixed: .

### F4. Save without a name or scope, and Issue without a key name, do nothing and say nothing.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:182,225,337,340`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message at the field. Filed: . Fixed: .

### F5. Issue key does not offer an expiry or a rate limit, though the server accepts both.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:229-231`; `apps/api/src/routes/partnerServicePrincipals.ts:59-64`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: add the two fields. Filed: . Fixed: .

### F6. When copying a new key fails, nothing is said, though the key is shown only once.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:121-130`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message, and keep the key selectable. Filed: . Fixed: .

### F7. After every action the whole page is replaced by "Loading", so the place in the list is lost.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/PartnerServicePrincipalsPage.tsx:141,288`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: refresh quietly. Filed: . Fixed: .
