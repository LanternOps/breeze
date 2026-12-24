# `/security/encryption`: Encryption

- Component: `components/security/EncryptionPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself, marked on `/devices`; a real key rotation; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF4 (rule 11), SF6 (rule 5).

## Findings

### F1. A device whose encryption state could not be read is listed and counted as Unencrypted.
- Rule: 15. Mark: Partial.
- Evidence: the agent reports `unknown` (`agent/internal/security/status.go:1114`), and `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:215-220` turns it into `unencrypted`, verified in code.
- Cost: A. Size: M.
- Fix: a third value, Unknown, in the column, the filter and the tiles. Filed: . Fixed: .
- Belongs to: this area.

### F2. The details show a volume nobody reported: "C:", "Macintosh HD" or "/dev/sda1" when the device sent no volumes.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:268-273`, drawn at `components/security/EncryptionDetailsDrawer.tsx:40-56`, verified in code.
- Cost: B. Size: S.
- Fix: return no volumes, and let the drawer say that none were reported. Filed: . Fixed: .
- Belongs to: this area.

### F3. When recovery keys do not load, there is no Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/RecoveryKeysPanel.tsx:244-246`, verified in code.
- Cost: B. Size: S.
- Fix: `ErrorState`. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the panel says that the recovery keys could not be loaded, with Retry; keys on screen stay under a notice when a later read fails.
- Belongs to: S1.

### F4. The open details are not in the address, so a link or a reload loses them.
- Rule: 12. Mark: Partial.
- Evidence: `components/security/EncryptionPage.tsx:176` and `:369`, verified in code.
- Cost: C. Size: S.
- Fix: `useHashState` for the open device. Filed: . Fixed: .
- Belongs to: this area.

### F5. The state of a BitLocker volume is shown as its code, such as "FullyEncrypted": the list of labels does not know those names.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:245-246` sends them, and `components/security/encryptionLabels.ts:12-17` has none of them; drawn at `components/security/EncryptionDetailsDrawer.tsx:52`, verified in code.
- Cost: C. Size: S.
- Fix: translated labels for the BitLocker states. Filed: . Fixed: .
- Belongs to: this area.

### F6. The device named in the title of the details is plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/security/EncryptionDetailsDrawer.tsx:24` passes the name only, verified in code.
- Cost: C. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .
- Belongs to: this area.

### F7. The dialog that rotates a recovery key is a hand-made panel.
- Rule: 14. Mark: Partial.
- Evidence: `components/security/RecoveryKeysPanel.tsx:405-409`, verified in code.
- Cost: C. Size: S.
- Fix: the shared `Dialog`. The panel is also on the device record. Filed: . Fixed: .
- Belongs to: this area.

### F8. Rotate can be switched off without a reason.
- Rule: 9. Mark: Partial.
- Evidence: `components/security/RecoveryKeysPanel.tsx:273`, verified in code.
- Cost: C. Size: S.
- Fix: say why in the title. Filed: . Fixed: .
- Belongs to: this area.

### F9. The page is the Devices list with extra columns and a filter, at an address of its own.
- Rule: 7. Mark: Partial.
- Evidence: `components/security/EncryptionPage.tsx:298-341` draws the tiles, and the rest is `components/security/securityDeviceList.tsx`, verified in code.
- Cost: C. Size: M.
- Fix: offer it as a saved set of columns and a filter on Devices. Filed: . Fixed: .
- Belongs to: needs a spec.
