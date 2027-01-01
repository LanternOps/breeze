# `/software`: Software Library

- Component: `components/software/SoftwareCatalog.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the inside of the detection-rule editor, the install-script fields and the variable input (`DetectionRulesEditor`, `InstallScriptsFields`, `VariableInput`); an upload in progress; what each role sees; the live behaviour of a deployment.

The marks are for the shell and its tabs together. Paths are under `apps/web/src/` unless they start with `apps/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Catalog (opens first) | Cards, not a table. Holds the package dialog, the version manager, the add dialog and the deployment wizard: F1 to F6, F9 to F12, F15, F17, F19 and F21 to F25. |
| Deployments | A hand-written table; the open deployment and the open fleet request are in the URL. Its filters and counts cover one page only: F7, F8, F13 to F16, F18 to F20 and F26 to F28. Deployments in maintenance windows (#15463, in code): what is **to start** is counted apart from what is **on its way** (rule 4); **To start** opens its devices, the number on its way does not (rule 5); a device without a window links to Configuration Policies (rules 2 and 9); the filter on the results is not in the address (rule 12). |

## Shared faults

Described once in the [area's inventory](README.md#shared-faults).

- SF1, page header and tabs are written by hand (rule 13): `components/software/SoftwareCatalog.tsx:631-687`.
- SF2, some messages are English in every language (rule 4): `components/software/SoftwareCatalog.tsx:469`.
- SF3, dates are formatted in the component (rule 4): `components/software/DeploymentList.tsx:113-117`.
- SF4, empty and error states are written by hand (rule 15): `components/software/SoftwareCatalog.tsx:729-740`.

## Findings

### F1. When the catalog cannot be read, the page says "No software packages yet. Add one to get started." under the error, which offers Dismiss but no Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/software/SoftwareCatalog.tsx:468-469`, `:729-740` and `:789-801`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: draw the shared error state in place of the empty one. Filed: . Fixed: .

### F2. When the server refuses the catalog read, the deployment wizard says "No software packages available." and shows no error.
- Rule: 15. Mark: Fail.
- Evidence: `components/software/DeploymentWizard.tsx:424-426` and `:490` act only on a good answer; the text is at `:1165-1170`. A failed read of a package's versions makes it a package without versions (`:443`, `:480-485`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: draw the error with Retry; mark a package whose versions could not be read. Filed: . Fixed: .

### F3. When the server refuses the read of a package's versions, the page says "No versions found." and shows no error.
- Rule: 15. Mark: Fail.
- Evidence: `components/software/SoftwareVersionManager.tsx:288-308` has no branch for a refused answer; the text is at `:1537-1546`. Only a request that fails on the way is reported (`:309-310`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: the shared error state with Retry. Filed: . Fixed: #15225.

### F4. The last step of the wizard shows things that are not true: "Change window: Standard" and "Notifications enabled" are fixed text, and "Starts after approval." describes an approval that does not exist.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1666-1671`, `:1673-1685` and `:159-162`; an immediate deployment is sent out as it is created (`apps/api/src/services/softwareDeployment.ts:1464-1475`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: remove the box, and say "starts as soon as you create it". Filed: . Fixed: .

### F5. The wizard can swap the package: started from a package that is outside the first 50, or whose versions could not be read, it selects another one without saying so.
- Rule: 8. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:424` and `:494-508`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the package by its id, and select nothing when it cannot be deployed. Filed: . Fixed: .

### F6. "Next maintenance window" is offered as a time to deploy, but the server always refuses it, because the wizard never asks which window.
- Rule: 8. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:171-177` and `:1514-1538`; no window is sent (`:897-933`) and the server requires one (`apps/api/src/services/softwareDeploymentOps.ts:201-207`). A search for `maintenanceWindowId` in `components/software/` finds nothing, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: choose the window in the wizard; hide the option until then. Filed: . Fixed: .

### F7. The filters on deployments look only at the 20 rows on screen. "No deployments match your filters." can be untrue, and "N deployments found." counts the page.
- Rule: 6. Mark: Fail.
- Evidence: `components/software/DeploymentList.tsx:119`, `:159-161`, `:218-231`, `:355-360` and `:483-489`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: send the filters to the server and show its total. Filed: . Fixed: .

### F8. For a deployment to more than 200 devices, the table of results stops at 200 without saying so.
- Rule: 13. Mark: Partial.
- Evidence: `components/software/DeploymentProgress.tsx:27`, `:199` and `:556-557`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: page the results. Filed: . Fixed: .

### F9. The library loads the first 50 packages and does not say that there are more; search, category and source look only at those.
- Rule: 13. Mark: Partial.
- Evidence: `components/software/SoftwareCatalog.tsx:453` and `:498-510`; the page knows the list is short (`:464-466`) but uses that only for the built-in packages (`:941`). The limit is `apps/api/src/routes/software.ts:169-173`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: the shared list with paging and search on the server. Filed: . Fixed: .

### F10. "Set as latest" on a version saves on the click, without a confirmation or a message; it changes which version the deployment wizard chooses.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/SoftwareVersionManager.tsx:580-607` and `:1592-1609`; the wizard takes the latest version (`components/software/DeploymentWizard.tsx:502-507`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a button with a confirmation, through `runAction`. Filed: . Fixed: .

### F11. Adding or editing a version gives no message when it works.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/SoftwareVersionManager.tsx:697-702` and `:845-849`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: use `runAction` with a success message. Filed: . Fixed: .

### F12. "Open software policies" in a fleet deployment does not open the policies: the wizard stays open, and at most the tab behind it changes.
- Rule: 2. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1380` and `components/software/fleetDeployment/FleetDeploymentOutcome.tsx:77` link to `/software#policies`, which `components/software/SoftwareCatalog.tsx:145-170` does not know, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link to `/software-policies`. Filed: . Fixed: .

### F13. The "to" date leaves out all or most of the day that was chosen.
- Rule: 6. Mark: Fail.
- Evidence: `components/software/DeploymentList.tsx:226-228` and `:238-242` compare with midnight UTC at the start of that day, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: compare with the end of the day, in the user's time zone. Filed: . Fixed: .

### F14. Cancelling a deployment starts on the first click, from the list and from the deployment.
- Rule: 9. Mark: Partial.
- Evidence: `components/software/DeploymentList.tsx:605-617`; `components/software/DeploymentProgress.tsx:487-497`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`, with the number of devices still waiting. Filed: . Fixed: .

### F15. The filters and the page of the deployments list are lost on reload; so are the catalog's search and category, and the open package.
- Rule: 12. Mark: Partial.
- Evidence: `components/software/DeploymentList.tsx:134-140`; the hash keeps only the tab, the source, a deployment or a fleet request (`components/software/SoftwareCatalog.tsx:145-170`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the shared hash state. Filed: . Fixed: .

### F16. The deployments list and an open deployment never name the organization.
- Rule: 10. Mark: Partial.
- Evidence: The row and its cells: `components/software/DeploymentList.tsx:502-604`; the row does carry the organization's id (`:190-192`). The open deployment: `components/software/DeploymentProgress.tsx:386-393` and `:585`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an Organization column while all organizations are selected, and the name on the open deployment. Filed: . Fixed: .

### F17. With all organizations selected and no fleet mode, the whole wizard can be filled in and is refused only at the end; the notice at the top is easy to pass.
- Rule: 10. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1765-1772`; the steps stay open (`:680-703`), and the server refuses a deployment without an organization (`apps/api/src/routes/software.ts:1171-1172`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: stop at the first step with the shared "organization required" state. Filed: . Fixed: .

### F18. When an open deployment can no longer be refreshed, the page keeps the old progress and says nothing.
- Rule: 15. Mark: Fail.
- Evidence: `components/software/DeploymentProgress.tsx:212-219` sets an error that `:314` draws only when nothing was loaded, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: say that the progress is out of date, with Retry. Filed: . Fixed: .

### F19. Three smaller reads fail badly: the numbers above the deployments disappear, and the built-in packages and the fleet review have no Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/software/SoftwareCatalog.tsx:427` and `:440-443`; `components/software/BuiltinPackagesPanel.tsx:167-171`; `components/software/fleetDeployment/FleetDeploymentReview.tsx:23-30`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared error state. Filed: . Fixed: #15225.

### F20. The numbers above the deployments (active, scheduled, completed, failed) do not open the deployments they count.
- Rule: 5. Mark: Partial.
- Evidence: `components/software/SoftwareCatalog.tsx:708-719`; what they count: `:172-177`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: each number sets status, type and dates together (completed and failed count seven days); needs F7 first. Filed: . Fixed: .

### F21. A package's name, vendor and description cannot be changed after it was added; the package dialog offers Delete and Deploy.
- Rule: 3. Mark: Partial.
- Evidence: `components/software/SoftwareCatalog.tsx:1073-1100`; a search for `PATCH` in the file finds nothing, although the server has the route (`apps/api/src/routes/software.ts:473-515`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: an Edit action on the route that exists. Filed: . Fixed: .

### F22. Adding a package and the four-step deployment are dialogs, although both are long forms; the open package is a dialog with tabs.
- Rule: 14. Mark: Partial.
- Evidence: `components/software/AddPackageModal.tsx:667-675`; `components/software/SoftwareCatalog.tsx:1176-1212` and `:952-1046`, verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: a page for the deployment and one for the package; the wizard is also opened from Devices, so its links have to be kept. Filed: . Fixed: .

### F23. By default the wizard picks devices from a list of its own, without the columns and filters of the device list.
- Rule: 1. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1472-1480`; "Advanced" in the same step uses the shared picker (`:1433-1442`), verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: the shared target picker as the one way to choose. Filed: . Fixed: .

### F24. The wizard promises groups where it offers only devices: "Select groups or devices for deployment" and "Selecting a group automatically includes all devices within it".
- Rule: 4. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1467-1480` and `:1494-1498`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: change the text on this path. Filed: . Fixed: .

### F25. The wizard says "customer" where the rest of Breeze says "organization", and shows the planned time as the raw value of the field.
- Rule: 4. Mark: Partial.
- Evidence: `components/software/DeploymentWizard.tsx:1599-1609`, `:1770` and `:1660`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the glossary's word and the shared date format. Filed: . Fixed: .

### F26. Deployments cannot be found in search by that name.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:48` has "deploy" but not "deployments", and there is no entry for the tab, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: register the tab. Filed: . Fixed: .

### F27. In the deployments list the name is not a link, so it cannot be opened in a new tab or reached with the keyboard; the "policy" mark does not open the policy.
- Rule: 2. Mark: Partial.
- Evidence: `components/software/DeploymentList.tsx:502-515` and `:532-545`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: make the name a link to `#deployment=<id>` and the mark a link to the policy. Filed: . Fixed: .

### F28. With all organizations selected and no fleet mode, the Deployments tab says that loading failed, instead of asking for an organization.
- Rule: 15. Mark: Fail.
- Evidence: The list treats every refusal as a failure: `components/software/DeploymentList.tsx:159-168`; the server asks for one organization (`apps/api/src/services/softwareVersionShared.ts:128-133`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared "organization required" state. Filed: . Fixed: #15225.
