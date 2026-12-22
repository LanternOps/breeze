# `/devices/compare`: Device Comparison (preview)

- Component: `components/devices/DeviceCompare.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the printed PDF and the CSV file in the hand of a reader; the page with a partner preview switched on; how it behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | n/a: a chosen handful, no filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no action on devices | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. The performance chart is drawn from invented numbers and looks like a measurement.
- Rule: 9. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:492-494` reads `metrics`, `performance` or `telemetry`; the device answer has only `recentMetrics` (`apps/api/src/routes/devices/core.ts:1679-1706`), so `components/devices/DeviceCompare.tsx:1115-1127` falls back to the random generator at `:359-383`, with no notice, verified in code.
- Cost: A. Size: S.
- Fix: delete the generator; draw the recorded values or say that there are none. Filed: . Fixed: .

### F2. The software, patch and configuration sections are always empty, and the page says "No shared software" and "No configuration differences" as if it had looked.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:477-491` reads fields that the device answer does not carry (`apps/api/src/routes/devices/core.ts:1679-1706`); the texts are at `components/devices/DeviceCompare.tsx:1478`, `:1582` and `:1667`, verified in code.
- Cost: A. Size: M.
- Fix: read each section from its own endpoint, as the record tabs do; until then leave the sections out. Filed: . Fixed: .

### F3. Memory and storage always read "Unknown".
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:461-475` looks for `totalRam` and `diskTotal`; the answer has `ramTotalMb` and `diskTotalGb` (`apps/api/src/services/deviceHardwareColumns.ts:19-20`), verified in code.
- Cost: B. Size: S.
- Fix: read the two fields. Filed: . Fixed: .

### F4. When a device cannot be read, the page compares placeholder values for it, under an error line without Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:805-812` and `:1369-1373`, verified in code.
- Cost: B. Size: S.
- Fix: leave the failed device out and use the shared error state with Retry. Filed: . Fixed: .

### F5. Clear all does not clear: the first two devices are chosen again at once.
- Rule: 9. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:867-872` runs after `:901-903`, verified in code.
- Cost: B. Size: S.
- Fix: choose defaults never, or only on the first load. Filed: . Fixed: .

### F6. The compared devices are plain text; opening one means searching for it.
- Rule: 2. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:1277-1279` and `:1335-1337`; a search for `EntityLink` and `href=` in the file finds nothing, verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` in the column heads. Filed: . Fixed: .

### F7. Nothing can be done to a device from the comparison.
- Rule: 3. Mark: Fail.
- Evidence: a search for `ActionMenu` and `deviceActions` in `components/devices/DeviceCompare.tsx` finds nothing, verified in code.
- Cost: C. Size: M.
- Fix: the device row menu in each column head. Filed: . Fixed: .

### F8. The page does not say which customer each device belongs to, though devices of several customers can be compared.
- Rule: 10. Mark: Fail.
- Evidence: a search for `orgName` in `components/devices/DeviceCompare.tsx` finds no place that shows it; the picker line at `:1286-1289` has the site only, verified in code.
- Cost: B. Size: S.
- Fix: the organization link in each column head. Filed: . Fixed: .

### F9. The page has its own device picker, which writes "Unknown" for every version and calls any unknown system Windows.
- Rule: 1. Mark: Partial.
- Evidence: `components/devices/DeviceCompare.tsx:718-725` and `:1286-1289`, verified in code.
- Cost: C. Size: S.
- Fix: the shared device picker. Filed: . Fixed: .

### F10. The page has its own table of status names and colours.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DeviceCompare.tsx:76` and `:680`, verified in code.
- Cost: C. Size: S.
- Fix: the shared status pill. Filed: . Fixed: .

### F11. The page cannot be found by search.
- Rule: 11. Mark: Fail.
- Evidence: a search for `compare` in `components/layout/CommandPalette.tsx`, `lib/paletteIndex.ts` and `components/layout/Sidebar.tsx` finds nothing; the way in is the list's bulk bar (`components/devices/DevicesPage.tsx:1407`), verified in code.
- Cost: C. Size: S.
- Fix: a palette entry that opens the device picker, while the feature is previewed. Filed: . Fixed: .

### F12. The measure and time range are lost on reload, and the chosen devices are in the query string instead of the hash.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/DeviceCompare.tsx:709-712` and `:849-889`, verified in code.
- Cost: C. Size: S.
- Fix: `useHashState`. Filed: . Fixed: .

### F13. Share falls back to the browser's own prompt.
- Rule: 14. Mark: Partial.
- Evidence: `components/devices/DeviceCompare.tsx:912`, verified in code.
- Cost: C. Size: S.
- Fix: a `Dialog` with the link. Filed: . Fixed: .

### F14. Export to PDF does nothing when the browser blocks the window.
- Rule: 9. Mark: Fail.
- Evidence: `components/devices/DeviceCompare.tsx:1049-1053`, verified in code.
- Cost: C. Size: S.
- Fix: a message that says so. Filed: . Fixed: .

### F15. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/DeviceCompare.tsx:1162-1202`, verified in code.
- Cost: C. Size: S.
- Fix: `PageHeader`, with its badge slot. Filed: . Fixed: .
