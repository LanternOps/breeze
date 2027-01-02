# `/settings/profile`: My profile

- Component: `components/settings/ProfilePage.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real passkey or phone, the routes for approver devices, the services for Pushover and e-mail notifications.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts and no action on several rows) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (the page is the person's own record) | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | n/a (the page is about the person, not a customer) | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/ProfilePage.tsx:1811-1827`.
- 2, hand-written overlays (rule 14). Revoking an approver device. `components/settings/ApproverDevicesSection.tsx:531-576`.
- 4, dates in the browser's format (rule 4). The passkeys. `components/settings/ProfilePage.tsx:248-253`.
- 5, english text or stored codes (rule 4). The whole card "Preferred remote tool", and "Unnamed device". `components/settings/RemoteToolSettings.tsx:64-73,94-131`; `components/settings/ApproverDevicesSection.tsx:41-44`.
- 6, an error without Retry (rule 15). Connect SSO, Pushover and the remote tool. `components/settings/ConnectSsoCard.tsx:110-113`; `components/settings/TicketPushoverSettings.tsx:21-32,70-75`; `components/settings/RemoteToolSettings.tsx:99-102`.
- 7, a failed read drawn as empty (rule 15). The passkeys read "No passkeys are registered for this account." `components/settings/ProfilePage.tsx:386-414,2128-2147`.
- 14, not found by common words (rule 11). "password", "passkey", "dark mode", "theme" and "language" do not find it. `lib/settingsCatalog.ts:87`; `lib/settingsSearch.ts:35-38`.

## Findings

### F1. Choosing "Use organization default" as the remote tool says "Preferred remote tool saved.", but the old tool stays in use.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/RemoteToolSettings.tsx:64-73`; `lib/userPreferences.ts:10-22`; `apps/api/src/routes/users.ts:910-924`; `apps/api/src/routes/devices/core.ts:1733-1736`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: send an empty value; the reader already takes it as "none". Filed: . Fixed: .

### F2. When the profile cannot be read, the page says the authenticator app is "Disabled" and offers to enable it, also to somebody who uses it (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/ProfilePage.tsx:386-393,1980-2003`; `components/settings/MFASettings.tsx:853-860`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in place of the cards. Filed: . Fixed: .

### F3. Somebody whose second factor is a text message sees "Authenticator app: Disabled" and nothing about the phone, and cannot change it here.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/ProfilePage.tsx:1980-2003`; `components/settings/MFASettings.tsx:166-168,900-935`; `components/auth/ForcedMfaSetupPage.tsx:119-123,264-268`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: pass the phone state and draw its row. Filed: . Fixed: .

### F4. After a password change the page says only "Password changed successfully", though every session ends, this one too, and live remote sessions close.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ProfilePage.tsx:568-578`; `apps/api/src/routes/auth/password.ts:370-378,395-411`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say it before the button, then go to the sign-in page. Filed: . Fixed: .

### F5. The strength meter can call a password without a number "Good", and the server then refuses it; the form names only the rule for length.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ChangePasswordForm.tsx:11-15,41-69`; `apps/api/src/services/password.ts:44-60`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the rules the server applies. Filed: . Fixed: .

### F6. "Email cannot be changed. Contact support for assistance.", though the server accepts a change by the person.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ProfilePage.tsx:1934-1944`; `apps/api/src/routes/users.ts:930-1006`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: build the form, or change the sentence. Filed: . Fixed: .

### F7. A refused password change clears all three fields, so one mistyped password means typing everything again.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/ChangePasswordForm.tsx:121-124`; `components/settings/ProfilePage.tsx:568-578`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: clear only after success. Filed: . Fixed: .

### F8. The result of linking SSO stays in the address, so its message returns at every reload.

- Rule: 12. Mark: Partial.
- Evidence: `components/settings/ConnectSsoCard.tsx:61-77`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: remove it once shown. Filed: . Fixed: .
