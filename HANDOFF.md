## State

Finished. Walked on `fix/shared-parts-joined-36` (commit `aca5a18af0`). The stack was up before `…-38` was named, so the walk stayed on 36. No product code is changed: repairs marked "tried" were made in the working tree, looked at in the running product, and taken back.

One private note for the orchestrator: `apps/api/src/routes/pam.ts`.

## The lists

"In part" means that a piece of the step was not followed to its end; the single steps below say which piece.

| List | Steps | Hold | In part | Do not hold | Not possible here or not walked |
|---|---|---|---|---|---|
| `approvals-links-and-address` | 8 | 5 | 2 | 0 | 1 |
| `audit-entries-organization` | 12 | 11 | 0 | 1 | 0 |
| `customer-mapping-lists` | 9 | 8 | 1 | 0 | 0 |
| `doors-between-records` (with 4 of round 2) | 13 | 10 | 3 | 0 | 0 |
| `first-weeks-roles-and-help` | 8 | 2 | 4 | 0 | 2 |
| `keys-approvals` | 10 | 6 | 2 | 0 | 2 |
| `keys-organization-record` | 9 | 8 | 1 | 0 | 0 |
| `keys-organization-settings` | 8 | 8 | 0 | 0 | 0 |
| `keys-people-and-fields` | 9 | 9 | 0 | 0 | 0 |
| `loose-ends-people-and-admin` | 9 | 7 | 1 | 1 | 0 |
| `organization-record-numbers` | 9 | 7 | 1 | 0 | 1 |
| `people-and-access-lists` | 8 | 5 | 3 | 0 | 0 |
| `site-limit-known-first` | 10 | 9 | 1 | 0 | 0 |
| `site-limit-second-group` | 7 | 3 | 3 | 1 | 0 |
| `small-organization-record` | 4 | 3 | 0 | 0 | 1 |

## Findings, the worst for a person's day first

Paths without a folder in front are under `apps/web/src/components/`. Screenshot names are for reference; the pictures stayed on the machine and are gone with it.

### 1. A suspended organization cannot be found or reactivated. Size M

- **Where:** `/organizations`, the record and the settings of an organization.
- **What happens:** with one organization suspended, the page says "0 suspended" and the filter "Suspended" shows nothing. Its record says "Inactive organization" and offers no way back. Its settings say "Failed to fetch organization details".
- **Expected:** the filter finds it, and the record offers "Reactivate".
- **Proof:** `l11-6f`, `l11-6g`. The state was set with SQL; I found no page that suspends an existing organization, so how often this happens is not known.
- **Files:** `organizations/board/OrganizationsBoardPage.tsx:250` and `:278`, `organizations/board/boardFilterQuery.ts:21`, `organizations/record/InactiveOrgCard.tsx`. The comment at `apps/api/src/routes/orgs.ts:2652` says that a PATCH with only the status reactivates; no page offers it.
- **Repair (not tried):** the list read has to return suspended organizations to the board, and `InactiveOrgCard` needs a button that sends that PATCH through `runAction`. If this is not wanted, take away the figure and the filter.

### 2. AI agents at 360 px: the buttons lie over the organization's name. Size S

- **Where:** `/settings/ai-agents`, all organizations in view.
- **What happens:** "Runs", "Run now" and "Edit" are drawn on top of a long organization name, and the name runs out of the card.
- **Proof:** `x14ad`; repaired `r-agents`.
- **Files and lines (tried, works):**
  - `settings/AiAgentsPage.tsx:855`: `min-w-0 flex-1` becomes `min-w-0 flex-1 basis-full sm:basis-0`. The row of the disabled agents at line 1041 has the same class; that one was not tried.
  - `settings/OrgName.tsx:22`: `text-xs font-normal` becomes `min-w-0 max-w-full text-xs font-normal`.

### 3. The audit trail at 1280 px: "View details" lies outside the visible table. Size S

- **Where:** `/audit`, all organizations in view.
- **What happens:** the right edge of "View details" is at 1516 px, the frame of the table ends at 1256 px. A person moves the table sideways for each entry. In German it is further out. The package says that it stays in view.
- **Proof:** the measured edges; repaired `r-audit` (right edge inside the first column).
- **File:** `audit/AuditLogViewer.tsx`, columns from line 530.
- **Lines (tried, works):** in the cell `timestamp`, below the resource type, add `{detailButton(entry, 'whitespace-nowrap text-xs')}`, and take `{detailButton(entry, 'text-xs')}` out of the cell `details`. "Details" itself still begins at the edge.

### 4. Settings of an organization at 360 px: "Save" is cut off. Size S

- **Where:** `/settings/organizations/<id>#general`.
- **What happens:** the cards for name, status and type are wider than the page. "Save" ends at 364 px in a page of 360 px, and the page moves sideways by 21 px.
- **Proof:** `s360`, `x8gd`; repaired `r-set` ("Save" ends at 302 px).
- **File and line (tried, works):** `settings/OrgSettingsPage.tsx`, the `<dl>` of the overview: `mt-6 grid gap-4` becomes `mt-6 grid grid-cols-1 gap-4`.

### 5. The user filter of the audit trail runs out of its card at 375 px. Size S

- **Where:** `/audit`, Filters, User, after a person with a long name was chosen. This is step 9 of `loose-ends-people-and-admin`.
- **Proof:** `l10-9b`; repaired `r-fil`.
- **File and line (tried, works):** `audit/AuditFilters.tsx:136`: `grid gap-6 lg:grid-cols-2` becomes `grid grid-cols-1 gap-6 lg:grid-cols-2`.

### 6. One long name pushes the other columns under the fixed column of buttons. Size S for each list

| List | What is hidden at 1280 px | Repair |
|---|---|---|
| API keys, all organizations | Scopes to Status | `settings/ApiKeyList.tsx:219`: the `<span>` gets `className="block max-w-24 2xl:max-w-48"`. Tried: all columns in view in English (`max-w-32` still cuts Status) |
| Backup jobs | the last columns | `backup/BackupJobList.tsx:567`: put `<div className="max-w-48">` around `DeviceCell`. Tried, works |
| Pax8 subscriptions of an organization, German | "Zielmenge" | `organizations/Pax8OrgSubscriptionList.tsx`, same pattern on the product. Not tried |
| QuickBooks mapping | the last columns | `integrations/AccountingMappingList.tsx`, same pattern on the name. Not tried |
| Organizations, German, 1024 px | the integrations are cut | the board's column of names. Not tried |

Proof: `l12-5`, `l04-3`, `l03-orgg`, `l03-qbg`, `l11-9b1024`; repaired `r-keys`, `r-bak`. A width limit in the shared list would repair all of them at once; that is a decision for its owner.

### 7. Signer groups show "[object Object]". Size S

- **Where:** `/pam#signer-groups`, for a group that was made through the API with entries in the object form that `apps/api/src/db/schema/pam.ts` documents. The page's own form sends plain text, so a group made in the page is fine.
- **What happens:** the list shows "1[object Object]". By the code, "Edit" then calls `.trim()` on an object at the save; I did not press Save.
- **Proof:** `l13-A-pamS`; repaired `r-sign`.
- **File and lines:** `pam/PamSignerGroupsTab.tsx:161`, `:168`, `:250`, `:281`. Tried for the display, works: a function `signerText` that returns the text itself, or `subjectCn`, or `thumbprint`, used at the first three places. Not tried, and needed with it: the save must send an object entry that was not changed back as the object it was, not as text.

### 8. Raw tool keys as words in the approvals. Size S

- **Where:** `/approvals`, the headers of groups and the panel over several organizations: "2 manage_patches:install requests across 2 organizations".
- **Files:** `approvals/CrossOrgBatchPanel.tsx:114` passes `tool: group.tool`; the same label is used by the groups in `approvals/ApprovalsInbox.tsx`. Texts: `locales/*/approvals.json`, `batch.crossOrg.summary`.
- **Repair (not tried):** give both the readable name of the tool; `lib/auditFormat.ts` already makes one for the audit trail (`formatAiToolAction`).

### 9. The user list says "Never" in every language. Size S

- **Where:** `/settings/users` in German, column "Letzter Login". The translation exists ("Niemals").
- **Why:** the rows are built once with the translation function of the first draw, which is still English.
- **Proof:** `x5g`; repaired: the column reads "Niemals".
- **File and line (tried, works):** `settings/UsersPage.tsx:139`, end of `fetchUsers`: `}, []);` becomes `}, [t]);`.

### 10. A peripheral policy that opens to read has no edge around its text. Size S

- **Where:** `/peripherals`, as a person who is limited to some sites. The text sticks to the border of the drawer.
- **Proof:** `l13-1`; repaired `r-per`.
- **File and line (tried, works):** `peripherals/PeripheralPolicyView.tsx:27`: `space-y-4` becomes `space-y-4 px-5 py-4`.

### 11. Settings of an organization, Security: "Not set" is cut. Size S

- **Where:** `#security` at 1280 px. In German each field of the password rules shows only "Nicht f".
- **Proof:** `x8sg`; repaired `r-sec`.
- **File and line (tried, better):** `settings/OrgSecuritySettings.tsx`, password rules: `grid gap-4 md:grid-cols-3` becomes `grid gap-4 sm:grid-cols-2`. English should then fit (looked at in German only); German still loses the last letters ("Nicht festgele"), so a shorter word is needed there.

### 12. People of an organization cannot open its settings. Size M

- **Where:** `/settings/organizations/<id>`, as a person who belongs to the organization.
- **What happens:** "Failed to fetch organization details" with "Try again", which never helps. The server gives this read to partner people only (`apps/api/src/routes/orgs.ts:2536`).
- **Why it matters here:** the locked card and the notice for the AI data policy (`site-limit-second-group`, step 3) can therefore not be reached by the people they were written for.
- **Proof:** `l14-A3`.
- **Repair (not tried):** in `settings/OrgSettingsPage.tsx`, show the same "not available" view that `/settings/users` shows to these people.

### 13. "This page shows one organization at a time — choose one to continue." stands over a page that works. Size S

- **Where:** settings of an organization, and `/backup`, with all organizations in view. Both pages are filled and can be used. At 360 px it takes two lines at the top.
- **File:** `locales/*/common.json`, `orgRequiredLine` (line 856 in English), and the place that decides to draw it for these addresses. Not tried.

### 14. 360 px: the choice of an organization for a Pax8 company is too narrow. Size S

"Unmapped" is cut in the card (`l03-paxd`). `integrations/MappingOrgField.tsx:78` and `:89`. Not tried.

### 15. Amber text that is hard to read. Size S

- **Where:** a configuration policy that is not applied ("Not applied to any device…", amber on amber), and "Your partner has not granted a ceiling yet" in script authoring. `DESIGN.md` does not allow this colour for text.
- **Proof:** `l14-A7`, `l14-C2`.
- **Files:** `configurationPolicies/AppliesToStrip.tsx:88`: `text-warning` becomes `text-warning-ink`. `settings/ScriptAuthoringPage.tsx:836`: `text-amber-600 dark:text-amber-400` becomes `text-warning-ink`. Not tried.
- The first sentence also tells a person who may only read "until you choose where it applies".

### 16. The language of the audit trail and of the activity card. Size M

- German shows untranslated actions: "Contact update", "Audit logs export".
- Both languages show raw paths: "Submitted orgs › deliverables", "Submitted contracts › activate".
- `/audit` shows the resource "audit_log", the dashboard "Audit log".
- **Files:** `lib/auditFormat.ts` and the texts beside it. Not tried.

### 17. One thing, two words. Size S

- German organization record: the header says "Ansprechpartner", the tab and the chips "Kontakte" (`locales/de-DE/organizations.json:8`, `:14`, `:37`, `:106`).
- German menu: "Zeiterfassungen" opens the page "Stundenzettel" (`locales/de-DE/common.json:59` and the title of the page).
- English: the figure "Awaiting customer" of the record opens a list whose filter is called "Pending".
- The window to invite or edit a user says "Choose which organizations a partner can access."; it is about a person (`locales/en/settings.json:8573`).
- A missing second factor is explained with two different sentences on the card and in the message (`lib/intentApprovals.ts:285`).

### 18. Small things of layout. Size S each

- German organization record at 1280 px: the arrow of the tab "Mehr" is cut at the right edge (`l11-9a1280`).
- Contacts: no space between "Filter by site" or "Filter by role" and its field (`l11-5j`); at 360 px the contacts stay a table that moves sideways. The lists of sign-in providers and of signer groups do so as well.
- `/alerts/delivery` at 360 px: the open tab "Delivery" is outside the visible strip, and nothing shows that there is more (`x13ld`).
- Timesheet: the choice of the technician is as wide as the longest name, so "Log time" falls to a second line, also at 1280 px in German (`x4tg`).
- `/approvals`: the choice of the organization is very wide.
- Escalation policy, open to read: names of people are larger than the labels beside them (`l13-4`).
- The window to invite a user changes its height by up to 56 px with the chosen role.
- German, 1024 px, key dates: the header "Stichtage" touches the button.
- Sidebar: "Recent" listed the same organization twice.
- Key dates: "Edit key date: X" stands beside "Delete: X".
- Pax8 subscriptions of an organization stand in no order that a person can see.
- Import of custom fields: a column set to "Custom field…" without a name is left out of the preview without a word.

### 19. Red lines in the console. Size S each

- Every first page load in German and Turkish: "Hydration failed because the server rendered text didn't match the client", on `/`.
- As a person of an organization, the page asks for what the server refuses (403): `/approvals` (authenticator policy), `/integrations` (connection health, three reads), `/settings/ai-script-authoring` (the partner's policy, twice, `settings/ScriptAuthoringPage.tsx:354`), a configuration policy (update rings), `/settings/ai-agents` (flows), and a device as a technician (active sessions).
- `/alerts/delivery` as a person who is limited to some sites: the first test of the rule set is sent without a site (403).
- 404: `/settings/ai-agents` (graduation), `/ai-for-office` (feature off).

## Packages

No two packages touch the same file.

1. **Audit:** 3, 5, 16. `audit/AuditLogViewer.tsx`, `audit/AuditFilters.tsx`, `lib/auditFormat.ts`.
2. **Suspended organizations:** 1. `organizations/board/*`, `organizations/record/InactiveOrgCard.tsx`, `apps/api/src/routes/orgs.ts`. Take the German organizations list at 1024 px (6) with it.
3. **Organization settings:** 4, 11, 12. `settings/OrgSettingsPage.tsx`, `settings/OrgSecuritySettings.tsx`.
4. **AI pages:** 2, the script authoring part of 15, and the AI lines of 19. `settings/AiAgentsPage.tsx`, `settings/OrgName.tsx`, `settings/ScriptAuthoringPage.tsx`.
5. **Long names:** the rest of 6, and 14. `settings/ApiKeyList.tsx`, `backup/BackupJobList.tsx`, `organizations/Pax8OrgSubscriptionList.tsx`, `integrations/AccountingMappingList.tsx`, `integrations/MappingOrgField.tsx`.
6. **Approvals:** 8, and the second factor part of 17. `approvals/*`, `lib/intentApprovals.ts`, `locales/*/approvals.json`.
7. **Read-only views:** 7, 10, and the policy part of 15. `pam/PamSignerGroupsTab.tsx`, `peripherals/PeripheralPolicyView.tsx`, `configurationPolicies/AppliesToStrip.tsx`.
8. **Users and words:** 9, 13, the rest of 17. `settings/UsersPage.tsx`, `locales/*/common.json`, `locales/*/settings.json`, `locales/*/organizations.json`.
9. **Small layout and console:** 18 and the rest of 19, after the others.

## The single steps

1280 x 800, light, English, unless a line says otherwise. "Made up" means that the answer of the API was written with `page.route`.

**approvals-links-and-address**
- 1, 2, 3, 4, 6: hold.
- 5: in part. Order, scrolling and the ring through an address hold; opening from a real notification was not done.
- 7: not walked (needs an AI operator task that waits).
- 8: in part. 1280 px and 360 px dark hold. 390 and 1024 px were not done. German was seen only with an empty list.

**audit-entries-organization**
- 1: does not hold, finding 3.
- 2 to 10: hold.
- 11: holds (failure made up; the card says "Server error" with Retry, no old row).
- 12: holds, as an administrator of the installation without a partner: list, card, details, dashboard and both empty columns of the CSV.

**customer-mapping-lists** (connections made up)
- 1 to 4, 6 to 9: hold.
- 5: in part. The menu item "Create new" is off; its reason was not read.

**doors-between-records**
- 1, 2: hold.
- 3: in part. Names without ids, Apply and reload hold. "Advanced", 390 and 1024 px were not done. Back leaves the page, since a filter replaces the address.
- 4: in part. The device filter goes with the switch of organization; a status filter that stays beside it was not tested.
- 5, 6, 7, 8: hold.
- 9: in part. Holds with all organizations in view. See the private note for the rest.
- Round 2, 1 to 4: hold.

**first-weeks-roles-and-help**
- 1: in part. The description follows the role; the window changes its height (finding 18).
- 2: not possible here (screen reader).
- 3: in part. The sentence is there as a tooltip and for screen readers only.
- 4: not possible here (needs a browser session to a real device).
- 5: in part. The tabs are shown as meant; not every role was tried.
- 6, 8: hold.
- 7: in part. After a reload the tab Analytics is open; whether Guardrails flashes before was not measured.

**keys-approvals**
- 1, 2, 3, 4, 8: hold. 6: holds (made up).
- 5: in part. The focus holds; the rest was not followed.
- 7: not possible here (Safari).
- 9: not checked by itself.
- 10: in part. The focus stays; typing up to the moment of expiry was not followed.

**keys-organization-record**
- 1 to 8: hold.
- 9: in part. German holds, French was not looked at.

**keys-organization-settings**
- 1 to 8: hold. For step 2 every field of General and Security is disabled; in Customer Portal 30 of 35 are, and I did not look which five are not.

**keys-people-and-fields**
- 1 to 9: hold. 6 at 375 px. 9 made up. In 4 the result lies partly below the edge of a window 800 px high.

**loose-ends-people-and-admin**
- 1 to 7: hold. 2 at 375 px. In 3 the failure, in 5 the row and the refusal were made up.
- 8: in part. Holds for the alert list; "Load more" in the alerts of a device was not walked.
- 9: does not hold, finding 5.

**organization-record-numbers**
- 1 to 6: hold.
- 7: in part. Holds only with a made-up answer: the product offers no way to archive a suspended organization (finding 1).
- 8: not possible here (needs a PSA connection).
- 9: holds. No page is too wide at 390, 1024 or 1280 px in German; the cut arrow is in finding 18.

**people-and-access-lists**
- 1: in part. Page, reload and the marked row hold; the next walk through the pages was not proven by eye.
- 2: in part. Holds for the list; a partner person without the right was not tried.
- 3, 4, 5, 8: hold (8 at 390 px; connected apps were empty there; 5 with finding 6). In 4 a new key is shown once, with Copy and Done.
- 6: holds (made up).
- 7: in part. Values, sentence and note hold; edit and delete were not walked.

**site-limit-known-first** (A: one site, B: all sites, both with a role that may write)
- 1, 2, 3, 4, 7: hold for A. B was seen with its buttons and without the notice on 1, 3 (overview and integrations), 4, 5, 7.
- 5: holds, with "No such field" in the preview.
- 6: in part (made up, the feature is off here). The template opens locked from its name, from "View" and from the address. The policy, the mapping and the test sample were not walked.
- 8, 9: hold.
- 10: holds at 390 px in German and Turkish.

**site-limit-second-group**
- 1: in part. Notice, locked drawer, Escape and B hold. There was no promoted operation, so "Revoke" was not seen.
- 2: in part. Holds for A. C reads only the sentence about the role, and "Save" is still drawn; by the code it is off with the fields (`PermissionFieldset`), which I did not confirm in the browser.
- 3: does not hold, finding 12.
- 4, 5: hold (made up). In 5 only the read step was connected, not the admin step; "Copy tenant ID" stays.
- 6: in part. The sites of A, the first one chosen, no "No site", and the sentence for a person without a site hold. The text for no channel was asked for with a made-up answer that the page did not take.
- 7: holds.

**small-organization-record** (360 px)
- 1, 2, 3: hold. In 2 the name of the document is cut ("Information securit…").
- 4: not possible here (a real phone).

## Dark at 360 px and German at 1280 px

One or more pages of each list were opened in both. What did not hold is in the findings. Not seen in these two rounds: `/approvals` with several requests, the list of backup jobs, and in German `/dns-security`, `/alerts/delivery` and the signer groups. No other language was walked except Turkish for one page.

## How the stack came up where the documents did not fit

- The Docker daemon had to be started by hand.
- The images could not be built as they are behind the machine's proxy. I built copies that trust its certificate, without the `pnpm install` at the start of the container, and gave them the names that `wt-stack` expects.
- `.env.example` sets `FORCE_HTTPS=true`, while `wt-stack` writes a `PUBLIC_API_URL` with `http://`. The API then refuses to start: "PUBLIC_API_URL must use https:// when FORCE_HTTPS=true". With `FORCE_HTTPS=false` in `.env` and a second run it starts. This will meet everybody who starts from `.env.example`.
- Command: `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`.
- The seeded organization administrator has no right to change organizations, so the site limit steps need a role of their own.
- At the end the stack was taken down and `.env` was deleted.
