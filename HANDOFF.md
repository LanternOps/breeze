# Windows ask before they close: policies, fleet, scripts and questions with a text field

Branch `fix/windows-ask-the-rest-work`, from `origin/fix/shared-parts-joined-63`. No pull request is open.

| # | Point (`apps/web/src/components/`) | Result | What counts as typed / why not |
|---|---|---|---|
| 1 | `configurationPolicies/featureTabs/OneDriveLibraryPicker` | fixed now | the id and the name typed by hand, not the search. They also survive Retry and the toggle, which threw them away |
| 1 | `configurationPolicies/page/CopyPolicyDialog` | fixed now | name, owner or parent that differs from the proposal |
| 1 | `deliverables/OccurrenceDrawer` | fixed now | note, reason, chosen report, another date. Small change, see decision 2 |
| 1 | `fleet/FindingDrawer` | fixed now | the note, also while its field is folded. "Acknowledge" no longer deletes it |
| 1 | `fleet/FixPickerModal` | fixed now | the service, or a chosen script (it comes with typed parameters) |
| 1 | `flows/FlowRunDialog` | fixed now | every input, another organization |
| 1 | `logs/SaveLogSearchDialog` | fixed now | the name |
| 1 | `monitoring/DeployMonitorDialog` | fixed now | a typed name, not the proposed one. Cancel still stops a run over several monitors without a question |
| 1 | `reports/series/CombineDialog` | fixed now | name, target, each decision about a CC address |
| 1 | `scripts/scriptListActions` (change category) | fixed now | the category |
| 1 | `software/AddPackageModal` | fixed now | every field. Cancel during an upload still stops it at once, without a question |
| 2 | `cisHardening/CisRemediationDecision` | fixed now, is a `Dialog` now | the note. It also stays when one approval could not be queued |
| 2 | `devices/EdrActionButtons` | fixed now, is a `Dialog` now | the reason. A refusal closed the window before; now it stays with the reason |
| 2 | `fleet/DismissFindingsDialog` | fixed now, is a `Dialog` now | the reason. Left: the page around it still closes it after a refusal, see "Lines for files of others" |
| 2 | `settings/AiAgentGraduationPanel` (take a grant away) | fixed now | the reason. A refusal closed the window before; now it stays with the reason |
| 2 | `settings/aiAgents/AgentCircuitNotice` | fixed now, is a `Dialog` now | the reason |
| 2 | `trustCenter/TrustAccessSection` (deny) | fixed now | keeps its note on purpose: closing asks nothing, the page is held until the request is settled |
| 2 | `aiOperator/DelegateToOperatorButton` | fixed now, is a `Dialog` now | the service, if it is not the one it was opened with; `release()` before the task opens |
| 2 | `shared/windowsAskBeforeTheyClose.test.ts` | fixed now | reads each `ConfirmDialog` with a text field too. Without the repairs it names exactly the seven files above |
| 3 | `workspace/WorkspaceChatPanel`, `ai/CreateTicketFromChatModal` | fixed now | what a person entered stays; the draft fills the other fields; the focus stays too |
| 4 | `auditBaselines/BaselineFormModal` (sent later) | fixed now | a chosen organization, not the one in view |

## Deviations

- **Five questions are a `Dialog` now.** Looked at in a browser (the question for several findings, 1100 and 375 px): the amber question over the amber question had the same width, icon and buttons, "Discard" above "Dismiss". CIS decision and EDR are amber or red depending on the action, so they changed as a whole; the red button stays for rejecting and isolating, the octagon is gone. The grant and the denied request are always red and stay a `ConfirmDialog`.
- **`ai/CreateTicketFromChatModal.tsx` is not in the list "Yours"**, but it is the window of point 3, and dropping the `key` alone would not fill the fields. It was changed for that only.
- `devices/BulkPurgeDialog` and `devices/networkDevice/settings/DangerSection` came up in the wider test. Both only ask for something typed to confirm and stand in the list with that reason. The files were not changed.
- The questions that close themselves are tested together in `shared/questionsWithAField.asks.test.tsx`: no `onClose` of a test hears of them.
- Two existing tests changed their meaning. `AddPackageModal.test.tsx`: Cancel answers the question first. `FindingsFeed.test.tsx`: the drawer can no longer be closed while a dismissal is sent, so the late answer is tested with a step back.
- A step back within one page (only the part after `#` changes) closes `FindingDrawer` without a question, as in all windows that use `useDiscardGuard`. That is the open decision 1 of the first package.
- An answer that says the record has moved on still closes the CIS decision and the combine window. That was so before, on purpose.
- The branch `handoff/…` was replaced with each update, so that it holds one commit.

## Checks

- Web tests: 1892 of 1892 files passed (32850 tests passed, 1 todo). These are all tests of the 18 folders `ai`, `aiOperator`, `auditBaselines`, `cisHardening`, `configurationPolicies`, `deliverables`, `devices`, `fleet`, `flows`, `logs`, `monitoring`, `reports`, `scripts`, `settings`, `shared`, `software`, `trustCenter`, `workspace`, and the 250 web test files that read the source from disk. The web app has 3847 test files; the others did not run.
- `npx astro check`: 7384 files, 0 errors, 0 warnings, 539 hints.
- `pnpm pre-pr`: **80 passed, 1 failed.** The failure is `golangci-lint` in the Go agent: `pcap.h` (libpcap) is not installed here. This branch changes no Go file. The linter gave no result, so CI has to give it.
- No API test ran: no route or service changed.
- One reviewer read the difference, one round: 10 findings. Fixed: an approval that could not be queued, "Acknowledge" that deleted the note, a typed policy name while "existing" is chosen, the page for a kept note, the size of five titles, a misleading line in a test. The others stand under decisions and lines for others.

## Seen red

- BaselineFormModal: "Escape asks: expected null not to be null" for a chosen organization.
- Point 1: 9 new test files with 28 tests against the unchanged code, 25 red. 21 were red for the right reason: no question, the page not held, the window closed during the request, or the text gone after Retry. The 4 of `OccurrenceDrawer` first failed on incomplete test data. They were run again against the old drawer once the data was complete: 4 of 4 red, "Escape asks" and the page not held.
- Point 2: six questions red with "Escape asks: expected null not to be null"; the denied request red on "the page asks"; the wider guard test named the seven files when their old source was put back.
- Point 3: "Printer on floor 2" was replaced by the draft, and a chosen status was overwritten. The other three tests of that group hold what already worked.
- From the review: four more tests, each red before its fix (approval not queued, acknowledge, folded policy name, kept note of a denied request).

## To look at in a browser

Data: one partner with two organizations, one of them with a name of 69 letters, and a computer with a name of 49 letters.

1. Fleet findings, tick 4, Dismiss: type a reason, press Escape. The question lies over the window and looks different from it. Escape again closes only the question. Look at 360, 768 and 1280 px, light and dark.
2. Configuration policy, OneDrive Helper, without a Microsoft 365 connection: add a library by hand, type an id, press Done, a link and the organization switcher. One question each.
3. Policy, Copy: type a name, copy. The copy opens without a question.
4. Flow with two inputs, Run: fill one, press a link; then start it. The run opens without a question.
5. Software, Add package with a file of 200 MB: Cancel during the upload stops it at once. Before the upload, Cancel asks.
6. Monitors, tick 5, attach to a new policy with a typed name: Cancel during the run stops it without a question.
7. CIS, pending remediations, tick 30, Reject with a note: the list scrolls in the window, the buttons stay in view at 360 x 640.
8. Computer with an EDR agent, Isolate with a reason while the vendor is not reachable: the message comes, window and reason stay.
9. Wisp chat with a long conversation, Create ticket: type a subject while the draft is written. It stays with the cursor in it, and the other fields fill.
10. Trust page, deny a request: type a note, press Escape, then a link. The page asks. Open the same request again: the note is there.
11. Alert with a service, Delegate to Operator: close at once (no question), then change the service and press Escape.

## Decisions for the owner

1. **Group change in "Combine reports"** still replaces a typed name and the CC decisions without a question, because the other group has its own. Recommendation: keep the entries per group, in a later change.
2. **In one drawer, another action takes the typed text** (`OccurrenceDrawer`): opening the action of another row, removing evidence, or the Cancel under the field. The Cancel under the note of a finding does so too. Recommendation: leave the two Cancel buttons, which say what they do. For the other rows, disable their actions while something is typed.
3. **Five windows now carry the same two buttons.** Recommendation: let `ConfirmDialog` have a third `variant` without icon and with the normal button, and take the five back to it.
4. `AddPackageModal`: after the package was created but its version failed, Discard says "has not been saved", although the package stays in the library (as before, and a message says so). Recommendation: a question of its own, in 8 languages.

## Lines for files of others

**`fleet/FindingsFeed.tsx`**, `dismissAsked`: after a refusal the question and its reason go. Not tried:

```ts
    if (!question || dismissing) return;
    setDismissing(true);
    let refused: FleetFinding[] = [];
    try {
      const outcome = await dismissFindings(question.findings, note, t);
      if (!outcome.signedOut) refused = outcome.failed.map(({ finding }) => finding);
      selection.untickRows(outcome.dismissed);
      applyChanges(outcome.dismissed, { reread: outcome.failed.length > 0 });
      showDismissOutcome(outcome, t);
    } finally {
      answered.current = refused.length === 0;
      setDismissing(false);
      // What was refused is asked about again, with the reason.
      setQuestion(refused.length > 0 ? { ...question, findings: refused, gone: 0 } : null);
    }
```

**Whoever merges the windows of devices and billing:** their lines in `NO_HOOK` are untouched. The test names each one that has to go.

**Documentation:** `docs/agents/ui-coherence.md`, rule 14, under "holds this rule": "It reads a `ConfirmDialog` with a text field too. Where the first question would be amber as well, use a `Dialog`, so that the two can be told apart." `apps/docs`: nothing.

## Release note

More windows ask before typed text is lost: copying a policy, adding a OneDrive library, running a flow, fixing or dismissing fleet findings, saving a log search, attaching monitors, combining reports, adding software, saving a proposed script to the library, resetting an AI agent, and deciding on a CIS remediation. If the server refuses, EDR actions and the removal of a grant now keep the window and your reason; if the action was done already, the window closes and the page shows the current state. When you create a ticket from a Wisp conversation, what you type while Wisp writes the draft stays.

## Pull request text

**fix(web): the remaining windows and questions ask before typed text is lost**

Typed text in 11 windows and 7 questions was lost by Escape, a press beside the window, Cancel, a link or a switch of the organization. They now use `useDiscardGuard`.

- It asks only when something differs from what the window proposed. While a request is on its way the window stays; after a save nothing asks.
- EDR actions and the removal of a supervised grant keep the window and the reason after a refusal. They closed before.
- The note of a denied trust access request is still kept on purpose; it now holds the page.
- Five questions become a `Dialog`: an amber question over an amber question looked the same.
- The ticket window in the Wisp chat is no longer mounted anew when the draft arrives. What a person entered stays, and the draft fills the other fields.
- A chosen organization counts as a change of a new audit baseline.
- `windowsAskBeforeTheyClose.test.ts` reads a `ConfirmDialog` with a text field too.

No new setting, no new text, no API change.

Tests: 12 new test files, adapted tests for the software package, the fleet findings and the Wisp chat.

Refs #14905

## Round 2

Five commits on `fix/windows-ask-the-rest-work`. No pull request is open, nothing was merged into the branch.

| # | Point | State | Commit |
|---|---|---|---|
| 1 | A window that stays although the thing is done | fixed in `devices/EdrActionButtons` and `settings/AiAgentGraduationPanel` | `8bfb522def` |
| 2 | The page asks about a note that nobody can reach | fixed | `1b6b3f8eb6` |
| 3 | Long names leave the window for Wisp | fixed, measured | `8be11832ab` |
| 4 | `ai/SaveProposalToLibraryDialog` | fixed, is a `Dialog` now | `63231dd18f` |
| 5 | The guard test | both rules added | `6ce2bb8acf` |
| 6 | Release note | corrected, here and above | this file |

**1.** On `action_in_progress`, `action_recently_requested`, `already_revoked`, `already_demoted` and `no_promoted_grant` the window closes and the list is read again, with the message as before. When the outcome is not known (`mayHaveHappened`), window and text stay and the list is read again. Any other refusal keeps the window and reads nothing.

The same pattern in the other windows of this branch, found by reading, **not repaired**:

- `deliverables/OccurrenceDrawer`: after a lost answer, a second Deliver, Waive or Reschedule can get 409 `INVALID_OCCURRENCE_TRANSITION`. The form stays and the row keeps its old state until the drawer is opened again.
- `fleet/FindingDrawer`: a second Dismiss gets 400 "Cannot dismiss a finding with status 'dismissed'", without a code. The drawer keeps the note and the old status. It needs a code from the API, or a new read after each failure.
- `ai/SaveProposalToLibraryDialog`: once the proposal is saved, a second Save gets 409 or 403. The window stays. The card behind it cannot simply be read again: it shows its loading line meanwhile and takes the window and the text with it.
- Not affected: `CisRemediationDecision` (closes and reads again already), `AgentCircuitNotice` (the server takes a second reset), `DelegateToOperatorButton` (sends the same key again).
- The windows that create something (copy of a policy, run of a flow, fix, log search, package, baseline): I did not check whether a second press after a lost answer creates it twice. That is another question than this point.

**2.** The note goes when its request is approved or denied here, when the server answers 404 or 409, and when a read of the list shows it decided by somebody else, or shows all requests it would have to be among without it. An approval whose answer was lost now reads the list again. The note stays when the approval was refused for another reason (nothing to share, page not published). Left: with a search or on another page of a long list, a request that somebody else decided cannot be seen, so the page still asks until a read shows it. `TrustAccessRequestList.tsx` was changed for this.

**3.** Chromium, a name of 49 times "W" and an organization of 64 letters without a space. Distance of the text from the edge of the window, in px; plus is outside:

| Width | Organization before / now | Computer before / now |
|---|---|---|
| 320 | +269 / -144 | +531 / -34 |
| 360 | +229 / -170 | +511 / -26 |
| 1280 | +109 / -228 | +451 / -31 |

**4.** Name, description and owner count, measured against what the window proposed. Words, fields, buttons and test ids are as before. New to see: it lies over the page instead of inside the card, and its name "Save to library", which only a screen reader heard, stands as the title.

**5.** What turned up:

- Hand-made `role="dialog"` with a text field: `ai/SaveProposalToLibraryDialog` (repaired), `time/TimerWidget` (in the list: "to do: the description, on Cancel, Escape, a link and a switch of the organization"), and four that need no question: `devices/DeviceGroupMenu`, `shared/filter/AddFilter`, `shared/list/ColumnChooser` (search) and `devices/networkDevice/ProxyConnectPopover` (a port and an agent looked up by name).
- `useDiscardGuard` whose `requestClose` is not used: `discovery/AcknowledgeChangesDialog`, `incidents/IncidentTextDialogs` and `remote/RegistryEditor`. All three do it on purpose, as the comments and the code there show, and stand in a list of their own with the reason.
- Still not seen: a `requestClose` that stands on one way out and not on another.

### Seen red

- Point 1: 7 tests. EDR: the list was not read for the two codes and for 502. Grant: the window stayed for the three codes, nothing was read after 500. The tests for a plain refusal were green before and after, as they should be.
- Point 2: 5 tests, "expected true to be false" on "the page asks": approval, decided by somebody else (two ways, and with the filter "awaiting your decision"), lost answer. Three more hold what must stay and were green before too. The one with the filter was written after the repair and then run against the old source.
- Point 3: 1 test, the class was missing.
- Point 4: 2 tests. The first failed because neither Escape nor a press beside it did anything ("Escape closes: expected to be called 1 times, but got 0"); the old box could not get as far as the questions. The second failed on "the page asks".
- Point 5: with the old source of `SaveProposalToLibraryDialog` the test names exactly that file. The three files with an unused `requestClose` and `ProxyConnectPopover` were named before they were in the lists.

### Checks

- Web tests: 1534 of 1534 files passed (27361 tests passed, 1 todo). These are all tests of `components/ai`, `aiOperator`, `devices`, `settings`, `shared` and `trustCenter`, of `src/lib` and `src/locales`, and the 250 files that read the source from disk. The web app has 3848 test files; the others did not run.
- `npx astro check`: 7385 files, 0 errors, 0 warnings, 539 hints.
- No new text, so no language file changed. No API file changed, no API test ran. `pnpm pre-pr` was not run again.

### To look at in a browser

1. A computer whose EDR isolation is in progress: open Isolate in two tabs, confirm in both. The second closes with the message "already in progress", and the button is off.
2. Script proposal, verified: "Save to library" from the Wisp chat, from Approvals and from its own page. The window lies over each of them; type a description, press Escape: one question. My own look was outside the app, in the light theme, at 320, 360 and 1280 px, and not all colours of the buttons were built there.
3. Trust page: type a note for a denial, Cancel, approve the same request, then press a link. Nothing asks.

### Corrected sentences

**Pull request text**, in place of "Typed text in 11 windows and 7 questions was lost ... They now use `useDiscardGuard`.":

> Typed text in 12 windows and 6 questions was lost by Escape, a press beside the window, Cancel, a link or a switch of the organization. They now use `useDiscardGuard`. A seventh question keeps its note on purpose and holds the page until its request is settled.

In place of "EDR actions and the removal of a supervised grant keep the window and the reason after a refusal. They closed before.":

> EDR actions and the removal of a supervised grant keep the window and the reason after a refusal. When the action was done already, they close and read the page again; when no answer came, they stay and read it again.

In place of the sentence on `windowsAskBeforeTheyClose.test.ts`:

> `windowsAskBeforeTheyClose.test.ts` also reads a `ConfirmDialog` with a text field and a `role="dialog"` written by hand, and checks that the `requestClose` of each guard is used.

"Five questions become a `Dialog`" stays. To the line on tests: 13 new test files.

**Release note**, the whole text (also replaced above):

> More windows ask before typed text is lost: copying a policy, adding a OneDrive library, running a flow, fixing or dismissing fleet findings, saving a log search, attaching monitors, combining reports, adding software, saving a proposed script to the library, resetting an AI agent, and deciding on a CIS remediation. If the server refuses, EDR actions and the removal of a grant now keep the window and your reason; if the action was done already, the window closes and the page shows the current state. When you create a ticket from a Wisp conversation, what you type while Wisp writes the draft stays.
