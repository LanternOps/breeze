# `/configuration-policies/defaults`: Breeze Defaults

- Component: `components/configurationPolicies/BreezeDefaultsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser. Whether each default matches what the agent does was not checked.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (features, not an object with a home list) | code |
| 2 | Everything named is a link | n/a (names no object that has a record) | code |
| 3 | An object carries its actions | n/a (no device, asset, ticket or alert) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no set to act on) | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a (not a question about one object) | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | n/a (read only) | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | n/a (no tab, filter or sort) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. A card lists at most six settings and does not say that there are more: Remote Access has eleven.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/BreezeDefaultsPage.tsx:29`; `apps/api/src/services/policyBaselineDefaults.ts:40-60`. The session limits that the card's own text mentions are among the five left out. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show all settings, or "and 5 more". Filed: . Fixed: .

### F2. A setting that is itself a group of settings is dropped without a word.

- Rule: 15. Mark: Partial.
- Evidence: `components/configurationPolicies/BreezeDefaultsPage.tsx:24-28` handles only simple values and lists; the time zone settings of Time Sync are one such group (`apps/api/src/services/policyBaselineDefaults.ts:133-137`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: list the inner settings too. Filed: . Fixed: .

### F3. Privileged Access is marked "Active default" while its text says the capture is off by default.

- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/policyBaselineDefaults.ts:109-117`; `components/configurationPolicies/BreezeDefaultsPage.tsx:117-128`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a badge that says on or off, taken from the setting. Filed: . Fixed: .

### F4. The page is not in the navigation and search does not find it; it is reached from two links only.

- Rule: 11. Mark: Fail.
- Evidence: searched `configuration-policies/defaults` in `apps/web/src`: only `components/configurationPolicies/ConfigurationPoliciesPage.tsx:339` and `components/devices/DeviceEffectiveConfigTab.tsx:441`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an entry in the palette with the words "defaults" and "out of the box". Filed: . Fixed: .

### F5. Feature names, descriptions and setting names are English in every language, and setting names are made from the stored keys (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/policyBaselineDefaults.ts:69-96,98-155`; `components/configurationPolicies/BreezeDefaultsPage.tsx:14-32,116,130`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send keys, and take the texts from the same catalogue as the policy editor. Filed: . Fixed: .

### F6. More than twenty cards have no search or filter.

- Rule: 6. Mark: Partial.
- Evidence: `components/configurationPolicies/BreezeDefaultsPage.tsx:107-151`. Verified in code.
- Cost: C. Size: S.
- Belongs to: F1 to F4.
- Fix: a search box, and "active" or "not enforced". Filed: . Fixed: .

### F7. The header is written by hand and has no way back to the policies (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/configurationPolicies/BreezeDefaultsPage.tsx:89-105`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader` with a breadcrumb. Filed: . Fixed: .
