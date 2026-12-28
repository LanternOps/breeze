# `/software-inventory` and `/software-policies`: Software inventory and software policies

- Component: `components/software/SoftwarePage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the rows of the shared device list (marked on `/devices`); what each role sees; the live behaviour of a removal, a remediation or a policy check. `titles/targets.ts` was read for its use only.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Inventory (`/software-inventory`) | The shared list: paging, sorting, columns, selection and an application drawer that is in the URL. Its findings are F5, F7, F11 to F14 and F19; only F13, no script from the drawer, is cost A. |
| Policies (`/software-policies`) | Hand-written tables and overlays. It is the weaker tab for rules 1, 3, 6, 10, 13, 14 and 15. The other findings are here, first of all F1 to F4. |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page header and tabs are written by hand (rule 13): `components/software/SoftwarePage.tsx:64-100`.
- SF2, some messages are English in every language (rule 4): `components/software/PolicyForm.tsx:11`.
- SF4, empty and error states are written by hand (rule 15): `components/software/ComplianceDashboard.tsx:1054-1065`.

## Findings

### F1. When the policies cannot be read, the page shows zeros, "No software policies found. Create one to get started." and "No current software violations." under the error; the error has no Retry, only the page has a Refresh.
- Rule: 15. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:291-297` starts at zero, `:437-445` keeps it, and `:788-821`, `:1054-1065` and `:1078-1084` draw it, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: draw the shared error state in place of the cards and tables until a read succeeds. Filed: . Fixed: .

### F2. The Policies tab reads at most 100 active policies, shows that number as the total, and does not say that there are more.
- Rule: 13. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:411` and `:799`; the endpoint returns the real total (`apps/api/src/routes/softwarePolicies.ts:323-324`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: the shared list with paging on the server and the real total. Filed: . Fixed: .

### F3. A deactivated software policy disappears: the page asks only for active ones, so it cannot be seen or switched on again.
- Rule: 3. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:411`; deactivating is at `:656-689`; the Active and Inactive chip at `:981-991` can only ever read Active, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a status filter and a Reactivate action. Filed: . Fixed: .

### F4. "Recent violations" stops at 25 rows without saying so and without a way to the rest, and the four numbers above it do not open anything.
- Rule: 5. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:413`, `:1071-1084` and `:794-821`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: each number opens the device list filtered to that state. Filed: . Fixed: .

### F5. If the status of a removal cannot be read, the inventory row shows no removal at all, as if none was running.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/removal/TitleRemovalStatus.tsx:16-17`, `:196-206` and `:317`; the drawer does say so and has a Retry (`components/software/ApplicationDevicesDrawer.tsx:265-277`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: a short "status not available" line with a retry. Filed: . Fixed: #15225.

### F6. On `/software-inventory`, choosing a security agent state on the Policies tab throws the user back to the Inventory tab.
- Rule: 12. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:277-283` rewrites `#policies` to `#policies=&coverage=…`; `components/software/SoftwarePage.tsx:29-32` does not know that tab, and `lib/useHashState.ts:99-103` then falls back to the default, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: write only the coverage key and keep the tab as it is. Filed: . Fixed: .

### F7. Changing tab empties the hash, so the inventory's search, filters, sort and page are gone when the user comes back.
- Rule: 12. Mark: Partial.
- Evidence: `components/software/SoftwarePage.tsx:37-40`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4b.
- Fix: keep the other keys when the tab changes. Filed: . Fixed: .

### F8. When security agent coverage cannot be read, its section disappears without a word.
- Rule: 15. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:381-390` and `:823`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: keep the section and draw the error with Retry. Filed: . Fixed: .

### F9. On the first load, one failed read of three leaves the policies, the four numbers and the violations all empty.
- Rule: 15. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:410-421`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: an error for each section. Filed: . Fixed: .

### F10. A violation does not say which policy it breaks or which application it is about; the user opens each device to find out.
- Rule: 2. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:1085-1135` shows the device, a count and the kinds; the row has the policy id (`:1087`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: name the policy and the application, as links. Filed: . Fixed: .

### F11. The Policy status of an application says "Blocked" or "Allowed" but not by which policy, and it links to nothing.
- Rule: 2. Mark: Partial.
- Evidence: `components/software/titles/columns.tsx:132-151`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: name the policy that decides, as a link. Filed: . Fixed: .

### F12. Versions show three and "+N more" as plain text; a version cannot be clicked to see its devices, and the rest cannot be opened.
- Rule: 5. Mark: Partial.
- Evidence: `components/software/titles/columns.tsx:93-112`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: each version opens the drawer filtered to it. Filed: . Fixed: .

### F13. A script cannot be run on the devices that have an application; Run script is not among the drawer's actions.
- Rule: 5. Mark: Partial.
- Evidence: `components/software/ApplicationDevicesDrawer.tsx:35-37` and `:300-321` pass a handler for Deploy software and none for Run script; a standard action without a handler is not offered (`components/devices/list/deviceActions.ts:549-553`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: scenario S3: pass the run-script handler to the shared list. Filed: . Fixed: .

### F14. Approve and Deny for ticked applications run at once, while the same actions for "all matching" ask first and say what Approve means.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/titles/policyListActions.tsx:255-268`, against `:375-418`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the same confirmation for ticked rows. Filed: . Fixed: .

### F15. Software policies cannot be searched, filtered or sorted.
- Rule: 6. Mark: Partial.
- Evidence: The table is `components/software/ComplianceDashboard.tsx:919-1067`; a search for `type="search"` and `SortableTh` in the file finds nothing, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the shared list and filter bar. Filed: . Fixed: .

### F16. With all organizations selected, a policy does not say which organization owns it, and coverage and violations hide the device's organization.
- Rule: 10. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:963-976` marks only partner-wide policies; `:887` and `:1093`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ScopeBadge` with the organization's name, and `showOrg` while all organizations are selected. Filed: . Fixed: .

### F17. Coverage and violations list devices in rows of their own, without the device list's columns, selection or menu.
- Rule: 1. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:861-907` and `:1085-1202`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the shared device list with a filter and two columns. Filed: . Fixed: .

### F18. Creating or editing a policy, and deactivating one, open hand-written panels; Escape does not close them.
- Rule: 14. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:1206-1279` and `:1295-1332`; a search for `Escape` in the file finds nothing, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `Dialog` or a page for the form (a rule alone has six fields, `components/software/PolicyForm.tsx:349-379`) and `ConfirmDialog` for deactivating. Filed: . Fixed: .

### F19. The default lists are called "Default Allowlist" and "Default Blocklist" in English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/software/titles/policyListActions.tsx:48-50` and `:144`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translate the name on screen only; the server finds the lists by the stored English name. Filed: . Fixed: .

### F20. Turning on "Enforce" or "Auto-uninstall" in the policy form never says how many devices it will reach; only automatic install has a preview.
- Rule: 8. Mark: Partial.
- Evidence: `components/software/PolicyForm.tsx:525-617`: the preview is drawn for `autoInstall` alone, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the same preview for removal. Filed: . Fixed: .

### F21. If the Remediate preview fails, the only way on is to close the dialog and start again; the removal dialog beside it has a Retry.
- Rule: 8. Mark: Partial.
- Evidence: `components/software/RemediateConfirmDialog.tsx:225-229`, against `components/software/removal/SoftwareRemovalDialog.tsx:301-312`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the same Retry. Filed: . Fixed: #15225.

### F22. The policy name, its device count and "Managed by configuration policy" do not lead to the thing they name.
- Rule: 2. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:938` is plain text; `components/software/SoftwarePolicyCoverageBadge.tsx:71-87` is a plain count; `components/software/ComplianceDashboard.tsx:948-962` opens the list of all configuration policies, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the name opens the policy, the count opens its devices, the badge opens that configuration policy. Filed: . Fixed: .

### F23. "Devices checked" includes devices whose state is unknown, but the page never shows how many those are, so its numbers do not add up.
- Rule: 5. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:432` reads `unknown`; the cards at `:794-821` leave it out; the total includes it (`apps/api/src/routes/softwarePolicies.ts:517-522`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a card for unknown. Filed: . Fixed: .

### F24. The catalog choice in a policy rule offers only the first 50 packages and does not say so.
- Rule: 6. Mark: Partial.
- Evidence: `components/software/ComplianceDashboard.tsx:317` sends no limit; the endpoint then returns 50 (`apps/api/src/routes/software.ts:169-173`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a picker that searches on the server. Filed: . Fixed: .
