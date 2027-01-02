## State

Finished. Walked on version 36 (`aca5a18af0`). No product file is changed; every repair marked "tried" was made in the running copy, looked at, and taken back.

How to read this: "holds" means the step was followed to its end and the page showed what the list promises. "Partly" means that a named part was not followed. Screenshot names are files on the machine of the walk; they are not handed over.

## The lists

First pass: light, English, 1280x800.

| List | Steps | Hold | Do not hold | Partly | Not possible here |
|---|---|---|---|---|---|
| integration-cards-true | 11 | 9 | 1 (step 7) | 1 (step 11) | 0 |
| keys-integrations | 9 | 8 | 0 | 1 (step 5) | 0 |
| integrations-one-home | 5 | 5 | 0 | 0 | 0 |
| keys-and-requests-lists | 10 | 10 | 0 | 0 | 0 |
| keys-last-settings-forms | 10 | 8 | 0 | 2 (steps 6, 9) | 0 |
| settings-lists-from-the-server | 7 | 7 | 0 | 0 | 0 |
| settings-in-force | 11 | 10 | 0 | 1 (step 5) | 0 |
| settings-faults-rest | 14 | 12 | 1 (step 1) | 1 (step 8) | 0 |
| settings-tables-sort, first part | 9 | 8 | 1 (step 4, at 1024) | 0 | 0 |
| settings-tables-sort, second part | 4 | 3 | 1 (step 2, at 1024) | 0 | 0 |
| agents-script-authoring-and-branding | 9 | 9 | 0 | 0 | 0 |
| ai-for-office-setup | 8 | 4 | 3 (steps 2, 6, 7) | 0 | 1 (step 8) |
| tool-sources-and-connections | 9 | 7 | 1 (step 9) | 1 (step 3) | 0 |
| trust-page-provider-keeps-changes | 17 | 16 | 0 | 1 (step 11) | 0 |
| **Together** | **133** | **116** | **8** | **8** | **1** |

Second pass: 58 pages of these lists in dark at 360x740, and the same 58 in German at 1280. It was a look at each page as it opens, not a second walk of the steps.

## Findings, worst first

Paths start at `apps/web/src/components/` unless another root is given. Size: S under an hour, M half a day, L more.

### 1. One tool with a long name, and a tool source never gets any tool (S)
- **Where:** Settings, Tool Sources, a new source whose server offers one tool with a name over 64 characters.
- **Happens:** "Looking for tools…", then "Not finished yet.". The source stays "Active", and nothing says what is wrong. "Look again" ends the same way. The good tools of the same server do not arrive either.
- **Expected:** the good tools arrive, the long one is named as left out.
- **Proof:** the worker fails with "value too long" (22001). The run knows that the name does not fit, and inserts the row all the same into columns of 64 characters.
- **Files:** `apps/api/src/services/toolSources/discovery.ts:~300`, columns in `apps/api/src/db/schema/toolSources.ts:106`.
- **Repair (tried, works; the page then lists the tool under "Skipped operations" with the reason):** in the loop, at the end of `if (!addressable) { … }`:
  ```ts
  if (tool.name.length > 64 || qualifiedToolName(source.slug, tool.name).length > QUALIFIED_TOOL_NAME_MAX) continue;
  ```

### 2. AI agents: "Run now" in the row of one organization starts the run of another (S)
- **Where:** Settings, AI agents, organization A in the header, the row of a patch agent that belongs to organization B.
- **Happens:** the run is started for A. With "All organizations" in the header the button is locked, although the row names its organization.
- **Expected:** the button in B's row starts B's run.
- **Files:** `settings/AiAgentsPage.tsx:573`.
- **Repair (tried: with "All organizations" in the header the buttons of such rows can be used; the run itself was not started again):**
  ```ts
  const orgId = agent.orgId ?? (orgScope.scope === 'org' ? orgScope.orgId : null);
  ```

### 3. Integrations: typed credentials are lost without a question (M)
- **Where:** `/integrations`, Huntress (list integration-cards-true, step 7) and the Google Workspace card; seen twice, the second time in a fresh browser.
- **Happens:** type a key, choose another organization in the header: the fields are empty, nobody asked. Another tab of Integrations does the same with a typed key and with an unsaved mapping.
- **Expected:** the key stays (Huntress belongs to the partner, not to the organization), or the page asks.
- **Cause:** the switch does ask (`apps/web/src/lib/orgSwitch.ts:132`), but only forms that register are known to it. On these pages only `integrations/MappingOrgField.tsx:41` does.
- **Files:** `integrations/IntegrationsPage.tsx`, the forms of Huntress, SentinelOne, EDR, Backup, Google, Microsoft 365, UniFi and Pax8. That the other six lose their text too is read from the code, not tried one by one.
- **Repair (not tried):** in `IntegrationsPage`, `useUnsavedForms({ view: tab, viewOf })` with `UnsavedFormsContext.Provider` around the tabs; in each form `useUnsavedForm(dirty)` (`settings/unsavedForms.tsx`).

### 4. Organization switcher: type a name, press Enter, nothing happens (S)
- **Happens:** Enter in the search field does nothing. Arrow down then goes to "All organizations", not to the match, so name, Arrow down, Enter leaves the organization instead of entering it. Seen twice.
- **Files:** `layout/OrgSwitcher.tsx:184` and the search field at `:397`.
- **Repair (tried, both ways work):**
  ```tsx
  onKeyDown={(e) => {
    if (e.key !== 'Enter' || !query.trim() || !visibleOrgs[0]) return;
    e.preventDefault();
    void applyContext(visibleOrgs[0].id);
  }}
  // line 184
  (e.key === 'ArrowDown' ? (searchRef.current?.value.trim() && items.find((b) => b.dataset.orgId)) || items[0] : items[items.length - 1])?.focus();
  ```
  Pass the same second argument (`recordStayDestination(…)`) as the row at `:281`, so that a record page behaves the same.

### 5. A tool of risk tier 3 cannot be allowed as it stands (S)
- **Where:** a tool source, a new tool: "Review needed", tier select on "Tier 3", switch and box locked.
- **Happens:** the switch opens only after the tier was "set". The select already shows Tier 3, and choosing the same entry again changes nothing. The only way is another tier first, then back. The reason stands only in a tooltip, and the locked box looks usable.
- **Files:** `toolSources/DiscoveredToolsTable.tsx:166–199`, a new text in `apps/web/src/locales/*/toolSources.json`.
- **Repair (not tried; the server takes the same tier and clears the flag):** beside the select
  ```tsx
  {tool.reviewNeeded && canChange && <button type="button" onClick={() => void patch(tool, { tier: tool.tier })}>{t('tools.confirmTier')}</button>}
  ```

### 6. Lists whose actions are out of view (M)
A person at 1280 or 1024 does not see that there are buttons; on a phone these lists are cut tables where the other lists are cards.

| List | Seen at | File |
|---|---|---|
| Webhooks: "Last triggered" cut, test, edit and delete out of view | 1280, 360 | `webhooks/WebhookList.tsx:217` |
| Huntress mapping: status cut | 1280 | `integrations/HuntressIntegration.tsx:1362` (`min-w-[820px]`) |
| SentinelOne mapping: status cut | 1280 | `integrations/SecurityIntegration.tsx:989` (`min-w-[720px]`) |
| EDR mapping | 1280 | `integrations/EdrTenantMapping.tsx:247` (`min-w-[820px]`) |
| Backup customers | 1024 | `integrations/BackupProviderCustomerMapping.tsx:304` (`min-w-[720px]`) |
| Contacts of an organization: Actions out of view | 1024, 360 | `settings/ContactsCard.tsx:967` |
| Organization domains: status badge cut in its pill, columns under the actions | 1024, 360 | `settings/orgDomains/OrgDomainsTab.tsx:248, 261, 298` |
| Tools of a source: switch and actions out of view, with a long name also in English | 1280 | `toolSources/DiscoveredToolsTable.tsx:285` |

- **Repair (not tried):** `ResponsiveTable` with `DataCard`, as API keys and Users do; the actions in a cell with `sticky right-0 bg-card`; `break-all` on the tool name.

### 7. Phone: an organization's General tab runs out of the page (S)
- **Where:** organization settings, General, at 360: "Save" beside the name and the type is cut, the copy button of the ID stands at the edge. Shot `before_o_gen`.
- **File:** `settings/OrgSettingsPage.tsx:980`.
- **Repair (tried, fits):** `grid grid-cols-[minmax(0,1fr)] gap-4 … sm:grid-cols-2`.

### 8. Phone: the switch of a tool runs out of its card (S)
- List tool-sources-and-connections, step 9. At 375 and 360 the tier select takes the whole width.
- **File:** `toolSources/DiscoveredToolsTable.tsx:169` and `:~358`.
- **Repair (tried, fits):** `min-w-0 max-w-full` on the select, `flex flex-wrap` on the row.

### 9. AI for Office on a phone: tabs and steps are cut (S)
- List ai-for-office-setup, steps 2 and 7. The tab "Office add-in usage" breaks into four lines and "Templates" runs off the page at 360. In the setup window the four steps are cut at 375 (German 477 px in 341, Turkish 373).
- **Files:** `clientAi/AiForOfficePage.tsx:133–143`, `clientAi/OrgsTab.tsx:453–461`.
- **Repair (tried, both fit; the last tabs are then reached by scrolling the strip):** `overflow-x-auto` on the `nav`, `whitespace-nowrap` on the tab; `flex-wrap` on the row of steps, `whitespace-nowrap` on the step.

### 10. Setup window: after "Retry" the focus goes to the window (S)
- List ai-for-office-setup, step 6. With the keyboard, "Retry" in the last step: the focus is on the whole window while it loads, after a failure and after success. A person has to Tab from the top again. Any `StateRegion` in a `Dialog` should do the same; only this one was tried.
- **Cause:** the dialog takes back lost focus first (`shared/overlayFocus.ts`, `recover`). The region sees focus outside itself and gives up (`shared/states/StateRegion.tsx:58` and `movedOn`).
- **Repair (tried: after a failure the focus is on "Retry", after success on the group "Files of the add-ins"):**
  ```ts
  if (!active || active === document.body || active === region || active.contains(region)) {
  // movedOn
  const to = event.target as Node;
  if (event.type === 'focusin' && to.contains(region)) { follow(); return; }
  if (!region.contains(to)) stop();
  ```
  Changing the condition alone does not help; that was tried too. The tests of the shared parts were not run with it.

### 11. Dark: status badges and notices of Integrations stay white (M)
- A white or cream box in a dark page: badges "Error", "Connected", "Not connected", "Active", "Credentials rejected", the red error boxes, the notice "Use a key that can see every site" of UniFi, the permission notice of Microsoft 365. Shots `dark_i_uni`, `dark_i_pax`, `dark_i_hun`, `dark_i_s1`, `dark_i_bak`.
- **Files and lines with a light-only `bg-…-50`:** `integrations/HuntressIntegration.tsx` 120 121 190 198 205 213 220 857 991 1123 1190 1272 1278; `SecurityIntegration.tsx` 110 121 128 136 143 677 868 943 951 1013; `UnifiIntegration.tsx` 150 158 166 174 184 193; `Pax8Integration.tsx` 709 717 724; `GoogleWorkspaceIntegration.tsx` 278 282; `M365Integration.tsx` 327 331 557; `BackupProviderConnectionCard.tsx` 293; `BackupProvidersIntegration.tsx` 272; `EdrProvidersIntegration.tsx` 354; `AccountingConnectionPanel.tsx` 586 593 601 609 628; `AccountingCustomerImport.tsx` 304. Accounting was not seen connected.
- **Repair (not tried):** the tokens that `apps/web/DESIGN.md:310` asks for: `border-success/40 bg-success/10 text-success-ink` and the same for warning and destructive, or `badgeClass`.

### 12. A reader meets errors, empty tabs and the same sentence up to four times (M)
- List settings-faults-rest, step 1, as a person with `organizations:read` only, in an organization's settings.
- **Happens:** Pax8, Event Logs, Audit Retention and Remote Access show "Permission denied" with a "Retry" that cannot help; the Extensions tab is empty; "You can view these settings but not change them." stands two to four times on a page; the form for portal sign-in can be filled in, and only the save is refused.
- **Expected:** every tab can be read, one sentence says that nothing can be changed.
- **Files:** `settings/portalAccess/PortalAccessPolicyForm.tsx:130` (`view.canEdit` does not ask for the right to change), `settings/OrgSettingsPage.tsx`, the text in `apps/web/src/locales/en/settings.json:7403`.
- **Repair (not tried):** hand `mayChangeOrg` of the page to the form; hide a tab that the person may not read, as the page does with others; keep the sentence of the page and drop those of the cards.

### 13. An organization's own user who opens the settings page gets a wrong error (S)
- `settings/OrgSettingsPage.tsx`, `apps/web/src/locales/en/settings.json:7539`: "Failed to fetch organization details", "Try again". The answer is 403, so trying again never helps. Say that this page is for the provider's team, without the button.

### 14. Under "All organizations" an organization's settings say "choose one to continue" (S)
- The page shows one organization completely, and above it stands "This page shows one organization at a time — choose one to continue."
- **File:** `layout/ContextScopeLine.tsx:86`. **Repair (not tried):** not for a path that names its organization (`/settings/organizations/<id>`), or show that name.

### 15. New agent: "This organization only" can be chosen with no organization (S)
- With "All organizations" in the header the choice is open and leads to a refusal at the end.
- **File:** `settings/aiAgents/steps/PurposeStep.tsx:168`. **Repair (tried, the choice is locked):** `disabled={!orgId}`, with a line beside it that says to choose an organization first (new text).

### 16. Trust Center tab: status of the controls is English in every language (S)
- German page, English pills "Not met", "Not assessed". The translations exist and the public page uses them.
- **File:** `trustCenter/trustCenterPill.ts:9`. **Repair (not tried):** `label: trustCopyFor(locale).statuses[status]`, the locale handed in from `TrustControlsSection.tsx:210`.

### 17. German: "impersonated" is "gefälscht" (S)
- The Google card asks for the "E-Mail des Superadministrators (gefälscht)", that is, a forged address. `apps/web/src/locales/de-DE/integrations.json:390`: "(in dessen Namen gehandelt wird)". The French "usurpé d'identité" (stolen identity) in the same key has the same fault.

### 18. Two windows without a visible title (S)
- "Add source" has no title and its fields touch the edge: `toolSources/ToolSourceForm.tsx:54`. **Repair (tried, good):** `className="max-h-[90vh] overflow-y-auto p-6"` on the `Dialog` and `<h2 className="mb-4 text-lg font-semibold">{title}</h2>` as its first child.
- "Publish" of the trust page has no title: `trustCenter/TrustPublishDialog.tsx:94`, `<h2>{tr('publish.title')}</h2>` (not tried).

### 19. Google: the hint in the empty key field is blurred (S)
- `integrations/GoogleWorkspaceIntegration.tsx:449`. **Repair (tried; a typed key is still blurred):** `showKey || !serviceAccountKey ? "" : "blur-[3px] focus:blur-0"`.

### 20. Organization settings at 1280: fields too narrow for their text (S)
- Branding shows only the end of a colour code ("d4ed8" of "#1d4ed8"), the field has 39 px: `settings/OrgBrandingEditor.tsx:404`. **Repair (tried, 214 px):** `grid-cols-[repeat(auto-fit,minmax(13rem,1fr))]` in place of `md:grid-cols-2`.
- Security cuts "Not set" to "Not se", in German to "Nicht f": `settings/OrgSecuritySettings.tsx:168`. The same repair with `9rem` in place of `md:grid-cols-3` (not tried).

### 21. AI for Office: a switch of the provider is reported as a missing server setting (M)
- With AI for Office off for the provider, the page blames `CLIENT_AI_ENTRA_CLIENT_ID`. A person looks for the fault on the server.
- **Files:** `clientAi/OrgsTab.tsx:~211–228`, `apps/api/src/routes/clientAi/admin.ts:67–95` (one 404 for two causes). **Repair (not tried):** a `code` in each answer, a sentence for each.

### 22. Raw browser text "Failed to fetch" (S)
- UniFi and an organization's Event Logs show it after a lost connection. `integrations/unifi/useUnifiIntegration.ts:227`, `settings/OrgEventLogSettings.tsx:124, 182`. **Repair (not tried):** use the fallback text when the error is a `TypeError`.

### 23. Event Logs: the same address is refused in one place and saved in the other (S)
- An address that cannot be resolved is refused in the organization's form (`apps/api/src/routes/agents/mtls.ts:172–199`) and saved in the partner's form without a word (`apps/api/src/routes/orgs.ts:851–854, 1583 ff.`). **Repair (not tried):** the same check on the partner's save.

### 24. Huntress: the secret fields have no name for a screen reader (S)
- `integrations/HuntressIntegration.tsx:1525`: the `label` belongs to no field. **Repair (not tried):** `const id = useId()`, `htmlFor={id}` on the label, `id={id}` on the input.

### 25. Trust tab: after "Try again" the focus is lost (S)
- Found beside step 6. `trustCenter/TrustCenterTab.tsx:105–113`. Keyboard only: one starts again at the top of the page. Use the shared `StateRegion`.

### 26. Smaller things
- Contacts, filters: the label touches its select. `settings/ContactsCard.tsx:679, 699`: the `mt-1` shows that the label should stand above, so `block` on the `span`. (S)
- AI tab of an organization: fourteen cards of model defaults stand before the budget the tab is named for; "Default (Per Step (default))"; "Don't fail over … Not allowed by the partner" is hard to understand. (M)
- A reader sees "Add contact" and "Add in Billing settings" on an organization's record: `organizations/record/OrgRecordHeader.tsx:235–264`. (S)
- Agent limits: the label "Max fleet share per day (%)" breaks, and the fields no longer stand in one line: `settings/aiAgents/steps/SafetyStep.tsx:225`, `items-end`. (S)
- AI agents on a phone: with three buttons in a row the organization's name runs under "Runs": `settings/AiAgentsPage.tsx:848 ff.`, let the buttons wrap. (S)
- AI for Office, Usage, on a phone: the table is cut, and so is its sentence "No usage recorded in t…". (S)
- Users: the ring of the marked row is cut by the fixed cells; at 1024 "Last login" stands under the actions. (S)
- UniFi on a phone: the text of the switch "Cloud (Site Manager API key)" is higher than its pill. (S)
- PSA: "halo" in small letters without a logo; a connection whose sign-in was refused still says "Active". (S)
- Trust Center: the counter of the introduction counts markup ("Hello from us" is 20) and always writes English numbers: `trustCenter/TrustContentSection.tsx:217`. (S)
- "(⌘O)" stands on the switcher on every system: `apps/web/src/locales/*/common.json` (English line 1067). (S)
- Microsoft 365: a removed connection shows "Approve new permissions" beside "Connect tenant", two main buttons. My own data had an old permission version; weigh it. (S)

## Packages

No two packages touch the same file.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Integrations | 3, 6 (Huntress, SentinelOne, EDR, Backup, Webhooks), 11, 17, 19, 22 (UniFi), 24, and UniFi, PSA, Microsoft 365 of 26 | `integrations/**`, `webhooks/**`, `psa/**`, `locales/*/integrations.json` | L; may be cut into A1 (3) and A2 (the rest) only one after the other |
| B. Tool sources | 1, 5, 6 (tools), 8, 18 (Add source) | `toolSources/**`, `locales/*/toolSources.json`, `apps/api/src/services/toolSources/discovery.ts` | M |
| C. Header | 4, 14, and "(⌘O)" of 26 | `layout/OrgSwitcher.tsx`, `layout/ContextScopeLine.tsx`, `locales/*/common.json` | S |
| D. AI for Office | 9, 21, and Usage of 26 | `clientAi/**`, `apps/api/src/routes/clientAi/admin.ts`, `locales/*/ai.json` | M |
| E. Shared focus | 10 | `shared/states/StateRegion.tsx` | S |
| F. Trust Center | 16, 18 (Publish), 25, and the counter of 26 | `trustCenter/**` | S |
| G. Settings and AI agents | 2, 6 (Contacts, Domains), 7, 12, 13, 15, 20, 22 (Event Logs), 23, and the other points of 26 | `settings/**`, `organizations/record/OrgRecordHeader.tsx`, `locales/*/settings.json`, `apps/api/src/routes/orgs.ts`, `apps/api/src/routes/agents/mtls.ts` | L; 2 and 15 first |

Order: B1 (finding 1), then G2 (finding 2), then C, then the rest.

## The steps one by one

Light, English, 1280x800, unless a line says more. "Made-up answer" means that the browser was given an answer in place of the server's.

**integration-cards-true**
1. Holds: the question names both organizations, and the focus comes back.
2. Holds: Unmap asks, Cancel changes nothing.
3. Holds: saves at once, with a toast.
4. Holds for SentinelOne and Pax8.
5. Holds with two browsers: asks again with the present organization.
6. Holds: error with Retry, no form, no "Not connected" (request blocked).
7. Does not hold: the typed key is gone (finding 3).
8. Holds: no error about numbers.
9. Holds: the link opens the Huntress tab.
10. Holds: reached with Tab, opened with Enter.
11. Partly: seen at 1280 and 360; the tables are cut (finding 6). Not looked at in 390 and 1024.

**keys-integrations**
1. Holds: the arrows change the draft, nothing is saved.
2. Holds: the focus ends on the list of the row.
3. Holds: the focus is on the next row.
4. Holds for SentinelOne.
5. Partly: "Not saved" stands once in the live region; no real screen reader here.
6. Holds at 360: Save and Discard are reached by scrolling the table.
7. Holds: asks once, Stay keeps the draft.
8. Holds: one header goes, the window stays.
9. Holds.

**integrations-one-home**
1. Holds.
2. Holds.
3. Holds.
4. Holds: the right help articles.
5. Holds for all four sentences (made-up answers of the provider).

**keys-and-requests-lists**
1. Holds.
2. Holds.
3. Holds.
4. Holds.
5. Holds.
6. Holds with more than 500 keys.
7. Holds.
8. Holds, also at 390.
9. Holds (request blocked).
10. Holds (request blocked).

**keys-last-settings-forms**
1. Holds.
2. Holds, tried with 20 days in place of 90.
3. Holds.
4. Holds.
5. Holds.
6. Partly: names and live text read from the page, no real screen reader.
7. Holds at 375.
8. Holds.
9. Partly: every field has a name; no real screen reader.
10. Holds.

**settings-lists-from-the-server**
1. Holds.
2. Holds.
3. Holds.
4. Holds.
5. Holds (made-up answer with `truncated: true`).
6. Holds.
7. Holds, light and dark.

**settings-in-force**
1. Holds.
2. Holds.
3. Holds (request blocked).
4. Holds.
5. Partly: holds for the provider's person; a user of the organization cannot open the page (403, finding 13).
6. Holds.
7. Holds.
8. Holds (request blocked).
9. Holds.
10. Holds.
11. Holds at 390, 1024 and 1280.

**settings-faults-rest** (the head of the list asks for 390 and 1024 too; not done, seen at 1280 and, as pages, at 360)
1. Does not hold (finding 12).
2. Holds (request blocked).
3. Holds.
4. Holds.
5. Holds.
6. Holds (made-up rows for the sentence about the cut).
7. Holds.
8. Partly: pages hold; Back from another page to the tab was not tried.
9. Holds (made-up clients).
10. Holds (made-up connection).
11. Holds.
12. Holds.
13. Holds (made-up tunnels).
14. Holds.

**settings-tables-sort, first part** (390, 1024, 1280)
1. Holds.
2. Holds.
3. Holds.
4. Does not hold at 1024: the actions are out of view (finding 6). Who may do what holds.
5. Holds; the cut columns of Domains are in finding 6.
6. Holds.
7. Holds (made-up rows).
8. Holds.
9. Holds (made-up answers for Accounting).

**settings-tables-sort, second part** (390, 1024, 1280)
1. Holds.
2. Does not hold at 1024: sorting, ticks and notes hold, the actions are out of view (finding 6).
3. Holds.
4. Holds.

**agents-script-authoring-and-branding** (the head of the list asks for 390 and 1024 too; not done, seen at 1280 and, as pages, at 360)
1. Holds.
2. Holds.
3. Holds.
4. Holds.
5. Holds, with an organization chosen (without one see finding 15).
6. Holds.
7. Holds, also in German and Turkish.
8. Holds.
9. Holds.

**ai-for-office-setup**
1. Holds.
2. Does not hold: rows, addresses and Done are right at 375, the steps are cut (finding 9).
3. Holds (made-up answer).
4. Holds (made-up answer).
5. Holds.
6. Does not hold: names are right, the focus goes to the window (finding 10). Seen three times.
7. Does not hold: the policy editor fits in German and Turkish, the steps are cut (finding 9).
8. Not possible here: needs a real Microsoft 365 admin center.

**tool-sources-and-connections**
1. Holds with names of up to 64 characters (longer: finding 1).
2. Holds: "Not finished yet." after 245 seconds with the worker stopped; the focus is on "Discovered tools".
3. Partly: Active, and the notice names the tool. That the other tool can still be used in the chat needs a model key: not possible here.
4. Holds for both persons.
5. Holds with made-up answers; no real Microsoft tenant here.
6. Holds for both services.
7. Holds: note and placeholders are German (but see finding 17).
8. Holds (request blocked).
9. Does not hold for step 3 (finding 8); steps 1, 4 and 8 fit at 375.

**trust-page-provider-keeps-changes**
1. Holds.
2. Holds.
3. Holds.
4. Holds.
5. Holds.
6. Holds; the focus is lost after "Try again" (finding 25).
7. Holds.
8. Holds.
9. Holds.
10. Holds.
11. Partly: names, roles and descriptions read from the page; no real screen reader.
12. Holds at 375.
13. Holds.
14. Holds.
15. Holds: the first press says that the page was changed, the second works.
16. Holds.
17. Holds.

## Not reached

- A real screen reader, a real Microsoft 365 or Google tenant, a real Pax8, Huntress, SentinelOne or PSA account, a mail server, Stripe, a model key. Connections of these services were made as data.
- 390 and 1024 for settings-faults-rest, agents-script-authoring-and-branding and step 11 of integration-cards-true.
- The dark pass shows at most the first 5200 px of a page, and I looked closely at the first 1600. Windows and menus were seen in dark only where a step opened them. Two of the 58 addresses led to another page than meant (Payments to Connection health, and the provider's approval security, which is a part of Security), and `/settings/service-principals` is no page (404); its page is `/settings/partner-service-principals`.
- German was read for missing and wrong words, not for style. Apart from findings 16 and 17, no untranslated text of the page was found; what stays English there are sentences of the server and names in my data.
- Test suites were not run; the repairs were only looked at in the browser.

## How the stack was brought up

`docs/agents/local-stacks.md` fits, with these differences:
- The Docker service was not running and had to be started by hand.
- Images could not be built behind a proxy with its own certificate. Base images with that certificate were built first and handed in with `docker build --build-context`; the documents say nothing about this.
- `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users` then works.
- Needed for these lists and not in the documents: `GOOGLE_WORKSPACE_ENABLED` and `M365_ENABLED` for the two cards, `PRE_ASSIGNMENT_ENROLLMENT_ENABLED` for deploy keys, and the flag `ai_for_office_enabled` of the partner.
- A contact of the portal may edit the trust page only with the role `admin` in the table `contact_roles`; the older column does not count.
