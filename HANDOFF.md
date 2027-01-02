## State

Finished

# Handoff: third walk in a real browser, security, administration, AI and the frame

Start: `fix/shared-parts-joined-55` at `bbdcfb5277`. Read only: no product code is changed, this file is the only one in the commit. Data is invented. Screenshots are not in the branch.

## Result per list

"In part" means: what could be followed held, and the rest is named in the list of single steps.

| List | Steps walked | Hold | Do not hold | In part | Not possible here |
| --- | --- | --- | --- | --- | --- |
| `audit-approvals-and-long-names` | 8 | 8 | 0 | 0 | 0 |
| `privileged-access-signers-and-words` | 6 | 3 | 2 | 1 | 0 |
| `administration-second-step` | 7 | 7 | 0 | 0 | 0 |
| `ring-texts-and-bright-places` | 9 | 8 | 0 | 1 | 0 |
| `security-pages-after-the-walk` | 6 | 6 | 0 | 0 | 0 |
| `menu-and-search-by-permission` | 10 | 10 | 0 | 0 | 0 |
| `access-requests-second-step` | 7 | 7 | 0 | 0 | 2 |
| `agents-and-tools-second-step` | 15 | 15 | 0 | 0 | 0 |
| `adding-devices-and-fleet` | 11 | 9 | 0 | 2 | 0 |
| `overviews-on-a-phone` | 15 | 15 | 0 | 0 | 0 |
| `keys-what-was-left` | 4 | 3 | 0 | 1 | 1 |
| **Together** | **98** | **91** | **2** | **5** | **3** |

Modes: every list once in English, light, 1280 x 800. The pages were then opened again dark at 360 x 740 and in German at 1280 px.

## Findings, worst for a person's day first

"Tried" means: the lines were put into a working copy, measured in the browser and taken back.

### 1. One long computer name pushes the status out of view (M)

**Where:** Privileged access (Overview, Requests, Audit), Backup > Hyper-V, Analytics > Capacity.

**What happens:** With a computer name of 49 letters and an organization name of 69, the columns that a person decides by lie right of the visible part. Nothing says that there is more. A person sees who asked only after scrolling sideways. Hyper-V at 1024 px: the status lies under "Manage".

| Page, width | Visible part ends at | Right edge before | Right edge after |
| --- | --- | --- | --- |
| Privileged access, Overview, 1280 | 1158 | Target 1638, Status 1870 | Target 1068, Status 1300 |
| Privileged access, Requests, 1280 | 1167 | Target 1267, Status 1625 | Flow 1146, Status 1358 |
| Privileged access, Audit, 1280 | 1256 | User 1550, Status 1922 | Target 1140, Status 1352 |
| Hyper-V, 1024 | about 880 (then "Manage") | Host 859, State 950 | Host 621, State 711 |
| Capacity, 768 | 719 | Device 580, Used 999 | Device 305, Used 724 |

**Lines (tried):**

- `pam/PamAuditTab.tsx:375` and `:378`, `pam/PamOverviewTab.tsx:395` and `:398`, `pam/PamRequestsTab.tsx:296`: the device cell ``className={`${tdClass} max-w-[200px] font-medium`}``, the organization cell ``className={`${tdClass} max-w-[180px] truncate`}``.
- `backup/HypervDashboard.tsx:620`: `cell: (vm) => <span className="block sm:max-w-48 2xl:max-w-80"><EntityLink … /></span>`
- `analytics/StorageRunway.tsx:265`: `<span className="block md:max-w-40 xl:max-w-72"><EntityLink … /></span>`

This is not the whole repair for Privileged access: at 1280 px the status is still out of view, at 1440 px it is in view. Not tried: in Audit, put the organization under the device as Requests does, and limit the user cell too.

**Proof:** `pam1-audit.png`, `meas-before-*.png`, `meas-after-*.png`, `fix-before-hyperv.png`, `fix-after-hyperv.png`, `fix-before-runway.png`, `fix-after-runway.png`.

### 2. On a phone seven tables hide what a person has to decide by (M)

**Where:** at 360 px: Privileged access (all four tabs), LLM provider catalog, AI models, and "Recent Activity" on the dashboard.

**What happens:** These pages draw a table where the other lists draw cards. Overview of Privileged access shows a device and "Revoke", without the user, the target and the time. Requests shows the time, a cut device and "Respond". Audit shows no status. In the provider catalog the names lie under the fixed buttons. In AI models "Offered" and "Edit" are out of view. On the dashboard the time is out of view.

**Repair (not tried):** the shared pattern `shared/ResponsiveTable.tsx`, which draws cards on a phone. Files: `pam/PamOverviewTab.tsx:379`, `pam/PamRequestsTab.tsx:270`, `pam/PamAuditTab.tsx:355`, `pam/PamRulesTab.tsx:493`, `admin/LlmProviderCatalog.tsx:649`, `admin/AiModels.tsx`, `dashboard/RecentActivity.tsx:114`.

**Proof:** `a-d-_pam_*-full.png`, `over-10-llm-provider-catalog-d360.png`, `over-10-ai-models-d360.png`, `aud-d-dash.png`.

### 3. Dark theme: the marks of CIS remediations can hardly be read (S)

**Where:** Security > CIS Benchmarks > Remediations. The same classes are in AI governance > Approvals and in the filters of "Applies to" of a configuration policy.

**What happens:** The text of the marks keeps its dark colour on a dark ground. A contrast of 4.5 is the usual minimum.

| Mark | Contrast before | After |
| --- | --- | --- |
| Cancelled | 1.4 | 9.9 |
| Pending, Pending approval | 1.8 | 8.6 |
| Failed, Rejected | 2.3 | 7.8 |
| Approved | 2.4 | 8.4 |

**Lines (tried):** `cisHardening/CisRemediationRow.tsx:36-49`: add the light text for dark to each entry, for example `cancelled: 'bg-gray-500/20 text-gray-700 dark:text-gray-300 border-gray-500/30'`, and so with amber, blue, sky, emerald and red.

The same addition belongs in `ai-risk/ApprovalHistoryFeed.tsx:30-64` and `configurationPolicies/AssignmentRoleOsFilters.tsx:166`. There the marks look too dark in the screenshots; the contrast was not measured.

**Proof:** `fix-before-cis.png`, `fix-after-cis.png`, `over-8b-d.png`, `ring-d-policy.png`.

### 4. Privileged access: the target of an AI request is a raw name, in English in every language (S)

**Where:** Overview, Requests, Audit, and the questions of Respond and Revoke.

**What happens:** The target reads `manage_services`. Without a tool name or a path it reads "AI tool action" or "Elevation", also in German. A person would expect "Dienste verwalten" ("Manage services").

**Lines (not tried):** `pam/types.ts:395-398`, `requestTarget`: give it `t`. Name the tool as Action approvals does, with `catalogToolLabel` from `settings/aiAgents/catalogLabels.ts`, and take the two fixed words from the locale files. It is called in `PamOverviewTab`, `PamRequestsTab`, `PamAuditTab`, `PamRespondModal`, `PamRevokeModal` and `pam/ui.tsx`.

### 5. German: three wrong texts (S)

| Key in `locales/de-DE/security.json` | Now | Should be |
| --- | --- | --- |
| line 1055, `repeatSignalUsers` (Security > User risk) | "Wiederholen Sie Signalbenutzer" (an order: "repeat signal users!") | "Benutzer mit wiederholten Signalen" |
| line 207, `filterTools` (AI governance) | "Filterwerkzeuge..." (tools for filtering) | "Werkzeuge filtern…" |
| lines 60 and 2738, `approvals` (AI governance) | "Zulassungen" (admissions) | "Genehmigungen", as in the rest of the page |

### 6. German: the next run of an agent has an English date (S)

**Where:** AI > Agents > an agent with a schedule.

**What happens:** "Nächster Lauf Jan 3, 2027, 2:00 AM (UTC)". The code takes the language of the browser, not the one of Breeze.

**Lines (tried, gives "Nächster Lauf 03.01.2027, 02:00 (UTC)"):** `settings/AiAgentSchedulesSection.tsx:189-193`:

```ts
at: formatDateTime(occurrence, { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' }),
```

### 7. Tool source: the choice of the tier is cut at its right edge (S)

**Where:** Settings > Tool sources > a source, at 1280 and 1024 px.

**What happens:** The box ends at 1131 px and the fixed switch beside it begins at 1078 px. The arrow of the box and the whole column of the flags lie under the switch, so the box does not look like a choice.

**Lines (tried):** `toolSources/DiscoveredToolsTable.tsx:287`: `className="h-8 min-w-0 w-36 max-w-full rounded-md border bg-background px-1.5 text-sm"`. At 1280 px the table then fits without scrolling (109 px too wide before). At 1024 px it is still 200 px too wide (365 before). Look at the longest text of a tier in each language.

**Proof:** `fix2-before-tier.png`, `fix2-after-tier.png`, `tools-l-table-1024.png`.

### 8. Server health on a phone: the status runs out of its card (S)

**Where:** Administration > System > Health, 360 px. The page is 9 px too wide and the mark "Unknown" ends outside the card.

**Lines (tried, 0 px too wide):** `admin/system/HealthTab.tsx:211`: `<div className="flex flex-wrap items-center gap-3">`.

Beside it, "Last run: in 0 minutes" stands for a run of some seconds ago. Line 99: `new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'second')` gives "now" (not tried).

### 9. AI governance > Denials: tools have English names in every language (S)

`ai-risk/RejectionDenialLog.tsx:248` uses `formatToolName`, which only takes the code name apart ("Manage Services"). The same call is in `ai-risk/ApprovalHistoryFeed.tsx:138` and `:271` and in `ai-risk/ToolExecutionAnalytics.tsx:70`. Use the names of the catalog, as in `approvals/approvalToolName.ts` (not tried).

### 10. Network checks at 1024 px: a long name gets about 60 px (S)

**Where:** Monitoring > Results. The name stands in one word per line and the row is about 160 px tall.

**Lines (not tried):** `monitors/networkCheckColumns.tsx:76`: give the button `min-w-40`. **Proof:** `adm-results-1024.png`.

### Small things, seen beside the steps

- SQL Server backup, German, 1280 px: the heading "Datenbanken" is cut by the column of the buttons.
- Analytics, German: two tiles are cut ("Sitzungen im Z…", "Gesamtzahl de…").
- `/fleet` on a phone: the title of a finding is cut. In German the heading says "Erkenntnisse" and the empty text says "Befunde".
- AI governance on a phone: the sign in the button for an organization shrinks (`shrink-0` is missing). The hint in the search of Denials is cut.
- LLM provider catalog, dark: "Add provider" has another blue than the other main buttons.
- Breeze AI for Office on a phone: "Organizations" stands beside the title of the policy and leaves it a narrow column of five lines.
- Audit trail: a request that has no name of its own is shown as its path ("Authenticator › Device › Webauthn › Options: submitted"). "Action intent: executed" stands beside "Failed".
- Convert window of the monitors: the code `no_rules` is shown as it is. Sensitive data: so are `bank_account` and `ssn`.
- Pax8 tab, German: the status is the word from Pax8 ("Active").
- The search window says "This customer only", the switcher says "organization".
- Tool source on a phone: the reason why "Test" cannot be pressed is only in the title of the button, which a finger cannot open.

### Private

One private note for the orchestrator: `apps/api/src/routes/pam.ts`

## Packages

No two packages touch the same file. Paths are under `apps/web/src/`.

| Package | Findings | Files | Size |
| --- | --- | --- | --- |
| A. Privileged access | 1 (its part), 2 (its part), 4 | `components/pam/*`, the locale files `security.json` for the new words, together with finding 5 | L |
| B. Administration and AI lists on a phone | 2 (the rest), 8, the blue button | `components/admin/LlmProviderCatalog.tsx`, `admin/AiModels.tsx`, `admin/system/HealthTab.tsx`, `dashboard/RecentActivity.tsx` | M |
| C. Names that push | 1 (the rest), 10 | `components/backup/HypervDashboard.tsx`, `analytics/StorageRunway.tsx`, `monitors/networkCheckColumns.tsx` | S |
| D. Marks in the dark, and tool names | 3, 9 | `components/cisHardening/CisRemediationRow.tsx`, `configurationPolicies/AssignmentRoleOsFilters.tsx`, `ai-risk/*` | S |
| E. Agents and tool sources | 6, 7 | `components/settings/AiAgentSchedulesSection.tsx`, `components/toolSources/DiscoveredToolsTable.tsx` | S |

Finding 5 goes with package A, because both change `locales/de-DE/security.json`.


## Single steps


**`audit-approvals-and-long-names`**

1. /audit, a phone of 375 px: open the filter, choose a person with a name of more than 30 … **holds** (walked at 360 px, not 375; the field ends at 334 px)
2. /audit in German: create a custom field, activate a contract, export the trail, sign in with a … **holds**
3. / in German: the activity card has the same words for the same rows. **holds** (on a phone the time is out of view, see finding 2)
4. /approvals: two or more patch requests of an agent in two organizations. Panel and headers say … **holds** (agent run and requests put in by SQL, virtual security key; one check approved three requests in two organizations)
5. /settings/api-keys with all organizations at 1280 px: one key with a 60-character name, one … **holds**
6. An organization's Pax8 tab, German, 1280 px: a product with a long name; the list is in the … **holds** (made-up answers)
7. QuickBooks mapping, German, 1280 px: a customer with a long name and a suggested match. **holds** (made-up answers)
8. Script authoring as a person of an organization: no request to /partner/ai/script-policy in … **holds**

**`privileged-access-signers-and-words`**

1. Signer group with a thumbprint. Needs a group made through the API with one plain name, one … **in part** (the window holds at 1280 px; not looked at on a phone)
2. Remove one object entry from that group and save. Only that entry is gone. **holds**
3. Audit at 1280 px with all organizations selected and real names. Needs decided requests of … **does not hold** (finding 1)
4. Each language. Needs requests in each status and flow. Go through Overview, Requests, Rules … **does not hold** (finding 4: statuses and flows are translated, the target of an AI request is not)
5. Rule switch on a slow connection. Needs one rule. Switch it: it looks dimmed until the answer … **holds**
6. Revoke. Needs one approved elevation that is still active. Revoke it, then try again with the … **holds** (refusal made up)

**`administration-second-step`**

1. As a partner administrator who is no platform administrator, open /admin/llm-provider-catalog, … **holds**
2. As the same person, open /admin/trust/act?token=made-up: the same view. Signed out: the … **holds**
3. As a platform administrator, press Ctrl+K and type "deprecated", then "server status": the … **holds**
4. On /register-partner with registration switched on: the two presses of point 4. (Seen.) **holds**
5. On /reset-password with a token, in French, Italian and Turkish: the sentence with the link … **holds**
6. As a platform administrator, /admin/trust-queue with a partner without an ASN (data: a partner … **holds**
7. /monitoring#results, /alerts/monitors, /ai-risk#denials at 1024 px with real names. (Seen with … **holds** (the long name of a check is squeezed, see finding 10)

**`ring-texts-and-bright-places`**

1. Patches, Update Rings, New Ring: read both help texts in your language. No data needed. The … **holds**
2. A configuration policy whose Patches tab names a ring: under the ring stand "Hold" and … **holds**
3. Integrations, Accounting, dark theme, a connected Xero demo company without defaults: the … **holds** (made-up answers)
4. The same with a Xero login that covers two companies: the time limit is readable. For the … **in part** (made-up answers; the time limit is readable, the expired state was not waited for)
5. Partner settings, Sender Addresses, a domain just removed: all words are readable, the badge … **holds** (made-up answers)
6. Partner settings, AI providers, a model with a name of 60 letters or more, at 360 px: the name … **holds** (made-up answers)
7. Scripts, Import bundle, 25 or more scripts, German or French, 360 px: the two buttons stand … **holds** (German and French at 360 px, 30 files)
8. Ticketing settings, Categories, German, a category with a default priority: "Hoch" in the row … **holds** (renamed, seen in the row and in the list, set back)
9. An AI agent of the kind "patch", the section Schedules without a schedule: "No schedules yet." **holds** (English, German, dark 360 px)

**`security-pages-after-the-walk`**

1. /security/cis-hardening, Remediations, on a phone, with a pending request, one that was … **holds** (the marks are hard to read in dark, see finding 3)
2. The same list at 1280 px, moved to the right: the device stays. Then Shift+Tab from Approve to … **holds**
3. /devices/time with more than 50 devices: tick on two pages, Refresh: the ticks stay. Move one … **holds**
4. /devices/time at 1280 px with an account that saved its columns earlier: old columns, until … **holds** (the older order was put in by SQL; Reset brings the new order, also after a reload)
5. /sensitive-data#findings with long paths in the same folder: hover shows the whole path; … **holds**
6. /security/user-risk with the API stopped, then started, then Retry: three numbers. **holds**

**`menu-and-search-by-permission`**

1. Integrations as a partner user with only catalog:read and not all organizations: the page … **holds**
2. The same person at /integrations#pax8: "Access denied", no request for Pax8, and the list … **holds**
3. Integrations as a person of an organization, without a hash: the page opens on PSA and the … **holds**
4. Integrations on a phone at a refused link: the select names the refused entry, and the first … **holds**
5. Reload Integrations as a full partner admin: how long the list is empty before the token … **holds** (heading after 0.14 s, list after 2.4 s on a development server)
6. AI governance at #denials, 375 px wide, with ai_sessions:read_all: the chosen tab is in view. … **holds**
7. Backup overview at 375 px with a long storage name in "Attention Needed": the sign keeps its … **holds**
8. Backup overview as a person with organizations:read but not backup:read: no link to the … **holds**
9. Search window after visits to Alerts with two different organizations: one "Alerts", no … **holds**
10. Monitors with network checks to convert, as a person without alerts:write: only "Review", and … **holds**

**`access-requests-second-step`**

1. Rules, one organization, a person with pam:manage_policy: choose "Auto-deny", open another … **holds**
2. The same with the switcher of the organizations and with a reload: the browser's own question. **holds**
3. The same choice, the API stopped, then Save: the line with Retry, Discard grey. Start the API, … **holds**
4. Rules, a person without pam:manage_policy, at least one rule: the line above the list, the … **holds**
5. Requests, two waiting requests, keyboard only: Respond, Deny, send. The focus goes to Respond … **holds**
6. Overview, two active elevations, keyboard only: Revoke both. **holds**
7. Rules, one rule, slow network: press the switch twice quickly. One request, and the focus … **holds**
8. A screen reader (NVDA or VoiceOver), Requests with rows, then the API stopped: after Retry in … **not possible here** (no screen reader; the alert text is written again after Retry)
9. A screen reader in the window of a signer group with two signers: the names of the fields and … **not possible here** (no screen reader; the fields and buttons carry the expected names)

**`agents-and-tools-second-step`**

1. Delete a source. A tool source with one tool. Choose another tier for the tool, do not save, … **holds**
2. Switch while saving. An enabled tool, a slow network. Choose a tier, press Save, Tab to the … **holds**
3. Acting alone. AI → Agents → New agent, a name, the mode for acting alone, Next. Expected: the … **holds**
4. Every kind taken. An organization with an agent of every kind. New agent, Next. Expected: the … **holds**
5. Severities. New agent, Alert triage, step What it does, no severity, Next. Expected: the focus … **holds**
6. Closing the flow. Cancel, Cancel with the discard question, and Create. Expected: the next Tab … **holds**
7. Test. A source with a tier 1 tool that is off and one that is on, and a source with the status … **holds** (on a phone the reason is only in the title of the button)
8. Two rows. Two tools and a second browser. Choose a tier for the first, change the same tool in … **holds**
9. Drawer. Edit an Alert triage, a Fleet designer and a Patching agent, at 360 px too. Expected: … **holds**
10. Phone. A tool source with a tool of each tier, 360 px, English and German, light and dark. … **holds**
11. Tools table. The same source at 1280 and 1024 px. Expected: switch and Test at the right edge … **holds** (the choice of the tier is cut, see finding 7)
12. Confirm tier. A source that was just discovered. Press "Confirm tier". Expected: "Review … **holds**
13. Run now. Two organizations, each with its own enabled patch agent, and "All organizations" … **holds** (request sent for the right row; the server answered "skipped", because agents were off at that moment)
14. Agents on a phone. The same page at 360 px. Expected: the buttons below the text, also in the … **holds**
15. Dates. A browser in English, Breeze in German, the list of tool sources. Expected: 13.10.2026. **holds**

**`adding-devices-and-fleet`**

1. Add device, a real device. Data: one organization with a site, one computer to enrol. Open … **in part** (enrolled a made-up computer through the API, no real agent)
2. /fleet as a person who may only read. Data: one open finding with a finished "restart a … **holds**
3. /fleet as an Org Admin. Data: none beyond the role. No yellow warning; Automations shows "—". **holds**
4. /fleet, Refresh by keyboard and screen reader. Data: at least one finding. One heading … **in part** (heading, arrow and focus hold; no screen reader)
5. Quarantined Devices. Data: two organizations, a quarantined device in each. Choose one … **holds**
6. AI task waiting for approval. Data: a service recovery task whose restart waits for approval. … **holds** (the waiting step was put in by SQL)
7. Policy > Patches > New ring. Data: a ring name that the server refuses. The message is in view … **holds** (refusal made up)
8. Action approvals, a script proposal. Data: a pending run_script request with at least one … **holds**
9. Fleet design, Apply. Data: two finished designs and a slow connection. Open Apply on the … **holds** (made-up answers)
10. Action approvals, Enter. Data: a pending critical request of a colleague, a person with an … **holds** (virtual security key)
11. Action approvals without a device. Data: the same request, a person without an approver … **holds**

**`overviews-on-a-phone`**

1. Analytics, tab Capacity, 768 px. Data: some disks that will be full soon. **holds** (made-up answers; with a long device name see finding 1)
2. Backup, SQL Server, 360 px, once without and once with an instance. Data: two protected … **holds** (made-up answers)
3. Backup, Hyper-V, 360 and 1024 px, German. Data: two hosts and one machine. **holds** (made-up answers; at 1024 px the status is covered when a host name is long, see finding 1)
4. Backup, recovery, 360 px. Data: a token just created, so that the command buttons are there, … **holds** (made-up answers)
5. Security, a device with a replaced recovery key, light and dark: the row and "Reveal" look … **holds**
6. New report, type that allows a copy for each customer, 360 px, German. Data: several … **holds**
7. Admin, System, Connections, 360 px, German. Data: a source that fails. **holds**
8. AI Governance, approvals, 360 px, German and Turkish. **holds**
9. Sign-in, 360 px, German and Turkish, with the contact addresses for abuse and security set, so … **holds**
10. LLM catalog, kill switch and AI models, dark. Data: one listed and one delisted provider, a … **holds** (the switched-off state was made up)
11. A configuration policy, 360, 640, 768 and 1280 px. Data: three targets with filters for role … **holds**
12. Scripts, Export, 360 and 390 px, German. Data: 200 scripts, all ticked; then more than 200. **holds**
13. LLM catalog, Add revision, 360 and 1280 px, German: fill the prices, each keeps its name. **holds**
14. An active policy that applies to nothing, light mode, once as a person who may edit and once … **holds**
15. Security overview, 1280 px, German and English: "Admin Account Audit". Whether the long word … **holds**

**`keys-what-was-left`**

1. S1, S17 with a real screen reader. Settings > Ticketing > Email: choose another option under … **in part** (focus, messages and "nothing is sent" hold; no screen reader)
2. S20 against the real server. Settings > Ticketing > Email, a connected Microsoft 365 mailbox: … **not possible here** (needs a connected Microsoft 365 mailbox)
3. L15 with a real role. A partner role with organizations:read and without organizations:write: … **holds**
4. WB17 with a long contract. Open /contracts/<id>#signed-agreements for a contract with many … **holds**
5. U1 in the other languages. Patches > Update rings > New ring, for example in German and … **holds** (German and French at 360 px)

## Not reached

- Anything that needs a real screen reader, a real agent on a computer, a real mailbox, Pax8, QuickBooks, Xero, Stripe or a model. Where "made-up answers" stands, the browser got an invented answer, so the page was seen and not the server behind it.
- The window of a signer group on a phone, and the expired state of a Xero login.
- The new text of the Stripe card (SB26): not opened.
- `docs/agents/ui-coherence.md` and `apps/web/DESIGN.md` were read in parts, not from end to end.

## Bringing the stack up, where the documents did not fit

- `.env.example` has `FORCE_HTTPS=true`. With it the API of the local stack refuses to start. It has to be `false`.
- The API needs about a minute after a restart and answers 502 meanwhile. The first page takes about 50 seconds.
- Pages of these lists are empty until switches are set in `.env`: `TOOL_SOURCES_ENABLED`, `TOOL_SOURCES_ALLOW_PRIVATE_EGRESS`, `CLIENT_AI_ENTRA_CLIENT_ID`, `BREEZE_AI_AGENTS_ENABLED`, `AI_OPERATOR_TASKS_ENABLED`, `AI_OPERATOR_RECIPE_SERVICE_RECOVERY_ENABLED`, `BREEZE_PREVIEW_FEATURES=c2c_backup`, `PUBLIC_ABUSE_CONTACT`, `PUBLIC_SECURITY_CONTACT`.
- Breeze AI for Office needs `partners.ai_for_office_enabled`, which no page of a partner sets.
- A browser that stays signed in keeps the saved columns of its account. To test columns put in by SQL, sign in again.
- The images were built beforehand, and the YARA check of the build could not be used.

