# Handoff: windows ask before they close — Back within a page, devices and security

Branch: `fix/windows-ask-the-rest-devices`, from `origin/fix/shared-parts-joined-63` (`a99969190d`). No pull request is open.

**Before this merges: three lines in files of others (section 6, A1 to A3).**
- **A1, `TimesheetPage.tsx`:** without it two tests are red on this branch (`TimesheetPage.twoForms.test.tsx`, "Open in week asks once…"), because Log time asks when only the view changes.
- **A2, `OrgPortalUsersEditor.tsx`:** without it Back in the organization settings asks twice about a typed portal invitation. No test shows that; it was found by reading.
- **A3, `SoftwareCatalog.tsx`:** without it one test is red on this branch (`DeploymentWizard.deviceList.test.tsx`, "stays open while the deployment is being created…"), because the wizard asks when only the tab behind it changes.

Each line was tried here and the red tests passed with it. Then it was taken back.

| Point | Result | Where |
|---|---|---|
| 1. Back within one page | **fixed now** | `lib/unsavedWork.ts` (`guardHashChange`), `useDiscardGuard` (`closesOnHash`), `unsavedForms` uses it. Three lines are left for files of others (A1 to A3) |
| 2. `ManualAssetModal`, `ScriptPickerModal`, `PamRespondModal`, `PamRevokeModal`, `PamSignerGroupsTab`, `HoldVersionDialog`, `PatchApprovalModal`, `NewFolderDialog` | **fixed now** | each has left the list of the test |
| 2. `AddDeviceModal`, `DeviceCompare`, `LinkGroupAddMemberDialog` | **no question needed** | stay in the list with the real reason: a link to copy (and choices), a link to copy, a search field |
| 2. `DeviceVulnerabilitiesTab`, `VulnBulkActionModal`, `MoveDeviceOrgDialog`, `EventViewer` | **left**, as asked | lines in section 6 (B to E) |
| 3. `NetworkChangeDetailModal`: Close does nothing after a link | **left** | the fault is in `NetworkChangesPanel.tsx`, which is not mine: `linkDevice` waits for the list, and the window is not told when the request was answered. Line F was tried here with a test and taken back |
| 3. `SweepDialog`: "View running sweep" | **fixed now** | asks first, then changes the address |
| 3. `DeviceGroupFormDialog`: compare of the members | **fixed now** | `useMemo` with a `Set` |
| 3. `DRPlanEditor`: old name after a save in part | **fixed now** | after such a save the form counts as changed |
| 3. `DeviceGroupsPage`, `onSaved` | **fixed now** | closes first, then reads |
| 4. "Reset to detected", Pause / Resume | **fixed now** | `aria-disabled`, reachable, one line says why; new key in 8 languages |

## 1. Deviations and what was decided

- **What counts as "closes the window".** The hook cannot know it, so a window may say it with `closesOnHash` (true, false or a function of the next and the current hash). Without it, every change asks except that of the shared list's own keys (`filters`, `group`, `q`, `class`, `sort`, `page`, `size`). A window that stays open and has not said so yet asks once too often and loses nothing; section 6, G names them.
- **Changed filter under a network change.** In today's code another filter leaves the detail window open with its note. Another tab or site closes it. So it asks for tab and site, not for the filter.
- **`AddNetworkAssetModal`.** Nothing is asked within a page. The one exception is another site on the Network page, which makes a new window.
- **Back is caught at the `popstate`.** The ticket list shows the other ticket there already, before the `hashchange`. An address that code writes itself is looked at only with the `hashchange`, so a save that then changes the address asks nothing.
- **A window over the cards of a tab:** the window asks, and while its request runs nobody does and the step is taken back.
- **`PamRevokeModal` stays while it is sent.** It could be closed before; its test said so and was changed to the rule.
- **`PamRespondModal`:** "Create rule from this request…" also drops the reason, so it asks too. The password and the code do not count.
- **`ManualAssetModal`:** linking still closes the window, but asks first when the fields hold changes. Who stays sees the link and can remove it.
- **`ScriptPickerModal`:** the arrow back to the list of scripts still drops the values without a question. It is a step within the window, not a way out of it. While "Schedule…" reads the organization, Cancel takes the press back at once and without a question, as before (two existing tests hold that).
- **`DRPlanEditor`:** after a save in part it asks even when nothing more was typed.
- **Cloud backup, a configuration that is being saved:** Back asked there and could leave during the save. It now stays, as the rule says, so `C2CDashboard.address.test.tsx` was changed: it leaves by the tab in place of Back and still proves that a late answer closes no other form.
- **Three more existing tests** now answer the question: two in `FileManager.newFolder.test.tsx`, and one in `AutomationForm.groups.test.tsx`, which was red on the base branch already.
- There is one commit for each point (point 3 has one for each fault), and five more for what the review and the whole suite found: two fixes of the shared code, a group or class of a list, "Schedule…", a marker on a link. Two commits change tests only.

## 2. Checks

| Check | Result |
|---|---|
| All web tests, in 16 parts | 3,835 of 3,835 files ran, also every test that reads the source |
| Parts 1 to 3 again on the finished source | 720 of 720 files passed, 12,152 tests |
| Every test about these questions, the address or the source, again on the finished source | 621 files ran, 619 passed; 3 tests in 2 files are red, and lines A1 and A3 turn them green |
| `pnpm pre-pr`, with the type check (`astro check`) and the linter of the web app | 80 of 81 checks passed. `golangci-lint` stopped because the machine has no `pcap.h`; no Go file was changed |
| API, contract and integration tests | not run: nothing of the API was changed |
| One reviewer, one round | 6 findings: 5 fixed in the shared code or the windows, 1 is line A2 |

- Parts 4 to 16 ran while the last fixes were made, so they did not all see the finished source. Each test that was red in them was repaired and ran again, apart from the three above.
- `RemoteToolsPage.questions.test.tsx` was red once under load and passed alone and in the last run. `ComplianceDashboard.requests.test.tsx` timed out once while two runs shared the machine, and passed in the last run.

## 3. What was seen red

- **Point 1:** 6 new tests of `useDiscardGuard` ("expected null not to be null": no question; the address had gone to `#list`). After the review 6 more: a second question from the router, from a page that closes the window itself and from a link in the window; a question for a list search; the page asking instead of the window; a question while a request ran.
- **Point 2:** 23 tests in 8 files: "Escape asks: expected null not to be null", and "Escape closes nothing … called 1 times" while a request ran. Two window names in the tests were wrong in the first run; corrected, they were red for the right reason too.
- **Point 3:** the address was `#sweeps&group=grp-9` before the answer; no question after a save in part; `includes` was called 2,000 times (fewer than 100 wanted); the form was still open when the list was read.
- **Point 4:** 3 tests: no `aria-disabled` on Reset, Pause and Resume.
- **Found by the whole suite:** the page was not held for up to a second after an answered step; Cancel did not take back "Schedule…"; a group or class of a list was asked about.
- **Not seen red:** the address tests of the single windows (`hashAsks`) were written after the hook, and so were the two for the patch review and the script picker.

## 4. To look at in a browser

Nothing here was looked at in a browser. Back was tested in jsdom only, so 1 to 5 matter most, in Chromium and in Firefox or Safari.

1. **Devices → Add manual asset.** Data: a person who may change devices. Type a name, press Back: one question, the address stays. Cancel, Back again: it asks again. Discard: the window closes with no second question, also none from the browser.
2. **Organization → Contacts → verification of a contact.** Data: caller verification on, a contact with a fence. Type a reason, press Back: one question; Discard leads to the list of contacts.
3. **Discovery → Changes → a change.** Data: one change that is not acknowledged, two sites. Type a note, press Back to another tab: one question.
4. **Tickets, split view → Record approval.** Data: two tickets, the second opened from the first. Type a note, press Back: the question comes before the other ticket is shown.
5. **Reports → Templates → a template.** Change an option, press Back: one question; Discard closes the window.
6. **Security scans → New sweep.** Data: a sweep that runs already for the same target. Choose "View running sweep": the address changes only after Discard.
7. **A network asset → Settings.** Data: an asset with a type set by hand and one with SNMP. Type a name: Reset is dim, can be reached with Tab, and the line beside it is read out. The same for Pause. Look at it at 375 px too.
8. **Privileged access → a request → Deny.** Type a reason, then Escape, Cancel and "Create rule from this request…": each asks once.
9. **Devices → a manual asset.** Data: an agent device in the same site. Change the notes, then link the device: the question comes after the message; Cancel leaves the window open with the link shown.
10. **Devices → Run script.** Data: a script with parameters. Type a value, Escape asks; "Schedule…" goes to the flow without a question.

## 5. Decisions for the owner

1. **Should `/devices` keep its list on Back within the page?** The page does not use `usePageHistory`, so the router can load it again for such a step. I recommend adding `usePageHistory()` there when its file is free; it is not needed for this change.
2. **Should the arrow back to the script list ask as well?** I recommend leaving it: the values are quick to type again and nobody has left the window.

## 6. Lines for files of others

**A1. `components/time/TimesheetPage.tsx`, 571 — needed with this branch.** Log time stays open over another view, and the page itself asks about its text when the week or the technician changes.
```tsx
const { requestClose: closeLog, discardDialog: closeLogDialog } = useDiscardGuard({ dirty: logTyped, closesOnHash: false, onClose: () => setLogOpen(false) });
```

**A2. `components/settings/OrgPortalUsersEditor.tsx`, about 130 — needed with this branch.** The settings page knows the same text and asks itself; on the organization record nobody else does.
```tsx
const { requestClose, discardDialog } = useDiscardGuard({
  dirty: inviteTyped, busy: inviting, onClose: closeInvite,
  // The settings page knows the same text and asks for another tab itself.
  closesOnHash: onDirty ? false : undefined,
});
```

**A3. `components/software/SoftwareCatalog.tsx`, 360 — needed with this branch.** In the `useDiscardGuard({…})` of the deployment wizard, after `onClose`:
```tsx
onClose: closeDeployWizard,
closesOnHash: false,
```

**B. `components/devices/DeviceVulnerabilitiesTab.tsx`, `VulnActionModal` (about 592).**
```tsx
import { useDiscardGuard } from '../settings/useDiscardGuard';
// after `const canSubmit = …`
const { requestClose, discardDialog } = useDiscardGuard({
  dirty: text.trim() !== '' || until !== '', busy, onClose: onCancel,
});
```
`<Dialog open onClose={() => { if (!busy) onCancel(); }} …>` becomes `<Dialog open onClose={requestClose} …>`. Cancel gets `onClick={requestClose}`. Put `<>…</>` around the Dialog and `{discardDialog}` after it. Then remove its line from `windowsAskBeforeTheyClose.test.ts`.

**C. `components/vulnerabilities/VulnBulkActionModal.tsx`.** The same lines after `canSubmit` (about 79): import `../settings/useDiscardGuard`, `onClose={requestClose}` in place of the function at 97, `onClick={requestClose}` on `vuln-bulk-cancel` (159), `{discardDialog}` beside the Dialog. Then remove its line from the list.

**D. `windowsAskBeforeTheyClose.test.ts`, `MoveDeviceOrgDialog`:** no change of the window is needed.
```ts
'devices/MoveDeviceOrgDialog.tsx': 'choices and a code of six digits',
```

**E. `windowsAskBeforeTheyClose.test.ts`, `EventViewer`:** no change of the window is needed; its window only shows an event.
```ts
'remote/EventViewer.tsx': 'the text fields stand on the page: a search and the number of an event to filter by',
```

**F. `components/discovery/NetworkChangesPanel.tsx`, `linkDevice` (about 133).** With it Close and Escape work as soon as the link is answered; 12 of 12 tests of `NetworkChangesPanel.actions.test.tsx` passed, one of them new and red without the line.
```tsx
// was: await readAgain();
void readAgain();
```

**G. Windows that stay open over another tab.** Each asks once too often until it has `closesOnHash: false` in its `useDiscardGuard({…})`:
- `billing/InvoiceSendComposer.tsx` (255)
- `billing/quotes/AcceptOnBehalfDialog.tsx` (139)
- `billing/quotes/DeclineOnBehalfDialog.tsx` (47)
- `software/EditPackageDialog.tsx` (104)
- `support/SupportModal.tsx` (29)
- `agreements/TemplateDetailsDialog.tsx` (37)
- `agreements/TemplatesPage.tsx`
- `aiAgents/ImpactWeightsDrawer.tsx` (282)
- `admin/PreviewFeatureDialogs.tsx` (58)

**H. Windows that only hold the page and draw no question:** they are not asked about Back within the page, as before.
- `remote/RegistryEditor.tsx` (501) loses the value with its tab. Its own question is a second dialog, so it needs a change of its own.
- `discovery/AcknowledgeChangesDialog.tsx` keeps its note for another filter or site and loses it with the tab.
- `incidents/IncidentTextDialogs.tsx` keeps its text. Nothing to do.

**I. `components/pam/PamOverviewTab.tsx` (245) and `PamRequestsTab.tsx` (563):** the comment "The question can be left while it is sent; the next one stays." is no longer true. The code is right as it is. New words: "Only this question: the next one stays."

**J. `docs/agents/ui-coherence.md`, rule 14,** after "passes `holdsPage: false`.":
```md
  - Back to another hash of the same page asks in the window's own dialog. A
    window that stays open over such a step, or shows its text again, passes
    `closesOnHash: false`, or a function that says which change closes it.
```

User documentation (`apps/docs`): nothing to change.

## Release note

Windows that hold typed text now also ask before the browser's Back button closes them within a page. More windows for devices, patches, privileged access and remote files ask before they drop what you typed. On a network asset, "Reset to detected" and Pause / Resume wait until you have saved or discarded your changes.

## Pull request text

**Title:** fix(web): windows ask before Back within a page, and in devices and security

**Body:**

Windows with typed text already ask before they close or the page is left. Two gaps remained: a step that changes only the part after the `#` passed without a question, and eleven windows of devices and security were still on the list.

- **Back within a page.** `useDiscardGuard` now asks in the window's own dialog before such a step closes it. Only the upper of two windows asks, a running request holds the step, and the router or the page does not ask again. The cards of a tab (`useUnsavedForms`) use the same code. A window that stays open says so with `closesOnHash`.
- **Windows.** Manual asset, script values, elevation request and revocation, signer group, held version, patch approval and new folder now ask. Three others hold nothing to write again and stay listed with the reason.
- **Small faults.** The link to a running sweep asks first. A recovery plan saved in part counts as changed. The device group form compares its members with a `Set` and closes before the list is read.
- **Network asset settings.** Reset and Pause / Resume are off while the section has changes, with the reason beside them, in all 8 languages.

No API change, no migration, no new setting.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXChbQChYgT8LxVSezU
