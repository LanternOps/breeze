# `/security/password-policy`: Password Policy

- Component: `components/security/PasswordPolicyPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself, marked on `/devices`; the values each operating system sends on a real device; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | n/a: no dialog of its own | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF4 (rule 11), SF6 (rule 5).

## Findings

### F1. A setting that could not be read counts as failed, so a device can be non-compliant for something nobody measured.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:306-308` treats an unread value as not passed, verified in code.
- Cost: A. Size: M.
- Fix: a third result, Unknown, that is not counted as a failure. Filed: . Fixed: .
- Belongs to: this area.

### F2. The details of a device show "Fail" beside a current value of "Unknown".
- Rule: 15. Mark: Partial.
- Evidence: `components/security/PasswordPolicyDetailsDrawer.tsx:32-39`; the text comes from `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:292`, verified in code.
- Cost: B. Size: S.
- Fix: show Unknown for a check without a value. Filed: . Fixed: .
- Belongs to: this area.

### F3. When the most common failures cannot be read, that block disappears without a word.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/PasswordPolicyPage.tsx:132`, `:138` and `:265`, verified in code.
- Cost: B. Size: S.
- Fix: the error state with Retry in its place. Filed: . Fixed: .
- Belongs to: S1.

### F4. The number of devices behind each common failure is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/PasswordPolicyPage.tsx:270-272`, verified in code.
- Cost: C. Size: S.
- Fix: a translated count. Filed: . Fixed: .
- Belongs to: this area.

### F5. The open details are not in the address, so a link or a reload loses them.
- Rule: 12. Mark: Partial.
- Evidence: `components/security/PasswordPolicyPage.tsx:141` and `:305`, verified in code.
- Cost: C. Size: S.
- Fix: `useHashState` for the open device. Filed: . Fixed: .
- Belongs to: this area.

### F6. The device named in the title of the details is plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/security/PasswordPolicyPage.tsx:305` opens the drawer with a name and no link, verified in code.
- Cost: C. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F7. The page is the Devices list with a compliance column and a filter, at an address of its own.
- Rule: 7. Mark: Partial.
- Evidence: `components/security/PasswordPolicyPage.tsx:229-263` draws the tiles, and the rest is `components/security/securityDeviceList.tsx`, verified in code.
- Cost: C. Size: M.
- Fix: offer it as a saved set of columns and a filter on Devices. Filed: . Fixed: .
- Belongs to: needs a spec.
