# `/admin/ai-kill-switch`: AI Kill Switch

- Component: `components/admin/AiKillSwitch.tsx`. Type: Editor.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, what the switch stops.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the state cannot be read, the page shows only an error line, without the state or the switch; the only way to try again is Refresh at the top (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/AiKillSwitch.tsx:172-178`, `:181-227`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F2. The dialog says that agent activity stops immediately; the page says within about 5 seconds, and that running actions are not interrupted.

- Rule: 9. Mark: Partial.
- Evidence: `locales/en/admin.json` `aiKillSwitch.confirm.killDescription` and `aiKillSwitch.impactNote`, drawn at `components/admin/AiKillSwitch.tsx:214`, `:243-247`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: repeat the page's note in the dialog. Filed: . Fixed: .

### F3. The dialog says that a reason is required, but not that it needs 3 characters before the button works.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/AiKillSwitch.tsx:22`, `:155`, `:270-277`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say it under the field. Filed: . Fixed: .

### F4. The date of the last change has a format of its own (shared fault 6).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/AiKillSwitch.tsx:208`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `formatDateTime`. Filed: . Fixed: .

### F5. The confirmation is written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/AiKillSwitch.tsx:229-284`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with a reason, as on `/admin/preview-features`. Filed: . Fixed: .

### F6. The "platform administrator" panel is written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AiKillSwitch.tsx:135-153`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
