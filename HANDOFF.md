# The phone app: an ended session leads to the sign-in page

Branch: `fix/phone-session-and-sign-in` (pushed, no pull request opened).

| Point | Result | Short |
|---|---|---|
| M1 refused session | fixed now | A refresh refused with 401 or 403 signs out and opens the sign-in page with the reason and the e-mail address |
| M1 password change | fixed now | The app goes to the sign-in page at once: "Your password was changed. Sign in again with the new password." |
| M14 text message loop | fixed now | One message for each challenge, then only Resend, with the wait on the button |
| M14 timed-out sign-in | fixed now | Back to the sign-in page: "This sign-in timed out. Start again.", address kept |
| M15 blocked phone | fixed now | The page appears also without a reason, and again at the next refusal |
| M21 status bar | fixed now | Light icons always |
| M25 (sign-in part) | fixed now | Spoken names for the password and e-mail fields; the error is announced |

**One part of the M1 decision is not met:** a timer that was started offline does not survive, because `services/auth.ts` deletes it at every sign-out. That file was not mine. See "Lines for files of others".

Nothing was tried on a phone or a simulator.

## Deviations

1. **The signal is raised in `refreshToken()` and `changePassword()` of `api.ts`**, not in the request function. Every path (normal requests, services with their own request, the chat) uses that one refresh, so all of them are covered. `SettingsSheet` only closes itself.
2. **Two answers with 401 or 403 do not end an open session**, because they are not about the session:
   - `refresh_raced` (401): the server asks for a retry. It now counts as a temporary failure, also when the app starts.
   - `ip_not_allowed` (403): the address is refused, and the session stays valid on the server.
3. **The check when the app starts is as before, except for `refresh_raced`.** It still signs out when `/auth/me` ends in 401 or 403, also after a 409 or `ip_not_allowed`. Strictly read, the M1 decision would keep the session there. That would loosen an existing check, so I left it (decision 1). These sign-outs now show "Your session has ended" too.
4. **A refusal that arrives while a password change is on its way is held**, so the person reads the sentence about the password. If the change fails, the held refusal counts.
5. **The app uses `logout()`, not `logoutAsync({ deliberate: false })`**, for an ended session and now also for a blocked phone. Both are the kind the person did not choose. `logoutAsync` waits for the network first, which could leave the person on broken screens for some time.
6. **Resend waits 30 seconds also after a failed send that the server answered**, because the server counts it, and after a timeout, because the message may still arrive. Without any network it opens at once.
7. **An expired challenge is recognised by the server's sentence** ("Invalid or expired MFA session") with 401 or 409. The server sends no code for it.
8. **The app learns of the five minutes only from the server's next answer.** There is no clock on the code page.
9. New small files beside the screens: `navigation/sessionSignals.ts`, `screens/auth/signInNotice.ts`, `screens/auth/smsCodeSender.ts`.
10. The reason and the address live in memory only. After the app was killed, the sign-in page is empty.

## Checks

| Check | Result |
|---|---|
| `npx vitest run` in `apps/mobile` | 197 of 197 files, 2739 tests passed, 3 skipped |
| `npx tsc --noEmit` in `apps/mobile` | no errors |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| Review | one reviewer, one round: 4 findings. 3 fixed (timeout of a send, a Resend answer during a check, two sentences in the documentation); the first is decision 1 |

The app has no test runtime for React Native. The logic is tested in the small files and the store. How the screens are wired is checked only by reading their source text.

**Seen red first**
- Session: 8 of 19 tests red on behaviour, with the export present but silent (for example `expected [] to deeply equal [ 'session_ended' ]`). The other 11 state what must not end a session and were green from the start.
- Store: the new tests were red before the change.
- `sessionSignals`, `signInNotice`, `smsCodeSender`: red at first only because the files did not exist. So the tests for the status bar, the spoken names, M15 and the first set for the text message were not seen red on behaviour.
- Review fixes: 3 tests red on behaviour, then green.

## What to try on a phone

Needed: a test server, an account T with a password, an account S with SMS as second factor, a second phone or a browser.

1. Account T: Settings > Change password. Expected: both sheets close, the sign-in page shows the sentence about the password and the address. Sign in with the new password.
2. Account T signed in on the phone; change its password in the browser. On the phone open another tab, at the latest after 15 minutes. Expected: "Your session has ended. Sign in again." with the address.
3. As 2, with the Settings sheet open. Expected: no grey layer stays over the sign-in page.
4. Account T: turn on flight mode for 20 minutes, use the app, turn it off. Expected: still signed in.
5. Account T: create a time entry without network, end the session from the browser, go online, sign in again as T. Expected: the entry is sent.
6. Account S: sign in. Expected: "Sending…", then "We sent…", one message only. Resend counts down from 30.
7. Account S on a server where SMS cannot be sent (no SMS provider set up). Expected: "We couldn't send a code…", no further attempt by itself, Resend after the wait.
8. Account S: during the countdown go to the home screen for 20 seconds and return. Expected: the count went on.
9. Account S: wait 6 minutes on the code page, then enter a code. Expected: the sign-in page with "This sign-in timed out. Start again." and the address.
10. Account T on two phones: revoke the first from the second. Expected on the first: "This device has been deactivated" with a sentence. Tap "Sign in", sign in: the page appears again.
11. Phone in light mode: clock, signal and battery are readable on every screen, also in the sheets.
12. VoiceOver and TalkBack on the sign-in page: the password field is called "Password"; a wrong password is read aloud; the sentence of steps 1 and 2 is read aloud.
13. Largest system text: the sentence on the sign-in page and the Resend button can be read in full.

## Decisions for the owner

1. **Should the check at the start of the app follow the same rule as the open app?** Today a 409 or a refused network address signs out at the start, but not while the app is open. Recommendation: yes, in a change of its own, because it loosens a check.
2. **Should a timer that was started offline survive a sign-out the person did not choose?** You decided that it should. Recommendation: make that change before or together with this one: ended sessions now sign out while the app is open, so the loss can happen more often.
3. **Should the server send a code for an expired second factor?** Recommendation: yes, for example `mfa_session_expired`. The app then no longer depends on the wording.

## Lines for files of others

- `apps/mobile/src/services/auth.ts`, in `clearAuthData`: the entry for `LOCAL_TIMER_KEY` runs at every sign-out. To keep the timer, move it to the part for a deliberate sign-out:
  ```ts
  ...(options.deliberate === true
    ? [
        { key: QUEUE_KEY, run: () => clearQueueForSignOut() },
        { key: LOCAL_TIMER_KEY, run: () => clearLocalTimer() },
      ]
    : []),
  ```
  Not alone: the timer does not store whose it is. `services/localTimer.ts` first needs an owner (the user id), and `components/TimerBar.tsx` must drop a timer of somebody else at sign-in, as `reconcileQueueOwner` does for the queue. Without that the next person on the phone would get it.
- `apps/mobile/src/navigation/AuthNavigator.tsx`: after the very first sign-in on a phone, an expired second factor leads to the page for the server, not to the sign-in page, because `initialRoute` is read once. It was the same for "Sign in with a different account". After `if (!initialRoute)`, use:
  ```tsx
  const signInEmail = useAppSelector((state) => state.auth.signInEmail); // with the other hooks
  initialRouteName={signInEmail ? 'Login' : initialRoute}
  ```
- `apps/mobile/src/screens/chat/components/ChangePasswordSheet.tsx`: nothing needed.

## Release note

- When your session ends, the phone app now opens the sign-in page, says why and fills in your e-mail address. Before, every screen showed an error until you closed the app.
- After you change your password in the app, it asks you to sign in with the new one.
- Signing in with a text message: the app sends one code, and another only when you tap Resend. If the sign-in takes too long, you start again with your address filled in.
- A phone that was revoked now says so.
- The clock and the battery are readable when the phone is in light mode.
- Screen readers name the fields of the sign-in page and read its errors.

## Pull request text

**Title:** fix(mobile): an ended session leads to the sign-in page and says why

**Body:**

When the server ended a session, the phone app kept its old token and every screen failed with "Invalid or expired token" until the app was killed. Changing the password in the app caused it every time.

- **Ended session:** a token refresh that the server refuses with 401 or 403 signs out and opens the sign-in page with the reason and the e-mail address. No answer, 409, 429 and 5xx keep the session while the app is open. A lost refresh race and an address outside the IP allowlist keep it also when the app starts, and the app names the refused address. Unsent time entries are kept.
- **Password change:** the app goes to the sign-in page at once and says that the password was changed.
- **Second factor by SMS:** one message for each challenge, then only Resend with a wait. "We sent" appears only after the message was sent. An expired challenge returns to the sign-in page with the address kept.
- **Blocked phone:** the page appears also when the server gives no reason.
- **Status bar and screen readers:** light icons always; the sign-in fields have spoken names and errors are announced.

The reason and the address are held in memory only. The documentation of the app is corrected.

Tests: 197 files, 2745 passed, 3 skipped in `apps/mobile`; type check clean.

Refs #14905

## Round 2

This section replaces what is above where the two differ: deviation 3 and decision 1 (for `ip_not_allowed`), deviation 7 and the check counts. The pull request text above is already corrected.

| Point | Result |
|---|---|
| 1. Technical sentence over the sign-in page | fixed: the message is "Your session has ended. Sign in again." at both places in `api.ts`; the code `session_superseded` is unchanged |
| 2a. `ip_not_allowed` while the app is open | fixed for every request that goes through `api.ts`; the services with their own requests need the lines below |
| 2b. `ip_not_allowed` at the start of the app | fixed: the session stays, also when `/auth/me` itself refuses the address |
| 3. Code of the server | fixed: `mfa_session_expired` is accepted beside the words, whatever the status |
| Pull request text | both sentences are out |
| `features/mobile.mdx` | the sentence about the sign-in page stays; the one about the IP allowlist now says that the session is kept |

**One deviation, in 2a.** The request gives back the sentence and the code of the refresh, but keeps its own status 401 instead of the 403 of the refresh. With a 403, `screens/systems/ackOutbox.ts` drops waiting acknowledgements for good; with a 401 it keeps them. Other code also reads a 403 as "this account may not do that" and hides a feature. With a 401 everything behaves as before.

The sentence is the server's own, "Access denied from this IP address", without a full stop.

**Left as it is:** a 409 at the start of the app still signs out. You decided only about `ip_not_allowed`.

**Lines for files of others**

These build their own requests, so they still say "Invalid or expired token". `api.ts` now exports `currentAddressRefusal()` for them.

- `apps/mobile/src/services/authedFetch.ts`, in `fetchWithAuthRefresh` (approvals, search, systems, devices, connected apps):
  ```ts
  const { refreshAccessTokenDetailed, currentAddressRefusal } = await import('./api');
  // before `if (refreshed.kind !== 'refreshed') return res;`
  const refusal = refreshed.kind === 'refused' ? currentAddressRefusal() : null;
  if (refusal) {
    return new Response(JSON.stringify({ error: refusal.message, code: refusal.code }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  ```
  Tests that mock `./api` need `currentAddressRefusal: () => null`.
- `apps/mobile/src/services/aiChat.ts`: the same in `authedFetch`, and before `emitHttpError(xhr)` in the stream:
  ```ts
  const refusal = refreshed.kind === 'refused' ? currentAddressRefusal() : null;
  if (refusal) {
    opts.onError(new StreamHttpError(refusal.message, 401, { error: refusal.message, code: refusal.code }));
    return;
  }
  ```
- `apps/mobile/src/screens/systems/ackOutbox.ts`: a request with a token that is still valid gets the 403 `ip_not_allowed` directly, and then the waiting acknowledgement is dropped. This was so before my change. In `isPermanentAckError`, before the last line:
  ```ts
  if ((err as { code?: unknown }).code === 'ip_not_allowed') return false;
  ```

**Seen red first:** 6 tests, all on behaviour: the message, the named address (also for two requests that share one refresh), the start of the app with 401 and with 403, the code, and the wiring in `RootNavigator`. Then green.

**Checks on the final commit**

| Check | Result |
|---|---|
| `npx vitest run` in `apps/mobile` | 197 of 197 files, 2745 tests passed, 3 skipped |
| `npx tsc --noEmit` in `apps/mobile` | no errors |
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |

No second review was made.

**To try on a phone, in addition**

14. Partner with an IP allowlist that allows only the office network. Sign in there, change to mobile data, wait 15 minutes, open Devices. Expected: "Access denied from this IP address", still signed in. Close the app, open it on mobile data: still signed in. Back in the office network everything works without a new sign-in.
15. End the session from the browser, then tap Reboot on a device. Expected: if an alert appears over the sign-in page, it says "Your session has ended. Sign in again."
