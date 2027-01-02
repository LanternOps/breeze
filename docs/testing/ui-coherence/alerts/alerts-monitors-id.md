# `/alerts/monitors/[id]`: Edit monitor

- Component: `components/monitoring/MonitorEditor.tsx`. Type: Editor. Also `/alerts/monitors/new` (`pages/alerts/monitors/new.astro`), which mounts the same component.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: `MonitorAuthoringFields`, `MonitorClearsWhenFields` and `ActionsEditor` were not read; `MonitorConditionFields` was skimmed, not every kind; the ticket board of an external system; phone width. Roles: read in code only.

Tabs: **Settings** and **Activity**. Marks that come from Activity alone: rule 2 (episodes) and part of rule 15.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. With more than 25 active configuration policies, the monitor cannot be attached to the others, and nothing says that some are missing.
- Rule: 8. Mark: Partial.
- Evidence: `components/monitoring/DeployMonitorDialog.tsx:83` asks without a limit; the API answers with 25 (`apps/api/src/routes/configurationPolicies/crud.ts:68`). `components/monitoring/RecommendedMonitors.tsx:67` loads every page. Verified in code.
- Cost: A. Size: S.
- Fix: Load all pages, as `RecommendedMonitors` does. Filed: . Fixed: .

### F2. A response can use only the 50 scripts that were changed last and the first 50 software titles; the others are not in the picker.
- Rule: 8. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:449` asks without a limit; the API answers with 50 (`apps/api/src/routes/scripts.ts:96`, `apps/api/src/routes/scripts.ts:436`). Software is the same (`components/monitoring/MonitorEditor.tsx:461`, `apps/api/src/routes/software.ts:171`). Verified in code.
- Cost: A. Size: S.
- Fix: The page walk in `lib/scriptsFetch.ts`, and one like it for software. Filed: . Fixed: .

### F3. When a monitor cannot be loaded, the editor shows an empty form with default values that can be edited and saved, and no Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/monitoring/MonitorEditor.tsx:528` only sets the error text (`components/monitoring/MonitorEditor.tsx:948`); the form is drawn all the same (`components/monitoring/MonitorEditor.tsx:954`). A missing monitor and a refused one look the same. Verified in code.
- Cost: A. Size: S.
- Fix: The error state with a retry and the not-found state, in place of the form. Filed: . Fixed: .

### F4. Attaching the monitor to a policy throws away unsaved changes in the form.
- Rule: 9. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:1344` loads the monitor again, and `components/monitoring/MonitorEditor.tsx:499` resets the form. Verified in code.
- Cost: B. Size: S.
- Fix: Load only the attachments again. Filed: . Fixed: .

### F5. Leaving the editor with unsaved changes gives no warning.
- Rule: 9. Mark: Partial.
- Evidence: A search for `beforeunload` and `useUnsavedGuard` in `components/monitoring/` found nothing; `components/settings/partnerSettings/useUnsavedGuard.ts` exists. Verified in code.
- Cost: B. Size: S.
- Fix: `useUnsavedGuard`. Filed: . Fixed: .

### F6. On Activity, a failed load reads as "no activity yet".
- Rule: 15. Mark: Fail.
- Evidence: `components/monitoring/MonitorActivityTab.tsx:92`, `components/monitoring/MonitorActivityTab.tsx:94`, `components/monitoring/MonitorActivityTab.tsx:152`; the episodes of a device do the same (`components/monitoring/MonitorActivityTab.tsx:114`, `components/monitoring/MonitorActivityTab.tsx:121`). Verified in code.
- Cost: B. Size: S.
- Fix: The error state with a retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a failed read of the devices or of one device's episodes says so with Retry, and is not kept as "none".

### F7. Device names and the source policy are not links.
- Rule: 2. Mark: Partial.
- Evidence: `components/monitoring/MonitorDevicesTable.tsx:88`, `components/monitoring/MonitorDevicesTable.tsx:90`; on Activity the name only unfolds the row (`components/monitoring/MonitorActivityTab.tsx:187`). Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` with kind `device` and `policy`; the policy needs its id from the API. Filed: . Fixed: .

### F8. An episode does not link to the alert that it raised.
- Rule: 2. Mark: Partial.
- Evidence: `components/monitoring/MonitorActivityTab.tsx:252` to `components/monitoring/MonitorActivityTab.tsx:273`, although the data has the id (`components/monitoring/MonitorActivityTab.tsx:38`). Verified in code.
- Cost: B. Size: S.
- Fix: `EntityLink` with kind `alert`. Filed: . Fixed: .

### F9. Detach runs at once, from an icon without a name, while Delete asks.
- Rule: 9. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:1296`, `components/monitoring/MonitorEditor.tsx:1351`. The text for the question exists and is not used here (`locales/en/monitoring.json:416`). Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` and an `aria-label`. Filed: . Fixed: .

### F10. "Test on a device" does nothing visible while Activity is open.
- Rule: 9. Mark: Partial.
- Evidence: The button stands above the tabs (`components/monitoring/MonitorEditor.tsx:842`), its panel is inside Settings (`components/monitoring/MonitorEditor.tsx:880`). Verified in code.
- Cost: B. Size: S.
- Fix: Draw the panel above the tabs, or change to Settings. Filed: . Fixed: .

### F11. A picker for scripts, software, AI agents, policies, sites or the test device that fails to load is empty, without a word.
- Rule: 15. Mark: Fail.
- Evidence: `components/monitoring/MonitorEditor.tsx:454`, `components/monitoring/MonitorEditor.tsx:466`, `components/monitoring/MonitorEditor.tsx:478`, `components/monitoring/DeployMonitorDialog.tsx:84`, `components/monitoring/DeployMonitorDialog.tsx:89`. Channels and escalation policies do have an error with a retry (`components/monitoring/MonitorEditor.tsx:1121`). The device picker of the test is the same (`components/monitoring/MonitorEditor.tsx:778`). Verified in code.
- Cost: B. Size: S.
- Fix: The same error line that the channels have. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the choices of sites and of test devices say that they could not be loaded, with Retry, as the other pickers do.

### F12. The owner badge says "Organization", not which one.
- Rule: 10. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:839`, `components/shared/ScopeBadge.tsx:27`. Verified in code.
- Cost: B. Size: S.
- Fix: Pass `orgName` to `ScopeBadge`. Filed: . Fixed: .

### F13. The palette does not find this page by its name.
- Rule: 11. Mark: Fail.
- Evidence: `components/layout/Sidebar.tsx:308` has only `/alerts`; `lib/__tests__/baselines/no-orphan-pages.txt:18` (the page for a new monitor). A search for `alerts/monitors` in `lib/paletteIndex.ts` found nothing. Verified in code.
- Cost: B. Size: M.
- Fix: `lib/paletteIndex.ts` lists sidebar pages and Partner Settings tabs only; it needs entries for the tabs of a page. Filed: . Fixed: .

### F14. The devices that a monitor covers are two plain tables: they cannot be selected, filtered or acted on, and their count opens no list.
- Rule: 1, 3 and 5. Mark: Fail.
- Evidence: `components/monitoring/MonitorDevicesTable.tsx:77`, `components/monitoring/MonitorDevicesTable.tsx:66`, `components/monitoring/MonitorActivityTab.tsx:166`. Verified in code.
- Cost: B. Size: L.
- Fix: `DeviceListView` with columns for state and source policy. How the monitor's state gets onto that list needs a decision. Filed: . Fixed: .

### F15. The tables of covered devices have no filter. The picker for the target does take a device group.
- Rule: 6. Mark: Partial.
- Evidence: `components/monitoring/MonitorDevicesTable.tsx:77`, `components/monitoring/MonitorActivityTab.tsx:166`; the picker: `components/monitoring/DeployMonitorDialog.tsx:92`. Verified in code.
- Cost: B. Size: L.
- Fix: Comes with `DeviceListView`. Filed: . Fixed: .

### F16. The kind of an existing monitor is disabled without a reason.
- Rule: 9. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:1006`. Verified in code.
- Cost: C. Size: S.
- Fix: Say why in the title or below the field. Filed: . Fixed: .

### F17. The name suggested for a new policy is in English in every language, and "policy" stands alone for a configuration policy.
- Rule: 4. Mark: Partial.
- Evidence: `components/monitoring/DeployMonitorDialog.tsx:134`, `locales/en/monitoring.json:175`. Verified in code.
- Cost: C. Size: S.
- Fix: Move the name to `locales/`; "configuration policy". Filed: . Fixed: .

### F18. The heading is "Edit monitor", not the name of the monitor, and the tabs are drawn by hand.
- Rule: 13. Mark: Partial.
- Evidence: `components/monitoring/MonitorEditor.tsx:837`, `components/monitoring/MonitorEditor.tsx:855`, `lib/__tests__/baselines/no-handwritten-tablist.txt:12`. Verified in code.
- Cost: C. Size: S.
- Fix: The name in the heading; `OverflowTabs`. Filed: . Fixed: .
