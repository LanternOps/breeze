# `/settings/office-addin-bindings`: Office add-in bindings

- Component: `components/settings/OfficeAddinBindingsPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the add-in itself and its sign-in, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/OfficeAddinBindingsPage.tsx:111-117`.
- 2, hand-written overlays (rule 14). Revoke. `components/settings/OfficeAddinBindingsPage.tsx:163-190`.
- 8, no access shown as a failed load (rule 15). `components/settings/OfficeAddinBindingsPage.tsx:44-54,96-109`; `apps/api/src/routes/officeAddin/bindingsAdmin.ts:33,69-73`.
- 11, names that are plain text (rule 2). The person. `components/settings/OfficeAddinBindingsPage.tsx:140`.
- 12, no sorting, no pages (rule 13). `components/settings/OfficeAddinBindingsPage.tsx:119-130`.

## Findings

### F1. The Microsoft tenant is a raw identifier, without the name of a customer or a domain.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/OfficeAddinBindingsPage.tsx:143`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the name of the tenant, with the identifier behind it. Filed: . Fixed: .

### F2. The empty page does not say how a technician connects the add-in.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/OfficeAddinBindingsPage.tsx:130-135`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` with the first step. Filed: . Fixed: .
