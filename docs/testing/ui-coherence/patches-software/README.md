# Patches and software

Marked in code at: `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/patches`](patches.md)<br>`pages/patches/index.astro` | `PatchesPage` | List | done | not run | 24 |
| [`/software-inventory`](software-inventory.md)<br>`pages/software-inventory/index.astro` | `SoftwarePage` | List | done | not run | 24 |
| `/software-policies`<br>`pages/software-policies/index.astro` | `SoftwarePage` | List | same as `software-inventory.md` | not run | – |
| [`/software`](software.md)<br>`pages/software/index.astro` | `SoftwareCatalog` | List | done | not run | 28 |

## Notes for the reviewer

- Give a page with tabs one line per tab where the marks differ.
- `SoftwarePage` serves two routes that open on different tabs, inventory and policies. Its one page file covers both tabs.
- `DeviceListView` is marked once, on [`/devices`](../devices/README.md). Here it is checked for how four lists mount it: Compliance, Vendor updates, Missing apps and the application drawer.

## Types

Read from each component at `059e574d53`. They match the types the plan inferred.

## Shared faults

Faults that repeat on these pages. They are not counted under "Open findings".

### SF1. Page header and tabs are written by hand.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- The header does not use `PageHeader`, and the tabs are plain buttons instead of `OverflowTabs`, so they do not collapse on a narrow screen. A search for `PageHeader` in `components/patches/` and in the three page components finds nothing.
- Pages: [`/patches`](patches.md), [`/software-inventory` and `/software-policies`](software-inventory.md), [`/software`](software.md).
- Fix: use both shared parts. Filed: .

### SF2. Some messages are English in every language.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Fixed English text in the code: form checks, fallback names and error messages.
- Pages: [`/patches`](patches.md), [`/software-inventory` and `/software-policies`](software-inventory.md), [`/software`](software.md).
- Fix: move the text to the locale files. Filed: .

### SF3. Dates are formatted in the component.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- A local `toLocaleDateString` instead of the shared formatter, so the user's chosen date format and time zone are not used.
- Pages: [`/patches`](patches.md), [`/software`](software.md).
- Fix: `formatDate` from `lib/dateTimeFormat.ts`. Filed: .

### SF4. Empty and error states are written by hand.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- A bare line of text instead of the shared empty and error states; often without a next step or a Retry. Where this misleads the user, it is a finding of its own on the page.
- Pages: [`/patches`](patches.md), [`/software-inventory` and `/software-policies`](software-inventory.md), [`/software`](software.md).
- Fix: the shared state parts. Filed: . Fixed: .
- Partly done by #15225. Still by hand: `components/patches/PatchJobsList.tsx`, `PatchComplianceView.tsx`, `PatchInstallHistory.tsx`, `components/software/DeploymentProgress.tsx`, `ComplianceDashboard.tsx`.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file. A page that says something untrue, or an action that reaches further than it shows, counts as cost A here: the technician acts on it.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/patches`](patches.md) F2 | 15 | When the update rings cannot be read, the patch details say "No update rings configured.", and the ring choice offers only "all rings" without an error. | A | S | |
| 2 | [`/patches`](patches.md) F4 | 9 | Declining ticked patches that are approved clears their approval in every ring, also the rings that are not in view, and nothing says so. | A | S | |
| 3 | [`/software-inventory`](software-inventory.md) F1 | 15 | When the policies cannot be read, the page shows zeros, "No software policies found. Create one to get started." and "No current software violations." under the error; the error has no Retry, only the page has a Refresh. | A | S | |
| 4 | [`/software`](software.md) F1 | 15 | When the catalog cannot be read, the page says "No software packages yet. Add one to get started." under the error, which offers Dismiss but no Retry. | A | S | |
| 5 | [`/software`](software.md) F2 | 15 | When the server refuses the catalog read, the deployment wizard says "No software packages available." and shows no error. | A | S | |
| 6 | [`/software`](software.md) F3 | 15 | When the server refuses the read of a package's versions, the page says "No versions found." and shows no error. | A | S | |
| 7 | [`/software`](software.md) F4 | 9 | The last step of the wizard shows things that are not true: "Change window: Standard" and "Notifications enabled" are fixed text, and "Starts after approval." describes an approval that does not exist. | A | S | |
| 8 | [`/software`](software.md) F5 | 8 | The wizard can swap the package: started from a package that is outside the first 50, or whose versions could not be read, it selects another one without saying so. | A | S | |
| 9 | [`/patches`](patches.md) F1 | 8 | Deploy on an approved patch deploys nothing: it changes to the Compliance tab with a green success message, and the patch that was chosen is lost. | A | M | |
| 10 | [`/patches`](patches.md) F13 | 5 | The number of devices behind a patch opens a small popup of names; those devices cannot be selected or installed on together, or opened as a list. | A | M | |
| 11 | [`/patches`](patches.md) F18 | 3 | Reinstall, Re-check and Dismiss are not on the Missing apps list; for each device the technician opens its record first. | A | M | |
| 12 | [`/software-inventory`](software-inventory.md) F2 | 13 | The Policies tab reads at most 100 active policies, shows that number as the total, and does not say that there are more. | A | M | |
| 13 | [`/software-inventory`](software-inventory.md) F3 | 3 | A deactivated software policy disappears: the page asks only for active ones, so it cannot be seen or switched on again. | A | M | |
| 14 | [`/software-inventory`](software-inventory.md) F4 | 5 | "Recent violations" stops at 25 rows without saying so and without a way to the rest, and the four numbers above it do not open anything. | A | M | |
| 15 | [`/software-inventory`](software-inventory.md) F10 | 2 | A violation does not say which policy it breaks or which application it is about; the user opens each device to find out. | A | M | |
| 16 | [`/software-inventory`](software-inventory.md) F13 | 5 | A script cannot be run on the devices that have an application; Run script is not among the drawer's actions. | A | M | |
| 17 | [`/software`](software.md) F6 | 8 | "Next maintenance window" is offered as a time to deploy, but the server always refuses it, because the wizard never asks which window. | A | M | |
| 18 | [`/software`](software.md) F7 | 6 | The filters on deployments look only at the 20 rows on screen. "No deployments match your filters." can be untrue, and "N deployments found." counts the page. | A | M | |
| 19 | [`/software`](software.md) F8 | 13 | For a deployment to more than 200 devices, the table of results stops at 200 without saying so. | A | M | |
| 20 | [`/software`](software.md) F9 | 13 | The library loads the first 50 packages and does not say that there are more; search, category and source look only at those. | A | M | |
| 21 | [`/software`](software.md) F21 | 3 | A package's name, vendor and description cannot be changed after it was added; the package dialog offers Delete and Deploy. | A | M | |
| 22 | [`/patches`](patches.md) F3 | 9 | Approving or declining many patches starts on the first click, while approving one patch asks first and says that it covers every organization. | B | S | |
| 23 | [`/patches`](patches.md) F5 | 9 | After a bulk approve or decline that works there is no message; the badges change and the selection clears. | B | S | |
| 24 | [`/patches`](patches.md) F6 | 15 | A link to a patch that is not in the loaded list opens the page without the patch and says nothing. | B | S | |
| 25 | [`/patches`](patches.md) F8 | 12 | An open patch job is not in the URL, so the result of a job cannot be sent to a colleague; the page of the job list is lost as well. | B | S | |
| 26 | [`/patches`](patches.md) F9 | 10 | The Jobs tab never says which organization a job is for, also with all organizations selected. | B | S | |
| 27 | [`/patches`](patches.md) F10 | 6 | One list has two source filters that do not know of each other: the chips above it and the source choice under "More filters". Together they can leave an empty list. | B | S | |
| 28 | [`/patches`](patches.md) F11 | 6 | Patch search does not find a patch by its package id or CVE, although the row shows its CVEs and the drawer its package id. | B | S | |
| 29 | [`/patches`](patches.md) F12 | 15 | With no patches at all, the list says "Try adjusting your search or filters", although no filter is set. | B | S | |
| 30 | [`/patches`](patches.md) F16 | 15 | When held versions cannot be refreshed there is no way to try again; when the compliance totals fail, there is only the Refresh in the bar above the error. | B | S | |
| 31 | [`/patches`](patches.md) F17 | 2 | In a patch job the device names and patch titles are plain text, so the technician looks up each failed device by hand. | B | S | |
| 32 | [`/patches`](patches.md) F22 | 9 | A skipped device in a job gives no reason when the reason is not on a fixed list; it just reads "skipped". | B | S | |
| 33 | [`/patches`](patches.md) F23 | 9 | The suggested "defer until" time is wrong outside UTC: 9:00 local time is written into the field as the UTC time. | B | S | |
| 34 | [`/patches`](patches.md) F24 | 11 | Held versions, Vendor updates, Jobs and Missing apps are not found in search by name; only the page is. | B | S | |
| 35 | [`/software-inventory`](software-inventory.md) F5 | 9 | If the status of a removal cannot be read, the inventory row shows no removal at all, as if none was running. | B | S | |
| 36 | [`/software-inventory`](software-inventory.md) F6 | 12 | On `/software-inventory`, choosing a security agent state on the Policies tab throws the user back to the Inventory tab. | B | S | |
| 37 | [`/software-inventory`](software-inventory.md) F7 | 12 | Changing tab empties the hash, so the inventory's search, filters, sort and page are gone when the user comes back. | B | S | |
| 38 | [`/software-inventory`](software-inventory.md) F8 | 15 | When security agent coverage cannot be read, its section disappears without a word. | B | S | |
| 39 | [`/software-inventory`](software-inventory.md) F9 | 15 | On the first load, one failed read of three leaves the policies, the four numbers and the violations all empty. | B | S | |
| 40 | [`/software-inventory`](software-inventory.md) F12 | 5 | Versions show three and "+N more" as plain text; a version cannot be clicked to see its devices, and the rest cannot be opened. | B | S | |
| 41 | [`/software-inventory`](software-inventory.md) F14 | 9 | Approve and Deny for ticked applications run at once, while the same actions for "all matching" ask first and say what Approve means. | B | S | |
| 42 | [`/software-inventory`](software-inventory.md) F16 | 10 | With all organizations selected, a policy does not say which organization owns it, and coverage and violations hide the device's organization. | B | S | |
| 43 | [`/software-inventory`](software-inventory.md) F18 | 14 | Creating or editing a policy, and deactivating one, open hand-written panels; Escape does not close them. | B | S | |
| 44 | [`/software-inventory`](software-inventory.md) F21 | 8 | If the Remediate preview fails, the only way on is to close the dialog and start again; the removal dialog beside it has a Retry. | B | S | |
| 45 | [`/software-inventory`](software-inventory.md) F22 | 2 | The policy name, its device count and "Managed by configuration policy" do not lead to the thing they name. | B | S | |
| 46 | [`/software-inventory`](software-inventory.md) F23 | 5 | "Devices checked" includes devices whose state is unknown, but the page never shows how many those are, so its numbers do not add up. | B | S | |
| 47 | [`/software`](software.md) F10 | 9 | "Set as latest" on a version saves on the click, without a confirmation or a message; it changes which version the deployment wizard chooses. | B | S | |
| 48 | [`/software`](software.md) F11 | 9 | Adding or editing a version gives no message when it works. | B | S | |
| 49 | [`/software`](software.md) F12 | 2 | "Open software policies" in a fleet deployment does not open the policies: the wizard stays open, and at most the tab behind it changes. | B | S | |
| 50 | [`/software`](software.md) F13 | 6 | The "to" date leaves out all or most of the day that was chosen. | B | S | |
| 51 | [`/software`](software.md) F14 | 9 | Cancelling a deployment starts on the first click, from the list and from the deployment. | B | S | |
| 52 | [`/software`](software.md) F16 | 10 | The deployments list and an open deployment never name the organization. | B | S | |
| 53 | [`/software`](software.md) F17 | 10 | With all organizations selected and no fleet mode, the whole wizard can be filled in and is refused only at the end; the notice at the top is easy to pass. | B | S | |
| 54 | [`/software`](software.md) F18 | 15 | When an open deployment can no longer be refreshed, the page keeps the old progress and says nothing. | B | S | |
| 55 | [`/software`](software.md) F19 | 15 | Three smaller reads fail badly: the numbers above the deployments disappear, and the built-in packages and the fleet review have no Retry. | B | S | |
| 56 | [`/software`](software.md) F27 | 2 | In the deployments list the name is not a link, so it cannot be opened in a new tab or reached with the keyboard; the "policy" mark does not open the policy. | B | S | |
| 57 | [`/software`](software.md) F28 | 15 | With all organizations selected and no fleet mode, the Deployments tab says that loading failed, instead of asking for an organization. | B | S | |
| 58 | [`/patches`](patches.md) F7 | 12 | Search, severity, status, OS, source, sort, page and the chosen ring are lost on reload and are not in a link. | B | M | |
| 59 | [`/patches`](patches.md) F15 | 9 | The Compliance column of the update rings is always empty: the page reads a value that nothing sends. | B | M | |
| 60 | [`/patches`](patches.md) F19 | 14 | The update ring editor, with well over ten fields and a list of overrides, is a dialog; it cannot be linked. | B | M | |
| 61 | [`/patches`](patches.md) F20 | 13 | Three tabs draw tables of their own, and the patch list is loaded whole and then filtered, sorted and paged in the browser; above 5,000 patches the rest cannot be reached. The page does say so. | B | M | |
| 62 | [`/software-inventory`](software-inventory.md) F11 | 2 | The Policy status of an application says "Blocked" or "Allowed" but not by which policy, and it links to nothing. | B | M | |
| 63 | [`/software-inventory`](software-inventory.md) F15 | 6 | Software policies cannot be searched, filtered or sorted. | B | M | |
| 64 | [`/software-inventory`](software-inventory.md) F17 | 1 | Coverage and violations list devices in rows of their own, without the device list's columns, selection or menu. | B | M | |
| 65 | [`/software-inventory`](software-inventory.md) F20 | 8 | Turning on "Enforce" or "Auto-uninstall" in the policy form never says how many devices it will reach; only automatic install has a preview. | B | M | |
| 66 | [`/software-inventory`](software-inventory.md) F24 | 6 | The catalog choice in a policy rule offers only the first 50 packages and does not say so. | B | M | |
| 67 | [`/software`](software.md) F15 | 12 | The filters and the page of the deployments list are lost on reload; so are the catalog's search and category, and the open package. | B | M | |
| 68 | [`/software`](software.md) F20 | 5 | The numbers above the deployments (active, scheduled, completed, failed) do not open the deployments they count. | B | M | |
| 69 | [`/software`](software.md) F22 | 14 | Adding a package and the four-step deployment are dialogs, although both are long forms; the open package is a dialog with tabs. | B | L | |
| 70 | [`/patches`](patches.md) F21 | 4 | In a job, a device's status is the stored English word, in every language. | C | S | |
| 71 | [`/software-inventory`](software-inventory.md) F19 | 4 | The default lists are called "Default Allowlist" and "Default Blocklist" in English in every language. | C | S | |
| 72 | [`/software`](software.md) F24 | 4 | The wizard promises groups where it offers only devices: "Select groups or devices for deployment" and "Selecting a group automatically includes all devices within it". | C | S | |
| 73 | [`/software`](software.md) F25 | 4 | The wizard says "customer" where the rest of Breeze says "organization", and shows the planned time as the raw value of the field. | C | S | |
| 74 | [`/software`](software.md) F26 | 11 | Deployments cannot be found in search by that name. | C | S | |
| 75 | [`/patches`](patches.md) F14 | 1 | The devices behind a patch and in a job are drawn as rows of their own, without the columns, status chip or menu of the device list. | C | M | |
| 76 | [`/software`](software.md) F23 | 1 | By default the wizard picks devices from a list of its own, without the columns and filters of the device list. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S3, see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page: partly. The application drawer is the shared device list and removes the application from the ticked devices; a script cannot be run from it ([inventory](software-inventory.md) F13).
- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: fails. The Compliance tab has counts for devices that need patches or a reboot, and each filters its list, but a user cannot choose which counts to show together or tie one to a saved device group; backup status is not among them.
