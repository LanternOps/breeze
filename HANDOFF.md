# Windows ask before they close: devices and security

Branch `fix/windows-ask-before-they-close-devices`, from `origin/fix/shared-parts-joined-60` (498b778c33). No pull request is open.

`W/` is `apps/web/src/components/`.

| Window | Result | What it does now, or why it was left |
|---|---|---|
| `W/devices/AddNetworkAssetModal.tsx` | fixed now | Asks when any text was typed. Stays while the asset is created (Cancel is off then); after that nothing asks. |
| `W/devices/AssignParkedDeviceDialog.tsx` | left: no question needed | Choices, ticks, a typed name that only confirms, a code of six digits. |
| `W/devices/DeviceGroupFormDialog.tsx` | fixed now | Asks for a changed name, description, rule or set of picked devices. Nothing asks while the page reads its list after a save. |
| `W/devices/ForceRebootDialog.tsx` | left: no question needed | The typed computer name only confirms; a code of six digits. |
| `W/devices/MaintenanceModeDialog.tsx` | fixed now | Asks when a reason was typed. |
| `W/devices/ReliabilityBaselineDialog.tsx` | fixed now | Asks for a typed note or a changed time. |
| `W/devices/deployKeys/DeployKeyIssueDialog.tsx` | fixed now | Asks when a value differs from what it opened with. The key that is shown once behaves as before. The window also stays while the key is issued after the second factor (found by the reviewer). |
| `W/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx` with `IdentitySection`, `MonitoringSection` | fixed now | X, Escape, a press beside it, another section, and Back to another section ask. Stays while a section is being saved. |
| `W/devices/networkIsolation/IsolationActionDialog.tsx` | fixed now | Asks for a typed reason or incident, or a changed number of hours. |
| `W/devices/startChat/StartChatDialog.tsx` | fixed now | Asks for a typed message or subject. |
| `W/discovery/AcknowledgeChangesDialog.tsx` | fixed now, page only | Closing keeps the note on purpose (the panel holds it), so it asks nothing. Leaving the page while it is open asks. |
| `W/discovery/NetworkChangeDetailModal.tsx` | fixed now | Asks when a note was typed. |
| `W/dr/DRPlanEditor.tsx` | fixed now | Asks when a field or a recovery group differs from what was loaded. |
| `W/incidents/IncidentTextDialogs.tsx` | fixed now, page only | Closing keeps the text on purpose (an existing test holds that), so it asks nothing. Leaving the page while it is open asks. |
| `W/remote/RegistryEditor.tsx`, a value | asked already; page added | It had its own question ("Keep editing"), which stays. Leaving the page now asks too. |
| `W/remote/RegistryEditor.tsx`, a new key | fixed now | Asks when a name was typed. |
| `W/security/RecoveryKeysPanel.tsx` | fixed now | The FileVault rotation asks when a credential was typed. Closing now also clears the credentials; before, they stayed in the form. |
| `W/security/sweeps/SweepDialog.tsx` | fixed now | Asks for typed paths, a changed duration or picked targets. It goes to a started sweep without a question. |
| `W/sensitiveData/RemediationModal.tsx` | left: no question needed | A choice of an action, and an approval token that only confirms. |

## Lines for the guard test

Windows that need no question:

- `W/devices/AssignParkedDeviceDialog.tsx`: choices, a name that only confirms and a one-time code.
- `W/devices/ForceRebootDialog.tsx`: a computer name that only confirms and a one-time code.
- `W/sensitiveData/RemediationModal.tsx`: one choice and an approval token that only confirms.

A window that is covered without naming the hook:

- `W/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx`: uses `useUnsavedForms` (`W/settings/unsavedForms.tsx`), which is built on `useDiscardGuard`. Its sections use `useUnsavedForm`.

Windows that name the hook but do not pass `requestClose` to `onClose`, on purpose:

- `W/discovery/AcknowledgeChangesDialog.tsx` and `W/incidents/IncidentTextDialogs.tsx`: the text is kept when the window closes.
- `W/remote/RegistryEditor.tsx` (`ValueEditor`): it has its own question.

## Deviations

1. **Back to another address of the same page is not asked about in most windows.** See "Lines for files of others", 1. Only the settings of a network asset cover it. Found by reading, not tried in a browser.
2. One choice from a list, a radio button or a switch does not ask by itself. Typed text, a changed number or time, and picked devices, organizations, sites or groups do. In the settings of a network asset every change of a section counts, as its Save button counts it.
3. `W/devices/deployKeys/useDeployKeyStepUp.tsx` is changed by two lines: it also returns the `busy` it had already. `W/devices/networkDevice/settings/settingsRequest.ts` is new (one small context, so that the window knows a section is being saved).
4. `DeviceGroupFormDialog`, `RegistryEditor` and (with text in it) the incident windows still ignore a press beside the window, as before.
5. Cancel in `SweepDialog` is off while a request runs, also while the preview is read. Before, a slow preview could be left.
6. The old test "closes with changed values as Escape does" of the network asset settings held the fault; the new tests replace it. The FileVault test that ended with Escape now answers the question.
7. No layout was measured: the only new thing on screen is the shared question, and no class was changed.

## Found and left (all older than this work)

- **"Reset to detected" and Pause / Resume drop typed text** in the network asset settings: both read the asset again and refill the section.
- **A late answer can close another group's form** (`W/devices/DeviceGroupsPage.tsx`, not mine): see line 2 below.
- **Start chat, rare:** when the person signed out between typing and sending, "Send message" takes the place of the form and the first text is dropped.

## Checks

All on the last commit, unless said otherwise.

- Web tests: 1005 of 1005 files passed (19182 tests passed, 1 marked as todo). These are all test files in the folders `devices`, `discovery`, `dr`, `incidents`, `remote` and `security`, every web test that reads the source from disk (248 files), the tests of the language files, and the users of the changed windows. The rest of the web suite was not run.
- `npx astro check` in `apps/web`: 7342 files, 0 errors, 0 warnings. It was started before the last two small commits (deploy key, one Italian word); the type check of `@breeze/web` in `pre-pr` covers them.
- `pnpm pre-pr`: 81 of 82 checks passed. The Go linter failed because the header `pcap.h` was missing on the machine. With it installed, the same linter command passed with 0 issues; the rest of `pre-pr` was not run again. No Go code is changed here.
- API, contract and integration tests: not run, nothing outside `apps/web` is changed.
- Browser: nothing was looked at in a browser.
- One reviewer read the finished difference, one round. Fixed from it: the deploy key window and one Italian word. The rest is under "Deviations", "Found and left" and "Lines for files of others".

## Seen red

- First seven windows: 16 of 131 tests in 7 files failed before the change.
- The other windows: 28 of 260 tests in 8 files failed before the change.
- Deploy key after the second factor: 1 of 14 failed before the change.

The new tests failed because the window closed, or the page could be left, without a question; those on "stays while a request runs" failed because the window closed. Tests that hold "nothing typed, no question" and "goes to the started sweep without a question" passed before the change as well; they guard against asking too much. The existing tests also caught one mistake of mine in the recovery plan editor (its X did nothing for a moment); it is fixed in the same commit.

## To look at in a browser

Use a computer name of 49 letters and an organization name of 69, at 360, 768, 1024 and 1280 px.

1. Devices, Add network asset: type notes, press Escape, then Cancel, then beside the window. One question each time; "Cancel" in the question keeps the text and the focus returns to the window.
2. A network asset with notes, Settings, Identity: type in the notes, press X, then another section, then the browser's Back. One question each time, and the address stays when you say no.
3. The same asset, Monitoring: type a community, press X. Then save, and press X: no question.
4. Device groups, edit a static group with members: open and close it at once (no question); tick one device, press X (question); save (no question while the list loads).
5. Device groups, a dynamic group with a rule: open and close it at once (no question); change the rule, press Escape.
6. Recovery plans, a stored plan with two groups where the second depends on the first: open and close it at once (no question); change a group, press X.
7. Security, sweep: choose Custom, type a path, press Cancel. Then start a sweep from another page than Scans: it goes there without a question.
8. A Mac with an escrowed FileVault key, Recovery keys, Rotate: type a user name, press Escape, discard, open it again. The fields are empty.
9. Deploy keys, with two-factor authentication on: rotate a key, confirm the code, press Escape at once. The window stays and shows the key.
10. An incident, Add note: type, press Cancel, open it again. The text is there. With the window open and text in it, press Back to the page before: the question comes.
11. Registry of an online Windows device: New key, type a name, press X. Edit a value, change it, press Back to the page before: the question comes.
12. With typed text in any of these windows, switch the organization: one question.

## Decisions for the owner

1. **Windows that keep their text when they close (incident texts, the note on network changes).** Keep them as they are, or ask as all others do? Recommendation: keep. Nothing is lost by closing, and a question would be one press more.
2. **"Reset to detected" and Pause / Resume while something is typed.** Recommendation: turn these buttons off while the section has changes, with one line that says why. It needs a new text, so it was not done here.

## Lines for files of others

1. `W/settings/useDiscardGuard.tsx`: Back between two hashes of the same page is not asked about, because `onPopState` in `lib/unsavedWork.ts` lets a step within the page pass. A window whose opening is in the hash, or whose tab is, then goes away with its text. Here that concerns `AddNetworkAssetModal` (`#add-network-asset`) and `NetworkChangeDetailModal` (a changed site filter), and probably the windows inside hash tabs. `unsavedForms.tsx` has the needed part already (`claimHashChange`, `seedRouterHistoryState`, `pushUrl(event.oldURL)`). Suggested option of the hook, with the effect of `useUnsavedForms` moved into it:

   ```ts
   /** What the hash shows now, and what another one would show: a change of it closes the window, so it asks first. */
   view?: string;
   viewOf?: (hash: string) => string;
   ```

2. `W/devices/DeviceGroupsPage.tsx`, `onSaved` of `DeviceGroupFormDialog`: close first, then read, as `ui-coherence.md` says. Otherwise a form that was opened meanwhile is closed by the late answer:

   ```tsx
   onSaved={async (saved) => {
     handleCloseModal();
     const saveRow = (await fetchGroups())?.find((g) => g.id === saved.id);
     if (saveRow?.evaluation?.state === "pending") watchGroup(saveRow);
   }}
   ```

3. Documentation: none needed.

## Release note

Windows on devices, network assets, recovery plans and security no longer drop what you typed. Closing one of them, or leaving the page, asks once first while there is something that is not saved.

## Pull request text

**fix(web): windows for devices and security ask before typed text is dropped**

Windows that hold typed text closed on X, Cancel, Escape or a press beside them without a word, and a link or a switch of the organization took the text along. They now use the shared question (`useDiscardGuard`), which asks once.

- **Devices:** add a network asset, device group, maintenance, reliability marker, deploy key, network isolation, start chat.
- **Settings of a network asset:** closing and changing the section ask, through `useUnsavedForms`.
- **Discovery, incidents:** the detail of a network change asks. The note on several changes and the incident texts are kept when their window closes, so there only leaving the page asks.
- **Recovery plans, registry, FileVault rotation, sweeps:** ask when something differs from what the window opened with.
- While a request is on its way the window stays, and after a save nothing asks. The deploy key window also stays while the key is issued after the second factor, so the key that is shown once is not missed.
- Closing the FileVault rotation now clears the typed credentials.

One new text in all 8 languages. No change to the API, the database or to who may do what. No setting is added.

Tests: each window has tests for the question (or, where the text is kept, for the page alone) and for the case without a question; those for the question and the held page were seen red before the change. 1005 web test files, `astro check` and `pnpm pre-pr` pass (the Go linter after a missing system header was installed). Not yet looked at in a browser.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCMVRxXSyusqRXfE2f
