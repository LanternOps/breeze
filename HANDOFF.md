## State

Working: finished. All 15 lists are walked once in light, English, 1280 px; the pages of every list were then opened in dark at 360 px and in German at 1280 px. Started from `fix/shared-parts-joined-36`, before `…-38` was named, and stayed on it. No product code is changed.

# A walk through the product: alerts, scripts, flows and policies

| List | Steps | Hold | Do not hold | Not possible here, or only in part |
|---|---|---|---|---|
| alert-delivery-and-monitors | 16 | 16 | 0 | 0 |
| first-weeks-alerts-honest | 10 | 9 | 1 (7) | 0 |
| jobs-rules-usage-lists | 10 | 10 | 0 | 0 |
| keys-alerts-and-monitors | 10 | 10 | 0 | 0 |
| keys-saving-buttons | 13 | 12 | 1 (7) | 0 |
| one-run-list | 7 | 7 | 0 | 0 |
| playbook-and-job-form | 11 | 10 | 0 | 1 (11, screen reader part) |
| policy-list-sort | 8 | 8 | 0 | 0 |
| policy-tabs-say-what-works | 9 | 9 | 0 | 0 |
| policy-tabs-true | 8 | 8 | 0 | 0 |
| questions-close | 14 | 13 | 1 (4) | 0 |
| script-flow-patch-rest | 17 | 13 | 0 | 4 (4, 15, 16, 17 in part) |
| scripts-and-runs-rest | 8 | 7 | 0 | 1 (6 in part) |
| scripts-jobs-runs | 9 | 9 | 0 | 0 |
| windows-guard-typed-text | 11 | 10 | 0 | 1 (11) |
| **All** | **161** | **151** | **3** | **7** |

"In part" means that a piece of the step could not be brought about; the single steps below say which. Nothing was tried with a real device, mail server, Stripe, Pax8, Microsoft or Google account or a model key. "Mocked" means that the answer of the server was put in by `page.route`.

## Findings, worst for a person's day first

"Tried in the open page" means: the class or style was set in the running page and measured there, no file was changed. All other repairs are proposals.

1. **A job whose script was deleted** (`/jobs`, Run): the question counts the devices, "Run now" answers with a red **"Internal Server Error"** and nothing else. The list does not mark the job, and its page shows the bare id "a59a570d-… (not in the list)" in the field "Script". A person deletes a script (the product says "Jobs and flows that use it can no longer run it") and finds this later. Seen twice, with a job made and a script deleted through the API. Cause: `POST /automations/:id/trigger` does not catch `AutomationReferenceAuthorizationError`; the routes that create and change a job do (`apps/api/src/routes/automations.ts:1568` and `:1818`, `isAutomationReferenceDenial`). Proposed, not tried, in the `catch` of `admitManualAutomationRun` (about line 2092), before the check for `AutomationTenantInactiveError`:
    ```ts
    if (isAutomationReferenceDenial(err)) {
      return c.json({ error: 'This job uses a script, package or channel that no longer exists or that it may not use. Open the job and choose another one.' }, 409);
    }
    ```
    And in the form "deleted script" in place of the id. Size S.
2. **Approving a flow step that runs a script on devices** (`/approvals`): the request is titled "Step fleet: run_script_on_targets", says "There is no plain-language summary of this action, so check its arguments" and "Fleet step resolved 2 devices via deviceIds (ids sha256 …)". The arguments hold only ids. The person who must decide is not told **which script** will run. Sample device names do stand in the text. The page of the flow run does say it ("Script: Walk slow job"). Seen with a flow with two fixed devices. Smallest repair: show the name of the script and of the devices as the flow run page does; part of the text comes from the server. Size M.
3. **Proposed script, "Review in Action approvals"** (`/approvals#proposal-<id>`): the card on top says "Acknowledge every pattern to approve." and has a working checkbox, but no Approve or Deny. The decision is only possible in the row further down. For a proposal without a request (failed review) nothing can be decided and nothing says so. `ScriptProposalApprovalCard.tsx:273` shows the block also with `readOnly`. Repair, not tried: show it only when `!readOnly`, and add a sentence with a link to the row. Size S.
4. **Row of a proposed script has two sets of Approve and Deny**: one on the row, one in the card inside it. The inner Approve is off until the patterns are acknowledged, the outer one is not, so the row offers a button that cannot do what it says. The server's code has a refusal for a missing acknowledgement (`strict_acknowledgement_incomplete`, `apps/api/src/services/approvals/strictAcknowledgement.ts`); I did not click the outer button to its end. Smallest repair: one set of buttons, the inner one. `apps/web/src/components/approvals/ApprovalsInbox.tsx:1969`. Size S.
5. **VM restore wizard after Start**: "VM restore started successfully." stands over the same page with "Start Full Restore" blue and focused; one more Enter starts a second restore, and there is no link to the running one. The review names the host `alder-ws-03`, the choice before it "Alder Desk 3". Size S. (Previews and the answer of the server mocked.)
6. **Policy page on a phone, strip "Applies to"** (360 px): "In use through 1 policy" is squeezed to 18 px, one word per line, and runs into "No devices you can see". Cause: `<div className="min-w-0 flex-1">` in `apps/web/src/components/configurationPolicies/AppliesToStrip.tsx` (after the heading). Repair, tried in the open page: `className="min-w-40 flex-1"`; the text then stands on one line and the rest moves to the next. Picture `dk_policy`. Size S.
7. **Dark mode: all native controls stay light.** The page never says `color-scheme: dark`, so every unticked tick box and radio button is a bright white square or circle, and the calendar sign in date fields is black on black and cannot be seen (Alert History of a device). Seen on most lists. Three admin components set it by hand, field by field. Repair, tried in the open page (the calendar sign is then white): in `apps/web/src/styles/globals.css`, first line of the block `.dark {` (line 34392): `color-scheme: dark;`. Look at the tick boxes that have their own colours afterwards. Pictures `dk_alerts`, `dk_scripts`, `dk_devalerts`, `cs`. Size S.
8. **Add or edit a PSA connection** (`/integrations#psa`): the heading "Edit PSA Connection" and its sentence stand without a card on the faded page, on top of the header line. Cause: `apps/web/src/components/psa/PsaConnectionsPage.tsx:608`, `className="max-h-[90vh] overflow-y-auto !border-0 !bg-transparent !shadow-none"`. The same class string stands in `apps/web/src/components/webhooks/WebhooksPage.tsx:710` (not opened by me). Repair, not tried: drop the three `!…` classes and give the window its own padding. Size S.
9. **Tool sources, "Add source"** (`/settings/tool-sources`): the window has no inner margin (fields touch its edge, the first label is cut at the top) and no visible heading. `apps/web/src/components/toolSources/ToolSourceForm.tsx:54`. Repair, not tried: `className="p-6"` and an `<h2>` with the title. Size S.
10. **Policy, Backup tab on a phone**: the switches "Skip application caches" and "Legal Hold" are squeezed to half their width (22 instead of 44 px) and the knob hangs over the edge, so on and off can hardly be told apart. `apps/web/src/components/configurationPolicies/featureTabs/backupTabPrimitives.tsx:32`. Repair, tried in the open page: `shrink-0` on the button (44 px again). Other tabs have a `ToggleRow` of their own (Maintenance, OneDrive, Remote access, Security); not measured. Pictures `s6nde-DE`, `s6nfr-FR`. In German "Benutzerdefinierte" also touches the edge of its button there. Size S.
11. **Policy, Backup tab**: the values that a new policy starts with contradict each other, so every new one shows "Daily retention is set to 7 days, shorter than the 30-day retention floor…" under its own defaults. The text also has a double dash ("not 7 -- expiry"). `BackupTab.tsx`. Size S.
12. **Backup profiles may have the same name** (`/backup#profiles`): a second "Walk profile" is accepted without a word, the list then shows two rows that cannot be told apart, and so does the choice in a policy. `keys-saving-buttons` step 7 expects a refusal; neither `apps/api/src/routes/backup/profiles.ts` nor an index knows such a rule. Repair: a case-insensitive check per owner that answers 409, and the sentence beside the name. Size S to M.
13. **Attach dialog, all organizations selected, "new"**: it opens on "this organization" with a red "Select an organization first." before anything was done. Proposed, not tried: start on "all organizations" when it is offered and no organization is selected. Same file. Size S.
14. **Delivery, all organizations selected**: the page says "Showing all organizations" and "2 of 2 channels", but lists only partner-wide channels, rules and policies. Those of single organizations are left out on purpose by the server (`apps/api/src/routes/alerts/deliveryRails.ts`), and the page does not say so. Size S.
15. **Alerts list, all organizations, 1280 px**: the fixed Actions column covers the last column; "Triggered" reads "TRIG" and "10m ago" reads "10m". Size S/M.
16. **Jobs, person who may only read**: every row offers "Move to Flows"; the dialog opens and has no button to start. Size S.
17. **"Your fleet is healthy"** stands on the dashboard beside "No monitor is watching these devices yet", and on Alerts while devices are offline. Size S.
18. **Run details, with output** (script runs and device runs): the button "Copy to clipboard" stands inside the button that opens and closes "Standard Output". The browser's console says "button cannot be a descendant of button", and a keyboard or a screen reader cannot tell the two apart. `apps/web/src/components/scripts/ExecutionDetails.tsx:95` and `:125`. Proposed, not tried: make the copy button a neighbour of the toggle, not its child. Size S.
19. **Script page, save refused** ("Choose an organization under “Available to”."): the focus falls to the page, the field far above is not marked, and the message at the lower right covers Save. `ScriptForm.tsx`. Size S.
20. **Alerts, row menu with an external PSA connected**: "Create ticket" still says "Create a linked ticket pre-filled from this alert" and stands on resolved alerts too, while the side panel already tells it right. `AlertList.tsx`, `AlertsPage.tsx`; the lines are in the handoff of `alert-delivery-and-monitors`. Size S.
21. **Attach dialog, order of the policies** (`/alerts/monitors`, "Attach to configuration policy…"): the inactive policy stands first or in the middle of the list, not last, because the list is read in the order of the last change. `apps/web/src/components/monitoring/DeployMonitorDialog.tsx:29`. Proposed, not tried: add `sort=status&order=asc` to the request. Size S.
22. **Organization settings with the header on "All organizations"** (`/settings/organizations/<id>`): the line on top says "This page shows one organization at a time — choose one to continue.", though the page shows that organization, complete and ready to edit. The record page of the same organization has the right sentence ("The header shows all organizations; this page shows …"). `apps/web/src/lib/routeScope.ts:65` calls it `org-required`. Size S.
23. **Policy, Save**: says "reaches no devices you can see" to an administrator who sees everything, when the policy is simply not assigned. Size S.
24. **Enable flow, the question**: "Pre-approval covers exactly the script and target shown here", but only the script is shown ("Step 2: Walk slow job run"), not the device. For a step with two fixed devices it says "The devices are chosen at run time, so this step cannot be pre-approved", though they are fixed in the document. Size S.
25. **Policy tabs, labels that belong to no field**: OneDrive Helper (Targeting, Group ID, Group name in `OneDriveHelperTab.tsx`; Composite library ID, Display name in `OneDriveLibraryPicker.tsx`), Backup (Frequency, the four retention counts, Weekly backup day, Immutability), Compliance (Rule Set Name, Check Interval; the button that deletes a rule has no name). A screen reader says only "edit". Size S.
26. **Ages stay English in every other language**: "Angefordert von Breeze AI · 33m ago" on Action approvals. `formatRelativeTime` in `apps/web/src/lib/utils.ts:98` has the English words built in ("Just now", "m ago", "h ago", "d ago"); by the imports it also feeds the notification center, the Fleet findings, the AI risk lists, CIS compliance and the Wisp panels (read in the code, not looked at). The right function exists: `formatLastSeen` in `apps/web/src/lib/formatTime.ts:64`. Repair, not tried: `formatRelativeTime = (d: Date) => formatLastSeen(d.toISOString())`; tests that expect the English text must follow. Picture `de_approvals`. Size S to M.
27. **German texts that are wrong, not only clumsy.** All in `apps/web/src/locales/de-DE/`:
    - `security.json:1121` "Top-Fahrer" (motorists) for "Top drivers" → "Wichtigste Ursachen"; `:1097` "Wiederholen Sie Signalbenutzer" (an order) for "Repeat-signal users" → "Benutzer mit wiederholten Signalen".
    - "Kunden-ID" and "Kundengeheimnis" (customer number, customer secret) for Client ID and Client secret, while the placeholder beside it says "Pax8-Client-ID": `integrations.json:380, 765, 842, 907, 910`, `settings.json:6756`, `toolSources.json:57`, `common.json:1403, 2133` → "Client-ID", "Client-Geheimnis".
    - "im Wert von" (worth) from a misread sentence: `integrations.json:477` → "Ein API-Schlüssel mit Geheimnis gilt für jede Huntress-Organisation unter diesem Partnerkonto."; `:905` last sentence → "Zum Speichern ist eine MFA-Bestätigung erforderlich."; `:1039` → "Eine Verwaltungs-URL und ein API-Token decken jeden SentinelOne-Standort unter diesem Partnerkonto ab."; `common.json:3143` → "Vor der Ausführung eine PAM-Genehmigung anfordern".
    - `integrations.json:1040` "Mein S1-Mieter" (lodger) → "Mein S1-Mandant".
    - The tab is called "Spielbücher", the page below it "Playbook-Geschichte".
    Of these, `settings.json`, `toolSources.json`, `common.json` and `integrations.json:477` were read in the files, not seen in the browser. Pictures `de_userrisk`, `de_pax8`, `de_s1`, `pbde`. Size S.
28. **English words in German pages**: ticket priorities "Urgent, High, Low" on `/settings/ticketing#priorities` (built in, `apps/web/src/components/tickets/ticketConfig.ts:183`; the sentence below the table speaks of "Dringend" and "Hoch"), status "New" on a ticket (the same file, line 171, holds English names too; whether the page takes the word from there I did not follow), "Ack" on alerts (`apps/web/src/locales/de-DE/alerts.json:223`), script category "Custom". Pictures `de_tpri`, `de_ticket`, `de_devalerts`. Size S.
29. **"Not connected" is a white mark on the dark page** (Pax8 and SentinelOne seen). Fixed light colours without a dark form: `border-slate-200 bg-slate-50 text-slate-600` in `apps/web/src/components/integrations/` `SecurityIntegration.tsx:110`, `HuntressIntegration.tsx:121, 190, 220`, `AccountingConnectionPanel.tsx:609`, `GoogleWorkspaceIntegration.tsx:282`, `M365Integration.tsx:331`, and in `Pax8Integration.tsx` near line 727 (only Pax8 and SentinelOne were opened in dark). Repair, not tried: `border-border bg-muted text-muted-foreground`, and `shrink-0 whitespace-nowrap`, because the mark also breaks into two lines. Pictures `dk_pax8`, `dk_s1`. Size S.
30. **Delivery, button "Add routing rule"**: on a phone its three lines run out of the button above and below; in German it does so at 1280 px too. `apps/web/src/components/alerts/delivery/RoutingSection.tsx:132` and `:138`. Repair, not tried: `flex flex-wrap items-start justify-between gap-3` on the row, `shrink-0 whitespace-nowrap` on the button. Pictures `dk_delivery`, `de_delivery`. Size S.
31. **Enrollment keys, the last key of the last page deleted** (`/settings/enrollment-keys`): while the page before is read, the list says "No keys are left on this page." and the pager "26–26 of 26"; nothing says that it loads. `apps/web/src/components/settings/EnrollmentKeyManager.tsx:696`. Size S.
32. **Run history of a job**: what happened on a device is only an icon without a name; the two buttons that open a run have no open/closed state and the second has no name; the message "Run cancelled." covers the filter. A run with one device still being stopped says "4 cancelled" of 5 and not that one is open. `AutomationRunHistory.tsx`. Size S.
33. **Webhooks, 1280 px**: the table cuts "Last Triggered" and hides Actions to the right; the marks wrap to two lines. The delivery history below is fine. Size S.
34. **LLM provider catalog on a phone**: the fixed Actions column covers the name and the status of the provider; other lists turn into cards at this width. `apps/web/src/components/admin/LlmProviderCatalog.tsx`. Webhooks also stays a table there and has to be pushed sideways. Pictures `adlp360`, `dk_webhooks`. Size S.
35. **Alerts, the boxes for severities with zero alerts** can hardly be read (contrast 1.9 in light, 2.3 in dark). `apps/web/src/components/alerts/AlertsSummary.tsx:146` and `:153`: `text-muted-foreground/50`. Repair, not tried: without `/50`. Size S.
36. **Dashboard on a phone, "Needs attention"** (375 px, German): the name of the alert is cut to "Patch Com…" on three rows, because the age and the menu keep their width; the three cannot be told apart. Repair, not tried: the age under the name. Picture `fwd`. Size S.
37. **Amber on amber**: "Acknowledge" in the side panel of an alert, the mark "Not applied" and the strip "Not applied to any device…" on policies have little contrast. Size S.
38. **Policy, head of every feature tab**: with a long description the icon box is squeezed and the text touches the mark "Not set". `FeatureTabShell.tsx:307`. Proposed, not tried: `shrink-0` on the icon box, a gap before the mark. Size S.
39. **Delivery, channel cards** (1280 px): a partner-wide channel with a longer name pushes the "Active" mark over the edge of the card and squeezes the icon and the name. `apps/web/src/components/alerts/NotificationChannelList.tsx`, from line 333. Size S.
40. **Script runs and Execute dialog**: a script without a category shows the heading "Category" over nothing (`ScriptExecutionsPage.tsx:311`, `ScriptExecutionModal.tsx:771`). Proposed, not tried: show "—" when it is empty. Size S.
41. **Policy, Monitors tab**: shows raw `Overrides: {"withinDays":365}`, raw kinds `disk_runway` and `time_sync`, and "medium" in lower case; the label "Attach a monitor" touches the button "Create monitor" (`MonitorsTab.tsx:348`). Size S.
42. **Flow run page**: while a pre-approved step runs it says "No approval needed", after it has ended "Pre-approved"; `get_device_details` stands raw beside "Run a script"; a step that waits for an approval shows "Output null". Size S.
43. **Software library** (`/software`), "Catalog | Deployments": plain buttons, no tab role, no selected state for a screen reader, the arrow keys do nothing. Other pages use the shared tabs. Size S.
44. **VM restore wizard, Continue loses the keyboard focus** on the steps "Target host" and "VM name", because the button is really `disabled` there (`apps/web/src/components/backup/VMRestoreWizard.tsx:1037`). On the other steps the focus stays. Repair, not tried: `aria-disabled` and a return in `nextStep`, as on Start. Size S.
45. **After a new backup profile is saved the keyboard focus is lost** (it falls to the page, the next Tab starts at "Skip to content"). `apps/web/src/components/backup/BackupProfilesTab.tsx`. Size S.
46. **Disconnect accounting** (`/integrations#accounting`): after the answer the keyboard focus falls to the page. Size S.
47. **Policies, "Clear filters" on the empty list** drops the keyboard focus to the page. Size S.
48. **Ctrl+O while a dialog is open** (seen on the run history of a job) opens the organization switcher behind the dialog. Size S.
49. **Messages at the lower right cover what the person needs next**: "Run of … started. View run" lies over the row menu, other messages over Save and Cancel of the script page. Size S.
50. **Deploy keys, the read after a revoke fails**: the red line with Retry stands at the top of the page, far above the list the person looks at. Size S.
51. **New job saved while the list has a filter**: the list comes back with the old search, so the new job is not in it; for a webhook job the address is only seen after opening it again. Size S.
52. **LLM provider catalog** (`/admin/llm-provider-catalog`): "Show revisions" and "Add revision" do not name their provider for a screen reader, List and Delist do. Title size and the blue of the button differ from the other admin pages. Size S.
53. **Snapshots, "Extend immutability"** asks "Make this snapshot immutable?" with the button "Make immutable", though it is immutable already and only the date moves. Size S.
54. **Third-party catalog**: severities are raw lower-case words ("moderate", "important"), in the list and in the form. Playbook history: "Triggered by: ai". Size S.
55. **Policy, Sensitive data tab**: "4workers" without a space (`SensitiveDataTab.tsx:390`). The same thing is "Data Discovery" in the rail, "sensitive data" in the text and "Sensitive Data" on its page. Size S.
56. **Built-in alerts**: the filter menu is headed "Legacy alert rules"; Severity can be filtered but is not a column (`BuiltInAlertRules.tsx`). Size S.
57. **Policy page opened by link to a feature**: the chosen feature is half cut at the lower edge of the rail. Size S.
58. **Escalation policy drawer**: what is typed into Name and "After (minutes)" has the grey of a placeholder; the list "Notify users (in-app)" has larger text and other tick boxes than "Notify" above it. Size S.
59. **Jobs**: one search word makes the filter box two rows high; the banner speaks of "Start shadow for all convertible". Patches, Compliance: a disabled "Export" without a reason beside "Export CSV". Size S.
60. **Job form, "Device Targeting (Optional)"**: the heading is centred over its left-aligned sentence, on a phone both are centred; all other headings stand left. `apps/web/src/components/automations/AutomationForm.tsx:930`. Proposed, not tried: `text-left` on the button. Size S.
61. **Job form still says "automation"**: "Create job", but "Describe what this automation does…", "Filter which devices this automation applies to", "This automation will only run when triggered manually", "Send a POST request to this URL to trigger the automation". Size S.
62. **Scripts list, 1280 px**: with the organization column, "Windows", "macOS" and "Linux" stand under each other, so each row is three lines high; "AI proposal" is cut in the filter bar. Size S.
63. **Messages about a deleted script** use two kinds of quotes: “Walk tool” while it is deleted, "Walk tool" afterwards. The row does not show that it is about to go. Size S.
64. **Flows and Jobs contradict each other**: the empty Flows page says "To run a script on a schedule, a job is simpler", the Jobs page says "Jobs are moving to Flows". Size S.
65. **German, enable a flow**: the question uses "Freigabe" and "Genehmigung" for the same thing. Patches does so too. Size S.

### Small things, without a number of their own

- "All orgs" beside "All organizations" (device groups, PSA, business hours), also in German.
- PSA with Autotask: the empty list of alert tickets speaks of ConnectWise. Revoking a deploy key says "0 waiting devices expired".
- Raw server text in sight: "MCP transport error: getaddrinfo ENOTFOUND …" on a tool source; `manage_services:restart` in the question "always allow".
- Device page, alerts: the heading breaks into two lines at 1280 px. Group card: "…" stands alone on a second line, in German too.
- Hyper-V without an answer from the host: two notices that say nearly the same, and the red message covers them. Cloud-to-cloud: the error of a save is shown twice.
- Snapshots: the file tree does not open along with the path. System page: long values are cut inside the word.
- "Beta" is amber on some pages and outlined on others.
- Custom fields in German: the two buttons of the head stand under each other in the middle of the line. Patches: the placeholder of the search is cut.
- Job page in German: once a red console line "Hydration failed because the server rendered text didn't match the client". Three more loads (in English) did not show it.

## Packages

No two packages touch the same source file. Only the language files (`apps/web/src/locales/*`) are shared: a package that needs a new sentence adds its own keys, and package 10 goes last.

1. **Jobs**: 1, 16, 32, 51, 59, 60, 61. `apps/api/src/routes/automations.ts`, `components/automations/*`. (Finding 59: only the part about jobs.)
2. **Approvals and flows**: 2, 3, 4, 24, 42, 64, 65. `components/approvals/*`, `ScriptProposalApprovalCard.tsx`, the flow pages and the texts of the server for them.
3. **Alerts, monitors, delivery**: 13, 14, 15, 20, 21, 30, 35, 39, 56, 58. `components/alerts/*`, `components/monitoring/*`.
4. **Policies**: 6, 10, 11, 23, 25, 37, 38, 41, 47, 55, 57. `components/configurationPolicies/*`. (Finding 37: "Acknowledge" on alerts belongs to package 3.)
5. **Scripts and runs**: 18, 19, 40, 62, 63. `components/scripts/*` without `ScriptProposalApprovalCard.tsx`.
6. **Backup**: 5, 12, 44, 45, 53. `components/backup/*`, `apps/api/src/routes/backup/profiles.ts`.
7. **Integrations and tool sources**: 8, 9, 29, 33, 46. `components/integrations/*`, `components/psa/*`, `components/webhooks/*`, `components/toolSources/*`.
8. **Settings, software, patches, admin**: 31, 34, 43, 50, 52, 54, and the part of 59 about Patches. `EnrollmentKeyManager.tsx`, the page of the unassigned devices, the software library, `components/admin/*`, `DevicePlaybookHistory.tsx`.
9. **Shared parts**: 7, 17, 22, 26, 36, 48, 49. `styles/globals.css`, `lib/utils.ts`, `lib/routeScope.ts`, the dashboard, the header, the messages.
10. **German texts**: 27, 28. `locales/de-DE/*`, `components/tickets/ticketConfig.ts`.

I would begin with 1, 2 and 9: small changes, and the ones a person meets every day.

## Single steps

- **alert-delivery-and-monitors**: 1–16 hold.
- **first-weeks-alerts-honest**: 1–6, 8, 9 hold. 7 does not hold in one part: the inactive policy is not last (finding 21); the note, the link and the message hold. 10 holds at 375 px in German: dashboard, alerts and dialog show the sentences whole (the coverage and the empty alert list were mocked for it).
- **jobs-rules-usage-lists**: 1–10 hold.
- **keys-alerts-and-monitors**: 1–10 hold, by keyboard only.
- **keys-saving-buttons**: 1–6, 8–13 hold. Mocked: 1 (previews and answer), 5, 6, 8 (refusal, Grant), 9 (Stripe), 10 (SentinelOne, Huntress, Pax8). In 6 the button is called "Run discovery". 7 does not hold: a second profile of the same name is accepted (finding 12).
- **one-run-list**: 1–7 hold.
- **playbook-and-job-form**: 1–10 hold. 11: German holds for the playbook row, the webhook job and the list of the catalog; by keyboard it was done only in part; a screen reader is not possible here.
- **policy-list-sort**: 1–8 hold.
- **policy-tabs-say-what-works**: 1–9 hold. 6 in German and French: both buttons stand whole beside each other at 1280 px. Provider immutability can only be chosen while the object lock is verified, so it was saved that way and the check taken back afterwards (SQL).
- **policy-tabs-true**: 1–8 hold.
- **questions-close**: 1–3, 5–14 hold. Mocked: the partial answer in 9, the mailboxes in 10, approve, Entra tenant and provisioning tokens in 11, QuickBooks in 13, the card in 14. In 12 the site policy was checked, and the ticket part. 4: the question closes as told, but the loading word does not hold (finding 31).
- **script-flow-patch-rest**: 1 (390, 1024 and 1280 px), 2, 3, 5–14 hold. 4 holds in German as far as seen; "permission missing" was not brought about. 15 not settled: leaving after Discard is a load inside the page, not one of the browser; Back during it goes to the page before without a second question, and stopping the load left an empty page while my delay was on. 16: the sentence for a person limited to organizations seen only at 1280 px. 17: the tab "Missing apps" is not released here, the rest holds.
- **scripts-and-runs-rest**: 1–5, 7, 8 hold (7, 8 mocked). 6 only from the run page.
- **scripts-jobs-runs**: 1–9 hold.
- **windows-guard-typed-text**: 1–10 hold. 6: readiness of the recipe and the answer to the start mocked, the preview was real; the page opens the task without a question. 7 (platform app and consent address) and 8 mocked. 11 needs Firefox and Safari, not possible here.

### Dark at 360 px and German at 1280 px

Opened, measured (page too wide, cut text, contrast, English words) and looked at, in the state in which the page opens: alerts, one alert, delivery, monitors, one monitor, alerts of a device, scripts, script page, new script, script proposal, jobs, new job, job, flows, flow, new flow, flow run, approvals, policies, policy page, patches with all five tabs, software inventory, software library, security trends, user risk, device groups, unassigned devices, users, enrollment keys, custom fields, API keys, tool sources, ticket priorities, ticket email, rates, portal settings, PSA, Pax8, webhooks, SentinelOne, four backup tabs and SQL Server, cloud-to-cloud, a ticket, a site, both admin catalogs. No page is wider than the screen. The window was 360 px wide and 1500 px high, to see more at once. Dialogs, drawers and the feature tabs of a policy were not opened again in these two rounds, except the backup tab and the attach dialog. The run history of one script opened as the library in dark, so it was not seen there, and was left out in German. New script in German was measured, not looked at.

## Not reached

- Huntress, EDR, Google Workspace, Microsoft 365 and accounting pages in dark and German.
- Pages with their lists empty or failing, in dark and German.
- The data was made with several small scripts (API first, SQL where no route exists), not joined into one script as asked; they stay on the machine and go with it. The screenshots stay there as well.

## How the stack was brought up

- The Docker daemon was not running and had to be started by hand.
- The three dev images were built with copies of the Dockerfiles kept outside the repository, because a build needs the network settings of the machine.
- `.env` made from `.env.example`. Beyond the secrets and image names it needs `FORCE_HTTPS=false`; otherwise the API stops at start with "PUBLIC_API_URL must use https:// when FORCE_HTTPS=true".
- `BREEZE_WT_CADDY_PORT=8480 pnpm wt-stack up --org-users` with a few feature flags added in `.env`. The web container had been made without `BREEZE_PREVIEW_FEATURES`, so `/c2c` answered 404 until the container was made anew (`up -d --no-deps --no-build web`).
- At the end the stack was taken down and the `.env` deleted.

Finished
