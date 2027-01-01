# Typed text in an open window survives Back and a reload

Branch: `fix/windows-guard-typed-text`, from `origin/fix/shared-parts-joined-25`. No pull request is open.

| Point | State |
|---|---|
| `useDiscardGuard` registers typed text with the guard of the page: Back, a link, a change of the organization and a reload ask | fixed now, in the hook |
| One question, not two, when the page registers the same text | fixed now. The guard asks once for all parts; where the page knows better when its text is settled, the hook leaves it to the page (`holdsPage: false`) |
| No question after a discard that was answered | fixed now, in the hook |
| No question after a save, when the window goes to another page | fixed now: new agreement template, recipe start (form and window), tool source. Cloud backup wizard, contract and script editor: their page or form registers the text and already knew. Report from a template: was right already |
| No question after a save, when the window only closes | fixed now, with four left (next rows) |
| A window that is not drawn, or was closed, holds nothing | fixed now: 13 calls could say "dirty" while their window was closed or not drawn |
| A request on its way, then Back, still asks | fixed now, with a test |
| AI models: `ConnectionDrawer`, `ManualModelForm`, `OfferingDrawer` | left. They read the list again and close after that; whoever leaves in that moment is asked. Their page registers the same text and asked in that moment before. A fix needs up to four places in a file |
| `RuleEditorDialog` | left, same reason; the read is in `RuleSetEditor`, a file of others |
| `RoleManager`, in the moment between the save and its close | left: the line belongs in `RolesPage` (below) |
| `OrgsTab` (AI for Office) | left. Save, then Back to step 1 before the list was read again: the saved ID counts as typed. Escape asked there before too |

## Every window

85 calls of the hook in 75 files. "Test of the way" looks at whether the page would ask at the moment the window leaves. "Read" means the code of the window and of every parent was read, not run.

| Window | File (`components/`) | After saving | Checked by | Changed |
|---|---|---|---|---|
| Revoke an access | `account/RevokeAccessDialog` | closes, unmounts | read | - |
| Decide on an account deletion | `admin/AccountDeletionDecisionDialog` | closes, unmounts | read | - |
| AI model (platform) | `admin/AiModels` | closes before the list is read | read | - |
| Provider revision | `admin/LlmProviderCatalog` | closes; its fields keep their text while closed | test | held only while open |
| Provider verification | `admin/LlmProviderCatalog` | stays open, key cleared | read | holds nothing behind "platform admins only" |
| Withdraw an advisory | `admin/PatchAdvisoriesAdmin` | closes; after a refusal the page shows only "no access" | test | holds nothing then |
| Preview feature questions | `admin/PreviewFeatureDialogs` | closes | read | - |
| Reason for an admin action | `admin/ReasonDialog` | closes, unmounts | read | - |
| Third-party catalog entry | `admin/ThirdPartyCatalogEditor` | closes, unmounts | read | - |
| Third-party catalog test | `admin/ThirdPartyCatalogTestDialog` | closes, unmounts | read | - |
| Trust action | `admin/TrustActionDialog` | closes, unmounts | read | - |
| Void an agreement request | `agreements/AgreementRequestsTable` | closes; the reason stays in the state | test | held only while open |
| Record a signed agreement | `agreements/RecordSignedAgreementDialog` | closes, stays mounted | test | held only while open |
| Send an agreement | `agreements/SendAgreementDialog` | closes, stays mounted | test | held only while open |
| Name of an agreement template | `agreements/TemplateDetailsDialog` | closes, stays mounted; Archive can leave the page later | test | held only while open |
| New agreement template | `agreements/TemplatesPage` | **navigates** to the template | test of the way | `release()`, and held only while open |
| Start a recipe (form, and window around it) | `aiOperator/StartRecipeForm` | **navigates** to the task | test of the way, three (offboarding, onboarding, window) | `release()` before both departures |
| Ticket from an alert | `alerts/CreateTicketFromAlertDialog` | closes, unmounts (5 parents) | read | - |
| Backup profile | `backup/BackupProfileEditor` | closes, unmounts | read | - |
| Backup SLA | `backup/SLAConfigDialog` | closes, unmounts | read | - |
| Backup vault | `backup/VaultConfigDialog` | closes, unmounts | read | - |
| Billing rates | `billing/BillingRatesTab` | closes before the list is read | read | - |
| Currency question | `billing/OrgBillingSettings` | no window: a question before an action | test | `holdsPage: false`, the page registers it |
| Cloud backup configuration | `c2c/C2CConfigForm` | closes, unmounts | read | - |
| Cloud backup wizard (2 calls) | `c2c/C2CConnectionWizard` | **leaves the site** for the consent; a manual save closes | test of the way | `holdsPage: false`, its own registration leaves that way out |
| CIS baseline | `cisHardening/CisBaselineForm` | closes, unmounts | read | - |
| CIS remediation | `cisHardening/CisRemediationRequest` | closes; stays when a part was refused | read | - |
| AI for Office: organization | `clientAi/OrgsTab` | goes to its next step, where nothing is dirty | read | - |
| AI for Office: flag a session | `clientAi/SessionsTab` | closes and empties | read | - |
| AI for Office: prompt template | `clientAi/TemplatesTab` | closes, unmounts | read | - |
| Contract activation question | `contracts/ContractEditor` | create and delete **navigate** | existing tests of the way, seen red | `holdsPage: false`, the page registers it |
| DNS integration | `dnsSecurity/AddDnsIntegrationModal` | closes, unmounts | read | - |
| DNS policy | `dnsSecurity/AddDnsPolicyModal` | closes, unmounts | read | - |
| DNS retention | `dnsSecurity/EditDnsRetentionModal` | closes, unmounts | read | - |
| Message to a device | `endpointMessages/SendMessageDialog` | stays open with the result, not dirty there | read | - |
| Peripheral policy | `peripherals/PeripheralPolicyForm` | closes, unmounts | read | - |
| Report from a template | `reports/TemplateDialog` | **navigates**; marks itself finished with `flushSync` first | read | - |
| Script categories (2 calls) | `scripts/ScriptCategoryTree` | closes; no page renders it today | read | - |
| Script editor: Cancel, Duplicate | `scripts/ScriptEditPage` | **navigates** | existing test of the way, extended, seen red | `holdsPage: false`, the form registers it |
| Detection rule | `security/detectionRules/RuleEditorDialog` | closes after its list was read again | read | left, see the table above |
| Sensitive data scan | `sensitiveData/CreateScanModal` | closes, unmounts | read | - |
| New access review | `settings/AccessReviewForm` | closes, stays mounted | test | held only while open |
| Access review | `settings/AccessReviewPage` | stays open, not dirty after a decision | test for the new review | closes before the notification and the list |
| Created API key | `settings/ApiKeyForm` | nothing to save: asks until the key was copied, with its own words | read | - |
| New API key | `settings/ApiKeyForm` | closes, unmounts | read | - |
| API key tools | `settings/ApiKeysPage` | stays open, not dirty | read | - |
| Canned response | `settings/CannedResponsesCard` | closes before the list is read | read | - |
| Import from a distributor (2 parents) | `settings/CatalogImportDialog` | closes, unmounts | test | `dirty` said always true; it is now asked at the moment |
| Catalog item | `settings/CatalogItemEditorDrawer` | closes; holds only while open | read | - |
| Change e-mail | `settings/ChangeEmailDialog` | closes, unmounts | read | - |
| Custom field | `settings/CustomFieldsPage` | closes after the list was read | test | `release()` before the read; its second registration of the same text is gone |
| Deliverable template (2 calls) | `settings/DeliverableTemplatesPage` | closes | read | - |
| E-mail template | `settings/EmailTemplateEditor` | stays open, not dirty | read | - |
| Enrollment key | `settings/EnrollmentKeyManager` | closes | read | - |
| Installer download | `settings/InstallerDownloadDialog` | closes; the file is a `download` link, which is not asked about | read | - |
| Service principal | `settings/PartnerServicePrincipalsPage` | closes; the draft stays in the state | test | held only while open |
| Key of a service principal | `settings/PartnerServicePrincipalsPage` | closes, then the key is shown | test | held only while open |
| Role (mounted three times) | `settings/RoleManager` | closes after the list was read | test | held only while open; see the line for `RolesPage` |
| SSO provider | `settings/SsoProvidersPage` | closes after the list was read | test | `release()` before the read; its second registration of the same text is gone |
| Tenant variable | `settings/TenantVariablesPage` | closes before the list is read | read | - |
| Ticket category | `settings/TicketCategoriesPage` | closes | read | - |
| Checklist template (2 calls) | `settings/TicketChecklistTemplatesPage` | closes | read | - |
| Ticket form | `settings/TicketFormsCard` | closes before the list is read | read | - |
| Ticket routing rule | `settings/TicketRoutingRuleDrawer` | closes; the address changes in its hash only | read | - |
| Ticket status (2 calls) | `settings/TicketStatusesTab` | closes before the list is read | read | - |
| Invite a user | `settings/UserInviteForm` | closes, unmounts | test (in `UsersPage`) | `UsersPage` closes before the list is read |
| Edit a user | `settings/UsersPage` | closes after the list was read | test | `release()` before the read; holds nothing behind "no access" |
| Work type | `settings/WorkTypesCard` | closes | read | - |
| AI connection | `settings/aiModels/ConnectionDrawer` | closes after its list was read again | read | left, see the table above |
| AI model by hand | `settings/aiModels/ManualModelForm` | closes after its list was read again | read | left, see the table above |
| AI offering | `settings/aiModels/OfferingDrawer` | closes after its list was read again | read | left, see the table above |
| Change of a tab with edits | `settings/unsavedForms` | no window: a question about the tab | read, 22 pages | `holdsPage: false`, the page registers it |
| Software policy | `software/ComplianceDashboard` | closes before the list is read | read | - |
| Deployment wizard | `software/SoftwareCatalog` | stays open with the result, not dirty | read | - |
| Support request | `support/SupportModal` | closes and empties | test | closes and empties when the page was left: its header stays |
| Tool source | `toolSources/ToolSourceForm` | **navigates** (full load) after a create; an edit closes | test of the way | nothing held before `onSaved` |
| Tool test | `toolSources/ToolTestDrawer` | stays open with the result; the typed input still goes with the window | read | - |
| Ticket from a vulnerability | `vulnerabilities/CreateVulnTicketModal` | closes, unmounts | read | - |

## Deviations

- Most windows that needed a change needed only a stricter `dirty`. `release()` is new: the hook returns it, and a window calls it when its text was saved, before the next render could say so.
- More than two lines in a file, because less did not work:
  - `aiOperator/StartRecipeForm.tsx` (11): two forms start a task, and the window around them has the guard.
  - `settings/UsersPage.tsx` (4): two windows, invite and edit.
  - `admin/LlmProviderCatalog.tsx`, `agreements/TemplatesPage.tsx`, `settings/AccessReviewPage.tsx`, `support/SupportModal.tsx`, `toolSources/ToolSourceForm.tsx` (3 each).
- `settings/CatalogImportDialog.tsx` told the hook `dirty: true` always and decided by itself. The hook now takes a function too, and five lines there are gone.
- `settings/CustomFieldsPage.tsx` and `settings/SsoProvidersPage.tsx` registered the same text a second time. That is removed: otherwise the page would go on asking after `release()`. The question when leaving is now the one of the window.
- `settings/AccessReviewPage.tsx`: the window closes when the review is created, and the notification and the list follow behind it. Before, it stayed open for both.
- `settings/UsersPage.tsx`: the invite window closes before the list is read again. So do the other questions on that page.
- `support/SupportModal.tsx` is in the header, which stays when the page changes. After Leave it is closed and empty. Without this, each next page would ask about a window nobody sees.
- While a window holds typed text, the keyboard shortcuts that go to another page stand down. That comes with the guard of the page.
- No new text, no change of a translation.
- Node here is 22.24.0, not the pinned 22.23.4.

## Checks

| Check | Result |
|---|---|
| Web tests: every folder with a changed file or a window that uses the hook, every web test that reads the source from disk, every test that names one of the guards | 1338 of 1338 files ran, 23181 tests: 1 failed, 1 is a todo. The failed one is `ScriptList.filterBar.test.tsx`, which fails on the base branch too. Run before the second round of changes (`cf68d0aa58`) |
| Again at the last commit: `settings`, `aiOperator`, `admin` (all that the second round touched) and the tests that read the source | 554 of 554 files, 10947 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 7002 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped |
| API tests, contract tests, integration tests | not run: nothing under `apps/api` changed |
| Review | one reviewer, one round: six points, all put in |

## Seen red

- The hook: 7 of 11 new tests failed before the change, because nothing was registered. The two about a discard and a save passed then, since nothing could ask; they were not seen red by themselves.
- The windows: with the hook changed and the windows as before, 24 tests in 19 files failed. Three of them are older tests of the contract editor, which say that a created contract and a deleted draft are left without a question.
- Script editor, billing settings, custom field, SSO provider: 7 failed in the same way.
- Second round (after the review): the recipe window after the start, the new access review, the custom field, the SSO provider and the access of a user, each without its line.

## To look at in a browser

jsdom has no real Back, no reload and no prompt of the browser. Nothing here was looked at in a browser.

1. Devices, a device with an open alert, "Create ticket". Type a title. Press Back: one question. "Cancel": the window and the text are still there. Back again, "OK": the page before. Data: one alert.
2. The same window with text. Reload: the prompt of the browser, once.
3. The same window with text. Change the organization in the header: one question; "Cancel" keeps the organization too. Data: two organizations.
4. Agreements, Templates, "New template". Type a name and create it: the page of the template opens without a question. Data: a person who may write agreements.
5. Settings, Tool sources, "Add". Create one: its page opens by a full load, without the prompt of the browser. Data: an address of a tool source under `example.com`.
6. A contact, "Offboard". Change the auto-reply, preview, start: the task opens without a question. Data: the operator tasks switched on, a contact, a ready recipe.
7. Cloud backup, Microsoft 365, "Grant access": the way to Microsoft opens without the prompt of the browser. Data: the platform application set up.
8. The help menu, "Contact support". Type a message and press Back, "OK": the next page asks nothing, and the window is empty when it is opened again. Data: support switched on.
9. Settings, API keys: create a key and press Back before it was copied: the question speaks of the key. Data: none.
10. A window with text while the session ends (sign out in another tab, then save). See the first decision below.
11. Firefox and Safari: step 1 and step 2.

## Decisions for the owner

1. **An ended session.** When a request is refused because the session ended, the way to the sign-in page now asks about the typed text. Pages with the guard did this before; now windows do too. It can come twice: the prompt of the browser for the full load, and then the question for `navigateTo('/login')` of the window. Recommendation: keep the question, and let only `handleSessionExpired` go to the sign-in page. That is one change in the sign-in code, not one in each window.
2. **The words when leaving.** The question is the one of the window: "Discard unsaved changes? What you entered has not been saved. Closing the window discards it." For Back this is a little off. Recommendation: keep it now; a text of its own for leaving would be one new text in 8 languages.

## Lines for files of others

- `apps/web/src/components/settings/RolesPage.tsx`, in `handleCreateSubmit`: close first, so that "Open this organization" in the message asks nothing about the saved role. The same order fits the edit and the clone.

  ```ts
        handleCloseModal();
        sayCreated(data);
        void fetchRoles(true);
  ```

- `settings/aiModels/ConnectionDrawer.tsx` (lines 176, 261, 316), `ManualModelForm.tsx` (67), `OfferingDrawer.tsx` (255, 262, 298, 304): the list behind the closed drawer. The order of the partial save (line 191) stays.

  ```ts
        onClose();
        await onSaved();
  ```

- `security/detectionRules/RuleSetEditor.tsx`, in `submitRule`: `void afterRuleMutation(body, set);` instead of `await`, if nothing else there needs the wait. Not tried.
- `docs/agents/ui-coherence.md`, rule 14, one more line:

  ```md
  - A window that can hold typed text uses `useDiscardGuard`. It asks before the window closes and before the page is left. `dirty` is false while the window is closed, and a window that goes to another page after a save calls `release()` first.
  ```

- `apps/web/src/components/scripts/ScriptList.filterBar.test.tsx`: one test fails on the base branch too ("leaves a question asked meanwhile about other rows open").

## Release note

Text you typed in an open window is no longer lost without a question when you press Back, follow a link, change the organization or reload the page. Breeze asks once, as it does when you close the window.

## Pull request text

**fix(web): typed text in an open window survives Back and a reload**

About 75 windows ask before Escape or a click beside them drops typed text. Back, a link, a change of the organization and a reload closed the page with the window, and the text was gone without a question.

`useDiscardGuard` now registers the typed text with the guard of the page (`lib/unsavedWork.ts`). Every window gets the same question, once, without a change of its own.

- **After a save nothing is asked.** The hook returns `release()`. A window that goes to another page after it saved calls it first, because the next render comes too late. A discard that was answered releases by itself.
- **A closed window holds nothing.** Windows that stay mounted now count their text only while they are open.
- **No second question.** Where the page registers the same edits and knows better when they are settled (contract editor, script editor, cloud backup wizard, organization billing, tabs with forms), the hook leaves it to the page with `holdsPage: false`.
- **Support request.** Its header stays when the page changes, so the window closes and empties after Leave.

A request on its way, and then Back, still asks.

Tests: the hook against links, Back, code that navigates and a reload; each window that leaves the page after a save, at the moment it leaves; the windows that stay mounted, once they are closed.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXGsP8mxPaML7Jn1k9U
