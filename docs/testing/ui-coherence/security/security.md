# `/security`: Security

- Component: `components/security/SecurityDashboard.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the charts with real data; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: only a short preview of flagged devices | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a: only a short preview of flagged devices | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a: no filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no action on the page | code |
| 9 | Every action answers | n/a: no action on the page | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a: no state to keep | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF3 (rule 4), SF6 (rule 5).

## Findings

### F1. The admin card says "N devices flagged" and shows the number of all devices.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:175` sends the total, `components/security/SecurityDashboard.tsx:1301-1303` calls it flagged, verified in code.
- Cost: A. Size: S.
- Fix: send and show the number of devices with an issue. Filed: . Fixed: .
- Belongs to: this area.

### F2. "No weak admin accounts detected." also appears when no device has sent its admins.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/SecurityDashboard.tsx:1365-1370`; a missing report gives no issue (`apps/api/src/routes/security/helpers.ts:779-789`), verified in code.
- Cost: A. Size: S.
- Fix: say how many devices reported. Filed: . Fixed: .
- Belongs to: this area.

### F3. When one endpoint protection provider cannot be read while the other one is shown, its card is missing and nothing says so.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/EdrSummaryPanel.tsx:138-148` shows an error only when neither card is drawn; `:171` draws what loaded, verified in code.
- Cost: A. Size: S.
- Fix: `PartialFailureNotice` with the provider's name. Filed: . Fixed: #15224.
- Belongs to: S1.

### F4. The password card shows an average score as "% compliant" and "Compliance rate".
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:93` averages a score that is 60 for a device without data (`apps/api/src/services/securityPosture.ts:302-310`); the card is at `components/security/SecurityDashboard.tsx:1245-1262`, verified in code.
- Cost: A. Size: M.
- Fix: the share of compliant devices, as on the Password Policy page. Filed: . Fixed: the card shows that share and how many devices sent no data.
- Belongs to: this area.

### F5. The "+N more" under the flagged devices never counts past ten.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:187` cuts the list at ten, and `components/security/SecurityDashboard.tsx:1351-1361` counts what is left of it, verified in code.
- Cost: B. Size: S.
- Fix: send the real total. Filed: . Fixed: .
- Belongs to: this area.

### F6. The time after "Updated" moves on when the refresh failed.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/SecurityDashboard.tsx:546`, drawn at `:685-690`, verified in code.
- Cost: B. Size: S.
- Fix: set it only after a read that worked. Filed: . Fixed: .
- Belongs to: this area.

### F7. The encryption card counts only BitLocker and FileVault, against all devices, so an encrypted Linux device looks unprotected.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:101-106` and `:164-170`; `components/security/SecurityDashboard.tsx:1158-1217`, verified in code.
- Cost: B. Size: S.
- Fix: count the devices by state, as the Encryption page does. Filed: . Fixed: .
- Belongs to: this area.

### F8. The provider cards are plain text and do not lead to the EDR page.
- Rule: 2. Mark: Partial.
- Evidence: `components/security/EdrSummaryPanel.tsx:172-219`, verified in code.
- Cost: B. Size: S.
- Fix: a link to `/security/edr` with the provider's tab. Filed: . Fixed: .
- Belongs to: this area.

### F9. When the providers cannot be read at all, there is no Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/security/EdrSummaryPanel.tsx:143-146`, verified in code.
- Cost: B. Size: S.
- Fix: `ErrorState`. Filed: . Fixed: #15224.
- Belongs to: S1.

### F10. The posture numbers stop at 2,000 devices and do not say so.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:44-48`, verified in code.
- Cost: B. Size: M.
- Fix: count on the server without the limit, or say how many were read. Filed: . Fixed: .
- Belongs to: this area.

### F11. With all organizations in view, the flagged devices do not say whose they are.
- Rule: 10. Mark: Partial.
- Evidence: `components/security/SecurityDashboard.tsx:1342-1346`, verified in code.
- Cost: C. Size: S.
- Fix: the organization beside the device. Filed: . Fixed: .
- Belongs to: this area.
