## State
Finished

Read: `origin/fix/shared-parts-joined-56` at b897b9acf5, against `origin/main` at 50655c13d2 (merge base c14c36eb41).

**Result:** nothing found that must stop this area from going to `main`. Seven small findings are proven. Findings 1 and 2 are regressions with one small repair each, and are worth taking along. No finding loses data.

How it was done: ten readers went through the diff in parts. I reproduced findings 1 to 6 with scratch tests (deleted since), ran the same tests on `origin/main`, and tried repairs 1, 3, 4 and 5 in a separate checkout. Finding 7 is shown by lines. A second reviewer then tried to refute all seven from the code: none fell, and some were corrected.

## Must be repaired before `main`

None.

## Small findings, the worst first

### 1. Microsoft 365 mailbox card can stay on "Loading…" for good
- **File:** `W/settings/M365MailboxCard.tsx`, `refresh`, the `changedHere` branch (about line 321 to 325).
- **Steps:**
  1. Two mailboxes are listed. Save the trusted gateways of A; the answer is slow.
  2. Disconnect B. The read that follows fails, so the card shows the error with Retry.
  3. Press Retry. While that read runs, the save of A is answered and starts a newer read.
  4. The newer read fails.
- **Happens:** "Loading…" without Retry, until the page is loaded again. It is rare: a slow save and two failed reads are needed.
- **Should happen:** the list that the card still holds is shown.
- **Smallest repair:** `setLoading(false)` before the `return` in that branch.
- **Proof:** scratch test red on the branch, green on `origin/main` (error with Retry). Green with the repair, and the existing tests of the card stay green.

### 2. Security overview: "+N more" flagged devices is no longer a link
- **File:** `W/security/SecurityDashboard.tsx`, about line 1330.
- **Steps:** open the Security overview with more flagged devices than the card lists.
- **Happens:** "+11 more" is plain text. The comment there says that no address lists only the flagged devices. Another package (12e4953fa4) added exactly that address, `/security/admin-audit#accounts=any_issue`; the comment comes from c7183e66ff, on a separate branch. When only the minimum is known ("At least 10 devices flagged"), nothing is shown for the rest. "View details" still opens the page.
- **Should happen:** the rest is a link to that address, in both cases.
- **Smallest repair:** make it a link to `/security/admin-audit#accounts=any_issue` and remove the comment. For the minimum case, bring back the text `viewAllFlagged`, which was taken out of the language files. Two assertions in `SecurityDashboard.test.tsx` ("+2 more" and "+11 more" are no link) have to change.
- **Proof:** scratch test "the rest is a link to the audit page" red on the branch, green on `origin/main`. That the address opens the right list was read in `AdminAuditPage.tsx:66` and in `A/routes/security/compliance.ts`, not run. The repair was not tried.

### 3. Approvals: "Clear filters" brings back a request that was just decided
- **File:** `W/approvals/ApprovalsInbox.tsx`, `clearFilters` (line 2241), with `onAddressChange` (about line 885).
- **Steps:**
  1. Open `/approvals#approval-<A>` and search so that only A is listed. Another request waits outside the search.
  2. Decide A.
  3. Press "Clear filters".
- **Happens:** the page reads A again and says "That approval is no longer pending." With `#intent-<A>` the code leads to the status panel of A instead (read, not run).
- **Should happen:** the filters go, and nothing else.
- **Smallest repair:** `clearFilters` calls `chooseFilter({ org: '', query: '' })`. Side effect: a linked request that is still being read, or whose read failed, leaves the address too, as it already does with any other change of filter.
- **Proof:** scratch test (with a denial) red on the branch, with the extra request `/approvals/pending?approvalId=…`; green on `origin/main`. Green with the repair, and the existing tests of the inbox stay green.

### 4. Starting scans on several devices tells only one of the reasons
- **File:** `W/security/SecurityScanManager.tsx`, about lines 125 to 167 (`reason ??= err.message`).
- **Steps:** choose two devices and press "Start scan". The server refuses one because a scan is already queued, and the other for another reason.
- **Happens:** "All 2 scan requests failed" and only the reason that came first, as if it held for both. The other one is told nowhere.
- **Should happen:** every different reason is told.
- **Smallest repair:** collect the reasons in a `Set` and join all of them with a line break.
- **Proof:** scratch test red on the branch, green on `origin/main` (one toast for each). Green with the repair, and the existing tests stay green.

### 5. Accounting mapping asks to discard changes that do not exist
- **File:** `W/integrations/AccountingMappingWorkbench.tsx`, lines 167 to 174 and `selectRemote` (line 224).
- **Steps:**
  1. On the Customers tab, a row has a proposed record. Choose another record, then the proposed one again.
  2. Go to the Items tab.
  3. Leave the accounting panel or the page.
- **Happens:** the page counts as unsaved, so leaving asks about changes that do not exist. The change of tab itself does not ask.
- **Should happen:** no question.
- **Smallest repair:** `selectRemote` removes the entry when it equals the proposal of a loaded row. Doing the same for equal entries after a load also covers a proposal that changes later.
- **Proof:** scratch test on what the form reports: red on the branch, green with the repair, and the existing tests stay green. The question itself follows from the code. `origin/main` has no such guard here, so the false question is new.

### 6. The time zone of a sign-up is never sent
- **File:** `L/stores/auth.ts`, `apiRegisterPartner` (about line 2357). The receiving half is in `A/routes/auth/register.ts`, `A/routes/auth/verifyEmail.ts` and `A/services/partnerCreate.ts`.
- **Steps:** register a company from a browser that is not on UTC and confirm the address.
- **Happens:** no client in this repository sends `timezone`, so the company gets none and its first site is on UTC. The new server code and the line in `D/reference/partner-management.mdx:423` have no effect for a real sign-up.
- **Should happen:** the page sends the time zone of the browser.
- **Smallest repair:** `PartnerRegisterPage.tsx` passes the browser's zone to `apiRegisterPartner`, which puts it in the body. Four assertions in `PartnerRegisterPage.test.tsx` on the exact arguments have to change. No commit read says that the web half follows; if it does, this is no finding.
- **Proof:** scratch test on the body that is sent: red on the branch and red on `origin/main`. Not a regression, but a repair without effect. The result for the company was read in the code.

### 7. The assistant calls an ended maintenance window `scheduled`, the API calls it `completed`
- **File:** `A/services/aiToolsFleet.ts`, maintenance windows, `list` (about line 2568) and `get` (about line 2606, the window and its occurrences).
- **Steps:** let a one-time window end, then ask the assistant for the windows, or for that one.
- **Happens:** the assistant gets the stored status, `scheduled`. `GET /maintenance/windows` now answers `completed`, and the documentation says that the status is worked out when a window is read.
- **Should happen:** the same status in both, as the head of `A/services/maintenanceWindowStatus.ts` says.
- **Smallest repair:** `withStatusNow` on the windows of `list` and `get`, and `occurrenceStatusNow` on the occurrences of `get`.
- **Proof:** by lines. `aiToolsFleet.ts` uses neither function and the branch does not touch it. On `origin/main` both said `scheduled`, so the disagreement is new.

## One private note for the orchestrator
- `apps/api/src/routes/orgs.ts`

## Not proven
- `A/services/maintenanceWindowStatus.ts`: a one-time window whose occurrence was made longer with `PATCH /occurrences/:id` seems to read `completed` while that occurrence is still open. No control in the web application does this.
- `W/settings/portalAccess/EntraTenantPanel.tsx:278`: the notice that password sign-in was switched on again is now hidden from a person who cannot edit, not only its buttons. It may be meant so.
- `W/pam/PamAuditTab.tsx`: filters and page are now in the address, so a change of organization may open a later page of the next one.
- `W/settings/TicketCategoriesPage.tsx`: a stored target of more than one year blocks every later edit of that category until it is lowered. The server has no such limit.
- `W/settings/useDiscardGuard.tsx`: when the session ends during a save in a window, the way to the sign-in page may first ask about unsaved changes.
- `W/settings/OrgApprovalSecurityTab.tsx`: an administrator without a company of their own might see the platform default as the rule of the organization shown.
- `A/routes/userRisk.ts:425`: for an API client that sends `sourceEventId`, a third judgement (yes, no, yes) for the same event may be dropped as a repeat.
- `W/settings/GmailMailboxCard.tsx`: after the first mailbox is connected, the card may say "none" for a moment beside the message of success.

## What was not read
- Language files other than English. Keys written out in the code were looked up in English; keys built at run time only in part.
- Deleted files were only searched for remaining uses: `W/settings/BrandingEditor.tsx` and `W/security/SecurityPolicyEditor.tsx`.
- In `W/security`, the ends of lines longer than about 500 characters.
- Judged from the changed lines only, not opened whole: in `W/settings` `AccessPicker`, `AiAgentForm`, `AiUsagePage`, `ApiKeyList`, `CatalogItemEditorDrawer`, `ConnectSsoCard`, `DeliverableTemplatesPage`, `SettingsSectionNav`, `SsoProviderList`, `TdSynnexCatalogPanel`, `TdSynnexSftpPanel`, `TicketPushoverSettings`, `TicketRoutingRuleDrawer`, `TicketRoutingTestPanel`; `W/pam/PamRuleModal`; in part `W/ai/AiApprovalDialog`, `W/security/AdminAccountsDrawer`.
- Test files were not reviewed.
- Shared parts (`W/shared`, `L/lib`, `L/hooks`, `L/stores`) were read only where this area leans on them.
- Changed files in `A/` that were taken as another area and not reviewed: devices, filesystem, backup, invoices, quotes, contracts, portal and autopay; also `services/monitors/*`, `services/configPolicyReach.ts`, `services/configPolicyGroupGating.ts`, `services/policyBaselineDefaults.ts`, `services/alertCreation.ts`, `services/metricAnomalyPromotion.ts`, `services/deviceEvent*`, `services/businessCalendars/service.ts` and `routes/remote/remoteAccessDenial.ts`.

## What was run
- All web tests of the area on the branch: 15,258 passed, 4 skipped, none failed.
- The 38 changed unit test files of the area in `A/`: no failure that comes from the branch. `config/validate.test.ts` is red while `ANTHROPIC_BASE_URL` is set, as it was on the machine used, and green without it.
- Not run: type checks, lint, the integration suites, a browser against a live stack.
- The scratch files are deleted and no product code was changed. This branch has a few commits, all of `HANDOFF.md` only: the early ones are the state while working, kept so that nothing had to be force-pushed.
