# A look before version 1.0: the thirteen acceptance scenarios
## State
Finished

Tree: `fix/shared-parts-joined-38` at `fa0df1b5fd`. No product file was changed. There is no work branch, because the brief asks for a report only. Date of all checks: 2027-01-02.

**In short.** Eight scenarios pass (S1, S3, S4, S6, S7, S8, S10, S13). Five are "partly" (S2, S5, S9, S11, S12). None fails at the first step. The three things that matter most:
1. Block lists for Cloudflare and Umbrella cannot work when the integration was set up in the web app (finding 1).
2. For a policy on a group like the one in S4, two parts of the product say opposite things (finding 2).
3. Backup cannot be part of a group rule, so the status view of S12 stays incomplete (finding 20).

**How it was checked.** The real pages in a browser, with the web dev server and made-up API answers; the rest in the code. Nothing ran against a real server, database or agent. One reviewer then tried to refute every finding from the code: none fell, nine were narrowed, and the text below is the narrowed one.

`W` = `apps/web/src`, `C` = `apps/web/src/components`, `A` = `apps/api/src`, `EN` = `apps/web/src/locales/en`.

## 1. Pages

A page that is not in this table was not opened. "Good" means: on the path of the scenario, not everywhere on the page.

| Page | Good | Not good (finding) |
|---|---|---|
| Command palette | Reaches every customer's devices and names the customer; "UDF" and "jobs" | Cuts at five without a word, some words find nothing (23) |
| /sites/[id] | Every tile opens on the site | Custom fields only open the definitions (S2) |
| /devices | Filter, run, schedule and "Save as group" in place; the run question names customers and offline devices | Software Version filter is hard to fill in (16) |
| /devices/[id] | "Run script when online", the run opens at once, the cue for another customer | False "queued" (4), queued rows read "Script" (18), some links change the customer (22) |
| /devices/groups | One group for every customer, pin, run, review bar | Policy dialog (6), no way to the review (9), form is silent about it (25) |
| / (dashboard), groups card | Number, customer scope, age; opens the same number of devices | Age can be high for patches and reboots (13) |
| /configuration-policies/[id], Applies to (code only) | Shows admitted numbers per group | Contradiction (2); silent when a feature is added (8) |
| /software-inventory, drawer | Run, deploy and remove on the ticked devices; the remove dialog is complete | 14, 15, 17, 19 |
| /software, Bulk Deploy | Reach per customer before sending, result per customer after | Groups missing with one customer chosen (11) |
| /scripts/[id]/executions | States and links | No customer (7) |
| /flows/new | Filled in from the run dialog, time in words, zone | Mixed systems (5) |
| /dns-security | Coverage in numbers and by customer name, says that sites are not possible | 1, 3, 10, 21 |
| /monitoring/printers | "Open Web UI" on the row, panel names the relay device | 24 |

## 2. The scenarios, step by step

**B** = done in a browser (Chromium, the web dev server, the real pages, answers made up by a small stand-in for the API). **C** = read in the code only. **T** = scratch test with real components: none was needed, the browser did it.
A "B" step proves what the page shows and sends. It does not prove what the real server or an agent does with it; where that matters the step has a C line.

### S1. Reach another customer's device. 1 page, 1 shortcut, 1 choice
1. B: on `/patches` with Alpha Org in the header, Ctrl+K, type "front desk". The device of Beta Org is listed with its customer's name.
2. B: Enter opens `/devices/<id>`. The header stays on Alpha Org; the page says "Viewing a Beta Org device" and offers "Switch to Beta Org".

No page says: an IP address needs two dots before it is searched, a serial number four characters (C; only the documentation says it). The palette does not exist on the full-screen remote pages (C).

### S2. From a site to its things. 1 click each
1. B: `/sites/<id>` was opened and the address of every tile read from the page.
2. B: these targets were opened and keep the site: policies (`#policies` on the site itself), tickets (`/tickets#site=…&queue=open`), alerts (`/alerts#…&site=…`), network map, network changes, baselines, printers, software inventory. All but the map and the policies tab show a "Site: Main site" mark; those two name the site themselves. The map's own data was not made up, so only its site choice is proved.
3. C: devices (a tab on the site), network assets, monitoring.
4. B: custom fields go to `/settings/custom-fields`, the list of field definitions. Nothing there is about the site.

Not said on the tile: its number counts only policies assigned at the site itself. The tab behind it explains it (C).

### S3. Unwanted application. 1 page, 4 clicks and the ticks
1. B: `/software-inventory`, the number of devices in the row opens the drawer (`#inventory&app=…&vendor=…`).
2. B: tick all: "Run script", "Deploy software", "Remove from devices".
3. B, run: choose the script, "Run … on 10 devices in Alpha Org?", Run, "queued for 10 devices. 1 device is offline …". The offline device is named only **after** Run (finding 14).
4. B, remove: the dialog lists the customer, the devices, "1 device is offline now", asks for the number, then "Removal queued on 11 devices".
5. C: what the agent does with the removal.

### S4. Filter, run, save as group. 1 page, about 14 clicks
1. B: `/devices`, Add filter, Software Version. The field starts at "below", it has to be changed to "is" (finding 16). Name, version, Apply.
2. B: Add filter, OS Type, Windows. 11 devices, the filter is in the address.
3. B: tick all, Run script, script, question with both customers and the offline device, Run, "queued for 11 devices".
4. B: Groups, Save as group…, owner "All organizations", "11 devices match", Save. `/devices/groups` opens the new group with its review bar.

No page says **before saving**: a group whose rule uses software counts as "reviewed", so scripts and automations reach only devices that somebody admits. The form says "Devices matching these conditions will automatically join the group". The list says it after saving, and the Help article does (finding 25).

### S5. Policy on that group, then edit the rule
1. B: `/devices/groups`, tick, Apply configuration policy, choose, Apply: 4 actions, 1 page. "Scripts and automations from this policy run on 0 devices until members are admitted."
2. C: the other way, from the policy: `/configuration-policies/<id>`, Applies to, group: about 6 actions, 2 pages. Here the warning says the opposite (finding 2).
3. B: Edit on the group, version 1.2.3 to 1.3.0, Save: 3 actions. The new rule is sent.
4. C: the policy follows, because it is assigned to the group and the members are worked out again when the rule is saved.

### S6. Pin the group. 2 clicks, 3 pages
1. B: "Show on dashboard" on the group's card.
2. B: `/` shows the card "Device groups" with "BadTool on Windows 11, All orgs, Evaluated now".
3. B: the number opens `/devices#filters=…` with "1–11 of 11": the same number.

### S7. Queue a script for an offline device. 1 page, 2 clicks
1. B: `/devices/<id>` of an offline device: the button reads "Run script when online". Choose the script.
2. B: "queued for Reception PC", and the run opens: "Queued — device offline … Expires in 7 days".
3. B: Overview shows it under "Queued actions" with Cancel. The line says only "Script" (finding 18).

### S8. Weekly from the run dialog. 2 pages, 5 clicks after the ticks
1. B: `/devices`, two ticks, Run script, Schedule…: `/flows/new` with "Filled in from the run dialog: … on 2 devices".
2. B: "Weekly (Sunday)", Save and enable, the dialog "A run started now reaches: 2 devices selected", Enable flow: the flow's page says "Every Sunday at midnight (Europe/Berlin)".
3. B: browser Back to the application drawer: the ticks are gone (finding 17). The document promises them.
4. C: that the schedule starts a run, and what happens with Macs in the selection (finding 5).

### S9. The printer's own page. 2 clicks, a new tab
1. B: `/monitoring/printers`, "Open Web UI" on the row, a small panel with the relay device, port and protocol, Connect.
2. B: a new tab `/remote/proxy/<id>?target=…` opens.
3. **Not followed:** the printer's page inside that tab. It needs a real agent and a real printer.

No page says: the page closes the connection after about five and a half idle minutes, and USB printers are not in the list (C).

### S10. Words in the palette. 1 shortcut
B, all typed: "UDF" gives Custom Fields; "jobs" gives Automations first. Also right: scheduled tasks, filters, views, saved searches, collections, smart groups, PAM, elevation, admin rights, customers, clients, companies, helper, AI risk, governance, shadow AI, incident response, security incidents, approvals, network monitoring, SNMP. Not found: "user-defined field", "tray", "agent icon" (finding 23).

### S11. DNS security. 1 page; one form per customer
1. B: `/dns-security#integrations` with all organizations: "Organizations with an active DNS integration: 0 of 2", "An integration is set up for a whole organization. It cannot be limited to a site."
2. B: Add integration, customer, provider, key, Save, twice: "2 of 2".
3. B: Policies, New policy: the list offers "Alpha DNS (Cloudflare Gateway)" and "Beta DNS (Cloudflare Gateway)", no customer names (finding 3).
4. C: the block list does not reach Cloudflare or Umbrella (finding 1).

### S12. One status view from groups. 2 pages
1. B: `/devices`, filter Needs Patches, Save as group; the same for Reboot Required. "Show on dashboard" on both: the dashboard shows both numbers.
2. B: **there is no backup condition**: none of the 53 fields in the filter list is about backup. The scenario stops here (finding 20).

### S13. One group for every customer
1. B: Create Group, "All organizations".
2. B, script: `/devices/groups`, tick, Run script, "In 2 organizations, Alpha Org 10, Beta Org 2", Run, View runs: about 6 actions, 2 pages.
3. B, deployment: `/software`, Bulk Deploy, package, the group, review with the devices per customer, create, View request: both customers with one deployment each: about 8 actions, 1 page.
4. B: with a group that needs review the script dialog says "Runs on 0 devices until members are admitted" and offers only Close (finding 9).

No page says: the deployment wizard offers these groups only while the header is on "All organizations" (finding 11), and a scheduled deployment of this kind takes its devices when it is created (C). The sentence exists in the wizard, but only for a deployment to one customer.

## 3. The table of section 4, with "Today" (ready to paste)

| | The technician can… | Rules | Today |
|---|---|---|---|
| S1 | reach another customer's device from any page in one search, without touching the organization switcher | 10, 11 | Passes. Browser with made-up API answers, 2027-01-02. |
| S2 | from a site, open its policies, networks, software, alerts and custom fields without using the sidebar | 10, 13 | Partly: custom fields open the list of definitions, not the site's values (#3843), and monitor definitions cannot open on one site. Policies, tickets, alerts, map, changes, baselines, printers and software open on the site. Browser with made-up API answers; devices, assets and monitoring in code, 2027-01-02. |
| S3 | see ten devices with an unwanted application in Software Inventory, select them, and remove it or run a script, on that page | 1, 3, 5 | Passes, both halves up to "queued". Browser with made-up API answers, 2027-01-02; the removal on a local stack on 2026-12-21. |
| S4 | filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page | 5, 6, 8 | Passes. Browser with made-up API answers, 2027-01-02. |
| S5 | apply a configuration policy to that group, then edit the rule and have the policy follow | 6 | Partly: both steps work, but for a group whose rule uses software the policy page says that automations do not apply, and the group page says that they run on admitted devices. The group page and the edit in a browser with made-up API answers; the policy page, and that the policy follows, in code, 2027-01-02. |
| S6 | pin that group to the dashboard as a count that opens the list | 5, 6, 13 | Passes, the number and the list agree. Browser with made-up API answers, 2027-01-02. |
| S7 | queue a script for an offline device from the device's own page and see it waiting | 8, 9 | Passes. Browser with made-up API answers, 2027-01-02. |
| S8 | schedule the same script weekly from the dialog that runs it now | 8 | Passes from the Devices list, to the enabled flow. Partly from an application's devices: Back loses the ticks. Browser with made-up API answers, 2027-01-02; local stack on 2026-12-29. |
| S9 | from a printer row, open the printer's own web page through the proxy | 3 | Partly: not followed to its end. The row, the panel and the new tab work in a browser with made-up API answers, 2027-01-02; the printer's page itself needs a real agent and printer. |
| S10 | find custom fields by typing "UDF", and Automations by typing "jobs" | 4, 11 | Passes. Browser with made-up API answers, 2027-01-02. |
| S11 | set up DNS security for some organizations and see on its page which organizations and sites it covers | 10 | Partly: set-up and coverage work, but a block list for Cloudflare or Umbrella never reaches the provider, and a new policy does not say which organization it is for. Browser with made-up API answers; the sync in code, 2027-01-02. |
| S12 | build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page | 6, 7, 13 | Partly: patches and reboots work as pinned groups; there is no backup condition for a group. Browser with made-up API answers, 2027-01-02. |
| S13 | define a group once for every customer and run a script or a deployment against it | 6, 8 | Passes, both halves, with all organizations selected. Browser with made-up API answers, 2027-01-02. |

## 4. Findings, the worst for a person's day first

"Seen" = seen in the browser with made-up API answers. Sizes: S up to half a day, M one to two days, L more.

**1. Block and allow lists never reach Cloudflare or Umbrella (S11).**
The person adds the integration, writes a block list and saves. The policy row then shows "Sync failed … requires blocklistId in integration config". No form in the product has that field, also not the edit form. They expect to choose the list, or that Breeze makes it.
- Proof: `A/services/dnsProviders/cloudflare.ts:328-334` ("sync requires ${type}listId in integration config"), `umbrella.ts:642-648`; the form knows only organization id, account id, address and policy id (`C/dnsSecurity/AddDnsIntegrationModal.tsx:34-39`); only the create route takes the list ids (`A/routes/dnsSecurity.ts:241-242`), the edit schema is strict without them (`:649-665`).
- Fix: two fields in the add form and in the edit form, and accepted on edit. Pattern: the DNSFilter policy id in the same form.
- Files: `AddDnsIntegrationModal.tsx`, `DnsSecurityIntegrationsTab.tsx`, `A/routes/dnsSecurity.ts`, `EN/security.json`. **M, web and API.**

**2. Two opposite messages about a policy on a reviewed group (S5).**
The rule uses installed software, so the group is "reviewed". On the policy page the person reads that scripts and automations run on the admitted devices, and in the same panel a warning that they will not apply to this group. In the group's dialog the warning comes as a message after Apply. Only the first is true.
- Proof: the notice uses admissions (`C/filters/GroupExecutionNotice.tsx`, `A/routes/groupsExecution.ts:72-73`). The warning takes every group in `refusedGroups` (`A/services/configPolicyGroupGating.ts:192`), which still holds the reviewed ones (`A/services/executionTargetGating.ts:361-367`), although they do execute by default (`executionGroupMembers.ts:58-60`). The notice was seen; the warning is code only.
- Fix: the warning leaves out the groups that the resolver names as reviewable.
- Files: `configPolicyGroupGating.ts`. **S, API.**

**3. "New policy" in DNS does not say which customer it is for (S11).**
With all organizations in the header the newest integration is already chosen, and the list shows only its name and provider. Someone blocks a domain at the wrong customer. They expect the customer's name.
- Proof: seen ("Alpha DNS (Cloudflare Gateway)" chosen, no customer). `C/dnsSecurity/AddDnsPolicyModal.tsx:39` (`chosenId || integrations?.[0]?.id`) and `:151-155`. The answer already holds `orgId`.
- Fix: no first choice when there are several, customer in the option; example: the organization field of `AddDnsIntegrationModal` (`useFleetOrgOwner`).
- Files: `AddDnsPolicyModal.tsx`. **S, web.**

**4. The device page says "queued" when nobody knows (S7).**
The connection breaks while the script is sent. The device page shows a green "queued"; the Devices list says for the same answer "It is not known whether it runs there, and it is not sent again". The person waits for a run that may never come.
- Proof: seen, both texts, same made-up answer. `C/devices/useDeviceRecordActions.tsx:494-502` looks only at `admission`; `C/devices/useScriptRun.tsx:193-195` handles `indeterminate`.
- Fix: the same branch, with the existing text `devicesPage.toasts.scriptDeliveryUnknownOne`.
- Files: `useDeviceRecordActions.tsx`. **S, web.**

**5. A weekly script on mixed systems fails every week (S8).**
The person ticks Windows devices and Macs and schedules a Windows script. Nothing warns them. Each week the Windows devices run it, and the whole run is red because of the Macs. Run now on the same devices leaves the Macs out.
- Proof: code. No system check in `C/scripts/schedule/scheduleRules.ts:72-92`; `A/services/scriptFleetDispatch.ts:180` (`return fail(OS_MISMATCH)`); one failure makes the step failed (`A/services/flows/builtins/runScriptOnTargets.ts:231`); a direct run excludes (`A/services/scriptExecution.ts:245`).
- Fix: count such a device as left out, and say it in the dialog as the run question does.
- Files: `scheduleRules.ts`, `C/devices/ScriptPickerModal.tsx`, `EN/scriptSchedule.json`, `scriptFleetDispatch.ts`, `runScriptOnTargets.ts`. **M, web and API (the warning alone is S).**

**6. The group page offers policies that the server refuses, without an owner (S5).**
For a group of all organizations the list shows "Alpha only policy", "MSP policy" and "Beta only policy" without saying whose they are. Two of the three are refused after Apply. The dialog also sends priority 0 without saying so; at equal priority the older assignment wins.
- Proof: list seen. `C/devices/GroupPolicyDialog.tsx:33-41,144-148`, `:86` (`priority: 0`); refusal `A/services/configurationPolicy.ts:3964-3979`; order `:4498,4528-4538`.
- Fix: offer only policies that fit the group's owner, show the owner, one line about the priority. Example page: the site record's "Assign Policy", which shows the priority and explains it.
- Files: `GroupPolicyDialog.tsx`. The priority sentence exists in `EN/policies.json`. **S, web.**

**7. Runs across customers do not say whose device it is (S13).**
After a run on a group of two customers, "View runs" opens a list with device, status, times and exit code. Two devices called "RECEPTION" cannot be told apart. The list also mixes in every earlier run of the script.
- Proof: seen. `C/scripts/scriptRunColumns.tsx:117-178` (`showOrg={false}`); `A/routes/scripts.ts:1688-1721` returns no organization; the link has no launch in it (`C/devices/GroupScriptRun.tsx:207-212`). The details window does name the customer.
- Fix: the organization column that `DeviceCell` already knows. The "only this launch" view is a second step.
- Files: `scriptRunColumns.tsx`, `A/routes/scripts.ts`. **S to M, web and API.**

**8. Adding an automation later does not say that it reaches nobody (S5).**
The policy is already on a reviewed group with 0 admitted devices. The person adds scripts to it and the button says "Save · reaches 11 devices". Nothing runs.
- Proof: code. `C/configurationPolicies/featureTabs/FeatureTabShell.tsx:451-456`, `A/services/configPolicyReach.ts:124`, `configPolicyAssignmentDevices.ts:198-210` counts members. The Applies-to panel does show the admitted number (`AssignmentPreview.tsx:54-66`).
- Fix: `GroupExecutionNotice` in the tabs whose features execute.
- Files: `FeatureTabShell.tsx`, `configPolicyReach.ts`. **M, web and API.**

**9. "Until members are admitted", but no way to admit them (S5, S13).**
For a group of all organizations the dialog says "Runs on 0 devices until members are admitted" and offers only Close. The person has to know that the review is at the top of the group's device list. For a group of one customer the link is there.
- Proof: seen in the group's run and policy dialogs. The comment in `C/filters/GroupExecutionNotice.tsx:18-22` is outdated: the review list takes these groups (`C/devices/admissions/useReviewList.ts:5-8,119-124`). Callers without the link: `GroupPolicyDialog.tsx:163`, `C/scripts/GroupTargetPicker.tsx:329`, `C/filters/DeviceTargetSelector.tsx:526`, `C/devices/GroupScriptRunTargets.tsx:31`, `C/devices/admissions/ReviewChangeConfirm.tsx:73,121`.
- Fix: show the link, except to a person of a single organization, who cannot open that review.
- Files: those six. **S, web.**

**10. The help texts for DNS lead to a key that does not work (S11).**
Cloudflare: the form asks for "Zero Trust → Gateway → Read", but reading events needs Account Analytics: Read, and lists need the right to edit. Pi-hole: the form asks for the name in the local network, which hosted Breeze refuses at the first sync.
- Proof: text seen. `EN/security.json:2051,2064`; `A/services/dnsProviders/cloudflare.ts:30,271`; the product's own documentation has it right (`dns-security.mdx:81`); refusal `A/services/dnsProviders/index.ts:134-138`.
- Fix: the two texts. Files: `EN/security.json` and its translations. **S, web.**

**11. Groups of all customers disappear without a word (S13).**
With one customer in the header, the run dialog of a script and the software wizard list only that customer's groups. The person who made the group an hour ago looks for it in vain. Device groups still lists it.
- Proof: code; in the browser the request goes out without the owner scope. `C/scripts/GroupTargetPicker.tsx:117-123`, default `organization` in `A/routes/groups.ts:152`; `C/software/DeploymentWizard.tsx:1768-1777`.
- Fix: one line under the list: "Groups of all organizations appear when the header shows All organizations." Files: `GroupTargetPicker.tsx`, `DeploymentWizard.tsx`, `EN/policies.json`, `EN/scripts.json`. **S, web.**

**12. "Needs Patches is No" also lists devices that were never scanned (S12).**
Someone builds the group "patched" and reports the number. Devices whose state is unknown count as good. The patch page itself calls them "not scanned".
- Proof: code. `A/services/filterEngine.ts:375,386-387` (`NOT (EXISTS … status = 'pending')`) against `A/routes/patches/complianceDevices.ts:173-183`.
- Fix: a field "Patch scan: done / not yet", and a hint at "No". Do not change what "No" means, existing groups use it.
- Files: `filterEngine.ts`, `A/services/filterFieldCatalog.ts`, `C/filters/filterFields.ts`. **M, web and API.**

**13. The patch and reboot numbers on the dashboard can be hours old (S12).**
A device restarts and the group "Reboot required" keeps counting it for up to about 75 minutes, a group of all customers for up to about six hours. The card says when it was evaluated, and Device groups has Refresh, so the person can find out.
- Proof: code. A check-in looks again only at five other fields (`A/routes/agents/heartbeat.ts:2042`), not at the restart flag it stores (`:1300`); `A/routes/agents/patches.ts` asks for nothing; the sweep `A/jobs/timeRelativeGroupSweep.ts:73-74`, `A/jobs/scheduleRegistry.ts:356`.
- Fix: ask for the re-evaluation when the flag or the pending patches change, as for the five fields.
- Files: `heartbeat.ts`, `agents/patches.ts`. **S to M, API.**

**14. The application drawer does not say that a device is offline before Run (S3).**
"Run Clean temp files on 10 devices in Alpha Org?" Only the message after Run says that one is offline. The Devices list says it in the question.
- Proof: both seen. `C/software/ApplicationDevicesDrawer.tsx:39-46` leaves out `status`, which `C/devices/useScriptRun.tsx:232,273` needs.
- Files: `ApplicationDevicesDrawer.tsx`. **S (one line), web.**

**15. "Open in Devices" can show other devices than the drawer (S3, S4).**
The drawer ignores upper and lower case and wants name and publisher on the same installation. The link wants the exact case and takes name and publisher as two separate conditions. So the list can be shorter or longer.
- Proof: code. `C/software/softwareDeviceList.tsx:69-70`; `A/services/filterEngine.ts:451` (`name = ${value}`) against `A/services/deviceListQuery/projections/software.ts:47-52` (`lower(name)`).
- Fix: compare without case; one condition that holds name and publisher, as `software.version` holds name and version.
- Files: those three. **M, web and API.**

**16. The Software Version filter wants to be known by heart (S4).**
The fields are two empty boxes with "e.g., Chrome". "Chrome" finds nothing, because the full name "Google Chrome" is needed. The comparison starts at "below", so somebody who looks for a version gets all older ones.
- Proof: seen ("below" chosen first). `C/filters/ValueInput.tsx:35-51`; `filterEngine.ts:431`; `filterFields.ts:108`.
- Fix: the name search that "Software Installed" already has (`C/devices/FilterValueEditor.tsx:129`), and "is" as the start.
- Files: `ValueInput.tsx`, `filterFields.ts`. **S to M, web.**

**17. Back from "Schedule…" loses the ticks in the application drawer (S8).**
Ten ticks, Schedule…, Back: the drawer is open again, nothing is ticked. The document says that Back keeps them, which is true for the Devices list.
- Proof: seen ("no ticks"). `ApplicationDevicesDrawer.tsx:231-235` passes no `leaving`; `W/lib/listReturn.ts:9-10` knows only `/devices`.
- Files: `ApplicationDevicesDrawer.tsx`, `listReturn.ts`. **M, web.**

**18. Queued scripts all read "Script" on the device's page (S7).**
Three scripts wait for the laptop, and the person wants to cancel one. All three rows read "Script · Requested by a user". They have to guess.
- Proof: seen. `C/devices/DeviceQueuedActions.tsx:46-52,315`. The answer already holds the script and run ids (`commandAudit.ts:68-78`).
- Fix: link the row to its run (S); the name needs the API. Files: `DeviceQueuedActions.tsx`, `A/routes/devices/commands.ts`. **S to M.**

**19. The drawer offers scripts of other customers (S3).**
With all organizations in the header, a script of Beta can be chosen for Alpha's devices. It is refused for each of them. The Devices list does not offer it.
- Proof: code. `ApplicationDevicesDrawer.tsx:231-235` passes no `orgId`, `C/devices/DevicesPage.tsx:549-557` does; `A/services/scriptExecution.ts:243`. The picker does show an owner mark.
- Files: `ApplicationDevicesDrawer.tsx`. **S, web.**

**20. There is no backup condition, so the status view cannot be built (S12).**
Patches and reboots are two groups and two numbers on the dashboard. For "backup failed" or "no backup for 2 days" there is nothing to choose. This is the only reason why S12 does not pass.
- Proof: seen (none of 53 fields). No "backup" in `C/filters/filterFields.ts`, `A/services/filterFieldCatalog.ts`, `filterEngine.ts`. The backup page already knows healthy, failed and stale (`C/backup/backupHealthAddress.ts:15-27`).
- Fix: a field "Backup status" with the same values and the same rule as that page.
- Files: those three. **M to L, web and API.**

**21. DNS coverage counts a customer whose integration does not work (S11).**
"Organizations with an active DNS integration: 2 of 2", while one of them has failed since last week. The table below shows it in red, the number does not.
- Proof: `C/dnsSecurity/DnsCoverage.tsx:11-15` looks only at `isActive`; `DnsSecurityIntegrationsTab.tsx:386-394`.
- Fix: "2 of 2, 1 with a failed sync". Files: `DnsCoverage.tsx`, `EN/security.json`. **S, web.**

**22. Some links on another customer's device open the header's customer (S1).**
The header is on Alpha, the device belongs to Beta. Links in the tabs Patches, Compliance and Effective configuration open the pages for Alpha. The page says at the top that it is a Beta device and offers the switch, but the links do not use it.
- Proof: code. `C/devices/DevicePatchStatusTab.tsx:1662`, `DeviceComplianceTab.tsx:194`, `DeviceEffectiveConfigTab.tsx:573`; `C/configurationPolicies/ConfigurationPoliciesPage.tsx:108`.
- Fix: `orgPolicies()` in `W/lib/siteLinks.ts`; for patches `C/organizations/record/useSwitchToOrgFirst.ts`. Files: the three tabs. **S, web.**

**23. The palette stops at five devices and misses some words (S1, S10).**
"reception" finds five of eight devices, and nothing says that there are more. A device name together with the customer's name finds nothing. "user-defined field", "tray" and "agent icon" find nothing, although "user defined fields" and "tray icon" are known. "components" finds Automations, not Scripts.
- Proof: words seen. `A/routes/search.ts:195` (limit), `:293-297` (the whole text as one pattern); `W/lib/palettePages.ts:239,336`; `W/lib/paletteIndex.ts:41,240`.
- Fix: "More devices for …" that opens `/devices` with the search; hyphen treated as a space; the missing words.
- Files: `search.ts`, `C/layout/CommandPalette.tsx`, `palettePages.ts`, `paletteIndex.ts`. **S (words, notice), M (several words), web and API.**

**24. The printer's page: a blocked tab is silent (S9).**
The browser blocks the new tab, the panel closes, nothing else happens. For a screen reader it even says "opened". Printers that are known to have no web page also show the button, and say so only after the click.
- Proof: code. `C/devices/networkDevice/ProxyConnectPopover.tsx:410-412` ignores the result of `window.open`; `C/remote/ProxyTunnelPage.tsx:300-310` handles it. `C/networkAssets/printerRows.ts:11`.
- Fix: the same handling, with a link to open the page by hand. Files: `ProxyConnectPopover.tsx`, `printerRows.ts`. **S, web.**

**25. The form does not say that a group with software in its rule needs a review (S4).**
The person saves "BadTool on Windows". The form says "Devices matching these conditions will automatically join the group" and "11 devices match". They expect scripts and automations to reach 11 devices; until somebody admits them it is 0. Changing an existing group does ask first. After saving, the row and the review bar say it.
- Proof: seen. `EN/devices.json:1720`; `C/devices/DeviceGroupFormDialog.tsx:832-858` has no such hint; the question exists only for a change (`A/routes/groups.ts:842-849`, `EN/devices.json:5948`). The Help article says it (`device-groups.mdx:306`).
- Fix: a hint beside the one about time windows (`:846`), with the field list in `W/lib/executionRefusedFields.ts` (check it against the API's rule first).
- Files: `DeviceGroupFormDialog.tsx`, `EN/devices.json`. **S, web.**

## 5. Packages

No two packages touch the same file. The text files are divided too: each English file below (and its translations) belongs to one package.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. DNS | 1, 3, 10, 21 | `C/dnsSecurity/*`, `A/routes/dnsSecurity.ts`, `EN/security.json` | M, web and API |
| B. Groups and policies | 2, 6, 8, 9, 11, 25 | `configPolicyGroupGating.ts`, `configPolicyReach.ts`, `GroupPolicyDialog.tsx`, `DeviceGroupFormDialog.tsx`, `GroupExecutionNotice.tsx`, `GroupScriptRunTargets.tsx`, `ReviewChangeConfirm.tsx`, `GroupTargetPicker.tsx`, `DeviceTargetSelector.tsx`, `DeploymentWizard.tsx`, `FeatureTabShell.tsx`, `EN/devices.json`, `EN/policies.json`, `EN/scripts.json` | M, web and API |
| C. Application drawer | 14, 17, 19 | `ApplicationDevicesDrawer.tsx`, `W/lib/listReturn.ts` | M, web |
| D. Filter fields | 12, 15, 16, 20 | `filterEngine.ts`, `filterFieldCatalog.ts`, `filterFields.ts`, `ValueInput.tsx`, `softwareDeviceList.tsx`, `projections/software.ts`, `EN/common.json` | L, web and API |
| E. Device page | 4, 18, 22 | `useDeviceRecordActions.tsx`, `DeviceQueuedActions.tsx`, `A/routes/devices/commands.ts`, `DevicePatchStatusTab.tsx`, `DeviceComplianceTab.tsx`, `DeviceEffectiveConfigTab.tsx`; no new text | S to M, web and API |
| F. Runs of a script | 7 | `scriptRunColumns.tsx`, `A/routes/scripts.ts`; the word "Organization" exists | S to M, web and API |
| G. Schedule on mixed systems | 5 | `scheduleRules.ts`, `ScriptPickerModal.tsx`, `scriptFleetDispatch.ts`, `runScriptOnTargets.ts`, `EN/scriptSchedule.json` | M, web and API |
| H. Palette | 23 | `search.ts`, `CommandPalette.tsx`, `palettePages.ts`, `paletteIndex.ts`, `EN/pages.json` | S to M, web and API |
| I. Printer page | 24 | `ProxyConnectPopover.tsx`, `printerRows.ts`; reuse "Your browser blocked the new tab …" from `EN/remote.json` | S, web |
| J. Fresh numbers | 13 | `heartbeat.ts`, `A/routes/agents/patches.ts` | S to M, API |

Before version 1.0 I would take A, B, E and finding 14 from C. Together they remove every place where the product says something untrue on the path of a scenario. D is what S12 needs to pass.

## 6. Not proven

- **S2:** the site page's "Assign Policy" offered policies of another customer in the browser. The made-up answer did not look at the customer in the request, so this says nothing about the product.
- **S5:** that the policy really follows the edited rule on a device. Read in the code, not run.
- **S8:** that the schedule starts the script at midnight, and the exact words of a failed run on mixed systems.
- **S9:** the printer's page inside the new tab, and its speed or login.
- **S11:** that the providers accept the keys named in finding 10. It compares the product's own code and documentation with the form.
- **S3, S13:** what a device does with the removal or the deployment.
- **24:** how each browser reacts to the blocked tab.

## 7. Decisions for the owner

1. **Backup as a group condition (20): which meaning?** I recommend the values of the backup page (healthy, failed, stale, not protected), so that the group and that page show the same number.
2. **Lists at Cloudflare and Umbrella (1): ask for the list id, or let Breeze make the list?** I recommend the field now, because it is small and repairs existing integrations. Making the list needs more rights on the customer's account.
3. **A scheduled script on a device with the wrong system (5): failed or left out?** I recommend left out, as in a direct run, with the number in the run.
4. **S12 in the table: "partly" or "fails"?** I wrote "partly", because two of the three numbers work.
5. **S9 in the table.** I wrote "partly", because nobody has seen a printer's page through it in this look. One try with a real printer turns it into "passes".
6. **S2 and custom fields.** A site has no values of its own. I recommend taking custom fields out of the scenario until #3843, or naming them there as an open point.

Conservative choices I made myself:
- The base changed during the work from `-25` to `-38`, as an automated message asked. All findings were read again on `-38`.
- The brief asks for one commit on this branch. The state was pushed after each part, and a second forced push was not allowed, so the branch has several commits, all on this one file.

## 8. What was not looked at

- Real API, database, agents, e-mail; anything after "queued".
- Permissions: only a partner administrator with access to every customer was used. A person of one organization, a person limited to sites, and a read-only person were not tried.
- Phone width, dark mode, keyboard only, other languages than English.
- The other ways into the same tasks: the details window of an application, "Run again", AI chat, the phone app, the customer portal.
- Remote access, software policies and maintenance as features of a policy on a reviewed group.
- In the browser: the policy page with "Applies to" and the feature tabs, `/monitoring`, network assets and the devices tab of a site. They were read in the code only.
- Left out as asked: everything in the ten earlier reports, audit baselines, vulnerability pages, the recovery plan editor, texts sent by the server, and lists that say they sort only what they loaded.
