# Windows ask before they close: work, money, settings

Branch `fix/windows-ask-before-they-close-work`, from `origin/fix/shared-parts-joined-60`. No pull request is open.

| # | Window (`apps/web/src/components/`) | Result | What counts as typed / why not |
|---|---|---|---|
| 1 | `ai/CreateTicketFromChatModal` | fixed now | every field that differs from Wisp's draft |
| 2 | `aiAgents/ImpactWeightsDrawer` | fixed now | minutes that would be saved differently; "1.50" for 1.5 is no change |
| 3 | `aiAgents/WispTrustAcknowledgeDialog` | fixed now | the reason; not the code of six digits |
| 4 | `aiAgents/WispTrustPromotion` (remove) | fixed now | the reason |
| 5 | `auditBaselines/BaselineFormModal` | fixed now | name, system, profile, active, settings; the X too |
| 6 | `billing/InvoiceSendComposer` | fixed now | not the address filled in from the billing contact |
| 7 | `billing/quotes/AcceptOnBehalfDialog` | fixed now | also a chosen file; not the address filled in; nothing once the acceptance is recorded |
| 8 | `billing/quotes/DeclineOnBehalfDialog` | fixed now | how, reference, reason |
| 9 | `billing/quotes/QuoteOrderTracking` | fixed now | not the quantities and the vendor it filled in; it also stays while the order is sent (it closed before) |
| 10 | `billing/quotes/QuotesPage` (new quote) | fixed now | title, source, site, another organization; `release()` before the new quote opens |
| 11 | `callerVerification/ContactVerificationDrawer` | fixed now | the reason for lifting a block; it also survives a reload that fails. The directory search is a search field: no question |
| 12 | `callerVerification/VerifyCallerModal` | fixed now | the note of a callback, while it can still be sent |
| 13 | `common/useLinkDialog` | fixed now | an address that differs from the one it opened with |
| 14 | `settings/ArchiveOrgModal` | left | one number of days, no text: in the list of the guard test |
| 15 | `software/EditPackageDialog` | fixed now | before, Escape and a press beside did nothing, and Cancel lost the text without a question |
| 16 | `tickets/RecordApprovalDialog` | fixed now | every field |
| 17 | `trustCenter/TrustDeclarationsSection` (declare) | fixed now | statement, another document |
| 18 | `trustCenter/TrustPublishDialog` | fixed now | the name of the person who agreed |
| 19 | `alerts/AlertActionDialogs` (resolve) | fixed now | the note |
| 20 | `alerts/delivery/EscalationPolicyDrawer` | was fixed already | `EscalationPoliciesSection` asks (`DiscardQuestion`) and holds the page (`useUnsavedGuard`) |
| 21 | `alerts/delivery/RoutingRuleDrawer` | was fixed already | `RoutingSection`, the same way |
| 22 | Guard test `shared/windowsAskBeforeTheyClose.test.ts` | added | |

## Deviations

- **Back is not asked about in every case.** A step back within one page (only the part after `#` changes) passes `lib/unsavedWork.ts` without a question, as before. It matters most for the two caller verification windows, which open with an address of their own (`#contacts/<id>/verification`, and the expanded ticket page): Back closes them and the text is gone. The repair belongs in the shared hook or the callers, which are not mine. Lines below.
- Selects, check boxes and a chosen file count as well as text, as in the windows that asked already.
- An answer that says the record has moved on (409, for the promotion also 404) still closes windows 4, 16 and 18, and "Reload" in window 3 does too. That was so before.
- The name of each window in the tests is its English title. No new text: the question has its own words in all 8 languages.
- Nothing was measured at 360, 768, 1024 and 1280 px: no layout or class changed but `disabled:opacity-*` on buttons that are now off while a request runs. The question is the shared `ConfirmDialog`.

## Checks

- Web tests: 1369 of 1369 files passed (25021 tests passed, 1 skipped, 1 todo). These are all tests in the folders `ai`, `aiAgents`, `alerts`, `auditBaselines`, `billing`, `callerVerification`, `common`, `settings`, `shared`, `software`, `tickets`, `trustCenter`, `workspace`, `organizations` and `dashboard`, the alert tests of `devices`, and the 259 files that match a search for tests that read the source. Two comments were changed during that run; the tests of those two files ran again afterwards and passed.
- `npx astro check`: 7355 files, 0 errors, 0 warnings, 537 hints.
- `pnpm pre-pr`: **81 passed, 1 failed.** The failure is `golangci-lint` in the Go agent: `pcap.h` (libpcap) is not installed on this machine. This branch changes no Go file. The linter did not get a result here, so CI has to give it.
- No API test ran: no route or service changed.
- One reviewer read the difference and found no fault in the new logic. Two comments came out of it; its other findings concern files of others and stand below.

## Seen red

- The 13 new files (33 tests) ran against the unchanged code: 30 red. In seven of the files that was partly because the test had the wrong title of a window. With the titles corrected, 17 of their 20 tests were red for the right reason: Escape, a press beside or Cancel closed without a question, the page let go, or the window closed during the request.
- "a reload that fails does not cost the reason" first failed on a wrong button name. Run again with the old drawer it fails because the field is gone.
- `QuotesPage.test.tsx` (2), `SoftwareCatalog.test.tsx` (1) and `editorLinks.test.tsx` (4): red on the unchanged windows, "Unable to find settings-discard-dialog / -confirm".
- The guard test: with the hook taken out of `tickets/RecordApprovalDialog.tsx` it names that file.

## To look at in a browser

Data: one organization with a name of 69 letters and one computer with a name of 49.

1. Invoice with a billing contact, Send: close at once (no question). Type a message, press Escape: the question lies over the composer. Escape again closes only the question. At 360 px both are usable.
2. Draft quote in the long organization, accept for the customer: type a reference, then Cancel, a press beside, a link in the navigation, a switch of the organization. One question each. Then record it: no question.
3. Quotes, New quote: type a title, create. The new quote opens without a question.
4. A quote text block: mark words, Link, type an address, Cancel, Discard. The focus is in the text and the words are still marked.
5. Contact with a blocked verification: type a reason, open Verify caller over it, press Escape. Only the upper window closes, and the reason is still there.
6. Alert on the computer with the long name, Resolve: type a note, press Escape. Keyboard alone: Tab stays in the question, and Keep gives the focus back to the note.
7. Firefox and Safari: a link and Back to another page with a typed baseline.

## Decisions for the owner

1. Should Back within one page ask too? Recommendation: yes, in `useDiscardGuard`, so that every window gets it at once.
2. Should the guard test also read `ConfirmDialog` with a text field? Recommendation: yes, once the two groups of windows are merged. At least these have one: `cisHardening/CisRemediationDecision`, `devices/EdrActionButtons`, `fleet/DismissFindingsDialog`, `settings/AiAgentGraduationPanel`, `settings/aiAgents/AgentCircuitNotice`, `trustCenter/TrustAccessSection`, `aiOperator/DelegateToOperatorButton`.
3. 16 more windows lose typed text and were in nobody's list. They stand in the guard test as "to do": `billing/InvoiceDetail`, `billing/InvoicesPage`, `billing/quotes/QuoteActions`, `configurationPolicies/featureTabs/OneDriveLibraryPicker`, `configurationPolicies/page/CopyPolicyDialog`, `deliverables/OccurrenceDrawer`, `dr/DRPlanEditor`, `fleet/FindingDrawer`, `fleet/FixPickerModal`, `flows/FlowRunDialog`, `incidents/IncidentTextDialogs`, `logs/SaveLogSearchDialog`, `monitoring/DeployMonitorDialog`, `reports/series/CombineDialog`, `scripts/scriptListActions`, `software/AddPackageModal`. Recommendation: one more round, first `DRPlanEditor` (a whole plan) and `QuoteActions` (an e-mail).

## Lines for files of others

**Whoever merges the windows of devices, discovery, patches, security and remote tools:** take each repaired file out of `NO_HOOK` in `shared/windowsAskBeforeTheyClose.test.ts`; the test fails until then and names it. Listed as "in work":
`devices/`: AddDeviceModal, AddNetworkAssetModal, AssignParkedDeviceDialog, DeviceCompare, DeviceGroupFormDialog, DeviceVulnerabilitiesTab, ForceRebootDialog, LinkGroupAddMemberDialog, MaintenanceModeDialog, ManualAssetModal, MoveDeviceOrgDialog, ReliabilityBaselineDialog, ScriptPickerModal, deployKeys/DeployKeyIssueDialog, networkIsolation/IsolationActionDialog, startChat/StartChatDialog; `discovery/`: AcknowledgeChangesDialog, NetworkChangeDetailModal; `pam/`: PamRespondModal, PamRevokeModal, PamRuleModal, PamSignerGroupsTab; `patches/`: HoldVersionDialog, PatchApprovalModal; `remote/`: EventViewer, NewFolderDialog, RegistryEditor; `security/`: RecoveryKeysPanel, sweeps/SweepDialog; `vulnerabilities/`: VulnBulkActionModal.
Some of these need no question (a search field, a code of six digits, an address that is only shown). Give those the real reason instead of "in work": LinkGroupAddMemberDialog, EventViewer, AssignParkedDeviceDialog, MoveDeviceOrgDialog, AddDeviceModal, DeviceCompare.

**`settings/useDiscardGuard.tsx`** (Back within one page; written from `settings/unsavedForms.tsx`, not tried):

```ts
const attempt = useRef({ holds: () => false, ask: () => {} });
attempt.current = {
  holds: () => holdsPage && (typeof dirty === 'function' ? dirty() : dirty),
  ask: () => { if (!busy) setAsking(true); },
};
useEffect(() => claimHashChange((event) => {
  if (!attempt.current.holds()) return false;
  seedRouterHistoryState();
  pushUrl(event.oldURL);
  attempt.current.ask();
  return true;
}), []);
```

**`billing/InvoiceActions.tsx`**, `issue()`: a refused "Issue & send" closes the composer, and the typed e-mail is gone. After a definite refusal it can stay. Not tried:

```ts
// next to `let askAgain = false;`
let refusedByServer = false;
// in the `if (err instanceof ActionError)` of the catch
refusedByServer = err.status >= 400 && err.status < 500;
// in the finally, in place of `if (!askAgain) …`
if (!askAgain && !refusedByServer) setIssueSendOpen(false);
```

**`workspace/WorkspaceChatPanel.tsx`**: the window for a new ticket opens while Wisp still writes the draft, and `key={draft ? "draft" : "manual"}` mounts it anew when the draft arrives: what was typed until then is lost. Open it once the draft has arrived or failed, or keep the key while something is typed.

**Documentation:** `docs/agents/ui-coherence.md`, rule 14, behind the paragraph on `useDiscardGuard`: "Held by `apps/web/src/components/shared/windowsAskBeforeTheyClose.test.ts`; a window that needs no question stands there with the reason." `apps/docs`: nothing found that describes how these windows close.

## Release note

Windows for tickets, invoices, quotes, caller verification, audit baselines, software packages, trust pages, alerts and Wisp now ask before typed text is lost, whether you press Escape, Cancel, beside the window or a link, or switch the organization. They stay open while a request is on its way.

## Pull request text

**fix(web): windows for work, money and settings ask before they close**

Typed text in 18 windows was lost by Escape, a press beside the window or Cancel, and by a link or a switch of the organization. Each of them now takes its `onClose` from `useDiscardGuard`, which asks once.

- It asks only when something differs from what the window opened with. What a window filled in itself (the address of the billing contact, the quantities of an order, Wisp's draft of a ticket) does not count.
- While a request is on its way the window stays. After a refusal the text stays too; after a save nothing asks.
- The reason for lifting a caller verification block survives a reload that fails.
- `windowsAskBeforeTheyClose.test.ts` reads every component with a `Dialog` or `Drawer` and a text field. It expects one of the three hooks, or an entry with a reason.

No new setting, no new text, no API change.

Tests: 13 new test files, adapted tests for quotes, the software library and the link window.

Refs #14905
