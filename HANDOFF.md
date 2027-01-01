# Handoff: privileged access and DNS pages

Branch `fix/pam-and-dns-pages`, on top of `fix/shared-parts-joined-16`. **No pull request was opened**, as the brief asks; its title and text are below.

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /pam Overview | Y5, active elevations and recent decisions do not name the organization | fixed | `PamOverviewTab.tsx:393`, `:473` |
| 2 | /pam Audit | Y5, entries do not name the organization | fixed | `PamAuditTab.tsx:370` |
| 3 | /pam Rules | Y5, rules do not name the organization | fixed | `PamRulesTab.tsx:410`; "All organizations" when a rule has no organization |
| 4 | /pam Signer groups | Y5, groups do not name the organization | fixed | `PamSignerGroupsTab.tsx:157` |
| 5 | /pam Requests | Y5, named as the right example | was fixed already | `PamRequestsTab.tsx:292` |
| 6 | /dns-security Integrations | Y5, named as the right example | was fixed already | `DnsSecurityIntegrationsTab.tsx:373` |
| 7 | /cis-hardening | Y5, a result does not name the organization | left | outside this package (decision: only the PAM tabs). Still there: `cisHardening/CisComplianceRow.tsx:50` has `showOrg={false}`, `:53` draws the baseline as plain text, `:38` opens the row by mouse only |
| 8 | /security/admin-audit | Y5, the accounts drawer does not name the organization | left | outside this package. Still there: `security/AdminAccountsDrawer.tsx:29` names only the device |
| 9 | /pam Overview | Y10, the number of waiting requests opens nothing | fixed | `PamOverviewTab.tsx:343`; it opens `#requests`, whose default is exactly the same question (status pending, nothing else) |
| 10 | /pam Overview | Y10, "no access" looks like a fault | fixed | `AccessDenied`, no Retry, no numbers |
| 11 | /pam Requests, Rules, Signer groups, Audit | Y10, "no access" | was fixed already | `ReadRegion` in each tab |
| 12 | /dns-security Overview | Y10, "no access" looks like a fault | fixed | `AccessDenied`, no Retry |
| 13 | /dns-security Integrations | Y10, the event count is plain | fixed | "1,234 in total", `DnsSecurityIntegrationsTab.tsx:423` |
| 14 | /dns-security Integrations, Policies, Events | Y10, "no access" | was fixed already | `LoadErrorState` and `ReadRegion` |
| 15 | /dns-security Overview | Y15, no DNS filtering looks like no threats | fixed | `DnsSecurityOverviewTab.tsx:179` |
| 16 | /pam Audit | Y18, filters and page are forgotten | fixed | `requestsHash.ts`, `PamAuditTab.tsx:139` |

At the end of each point:

- **Y5: open.** The PAM tabs are done; the results of /cis-hardening and the accounts drawer of /security/admin-audit still do not name the organization.
- **Y10: closed**
- **Y15: closed**
- **Y18: closed**

## Lines for files that are not mine (Y5)

- `cisHardening/CisComplianceRow.tsx:48-51`: read `organizations` from `useOrgStore`, give the cell `orgId: result.orgId, orgName: organizations.find((org) => org.id === result.orgId)?.name` and take `showOrg={false}` away. `CisRemediationsTab.tsx:275` does the same. The baseline's link and opening the row by keyboard are a second step.
- `security/AdminAccountsDrawer.tsx:29` and `security/adminAccounts.tsx`: `useDeviceOrganizations` (`security/useDeviceOrganizations.ts`) gives the organization of a device id; draw it with `RowOrganization` under the device's name.

## What is different from the proposal, and why

1. **Y10, PAM overview: `AccessDenied` instead of `ReadRegion`.** The tab joins nine reads and keeps parts of an older answer; `ReadRegion` takes one read. The sentence is the same part that `ReadRegion` draws. It stays still while the tab reads again every few seconds.
2. **Y15: older numbers stay.** When the only integration was switched off and the period still has events, the page shows "not connected" above the numbers. With nothing counted, the sentence replaces the zeros.
3. **Y15: a partner with one organization** gets the sentence as well, without choosing the organization first.
4. **Y15: a failed read of the integrations** is named ("Could not read whether DNS filtering is connected.") with Retry. The counts stay.
5. **DNS overview: the switch of the organization.** The tab did not read again after a switch. It now does, drops the former numbers at once and ignores a late answer. Y15 needs this.
6. **Y18: own keys** `auditStatus`, `auditFlow`, `auditFrom`, `auditTo`, `auditPage`. A filter is a step for Back; the page and the typing of a date are not.
7. **An integration or a rule for all organizations** is handled as decided, but the schema has none today: `org_id` is required in both tables. `DnsCoverage` therefore decides by an active integration of the organization itself.
8. **`pam/ui.tsx`** has a small hook `useSeveralOrganizations`: like `useShowRowOrganization`, but false for who has only one organization, as on the Requests tab.
9. **Two docs pages** (`features/pam.mdx`, `features/dns-security.mdx`) say what is new.

## Checks

| Check | Result |
|---|---|
| New tests before the code | 31 of 64 red: no organization link, no link on the number, no access sentence, no "not connected", no "in total", filters not in the address |
| Two tests for the review findings before their fix | both red (React: hooks called conditionally; the date gone from the address) |
| `components/pam` and `components/dnsSecurity` after the last code change | 35 of 35 files, 582 tests |
| Those two folders, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source from disk, after the last code change | 397 of 397 files, 7466 tests passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change | 68 passed, 0 failed, 0 skipped (includes lint and typecheck of web, API, docs and shared; web is `astro check`) |
| Docs search for changed controls | no renamed control; two pages extended |

Left to CI: the rest of the web suite, all API suites and contract tests (nothing under `apps/api` changed).

## Review

Review run: in-session reviewer subagent, one round. Two findings, both fixed with a test:

1. Important: the DNS overview called a hook only when the person had a permission, so permissions that arrive after the page could break it.
2. Small: typing another year over an existing date added a step for Back.

## Not verified

- Nothing was looked at in a browser. The layout at 390, 1024 and 1280 px is judged from the classes only: the new columns are inside the tables that scroll by themselves.
- Playwright specs were not run. None needed a change: `pam.spec.ts` uses no control whose name or test id changed.
- Nobody who speaks the seven other languages has read the translations.

No call was refused. There is no private note.

## What to look at in a browser

1. **/pam, all organizations, two or more with elevations:** Overview, Rules, Signer groups and Audit each have an Organization column, and a recent decision names its organization after the device. Choose one organization: the column is gone.
2. **/pam Overview with a few pending requests:** click the number; Requests opens on Pending with the same count. Back returns to the overview.
3. **/pam as a person without `pam:read`:** one sentence about access, no Retry, no numbers. Wait 30 seconds: it does not flicker.
4. **/dns-security, an organization without an integration:** "No DNS filtering is connected for this organization" and **Open Integrations**. As a person without `organizations:write`, or limited to some sites: the same without the button.
5. **The same page, an organization with an active integration and no events:** the zeros and "No blocked domains" as before. Switch between both organizations in the header: no number of the former one stays.
6. **The same page with `/dns-security/integrations` blocked in the developer tools:** the page says that it could not read the connection, never "not connected".
7. **/dns-security as a person without `devices:read`:** a sentence about access, no Retry.
8. **/dns-security Integrations with events:** the count reads "… in total".
9. **/pam Audit with more than 50 entries:** choose a status and a From date, go to page 2, reload: same list. Open a device and go Back: same list. Type a year over the date by keyboard, then press Back once.
10. **Steps 1, 4 and 9 at 390, 1024 and 1280 px:** the page does not move sideways, and the actions of a row stay in view.

## For the next packages

- `useSeveralOrganizations` could move beside `useShowRowOrganization` in `security/RowOrganization.tsx`; the DNS tabs still show the column to who has only one organization.
- The Requests and Audit tabs each write their filters into the address with nearly the same code. One shared hook is possible once `PamRequestsTab.tsx` is free.

## Decisions for the owner

1. **Should the audit's CSV name the organization?** With all organizations in view the file does not say whose an entry is. Recommendation: yes, as a new last column, like the device name. Not done: it is not part of the finding and changes an export.
2. **Should the DNS overview also say which organizations are not covered while all are in view?** Recommendation: leave it on the Integrations tab, which lists them.

## Release note

Privileged Access now names the organization of every elevation, decision, rule, signer group and audit entry while all organizations are in view, the number of waiting requests opens them, and the audit keeps its filters and page in the address. DNS Security says when no DNS filtering is connected for an organization instead of showing zeros.

## Pull request text

Title: `fix(web): privileged access and DNS pages say whose a row is, what waits and what is not connected`

```markdown
Refs #14905

## What changes

**Privileged access**
- With several organizations in view, active elevations, recent decisions, rules, signer groups and audit entries name their organization.
- The number of pending requests on the overview opens exactly those requests.
- Without access, the overview says so in one sentence, without a Retry.
- The audit keeps its status, flow, dates and page in the address, under keys of its own, so a reload, Back and a shared link show the same list.

**DNS security**
- For an organization without an active DNS integration, the overview says that no DNS filtering is connected, with a link to the Integrations tab for who may add one. A failed read is named as such and never shown as "not connected".
- Without access, the overview says so, without a Retry.
- The overview reads again after a switch of the organization, and nothing of the former one stays.
- The event count of an integration says "in total".

Web only. New texts in all 8 languages; two docs pages extended. No setting is added.

## Evidence

- Written test first: 31 new tests were red before the code, 2 more before the review fixes.
- `components/pam` and `components/dnsSecurity`: 35 of 35 files, 582 tests.
- With `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every web test that reads the source: 397 of 397 files, 7466 tests passed, 1 todo.
- `pnpm pre-pr`: 68 passed, 0 failed, 0 skipped.
- Review run: in-session reviewer subagent. Two findings, both fixed with a test.

## Not verified

- Not looked at in a browser; the layout at 390, 1024 and 1280 px is judged from the code.
- Playwright specs were not run.
- The rest of the web suite and the API suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mj67BRVTbqf5EiMxze
```
