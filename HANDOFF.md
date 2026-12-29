# Handoff: a script draft opens with the operating systems it is for

**PR:** #15804, https://github.com/LanternOps/breeze/pull/15804 (ready, to `main`, `Refs #13119`). **Comes after #15649**, whose branch is merged into it; until that one lands, its changes show in the diff. Head `c54acd67e2`, one push.

## What changed for whom

- **Someone who opens a script draft from a suggested fix** sees the systems, the language and the name that are saved. Before, a Bash draft showed Windows while Linux and macOS were saved, and a Python draft showed Windows only.
- **The draft no longer gets lost.** This was not in the brief. React may drop a first render and start over, and the draft had then already been removed from the store. In the production build of the base, 19 of 48 hand-offs came up without the assistant's text, most of them with an empty form. On the branch 48 of 48 were complete.
- **Someone who may not write for all organizations** starts a new script at "A specific organization" on a full page load too. Before, the form started at "All my organizations", which was switched off for them. With a single organization the choice is not on the page at all, and the save was refused. This is the same fault (a first render without the user) in the same form, so it is in this PR.

## The four points of the brief

1. **Every field shows what the form holds:** yes, for PowerShell, Bash, Python, CMD and no draft. The server's HTML, with the empty form, is painted first as before; the draft shows once the page's code has run. A recorder on every frame saw no mixed state.
2. **Read once:** the draft is taken after hydration, not during a render. Tested with React's single and double first render, with a dropped and repeated one, and by opening the page again; in the browser with reload, Back and Forward. The text for the assistant is handed over once.
3. **Without a draft:** the form is drawn once, no focus is set (as today), and the layout moves as much as on the base.
4. **Existing scripts:** unchanged; they never take a draft, and the correction of the starting scope does not apply to them.

## Same pattern in other places

Nothing else had a class or attribute that stays wrong, so nothing else was repaired.

**Has a related fault, not repaired (no class or attribute; the change is larger):**

| File | What a person sees |
|---|---|
| `components/shared/list/useListPreferences.ts` with `ObjectList.tsx`, on the Monitors list (`/alerts/monitors`) | Saved columns, order, sort and page size are ignored on a full page load. The next change starts from the defaults and replaces the saved ones. |
| The same, on the Sites list (`/settings/sites`) | The saved page size is ignored. |

In the browser, with a stored page size of 100, both pages opened with `size=50` in the address. The rest of the table is from reading the code. The cause: the stored user is not known in the first render, the preferences are read once, and `ObjectList` then writes the default size to the address, which wins. The repair needs both files: read again when the user is known, and write the address only after that.

**Looked at in the code, no fault:** `useDeviceGroupMenuState.ts`, `linkGroupLayout.tsx`, `collapseLinkedProfilesItem.ts`, `PatchApprovalModal.tsx`, and the clock values in `ApprovalsInbox`, `CallerVerifyCard`, `PartnerSendingDomainTab`, `QuoteActions`, `DeviceQueuedActions` and `DeviceBackupTab`. Their values are drawn only after data was loaded or a menu was opened. The other one-time hand-offs are read in an effect or an event. The sidebar and `TicketingSettingsTabs` were left alone, as asked.

## Checks

| Check | Result |
|---|---|
| `npx vitest run src/components/scripts src/components/remediation src/lib/scriptDraft src/lib/__tests__` | 105 files, 1882 passed, 1 todo |
| The same plus `src/components/settings/partnerSettings`, before the review fixes | 142 files, 2395 passed, 1 todo |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| Browser, production build, mocked answers, 390 and 1440 px, six cases each | as in the PR's table |
| 48 hand-offs, base and branch | base 19 without the assistant's text; branch 48 of 48 complete |

`hydrateFromServer.tsx` is identical to the file in #15799. #15799 was not pushed to.

**Seen red:** against the old page: the Bash and Python drafts (a mismatch, and only Windows shown), pressing Windows on a Bash draft, the single and the double first render, and the dropped first render (empty form). Against the first version of the scope correction: the starting scope with one and with two organizations.

**Refused calls:** none.

## Review

Review run: in-session reviewer subagent. It found that the first version of the scope correction did nothing on a full page load, and that its test hid this. Both are fixed. It also asked for a stricter count of the assistant's text; done. It found no fault in the draft hand-off.

## Not verified

- CI on the PR, and the full review by the orchestrator. The whole web suite and all API suites are left to CI.
- A real phone, Safari, Firefox.
- The way in from a suggested fix: the check put the draft into the session store itself.
- "Before the next paint" is shown by the browser check only; the unit tests cannot tell it from just after.

## What to look at in a browser

- Open a Bash or Python draft from a suggested fix: the systems, the name, the assistant's text. Reload: an empty form.
- As a user who may not write for all organizations, open `/scripts/new` with a reload and save.

## Decisions for the owner

1. Should the Monitors and Sites lists get their own fix for the saved list settings? Recommended: yes, because on Monitors the saved settings are also replaced.

## Release note

- Scripts: a draft opened from a suggested fix now shows the operating systems it will be saved for, and no longer opens empty at times. A new script starts at a specific organization for users who cannot write for all organizations.
