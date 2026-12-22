# `/admin/third-party-catalog`: Third-Party Catalog

- Component: `components/admin/ThirdPartyCatalog.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a real test.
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
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the catalog cannot be read, the page shows an error and, below it, that no entry matches the filters and a total of 0 (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:100-104`, `:250-253`, `:299-303`, `:322-325`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry instead of the empty text. Filed: . Fixed: .

### F2. The table shows at most 500 entries; the total above it can be larger, and nothing says that the rest is missing.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:76`, `:98-99`, `:250-253`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: page the list. Filed: . Fixed: .

### F3. While a test runs, the whole table is replaced by "Loading catalog…" every 5 seconds.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:73`, `:113-119`, `:320-321`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the rows during a repeated read. Filed: . Fixed: .

### F4. A test that never ends is never reported, and the page goes on asking.

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:121-151`: an entry leaves the list of running tests only with a new result; `startedAt` (`:176`) is not used. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: stop after a set time and say so. Filed: . Fixed: .

### F5. Deleting and saving an entry give no message when they work, and neither goes through `runAction` (shared fault 7).

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:188-203`; `components/admin/ThirdPartyCatalogEditor.tsx:42-75`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a success message. Filed: . Fixed: .

### F6. The result of a test is the stored code in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:146-149`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys. Filed: . Fixed: .

### F7. Save in the editor is off until three fields are filled, without a reason.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/ThirdPartyCatalogEditor.tsx:40`, `:209-212`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: mark the fields as required. Filed: . Fixed: .

### F8. The version is asked in a browser prompt, deleting in a browser dialog, and the editor is written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:154-157`, `:189`; `components/admin/ThirdPartyCatalogEditor.tsx:78-81`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`, `ConfirmDialog` and `Drawer`. Filed: . Fixed: .

### F9. An empty catalog and a filter without a match have the same text, and there is no Clear.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:322-325`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `EmptyState` and `NoMatchState`. Filed: . Fixed: .

### F10. The "platform administrator" panel is written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/ThirdPartyCatalog.tsx:219-240`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
