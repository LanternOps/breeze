# `/setup`: Setup

- Component: `components/setup/SetupWizard.tsx`. Type: Editor.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real installer, a second visit after setup is finished.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (no list) | code |
| 2 | Everything named is a link | n/a (names only what the user is creating) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (a first-run flow, not a list) | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | n/a (there is one organization, and the user is creating it) | code |
| 11 | One home, reachable by search | n/a (opens by itself after the first sign-in) | code |
| 12 | State lives in the URL | n/a (a one-time flow; the step survives a reload) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Account | Email and password, both optional: F5, F6, F8. |
| Organization | The first organization and site: F1, F9. |
| Regional | Language, time zone and currency: F2, F4. |
| Install agent: installer | Download or a link to share: F3, F4, F5, F7, F10. |
| Install agent: command line | Token and command per system: F3, F4, F5, F7, F10. |

## Findings

### F1. When the organizations or sites cannot be read, the step still offers Save, and Save then creates a second organization or site.

- Rule: 15. Mark: Fail.
- Evidence: `components/setup/OrganizationSetupStep.tsx:60-88`, `:111-146`, `:163-177`; there is no Retry. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in place of the form. Filed: . Fixed: .

### F2. When the regional settings cannot be read, Save writes the guessed currency, invoice prefix and payment term over the stored ones.

- Rule: 15. Mark: Fail.
- Evidence: `components/setup/RegionalSetupStep.tsx:126`, `:149-168`, `:220-230`; an error is shown, without Retry. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in place of the form. Filed: . Fixed: .

### F3. The last step says that installers and tokens expire in 24 hours; the default is 30 days, and a bootstrap token has 7.

- Rule: 15. Mark: Fail.
- Evidence: `locales/en/auth.json:393`, drawn at `components/setup/EnrollDeviceStep.tsx:551-561`; `packages/shared/src/validators/enrollmentDefaults.ts:127`; `apps/api/src/routes/devices/core.ts:824`; `apps/api/src/routes/enrollmentKeys.ts:222-223`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the expiry that the server returns. Filed: . Fixed: .

### F4. The toast messages of the wizard are never seen: a failed copy of the token, the link or the command looks like nothing happened.

- Rule: 9. Mark: Fail.
- Evidence: `pages/setup.astro` and `layouts/SetupLayout.astro` do not mount `ToastContainer` (search in `apps/web/src`); `components/setup/EnrollDeviceStep.tsx:234-256`; `components/setup/RegionalSetupStep.tsx:193`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: mount `ToastContainer` in the layout. Filed: . Fixed: .

### F5. When the server cannot record that setup is finished, "Skip" and "Continue to dashboard" say nothing and leave the page.

- Rule: 9. Mark: Fail.
- Evidence: `components/setup/SetupWizard.tsx:138-152`; `components/setup/EnrollDeviceStep.tsx:260-273`: a refused answer is not looked at, a failed request only logged. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: stay on the page and say so. Filed: . Fixed: .

### F6. The account step can say "updated" when nothing was: with the present email typed again, a new password without the present one is not saved.

- Rule: 9. Mark: Partial.
- Evidence: `components/setup/AccountSetupStep.tsx:76`, `:103`, `:125`, `:134`, `:281`; a warning is shown under the fields (`:236-238`). Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep Save off while the password change is incomplete. Filed: . Fixed: .

### F7. Adding a device here is a second form beside the Add Device dialog.

- Rule: 8. Mark: Partial.
- Evidence: `components/setup/EnrollDeviceStep.tsx:127-226`; the comments at `:134` and `:486` name the dialog. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one component for both. Filed: . Fixed: .

### F8. The notice about a new account is English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/setup/AccountSetupStep.tsx:149`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a translation key. Filed: . Fixed: .

### F9. The organization step says that organizations represent "your clients"; the glossary word is customer in a sentence.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/auth.json:425`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the glossary word. Filed: . Fixed: .

### F10. The tabs of the last step are written by hand, without tab roles.

- Rule: 13. Mark: Partial.
- Evidence: `components/setup/EnrollDeviceStep.tsx:284-300`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OverflowTabs`. Filed: . Fixed: .
