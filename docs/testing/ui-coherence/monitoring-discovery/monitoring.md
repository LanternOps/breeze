# `/monitoring`: Network

- Component: `components/monitoring/MonitoringPage.tsx`. Type: List (a hub of tabs; opens on Assets).
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- The Assets tab was read again with #15711; the line numbers of `MonitoringAssetsDashboard.tsx` in the findings are those of the commit above.
- Not looked at: the way a new check is made (`/alerts/monitors/new`, marked in the Alerts area); a real SNMP poll; how the page behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Assets | Opens first. Since #15711 the shared list of network assets (`components/networkAssets/NetworkAssetListView.tsx`) with four tiles, the shared filter bar, columns, pages and a row menu. Since #15715 it lists the assets of every organization with All organizations. SF1 to SF5 no longer apply to this tab. |
| Results | A list of network checks. Type and status filters; the empty text ignores them (F4). The check opens in a dialog, its monitor on the Alerts pages. |
| SNMP Templates | A list with an editor below it, so partly an Editor. The findings on saving are here (F1, F2, F3, F9, F10, F11). Not filtered by site; the page hides the site chip there. |

With All organizations (#15715): Results asks for an organization inside its tab, except for the checks of one asset (`?assetId=`); SNMP Templates lists the templates, with their use unknown; Add network asset is disabled and says why.

Shared faults (see [the area README](README.md#shared-faults)): SF1 (rule 15), SF2 (rule 3), SF3 (rule 2), SF4 (rule 1, 7), SF5 (rule 10), SF6 (rule 13), SF8 (rule 4), SF9 (rule 11).

## Findings

### F1. "Import from file" in the template editor does nothing when pressed.
- Rule: 9. Mark: Fail.
- Evidence: `components/snmp/SNMPTemplateEditor.tsx:548-551` has no handler, verified in code.
- Cost: A. Size: S.
- Fix: Take the button out until there is an import. Filed: . Fixed: .
- Belongs to: this area.

### F2. When the usage read fails, every SNMP template shows a usage of 0: the number that tells whether a template can be deleted.
- Rule: 15. Mark: Fail.
- Evidence: the failed answer becomes an empty one (`components/snmp/SNMPTemplateList.tsx:108-112`) and a missing count becomes 0 (`:43`); shown at `:196-201`, beside Delete at `:213-225`, verified in code.
- Cost: A. Size: S.
- Fix: `MissingValue` for the count and `PartialFailureNotice` above the list. Filed: . Fixed: .
- Belongs to: S1.

### F3. A built-in template opens for editing and is refused only on Save.
- Rule: 9. Mark: Fail.
- Evidence: `components/snmp/SNMPTemplateList.tsx:203-212` offers Edit on every row; the editor sends the change (`components/snmp/SNMPTemplateEditor.tsx:394-399`); the API refuses it (`apps/api/src/routes/snmp.ts:189`), verified in code.
- Cost: B. Size: S.
- Fix: Open built-in templates read-only, with "Copy to a new template". Filed: . Fixed: .
- Belongs to: this area.

### F4. When the type or status filter hides every check, the list says that there are no network checks yet and offers to create one.
- Rule: 15. Mark: Fail.
- Evidence: `components/monitors/NetworkMonitorList.tsx:294-306`; the filters are at `:209-230`. With a site chosen the text is right (`:281-283`), verified in code.
- Cost: B. Size: S.
- Fix: `NoMatchState` with Clear filters. Filed: . Fixed: .
- Belongs to: S1.

### F5. The "SNMP Warnings" tile leaves out assets that are not polled at all: no SNMP template, or no agent in the site to poll from. Their rows do carry a warning or a failure.
- Rule: 5. Mark: Partial.
- Evidence: `components/monitoring/MonitoringAssetsDashboard.tsx:213-216` counts two states; the poller writes others (`apps/api/src/jobs/snmpWorker.ts:139` and `:90-93`) and drawn as a warning at `components/monitoring/MonitoringAssetsDashboard.tsx:62` and `:72`, the rest as failing at `:66`, verified in code.
- Cost: B. Size: S.
- Fix: Count from the same function as the row badge. Filed: . Fixed: #15476 (the tile counts every state that needs attention).
- Belongs to: this area.

### F6. The five tiles count assets but do not open them.
- Rule: 5. Mark: Partial.
- Evidence: `components/monitoring/MonitoringAssetsDashboard.tsx:483-539`, verified in code.
- Cost: B. Size: S.
- Fix: Each tile sets the filter of the list, as on Printers. Filed: . Fixed: #15476 (each tile sets the filter of the list; still so in the shared list of #15711).
- Belongs to: this area.

### F7. The red cross on a row switches SNMP monitoring off at once; the settings of the same asset ask first.
- Rule: 9. Mark: Fail.
- Evidence: `components/monitoring/MonitoringAssetsDashboard.tsx:242-254`, `:376-387`; `components/devices/networkDevice/settings/MonitoringSection.tsx:309-319`, verified in code.
- Cost: B. Size: S.
- Fix: The same `ConfirmDialog`. Filed: . Fixed: #15204 (the row menu asks first).
- Belongs to: this area.

### F8. Polling intervals are cut to whole minutes or hours: 90 seconds reads "1m", 90 minutes reads "1h".
- Rule: 4. Mark: Partial.
- Evidence: `components/monitoring/MonitoringAssetsDashboard.tsx:125-130`; `components/monitors/NetworkMonitorList.tsx:87-91`, verified in code.
- Cost: B. Size: S.
- Fix: A shared duration formatter that keeps the rest. Filed: . Fixed: #15476 (`formatInterval` keeps the rest).
- Belongs to: this area.

### F9. Saving an SNMP template gives no message.
- Rule: 9. Mark: Fail.
- Evidence: `components/snmp/SNMPTemplateEditor.tsx:413-423`, without `runAction`, verified in code.
- Cost: B. Size: S.
- Fix: `runAction`. Filed: . Fixed: .
- Belongs to: this area.

### F10. Choosing another template throws away unsaved changes without a word.
- Rule: 14. Mark: Partial.
- Evidence: `components/snmp/SNMPTemplateEditor.tsx:266-271`, `:463-475`, verified in code.
- Cost: B. Size: S.
- Fix: Ask before leaving unsaved changes. Filed: . Fixed: .
- Belongs to: this area.

### F11. The OID browser shows 25 results and does not say that there are more.
- Rule: 13. Mark: Partial.
- Evidence: `components/snmp/SNMPTemplateEditor.tsx:241`, drawn at `:702`; the API sends the total (`apps/api/src/services/snmpTemplates.ts:265`), verified in code.
- Cost: B. Size: S.
- Fix: Show "25 of N". Filed: . Fixed: .
- Belongs to: this area.

### F12. Reload or Back loses the check filters and the "all discovered assets" choice.
- Rule: 12. Mark: Partial.
- Evidence: `components/monitors/NetworkMonitorList.tsx:110-111`; `components/monitoring/MonitoringAssetsDashboard.tsx:157`, verified in code.
- Cost: B. Size: S.
- Fix: `useHashState`. Filed: . Fixed: #15476 (`useMonitoringFilters`).
- Belongs to: this area.

### F13. The assets can be neither searched nor filtered by type or state.
- Rule: 6. Mark: Partial.
- Evidence: the only choice is monitored or all (`components/monitoring/MonitoringAssetsDashboard.tsx:455-461`); a search for `<select` and `type="search"` in the file finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: The shared filter bar with search, type and state. Filed: . Fixed: #15476 (search, type and state); the shared filter bar with #15711.
- Belongs to: this area.

### F14. A network check does not say which asset or site it checks.
- Rule: 2. Mark: Fail.
- Evidence: the columns are at `components/monitors/NetworkMonitorList.tsx:256-264`; the API sends the asset id only (`apps/api/src/routes/monitors.ts:364`), verified in code.
- Cost: B. Size: M.
- Fix: An Asset column with a link to the record. Filed: . Fixed: .
- Belongs to: this area.

### F15. The dialog of a check shows the last 20 results without saying so.
- Rule: 13. Mark: Partial.
- Evidence: `components/monitors/MonitorDetailModal.tsx:236-238`; `apps/api/src/routes/monitors.ts:491-494`, verified in code.
- Cost: C. Size: S.
- Fix: Say "last 20", and link to the history. Filed: . Fixed: .
- Belongs to: this area.

### F16. The search box of the OID browser has an English placeholder in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/snmp/SNMPTemplateEditor.tsx:681`, verified in code.
- Cost: C. Size: S.
- Fix: A translated text. Filed: . Fixed: .
- Belongs to: this area.
