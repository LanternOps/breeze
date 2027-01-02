## State

Finished. Every step of the eight lists is walked once in light, English, 1280 px (phone widths where a step asks for them). The 19 pages of the lists were then opened in dark at 360 px and in German at 1280 px. Started from `fix/shared-parts-joined-48`. No product code is changed.

# A walk through the product: alerts, scripts, groups and policies, second walk

| List | Steps | Hold | Do not hold | Not possible here, or only in part |
|---|---|---|---|---|
| alerts-and-fixes-for-readers | 9 | 6 | 3 (4, 6, 9) | 0 |
| alerts-finish-psa-and-channels | 12 | 11 | 0 | 1 (8) |
| scripts-to-read | 12 | 9 | 1 (3) | 2 (4, 11) |
| keys-scripts | 9 | 6 | 0 | 3 (3, 4, 5) |
| groups-say-what-runs | 9 | 7 | 1 (5) | 1 (9) |
| playbook-runs-survive-a-failed-query | 0 | 0 | 0 | 0 |
| keys-software-rings-variables | 9 | 8 | 0 | 1 (4) |
| rows-say-what-they-hold | 8 | 7 | 1 (6) | 0 |
| **All** | **68** | **54** | **6** | **8** |

"In part": a piece of the step could not be brought about, or the product now does something other than the step says without being wrong; the single steps say which. Nothing was tried with a real device, PSA, mail server or model key, and nothing with a real screen reader. "Mocked": the answer of the server was put in by `page.route`.

## Findings, worst for a person's day first

"Tried in the open page": the class or attribute was set in the running page and measured there; no file was changed. All other repairs are proposals. Screenshot names are those of the files on the machine of the walk. Paths are under `apps/web/src/` unless they start with `apps/`.

1. **Run a script on device groups: groups of all customers in one list, without the customer's name** (`/scripts`, Run, "Device groups"). With Alpha chosen in the header and a script of all organizations, the list shows the groups of every organization. Two groups called "Kiosks" (one of Alpha, one of Beta, Beta's first) differ only in "2 device(s)" and "3 device(s)". The question before the run says "Run … on 1 device group(s)" and names neither the group nor the customer. A person would expect Alpha's groups only, or the customer's name on each row; here a script can go to the wrong customer. This is also why step 5 of `groups-say-what-runs` does not hold: on this page the groups of all organizations are listed with Alpha in the header too, so the line that says where they are never appears. Shots `l5-s5-same`, `l5-s5-same2`.
   File: `components/scripts/GroupTargetPicker.tsx:318` (the row) and the question in `components/scripts/ScriptExecutionModal.tsx`. The row already knows its `orgId`. Proposed, not tried, after the name of the group:
   ```tsx
   {!group.partnerWide && !orgId && orgNames.get(group.orgId ?? '') && (
     <span className="text-xs text-muted-foreground">{orgNames.get(group.orgId ?? '')}</span>
   )}
   ```
   with `orgNames` from the organization store, and the names of the chosen groups in the question. Whether the header should narrow the list is a decision for the owner. Size M.
2. **Script form on a phone: the bin of a parameter is outside the screen** (`/scripts/<id>`, a parameter that takes its value from a secret variable). At 360 px the fields end 16 px and the remove button 44 px beyond the right edge of the screen; the card itself is narrower still. Also in light, and at 375 px. Step 3 of `scripts-to-read`. Shot `dark-script`.
   File: `components/scripts/ScriptForm.tsx:1156`. Tried in the open page: `min-w-0` alone is not enough (87 → 59 px over the edge of the card), this is (87 → 17 px inside it), shot `fix3`:
   ```tsx
   <div className="grid flex-1 grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-4">
   ```
   Size S.
3. **A reader of a policy does not learn that old alert rules wait for conversion** (policy, tab Monitors, Partner Technician). No Create, Convert, Retire or Undo, as wanted, but the two lists are gone as well: the tab says nothing about the old rules. Step 4 of `alerts-and-fixes-for-readers` expects that the lists stay. Shots `l1-s4`, `l1-s5a`.
   File: `components/configurationPolicies/featureTabs/MonitorsTab.tsx:678`. Proposed, not tried: `{policyId && (` in place of `{!readOnly && policyId && (`. Both panels already ask for `alerts:write` before they draw a button, but a person who has that right and may not change this policy would then get buttons: hand `readOnly` down to both and draw no button with it. Size S/M.
4. **Notification channel opened by a reader: Save and Cancel look live and do nothing, and the form cannot be scrolled with the keyboard** (`/alerts/delivery`, the channel's link in a routing rule, Viewer). Both buttons have their full colour but are locked; the rule and the escalation policy have one working "Close" in the same place. The focus stays on the cross; Page Down and the arrows move nothing, so with the keyboard alone the lower half of the form (1062 px in a space of 470) cannot be read. Escape closes it. Step 6 of `rows-say-what-they-hold`. Shots `l8-c1280`, `l8-c375d`, `l8-c375`.
   Files: `components/alerts/NotificationChannelForm.tsx:347` and `:935-953`, `components/alerts/delivery/ChannelsSection.tsx:427`. Tried in the open page: with `tabIndex={0}` on the scrolling `<div>` of line 347 the second Tab reaches it and Page Down scrolls. Give it only while reading, with `role="region"` and a name. For the buttons: a prop `readOnly` that leaves out Save and puts one "Close" outside the locked fieldset. Size S.
5. **Policy, tab Automations, on a phone: the bin stands outside its row** (375 px). It ends 22 px beyond the border of the row. The times of the schedule ("0 3 * * *") break into three lines, and "Remove" touches "Save · reaches 3 devices". Shot `l5-9-8`.
   Files: `components/configurationPolicies/featureTabs/AutomationTab.tsx` (the row that ends at line 665) and `FeatureTabShell.tsx:447`. Proposed, not tried: `flex-wrap` and `min-w-0` on the row, `gap-3 flex-wrap` on the foot. Size S.
6. **Patches: Approve and Decline for several patches cannot be reached with the keyboard when they are off** (`/patches`, Org Admin). The reason stands once above the list, and as a tooltip for the mouse. The buttons are off in the browser's own way: Tab passes them by, and they do not point to the sentence. Step 6 of `alerts-and-fixes-for-readers`.
   File: `components/patches/PatchList.tsx:657` and `:671`. Proposed, not tried: for `approvalDisabledReason` use `aria-disabled` and `aria-describedby` (the id of the sentence), return early in `press`, and add `aria-disabled:opacity-50`. Size S.
7. **Audit trail: "Export Logs" is live for about two seconds, then goes off** (`/audit`, Org Admin, slow network). It is pressable until the rights are read. Step 9 of the same list; the other three pages are right.
   File: `components/audit/AuditLogViewer.tsx:125` and `:665-672`. Proposed, not tried: keep the button `aria-disabled`, without a reason, while `permissions === undefined`. Size S.
8. **Accepted fix, "Execution preview": bare ids in place of names** (`/alerts/<id>`). "Where" reads "device" and a bare id of 36 characters, "Source" reads "alert" and another one, and "Will run" reads "Built-in action: built-in action disk_cleanup". This is what a person reads before running something on a device.
   File: `components/remediation/SuggestionRow.tsx:212-231`. The device's name is on the same page. Size S/M.
9. **Sensitive data in dark mode: the marks can hardly be read** (`/sensitive-data#findings`). Measured contrast: "PII" 2.2, "Open" 2.5, "High" 2.8 (4.5 is needed). Shot `dark-sensitive`.
   File: `components/sensitiveData/constants.ts:29-76`: the colours have no dark half. Proposed, not tried: add `dark:text-red-300`, `dark:text-orange-300`, `dark:text-blue-300` and so on to each. Size S.
10. **Delivery on a phone: the tab one stands on is outside the strip** (`/alerts/delivery`, 360 and 375 px). The strip shows Alerts, Correlations and Monitors, none of them marked; "Delivery" begins beyond the edge. Shot `dark-delivery`.
    File: `components/alerts/AlertsTabStrip.tsx`, the `<nav>`. Tried in the open page (the tab comes into view, the strip scrolls 74 px): in an effect on `activeHref`, `navRef.current?.querySelector('[aria-current]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })`. `OverflowTabs.tsx:263` does the same. Size S.
11. **"Catalog — same for every organization" above a script of one customer** (`/scripts/<id>`). The mark "Alpha Dental" stands right under it. On the list the line is right. Shots `dark-script`, `de-script`.
    Files: `lib/routeScope.ts`, `components/layout/ContextScopeLine.tsx`. Proposed, not tried: no such line on the page of one script. Size S.
12. **Script form: "Script Content" is glued to the fields above it**, at every width. Shots `l6-s7`, `de-script`.
    File: `components/settings/PermissionFieldset.tsx:76`: its `m-0` cancels the distance that `space-y-8` of the form gives. Tried in the open page: without `m-0` the gap goes from 0 to 32 px. The part is shared: look at the other forms that use it after the change. Size S.
13. **Locked buttons that look live.** "Attach all built-in monitors" in the Monitors tab (blue, full colour, off) for a reader, and the choices Windows, macOS, Linux of a locked script. Files: `MonitorsTab.tsx`, `components/scripts/ScriptForm.tsx` (about line 933). Proposed: `disabled:opacity-50 disabled:cursor-not-allowed`. Size S.
14. **Policy on a phone, strip "Applies to"** (360 px): the warning "Not applied to any device. This policy applies to nothing until you choose where it applies." stands in a column of about 70 px, ten lines high; with a group assigned, "Kiosks" touches "3 devices". The first walk found the same strip with another sentence. Shots `dark-polmon`, `dark-policy`. File: `components/configurationPolicies/AppliesToStrip.tsx`. Proposed: let the strip wrap (`flex-wrap`, the text `basis-full sm:basis-0`). Size S.
15. **Section heads of the script form do not say whether they are open.** `components/scripts/CollapsibleSection.tsx:21`: add `aria-expanded={open}`. Size S.
16. **The AI verdict is cut on the alerts list at 1280 px**: the thumbs, in German the second of them, lie under the fixed Actions column. Same cause as the cut "Triggered" that is known. Shot `de-alerts`. `AlertList.tsx`. Size S/M.
17. **Script list at 1280 px: "Status" lies under the fixed actions column**, in German only "St…" and a green edge can be seen. In the update rings in German the last column is hidden in the same way. Shots `de-scripts`, `de-rings`. `components/scripts/ScriptList.tsx`. Size S/M.
18. **Audit trail at 1280 px**: "Filters" and "Export Logs" are not on one line in English, and the last columns are cut ("Details anzeig…" in German; IP cannot be seen without scrolling sideways). Shot `de-audit`. `AuditLogViewer.tsx`. Size S.
19. **Device page, tab Alerts**: the heading "Alert History" breaks into two lines and its sign shrinks, at 1280 and 1024 px. `components/devices/DeviceAlertHistory.tsx:326`: `whitespace-nowrap` and `shrink-0`. Size S.
20. **Monitors tab of a policy**: the label "Attach a monitor" and the button "Create monitor" touch and read as one; in the head of the tab the description runs into "Not set". Shot `de-polmon`. `MonitorsTab.tsx:353-366`: put both in `<div className="mb-1 flex items-center justify-between gap-3">`; `FeatureTabShell.tsx:373`: add `gap-3`. Size S.
21. **A comma alone at the start of a line** after a long device name that wraps, in the list of 12 devices on Action approvals and in the chat. `components/approvals/ApprovalNames.tsx:23` (the name is an `inline-block`) and `ApprovalDeviceList.tsx`. Put the comma inside the name's element, or make the name `inline`. Size S.
22. **Monitor editor on a phone**: the number of an action ("1") is squeezed to a narrow blue bar. Shot `dark-monitor`. In the action row of the editor under `components/monitoring/`: `shrink-0` on the number. Size S.
23. **Missing or wrong translations.** German: "Filter preview" and "Device group refresh" in the audit trail; the script categories "Maintenance", "Services" and "Custom". Turkish: "2 bulgular seçildi" (after a number the singular is needed: "2 bulgu seçildi"), `locales/tr-TR/security.json:1892` and `:1894`. Size S.
24. **"Applies to" drawer of a policy**: the title stands twice, and the search field has a second border inside its bordered box. Size S.
25. **Add software package on a phone** (360 px, seen in dark): the three choices of "Source" are wider than the window, so "Package manager" runs over its right edge. Shot `dark-softmenu`. `components/software/AddPackageModal.tsx`. Proposed, not tried: let the choices wrap (`flex-wrap`). Size S.
26. **Words.** "1 device(s)", "0 group(s)", "1 device group(s)" in the run dialog where other pages have real plurals. "All orgs", "All organizations", "Partner-wide" and "across organizations" for one thing, partly in one window. "System scripts are read-only" beside "Built-in scripts". German: "Warnungen" and "Alarm-Lebenszyklus"; "Anerkannt" for what the button "Bestätigen" does; "Aktionsfreigaben" and "Genehmigungen" on one page; "Beheben" opens "Befunde korrigieren". Delivery preview: "Skipped a channel that is not in this list: unavailable" for a deleted channel. Size S.

Red lines in the console that belong to a page: `403 GET /tenant-variables` on script pages for a person without that right, and `403 GET /alerts/delivery/resolve` on Delivery for a person limited to one site. Both pages explain in words what is missing, but ask the server all the same.

## Packages

No two packages touch the same source file. Only the language files (`locales/*`) are shared; package 7 goes last.

1. **Running scripts on groups**: 1, and the plurals of 26 in the run dialog. `GroupTargetPicker.tsx`, `ScriptExecutionModal.tsx`.
2. **Script form and list**: 2, 11, 12, 15, 17, and the half of 13 about the script. `ScriptForm.tsx`, `CollapsibleSection.tsx`, `ScriptList.tsx`, `PermissionFieldset.tsx`, `routeScope.ts`, `ContextScopeLine.tsx`.
3. **Policies**: 3, 5, 14, 20, 24, and the half of 13 about monitors. `components/configurationPolicies/*`, `components/monitoring/conversion/*`.
4. **Alerts, delivery, monitor editor**: 4, 10, 16, 19, 22. `components/alerts/*`, `DeviceAlertHistory.tsx`, `components/monitoring/*` without `conversion/`.
5. **Fixes and approvals**: 8, 21. `components/remediation/*`, `components/approvals/*`.
6. **Patches, audit trail, sensitive data, software**: 6, 7, 9, 18, 25. `AddPackageModal.tsx`, `PatchList.tsx`, `AuditLogViewer.tsx`, `components/sensitiveData/constants.ts`.
7. **Texts**: 23 and the rest of 26. `locales/*`, and for the audit actions `lib/auditFormat.ts`.

## Single steps

**alerts-and-fixes-for-readers.** 1 holds. 2 holds. 3 holds. 4 does not hold: no buttons, but no lists either (finding 3). 5 holds. 6 does not hold: mouse yes, keyboard no (6). 7 holds, also at 375 px. 8 holds, also at 375 px. 9 does not hold on `/audit` (7); the other three pages hold.

**alerts-finish-psa-and-channels.** 1 holds. 2 holds (answers of the PSA mocked). 3 holds. 4 holds at 1280, 1024 and 390 px. 5 holds. 6 holds (mocked). 7 holds. 8 in part: deleting the channel now takes it out of the rule at once; the rule says "No channels" and "Skipped: matching alerts go to the next rule", and the question before it names the rule. "Deleted channel" was seen on a rule whose channel was deleted in the database. 9 holds. 10 holds. 11 holds (mocked) in approvals and chat; the comma is finding 21. 12 holds: "Source" stands on "Backup providers".

**scripts-to-read.** 1 holds. 2 holds. 3 does not hold at 375 px (2); dark is fine. 4 in part: Run and the test run are there and the run is queued; a result needs a device. 5 holds. 6 holds. 7 holds. 8 holds. 9 holds. 10 holds. 11 in part: from the list the status stands in the dialog and the message stays after it closed; from the device page the script starts at once without a dialog, with one message. What a screen reader says was not heard. 12 holds: no "Hydration failed", "300 Sek." is there as soon as the form is drawn.

**keys-scripts.** 1 holds (Tab leaves the editor after Ctrl+M, as the line above it says). 2 holds. 3 in part: the assistant opens in Chromium; whether a browser opens its own tools cannot be seen without a window, and Edge and Firefox were not tried. 4 in part: the question is a live region and the description of the button; not heard. 5 in part: the page moves on to the run at once, so the dialog is gone in under a second and not after 1.5; the same text stays as a message. 6 holds. 7 holds (Mac not tried). 8 holds with made-up AltGr key events. 9 holds, light and dark.

**groups-say-what-runs.** 1 holds. 2 holds. 3 holds. 4 holds. 5 does not hold (1). 6 holds. 7 holds. 8 holds: "reaches 1 device", with Patches on "reaches 3 devices", and the notice stays. 9 in part: steps 1, 5, 7 and 8 work at 375 px with the keyboard alone, and the policy list and Save carry their explanation as description; not heard with a screen reader.

**playbook-runs-survive-a-failed-query.** Names no steps for a browser.

**keys-software-rings-variables.** 1 holds. 2 holds. 3 holds. 4 in part: each message is in the live region once; not heard. 5 holds. 6 holds. 7 holds, also without variables (mocked). 8 holds. 9 holds at 360 px for the script menu and for the software window, with a double click in place of a double tap.

**rows-say-what-they-hold.** 1 holds by mouse, double click and space bar. 2 holds. 3 holds: one request for the list and none per template. 4 holds in German and Turkish, with one and two findings, at 1280 and 375 px. 5 holds (the label "Action type" is for screen readers only; it belongs to the right field). 6 does not hold for the channel (4); rule and escalation policy hold, in light, dark and at 375 px. 7 holds. 8 holds.

## Not reached

- A real script result, a real PSA, a real screen reader, browsers other than Chromium, a Mac, a finger on a phone.
- In dark and in German each page was opened and looked at in its first state (one dialog, "Run"); the steps were not repeated there.
- Steps of one list that an earlier list had shown were not repeated.

## How the stack was brought up

`pnpm wt-stack up --org-users`, as in `docs/agents/local-stacks.md`. Where that did not fit a fresh cloud machine: the Docker service had to be started by hand; the images were built from copies of the Dockerfiles that know the certificate of the network's proxy; `.env` was made from the list of variables in the CI job, with `FORCE_HTTPS=false` and `AI_ENABLED=true`; `BREEZE_WT_CADDY_PORT` was set. Data came from two scripts that can be run again, through the API where there is a route. Worth a line in the docs: the first sign-in through the API answers 428 and wants to be sent again with the cookie it sets, and the built-in organization viewer and administrator exist only with `--org-users`.
