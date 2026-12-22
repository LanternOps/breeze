# Configuration policies

Marked in code at: `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/audit-baselines/[id]`](audit-baselines-id.md)<br>`pages/audit-baselines/[id].astro` | `BaselineDetailPage` | Record | done | not run | 13 |
| [`/audit-baselines`](audit-baselines.md)<br>`pages/audit-baselines/index.astro` | `AuditBaselinesPage` | Overview | done | not run | 17 |
| [`/cis-hardening`](cis-hardening.md)<br>`pages/cis-hardening/index.astro` | `CisHardeningPage` | List | done | not run | 20 |
| [`/configuration-policies/[id]`](configuration-policies-id.md)<br>`pages/configuration-policies/[id].astro` | `ConfigPolicyDetailPage` | Record | done | not run | 36 |
| [`/configuration-policies/defaults`](configuration-policies-defaults.md)<br>`pages/configuration-policies/defaults.astro` | `BreezeDefaultsPage` | List | done | not run | 7 |
| [`/configuration-policies`](configuration-policies.md)<br>`pages/configuration-policies/index.astro` | `ConfigurationPoliciesPage` | List | done | not run | 15 |
| `/configuration-policies/new`<br>`pages/configuration-policies/new.astro` | `ConfigPolicyDetailPage` | Editor | same as `configuration-policies-id.md` | not run | – |

## Notes for the reviewer

- `/configuration-policies/new` is the create form of the record's component. Mark both states in the one file.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/audit-baselines`: Overview, not List. Reason: opens on its dashboard tab: tiles, then results by baseline.
- `/configuration-policies/defaults`: List, not Editor. Reason: one read-only card per feature; nothing is edited here.

## Shared faults

Described once here; the page files refer to them by number.

1. **The page header is written by hand.** Title, text and buttons are drawn in the page, not with `PageHeader` or the record shell. All seven pages.
2. **English text in every language.** Labels, descriptions, error texts and relative times are written in the component or come from the API in English. `/cis-hardening`, `/configuration-policies`, `/configuration-policies/[id]`, `/configuration-policies/new`, `/configuration-policies/defaults`.
3. **An error without Retry, often with the "nothing here" text below it.** The approvals of `/audit-baselines` and `/audit-baselines/[id]`, the three tabs of `/cis-hardening`, and several tabs of `/configuration-policies/[id]`.
4. **Tables, tab strips and overlays are written by hand.** `/audit-baselines`, `/cis-hardening`, `/configuration-policies`, `/configuration-policies/[id]`. The overlays are in the baseline lists of `apps/web/src/lib/__tests__/baselines/`.
5. **Names and counts are plain text.** A policy, a baseline, a group or a number of devices does not open what it names. All pages except `/configuration-policies/defaults`.
6. **Dates and times in a format of their own.** `/audit-baselines`, `/cis-hardening`, `/configuration-policies`, and two panels of `/configuration-policies/[id]` (`SoftwareCatalogPicker`, `WakeStatusPanel`).
7. **With all organizations in view, rows do not say whose they are.** `/audit-baselines`, `/cis-hardening`; on `/configuration-policies` it is small print.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/audit-baselines/[id]`](audit-baselines-id.md) F5 | 9 | Approve, reject and execute give no message when they work. | A | S | |
| 2 | [`/audit-baselines`](audit-baselines.md) F2 | 9 | The Active switch changes more than it says: it puts a changed template baseline back to the template settings, and for a custom baseline it is always refused. | A | S | |
| 3 | [`/audit-baselines`](audit-baselines.md) F3 | 9 | Execute, Approve and Reject say nothing when they work, and Execute does not report devices that were skipped or failed. | A | S | |
| 4 | [`/audit-baselines`](audit-baselines.md) F5 | 15 | When the approvals cannot be read, the tab shows an error and, below it, that there are no requests (shared fault 3). | A | S | |
| 5 | [`/cis-hardening`](cis-hardening.md) F1 | 15 | Before anything has been scanned, the score card shows 100% in green. | A | S | |
| 6 | [`/cis-hardening`](cis-hardening.md) F2 | 15 | When the summary cannot be read, the cards show 0%, 0, 0 and 0 under the error line, as if measured. | A | S | |
| 7 | [`/cis-hardening`](cis-hardening.md) F3 | 9 | Trigger Scan says "queued" when no device was eligible and nothing was queued. | A | S | |
| 8 | [`/configuration-policies/[id]`](configuration-policies-id.md) F5 | 9 | On failure, "Notify" in an automation says "Continue and send a notification", but the remaining steps do not run. | A | S | |
| 9 | [`/configuration-policies/[id]`](configuration-policies-id.md) F6 | 15 | When the policies to choose from cannot be read, the page says "No existing policies found." | A | S | |
| 10 | [`/configuration-policies/[id]`](configuration-policies-id.md) F7 | 9 | A compliance rule that can only fail is saved without a word: Minimum GB shows 10 but stores nothing until it is changed, and required software without a version keeps "at least". | A | S | |
| 11 | [`/configuration-policies/[id]`](configuration-policies-id.md) F8 | 15 | While the backup destinations are not read, or cannot be read, the tab says the provider does not support the chosen lock and offers to switch the policy to another kind. | A | S | |
| 12 | [`/configuration-policies/[id]`](configuration-policies-id.md) F9 | 15 | When the update rings cannot be read, a policy with a ring shows "No ring (manual approvals only)". | A | S | |
| 13 | [`/audit-baselines/[id]`](audit-baselines-id.md) F1 | 1 | The Compliance tab says how many devices fail but never which: under "Device Results" there is one sentence and no list. | A | M | |
| 14 | [`/audit-baselines`](audit-baselines.md) F1 | 9 | Deleting a baseline never works: the page asks to confirm, and the server has no such action. | A | M | |
| 15 | [`/audit-baselines`](audit-baselines.md) F7 | 5 | None of the numbers opens the devices it counts, and there is no list of failing devices anywhere (shared fault 5). | A | M | |
| 16 | [`/cis-hardening`](cis-hardening.md) F5 | 13 | The three lists stop at 200 rows without saying so, and the search looks only at the rows already loaded. | A | M | |
| 17 | [`/cis-hardening`](cis-hardening.md) F7 | 3 | A failed check cannot be fixed from the page: there is no way to request a remediation, only to approve one. | A | M | |
| 18 | [`/configuration-policies/[id]`](configuration-policies-id.md) F1 | 15 | Compliance status of a policy that is managed by the MSP can never be read: the tab always shows an error. | A | M | |
| 19 | [`/configuration-policies/[id]`](configuration-policies-id.md) F2 | 15 | The compliance numbers cover only the first 50 rows, and there is no next page. | A | M | |
| 20 | [`/configuration-policies/[id]`](configuration-policies-id.md) F3 | 9 | The compliance remedy "Deploy software" installs nothing. It is the default for a rule that requires software. | A | M | |
| 21 | [`/configuration-policies/[id]`](configuration-policies-id.md) F4 | 9 | The maintenance notifications can be switched on and saved, but nothing sends them. | A | M | |
| 22 | [`/configuration-policies/[id]`](configuration-policies-id.md) F10 | 13 | The list of policies to link stops at 50 software policies or 100 peripheral policies without saying so, and for a linked policy outside the list the picker says "Select a policy" while the card below names it. | A | M | |
| 23 | [`/configuration-policies/[id]`](configuration-policies-id.md) F11 | 13 | The choice of scripts, channels and packages stops at 100 without saying so, and its search looks only at those; a stored choice outside them looks unset. | A | M | |
| 24 | [`/audit-baselines/[id]`](audit-baselines-id.md) F2 | 9 | The All, Compliant and Non-Compliant buttons change nothing. | B | S | |
| 25 | [`/audit-baselines/[id]`](audit-baselines-id.md) F4 | 9 | The steps "Preview" and "Requested" look like buttons, but a click on them does nothing; earlier requests of this baseline cannot be opened from its record. | B | S | |
| 26 | [`/audit-baselines/[id]`](audit-baselines-id.md) F6 | 12 | The open tab is lost on reload and is not in a shared link. | B | S | |
| 27 | [`/audit-baselines/[id]`](audit-baselines-id.md) F8 | 3 | The header has no actions; Edit, which also holds Active, is inside the Overview tab. | B | S | |
| 28 | [`/audit-baselines`](audit-baselines.md) F4 | 9 | Making one baseline active switches off the other active baseline of the same system without saying so. | B | S | |
| 29 | [`/audit-baselines`](audit-baselines.md) F6 | 15 | "Devices Evaluated" counts each device once per baseline, so a device with two baselines is two devices. | B | S | |
| 30 | [`/audit-baselines`](audit-baselines.md) F9 | 10 | With all organizations in view, no table says whose baseline or request it is (shared fault 7). | B | S | |
| 31 | [`/audit-baselines`](audit-baselines.md) F10 | 10 | With all organizations in view, a new baseline is refused only after the form is filled in. | B | S | |
| 32 | [`/cis-hardening`](cis-hardening.md) F4 | 9 | Saving a baseline deletes excluded checks that were set through the API: the form neither shows nor sends them. | B | S | |
| 33 | [`/cis-hardening`](cis-hardening.md) F6 | 15 | When a list cannot be read, the tab shows an error and, below it, the text for an empty list, without Retry (shared fault 3). | B | S | |
| 34 | [`/cis-hardening`](cis-hardening.md) F8 | 5 | "Failing Devices" counts each device once per baseline, and none of the cards opens what it counts. | B | S | |
| 35 | [`/cis-hardening`](cis-hardening.md) F9 | 12 | The tab, the filters and the search are lost on reload and are not in a shared link. | B | S | |
| 36 | [`/cis-hardening`](cis-hardening.md) F10 | 10 | With all organizations in view, the results and the remediations do not say whose device it is (shared fault 7). | B | S | |
| 37 | [`/configuration-policies/[id]`](configuration-policies-id.md) F12 | 15 | Any error answer to the Microsoft 365 check is shown as "No Microsoft 365 connection", and the library picker shows only the first 100 sites. | B | S | |
| 38 | [`/configuration-policies/[id]`](configuration-policies-id.md) F13 | 9 | A comma cannot be typed in Exclude VMs and Exclude databases, so a second name is possible only by pasting. | B | S | |
| 39 | [`/configuration-policies/[id]`](configuration-policies-id.md) F14 | 9 | For a policy on the organization's default destination, Save does nothing and does not say why when the destinations could not be read. | B | S | |
| 40 | [`/configuration-policies/[id]`](configuration-policies-id.md) F15 | 15 | A tested backup destination stays green after its details are changed, and a destination that was not tested is explained in a green box. | B | S | |
| 41 | [`/configuration-policies/[id]`](configuration-policies-id.md) F16 | 15 | When the monitors cannot be read, the choice says "No more monitors to attach". | B | S | |
| 42 | [`/configuration-policies/[id]`](configuration-policies-id.md) F17 | 9 | "Override value" is offered for every kind of monitor, but several kinds ignore it. | B | S | |
| 43 | [`/configuration-policies/[id]`](configuration-policies-id.md) F18 | 9 | After Remove, the form still shows the old values under "Not set". | B | S | |
| 44 | [`/configuration-policies/[id]`](configuration-policies-id.md) F19 | 9 | Some clicks do nothing and say nothing: Save when no policy is chosen, and clearing the last ticked choice of a list. | B | S | |
| 45 | [`/configuration-policies/[id]`](configuration-policies-id.md) F20 | 15 | Stored settings that cannot be read are replaced on the screen by the defaults, as if the defaults were stored. | B | S | |
| 46 | [`/configuration-policies/[id]`](configuration-policies-id.md) F21 | 15 | When the availability of vendor updates cannot be read, each vendor still reads "being validated". | B | S | |
| 47 | [`/configuration-policies/[id]`](configuration-policies-id.md) F22 | 15 | When the wake status cannot be read, the old rows stay under the error and there is no Retry. | B | S | |
| 48 | [`/configuration-policies/[id]`](configuration-policies-id.md) F23 | 9 | Number fields change while the user types: to enter 14 in a field with a minimum of 7, the 1 becomes 7 and the result is 74. | B | S | |
| 49 | [`/configuration-policies/[id]`](configuration-policies-id.md) F24 | 4 | The exclusions of the security scan invite "path or process", but only a path works. | B | S | |
| 50 | [`/configuration-policies/[id]`](configuration-policies-id.md) F25 | 4 | In a compliance rule "above" a version is treated as "at least" that version. | B | S | |
| 51 | [`/configuration-policies/[id]`](configuration-policies-id.md) F26 | 15 | No access, not found and a server fault show one error box without Retry (shared fault 3); the first load is a spinner. | B | S | |
| 52 | [`/configuration-policies/[id]`](configuration-policies-id.md) F27 | 2 | What the policy applies to is plain text: the group, site and organization names, the owning organization, linked software and peripheral policies, scripts, rule sets, and the devices of the wake status (shared fault 5). | B | S | |
| 53 | [`/configuration-policies/[id]`](configuration-policies-id.md) F29 | 6 | The choice of a target stops at 50 organizations, sites or devices without saying so, and a failed read has no Retry. | B | S | |
| 54 | [`/configuration-policies/[id]`](configuration-policies-id.md) F30 | 3 | A policy cannot be deleted from its own page. | B | S | |
| 55 | [`/configuration-policies/[id]`](configuration-policies-id.md) F35 | 11 | A feature of a policy, such as Wake on LAN, does not lead here from search. | B | S | |
| 56 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F1 | 15 | A card lists at most six settings and does not say that there are more: Remote Access has eleven. | B | S | |
| 57 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F2 | 15 | A setting that is itself a group of settings is dropped without a word. | B | S | |
| 58 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F3 | 4 | Privileged Access is marked "Active default" while its text says the capture is off by default. | B | S | |
| 59 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F4 | 11 | The page is not in the navigation and search does not find it; it is reached from two links only. | B | S | |
| 60 | [`/configuration-policies`](configuration-policies.md) F1 | 2 | The name of a policy is plain text; the only way to open it is the small pencil at the end of the row. | B | S | |
| 61 | [`/configuration-policies`](configuration-policies.md) F2 | 2 | The groups, sites and organizations a policy applies to are plain text, and so are the policies that block a delete (shared fault 5). | B | S | |
| 62 | [`/configuration-policies`](configuration-policies.md) F3 | 15 | The Active and Inactive cards ignore the status filter, while the Total beside them follows it: filtered on Active, the page can say Total 4, Active 4, Inactive 9. | B | S | |
| 63 | [`/configuration-policies`](configuration-policies.md) F8 | 9 | The delete question does not say how many devices lose their settings, and a delete that worked says nothing. | B | S | |
| 64 | [`/configuration-policies`](configuration-policies.md) F11 | 3 | Activate, Deactivate and Archive are not on the row; the record must be opened first. | B | S | |
| 65 | [`/audit-baselines/[id]`](audit-baselines-id.md) F3 | 5 | The compliant and non-compliant numbers do not open the devices they count (shared fault 5). | B | M | |
| 66 | [`/audit-baselines/[id]`](audit-baselines-id.md) F7 | 10 | The record does not say whose baseline it is, and with another organization selected in the header it reads "not found". | B | M | |
| 67 | [`/audit-baselines`](audit-baselines.md) F11 | 9 | The form keeps old settings: after a change of system or profile, the JSON typed for the previous choice is still sent. | B | M | |
| 68 | [`/audit-baselines`](audit-baselines.md) F12 | 6 | Baselines and approvals cannot be searched, filtered or sorted. | B | M | |
| 69 | [`/cis-hardening`](cis-hardening.md) F11 | 2 | Baseline names are plain text everywhere, and a baseline has no page to link to (shared fault 5). | B | M | |
| 70 | [`/cis-hardening`](cis-hardening.md) F12 | 1 | A device in the results has no row menu and no selection. | B | M | |
| 71 | [`/cis-hardening`](cis-hardening.md) F14 | 9 | A CIS baseline cannot be deleted. | B | M | |
| 72 | [`/cis-hardening`](cis-hardening.md) F15 | 6 | The results can be filtered by system only, not by baseline or score. | B | M | |
| 73 | [`/configuration-policies/[id]`](configuration-policies-id.md) F28 | 5 | The reach in the header strip and "Outranked on N devices" do not open the devices. | B | M | |
| 74 | [`/configuration-policies/[id]`](configuration-policies-id.md) F31 | 4 | Whole tabs and many labels are English in every language (shared fault 2). | B | M | |
| 75 | [`/configuration-policies/[id]`](configuration-policies-id.md) F33 | 1 | The devices in Compliance status and in the wake status are in tables of their own, without row actions. | B | M | |
| 76 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F5 | 4 | Feature names, descriptions and setting names are English in every language, and setting names are made from the stored keys (shared fault 2). | B | M | |
| 77 | [`/configuration-policies`](configuration-policies.md) F4 | 5 | The number of devices a policy reaches is plain text, and the three cards are not links. | B | M | |
| 78 | [`/configuration-policies`](configuration-policies.md) F5 | 13 | The list cannot be sorted and has no page-size choice. | B | M | |
| 79 | [`/configuration-policies`](configuration-policies.md) F6 | 6 | Policies cannot be filtered by feature, though the list has a Features column: "which policies set patching" means reading every page. | B | M | |
| 80 | [`/audit-baselines/[id]`](audit-baselines-id.md) F10 | 7 | "Which devices drift from this baseline" cannot be asked on the Devices list or saved as a device group. | B | L | |
| 81 | [`/cis-hardening`](cis-hardening.md) F16 | 7 | "Devices below a CIS score" cannot be asked on the Devices list or saved as a device group. | B | L | |
| 82 | [`/audit-baselines/[id]`](audit-baselines-id.md) F9 | 15 | No access and a server fault look the same, and a baseline that does not exist also offers "Try again"; the approvals on the Apply tab have shared fault 3. | C | S | |
| 83 | [`/audit-baselines/[id]`](audit-baselines-id.md) F12 | 4 | The header shows the stored codes for system and profile, while the tab below shows their names. | C | S | |
| 84 | [`/audit-baselines/[id]`](audit-baselines-id.md) F13 | 13 | The record header is written by hand (shared fault 1). | C | S | |
| 85 | [`/audit-baselines`](audit-baselines.md) F8 | 15 | With no results the dashboard says so, but offers nothing to click, and an empty baselines list is one line of text. | C | S | |
| 86 | [`/audit-baselines`](audit-baselines.md) F13 | 4 | The page has two names: "Compliance Baselines" in the sidebar, "Audit Baselines" as its title. | C | S | |
| 87 | [`/audit-baselines`](audit-baselines.md) F14 | 4 | The date column uses a format written in the component (shared fault 6). | C | S | |
| 88 | [`/audit-baselines`](audit-baselines.md) F16 | 13 | The header and the tables are written by hand (shared faults 1 and 4). | C | S | |
| 89 | [`/audit-baselines`](audit-baselines.md) F17 | 14 | The delete question is an overlay written by hand (shared fault 4). | C | S | |
| 90 | [`/cis-hardening`](cis-hardening.md) F13 | 9 | Trigger Scan is grey on an inactive baseline and does not say why. | C | S | |
| 91 | [`/cis-hardening`](cis-hardening.md) F17 | 4 | Relative times and one date are English or in a local format (shared faults 2 and 6). | C | S | |
| 92 | [`/cis-hardening`](cis-hardening.md) F19 | 13 | The header, the tab strip and the tables are written by hand (shared faults 1 and 4). | C | S | |
| 93 | [`/cis-hardening`](cis-hardening.md) F20 | 14 | The baseline form is an overlay written by hand (shared fault 4). | C | S | |
| 94 | [`/configuration-policies/[id]`](configuration-policies-id.md) F32 | 13 | The header is written by hand, all its actions are separate buttons, and a back arrow stands beside the breadcrumb (shared fault 1). | C | S | |
| 95 | [`/configuration-policies/[id]`](configuration-policies-id.md) F34 | 10 | The devices in Compliance status do not say whose they are. | C | S | |
| 96 | [`/configuration-policies/[id]`](configuration-policies-id.md) F36 | 14 | The script, package and library pickers are overlays written by hand (shared fault 4). | C | S | |
| 97 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F6 | 6 | More than twenty cards have no search or filter. | C | S | |
| 98 | [`/configuration-policies/defaults`](configuration-policies-defaults.md) F7 | 13 | The header is written by hand and has no way back to the policies (shared fault 1). | C | S | |
| 99 | [`/configuration-policies`](configuration-policies.md) F7 | 15 | When the device counts cannot be read, they disappear without a word. | C | S | |
| 100 | [`/configuration-policies`](configuration-policies.md) F9 | 15 | When the list cannot be read, the whole page is replaced, header and New policy button included. | C | S | |
| 101 | [`/configuration-policies`](configuration-policies.md) F10 | 15 | With no match, the text says to change the search, but there is no Clear button. | C | S | |
| 102 | [`/configuration-policies`](configuration-policies.md) F12 | 10 | Whose policy it is stands in small print under the name, not in a column (shared fault 7). | C | S | |
| 103 | [`/configuration-policies`](configuration-policies.md) F13 | 4 | The date and one error text are written in the component, and "Page 1 of 2" is joined from translated fragments (shared faults 2 and 6). | C | S | |
| 104 | [`/configuration-policies`](configuration-policies.md) F14 | 13 | The header and the table are written by hand (shared faults 1 and 4). | C | S | |
| 105 | [`/configuration-policies`](configuration-policies.md) F15 | 14 | The delete question is an overlay written by hand (shared fault 4). | C | S | |
| 106 | [`/audit-baselines/[id]`](audit-baselines-id.md) F11 | 11 | The tabs of the record cannot be found by search. | C | M | |
| 107 | [`/audit-baselines`](audit-baselines.md) F15 | 11 | The tabs, such as Approvals, cannot be found by search. | C | M | |
| 108 | [`/cis-hardening`](cis-hardening.md) F18 | 11 | The tabs, such as Remediations, cannot be found by search. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S5, apply a configuration policy to that group, then edit the rule and have the policy follow: mostly, in code. The Applies-to panel takes a device group, can create one in place, and says when a feature will refuse it (`components/configurationPolicies/appliesTo/TargetPicker.tsx:117,231-233,328-335`; `components/configurationPolicies/appliesTo/AppliesToPanel.tsx:410-420`). The group's name on the policy is not a link, so editing the rule means looking for the group again (`/configuration-policies/[id]` F27). Whether the policy follows an edited rule was not run.
- S13, define a group once for every customer and run a script or a deployment against it: mostly, in code. A group for all organizations can be created and chosen from the policy (`components/configurationPolicies/appliesTo/CreateGroupTarget.tsx:38-54`; `components/configurationPolicies/appliesTo/TargetPicker.tsx:142-144,304-313`), and is offered for a script run (`components/scripts/GroupTargetPicker.tsx:83-101`) and a deployment (`components/software/DeploymentWizard.tsx:319-323,1370-1377`). The last two offer it only while all organizations are selected in the header, and only to a partner user with access to every organization.
