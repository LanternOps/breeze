# Phone app: Settings

Branch: `fix/phone-settings`. No pull request is open. Nobody has tried this on a phone.

| Point | Result |
|---|---|
| M23: "none" after a failed read (paired devices, connected apps) | **Fixed now.** Being read, none, could not be read with "Try again", and the list |
| M23: ticket messages show the defaults as the person's own | **Fixed now.** A value that was not read is not shown, cannot be changed, and the row says why |
| M23: the "Biometric" switch does nothing | **Fixed now.** Switch removed, with the code that only it used |
| M25: switches in Settings, three password fields, drawing-only buttons | **Fixed now** |
| M25: a message (`Toast`) is not announced | **Fixed now** |
| M25: header of Home, sign-in page, approval banner | **Left.** They belong to others; lines are below |

None of the points was already fixed on `origin/main` at `264f33fea7`.

## What asks for Face ID, a fingerprint or the passcode

None of these calls changed. None of them ever read the removed switch.

1. Unlocking the app: `navigation/AppLockGate.tsx`, through `authenticateWithBiometrics('Unlock Breeze')`.
2. Approving a request: `screens/approvals/components/ApprovalButtons.tsx`, both `authenticateAsync` calls (with biometrics, and with the passcode).
3. Signing with this phone's approver key: `services/attestingSigner.ts` (`signWithAttestedKey`) and, on phones without attestation, `services/hardwareSigner.ts` (`createSignature`).

Removed from `services/biometrics.ts`: `checkBiometricAvailability`, `isBiometricEnabled`, `setBiometricEnabled`, `authenticateIfEnabled` and the key they used. Nothing else called them.

## Deviations and choices

- **An unread switch is not drawn.** The brief says such a switch is off limits. A switch must stand on On or Off, and a dimmed Off still reads as "Off". The row shows "Not loaded" in its place, with the reason under the name. The three SLA choices stay visible, disabled, with none selected.
- **A list whose refresh failed stays visible**, with "Could not refresh paired devices. This list may be out of date." and "Try again". Somebody who lost a phone can still revoke it.
- **The message "Could not load notification settings." no longer pops up.** The rows say it and offer "Try again". The message for a failed save is unchanged.
- **The Wisp rows follow the same rule** after a failed refresh, because their switches are in the same sheet. `wispPrefsSlice.ts` is unchanged.
- **Late answers:** in the two stores, an older answer no longer replaces a newer one, a confirmed revocation or a saved setting. An answer from before a sign-out is dropped.
- **A failed revocation no longer counts as a failed read.** It wrote to the same field, which no screen read until now. One existing test expected that and was changed.
- **Other existing tests** now start a read before they answer it, because answers without a request are dropped.
- **VoiceOver and the password fields:** two tap-catching wrappers made the whole password sheet one element. Names alone would not have helped, so the wrappers are now `accessible={false}`.
- **Repeated messages:** the host can draw the same toast twice, so the same text is spoken once within 2 seconds. A true repeat within 2 seconds is therefore silent.
- **New files:** the ticket rows moved out of `SettingsSheet.tsx` into `TicketPushPreferenceRows.tsx`; the shared states are in `SettingsReadStates.tsx` and `settingsReadState.ts`. The password success lines were not touched.

## Checks

On `78c838ace2`, the last commit of round 1 (round 2 is at the end):

- `npx vitest run` in `apps/mobile`: 195 of 195 files ran; 2725 tests passed, 3 skipped, 0 failed.
- `npx tsc --noEmit` in `apps/mobile`: no errors.
- `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped
- One reviewer subagent read the difference before the last commit. Fixed from it: the toast spoken twice, the switch drawn as Off, the Wisp values editable after reopening during a retry, TalkBack focus on the wrappers, and the untested retry announcement. Left: points in files of others (below), and a server that stops in the middle of an answer. The 15-second limit covers only the start of an answer, so "Loading…" can last longer there. That limit is old.
- The last commit was not reviewed a second time.

**Seen red first:** 25 of 51 tests failed before the change. Examples: "No paired devices yet." with a failed read, `undefined` as the name of every switch and password field, default values on enabled ticket switches, an older answer replacing a newer one, and no announcement. The two tests added after the review for the toast and the retry failed when the line they guard was taken out.

The tests draw the real components without a phone. They prove names and states, not what VoiceOver or TalkBack says.

## What to try on a phone

Needed: an account with push allowed on the phone, a second phone signed in to the same account, and one connected app.

1. Open Settings with a good connection. The second phone and the connected app are listed. There is no "Biometric" switch.
2. Close Settings and the app fully. Start it with a good connection, turn on flight mode, open Settings. Both lists say "Could not load …" with "Try again". The ticket rows say "Not loaded", and the reason.
3. Turn flight mode off and tap each "Try again", once slowly and once twice quickly. The lists and values appear.
4. With the lists visible, close Settings, turn on flight mode and open it again. The old lists stay, with "may be out of date".
5. Revoke the second phone. It stays "Revoked", also after closing and opening Settings.
6. With an account that has no connected app: "No apps connected." appears only after the list was read.
7. Change "Assigned to me" and close Settings at once. Open it again: the new value is there.
8. On a slow connection, tap "Try again" and put the app in the background for a minute. After unlocking, the rows show a value or "Try again", not an endless "Loading…".
9. Lock the phone for over a minute and open the app: it asks for Face ID, a fingerprint or the passcode. Approve a test request: it asks again. Do this once on a phone where the old switch was On and once where it was Off.
10. VoiceOver (iPhone) and TalkBack (Android), in Settings: every switch says its name and On or Off, also after it changed from "Not loaded" to a switch. The SLA choices say "SLA breaches: My tickets". The area beside the sheet says "Close settings".
11. Same, in "Change password": the three fields and the three eye buttons are reached and have different names. TalkBack does not stop on an unnamed element.
12. Same, revoke an app: "App revoked." is spoken once. Approve a request: its message is spoken once.
13. Set the largest system text size and repeat step 2: the texts wrap and "Try again" can be tapped.

## Decisions for the owner

1. **The stored value of the old switch** stays unused in the phone's secure storage. Recommendation: leave it. It holds only "true" or "false".
2. **Wisp settings that were never read stay hidden**, because the app cannot tell "off" from "failed" there. Recommendation: accept for now, and fix it in `wispPrefsSlice.ts` with the lines below.

## Lines for files of others

- `services/auth.ts`: delete `BIOMETRIC_ENABLED_KEY`, `setBiometricPreference` and `getBiometricPreference`. Nothing calls them.
- `store/wispPrefsSlice.ts`: an older read can replace a saved value, and an answer from before a sign-out reaches the next session. Use the pattern of `notificationPrefsSlice.ts`: `loadRequestId` and `saveRequestId`, and no read while a save is on its way.
- `screens/chat/components/ChatHeader.tsx`: give `IconButton` a `label: string` and set `accessibilityRole="button" accessibilityLabel={label}`; use `label="History"` and `label="New chat"`.
- `screens/chat/components/Avatar.tsx`: on the `Pressable`, `accessibilityRole="button" accessibilityLabel="Settings"`. Today it speaks only the initials.
- `screens/chat/components/ModelPicker.tsx` (about line 206): on the `Switch`, `accessibilityLabel={label}`.
- `screens/time/SuggestionConfirmSheet.tsx` (about line 125): on the `Switch`, `accessibilityLabel="Billable"`.
- `navigation/ApprovalGate.tsx` (about line 346): "iOS Settings" becomes "Settings".
- `screens/auth/LoginScreen.tsx` (error text at about line 210): `useEffect(() => { if (error) AccessibilityInfo.announceForAccessibility(error); }, [error]);`

## Release note

**Phone app: Settings tells you when it could not load.** If your paired devices, connected apps or ticket notification settings cannot be loaded, the app now says so and offers "Try again", instead of showing "none" or default values. The "Biometric" switch is gone because it had no effect: the app still asks for Face ID, your fingerprint or your passcode when you unlock it and when you approve a request. VoiceOver and TalkBack now have names for the switches in Settings and the fields for changing your password, and the app's short messages are read aloud.

## Pull request text

fix(mobile): Settings says when it could not read, and every switch does something

## Summary

**What people saw**

On a bad network, Settings said "No paired devices yet." and "No apps connected.", so somebody who had lost a phone could not tell that loading had failed. Ticket push settings showed the defaults as the person's own. The "Biometric" switch changed nothing. VoiceOver and TalkBack had no names for the switches and the password fields.

**What changes**

- Paired devices and connected apps show one of four states: being read, none, could not be read with "Try again", or the list. A list whose refresh failed stays, marked as possibly out of date.
- A ticket push setting that could not be read, and a Wisp setting whose refresh failed, shows no value, cannot be changed and says why.
- An older answer no longer replaces a newer one, a confirmed revocation or a saved ticket setting. An answer from before a sign-out is dropped.
- The "Biometric" switch is removed with the code only it used. The app lock, approvals and the approver key ask for Face ID, a fingerprint or the passcode exactly as before.
- Switches, choices, password fields, eye buttons and Revoke buttons have spoken names. VoiceOver can reach the password fields. Toasts are announced once they have stood for 150 ms.
- The mobile page of the docs is corrected.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Settings sheet of the phone app, and toasts for people who use a screen reader

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: `apps/mobile`, 195 of 195 files, 2728 passed, 3 skipped; type check clean; `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped
- [x] Added new tests
- [ ] Manual testing: not tried on a phone

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] **Settings rule 9:** no setting is added and one is removed. "Biometric" was shown in one place before and in none after.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuqxV9aTtH3V6AP3uEq

## Round 2

Commit `6b8006e6bf` on `fix/phone-settings`.

- **A message is spoken only when it has stood for 150 ms.** `components/Toast.tsx` starts a timer when the message appears and clears it when the message is taken down. The rule against speaking the same text twice within 2 seconds stays. It is needed when a message moves to another outlet after it was spoken, for instance when Settings closes.
- **Seen red first:** "taken down at once is silent" and "stays is spoken once, after it has stood for a moment" both failed because the message was spoken at once. Two more tests passed before and after: a message that moves to another outlet is spoken once, and one that comes again later is spoken again.
- **`ToastHost.tsx` is withdrawn** from the lines for files of others. Announcing there once for each id would keep this fault.
- **Pull request text:** the sentence about ticket push and Wisp settings is corrected as asked. I also updated the test count and added the 150 ms.
- **Checks on `6b8006e6bf`:** `npx vitest run` in `apps/mobile`: 195 of 195 files, 2728 passed, 3 skipped, 0 failed. `npx tsc --noEmit`: no errors. `pnpm pre-pr`: 61 passed, 0 failed, 0 skipped.
- **To try on a phone,** with VoiceOver or TalkBack on and two approval requests waiting: decide the first. If its message is taken down for the second request, it must not be spoken. This needs the approvals package in the same build. A message that stays is still spoken once.
- No other branch was merged and no pull request was opened.
