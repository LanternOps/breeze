# Office add-ins: sign in again over the pane, no dead ends at sign-in

Branch `fix/addins-sign-in-again` (from `origin/main` at `e9c57f19c6`). No pull request is open.

**"Round 2" at the end replaces what it contradicts above.** The release note and the pull request text are already the new ones.

| Point | Result |
|---|---|
| 4. After 12 hours the pane is dead and eats the question | **Fixed now**, in "Yours". One part sits in the chat and needs the lines under "Chat": until then, a question whose sending fails because the server refused the session stays in the chat but leaves the text field. |
| 21. Signing in ends in dead ends | **Fixed now** in the client. Ending the session on the server needs the lines under "API". |
| New, found on the way: the Microsoft popup never reports back | **Fixed now** (one setting in `core/auth/entraToken.ts`). "Use another account" and every popup sign-in depend on it. |

## What it does now

**Point 4**
- The pane renews the session when its time comes, when the pane gets the focus back, or at the next request. Everybody who asks at the same time shares one silent try.
- When that try fails, the sign-in (or blocked) screen lies over the pane. The pane below keeps the chat, the typed text and the focus position, and cannot be reached by keyboard or screen reader meanwhile. No further silent try is made behind it.
- Nothing is sent by itself after a sign-in. Exception on purpose: a *load* that its caller can take back (a request with an abort signal; today only the technician's email context) waits for the same person and then goes on. So the technician pane does not stay empty.
- The event stream opens again for the same person. It ended for good before, so answers would not have arrived.
- Person, role and tenant are compared. If they differ, also after a silent try, the pane starts empty, and nothing of the former conversation goes out with the new token.
- A technician stays one after a failed try, also over a reload of the pane.

**Point 21**
- "Check again" and "Use another account" on every blocked screen; the second also on the sign-in screen. It always opens Microsoft's choice of accounts, and the add-in then stays with the chosen account until sign-out.
- "Signed in as …" and "Sign out" at the foot, for office workers and technicians. After a sign-out the same pane does not sign in by itself, also not after a reload.
- Technician form: "Try again", "Back", and sentences for `mfa_method_not_allowed`, `not_enabled`, `service_unavailable` and a Microsoft token that got too old while the form was open. The popup sentences are shared with the normal screen.
- The technician link is on every Outlook screen before the chat.

**The popup.** Since the update to MSAL 5 (#3343) the library waits for a message from a "redirect bridge" page that the add-ins do not have. In Chromium with the real library and a stubbed Microsoft: before, the window stayed open and nobody was signed in after 8 seconds; now the sign-in finishes, and the session is later renewed from the refresh token without a window.

`ApiError` has the new `sentence?: string`; `status` and `code` are unchanged.

## Deviations

1. "People who signed in through the popup always need that screen" is no longer so: they are renewed silently from the refresh token when Microsoft allows it. The screen comes when it does not.
2. The technician link is now also on "Access revoked". Two existing tests said the opposite; the brief says every screen, so they were turned round. The link gives no access: the server checks everything in the form.
3. "Use another account" is on the sign-in screen too. After a sign-out, "Sign in with Microsoft" would otherwise always bring back the Office account.
4. The text "Try again" on "Temporarily unavailable" is now "Check again", as on the others.
5. `console.error` in the technician form logs the name and code of a Microsoft error, not the whole error: its text can hold an address with a code.
6. `App` overrides the height of the technician pane from outside so that the foot fits (see "TechPane" below for the clean line).

## Checks

| Program | Type check | Test files | Tests |
|---|---|---|---|
| `packages/office-addin-core` | ok | 26 of 26 | 335 |
| `apps/outlook-addin` | ok | 23 of 23 | 196 |
| `apps/word-addin` | ok | 13 of 13 | 69 |
| `apps/excel-addin` | ok | 19 of 19 | 100 |
| `apps/powerpoint-addin` | ok | 13 of 13 | 61 |

`vite build` of the Outlook add-in: ok. `pnpm pre-pr`: 65 passed, 0 failed, 0 skipped.

Browser (Chromium, 320×480, stubbed Office, API and Microsoft): sign-in screen over the chat with the text kept and the focus back in the field; order of the Tab key; technician form at the foot and on a blocked screen; foot of the technician pane without overflow; sign-out kept over a reload; popup as described above. Not tried: real Office, real Microsoft, Safari/WKWebView, a screen reader.

**Seen red before the change:** 54 of 54 new tests in four files on the old code. Many failed only because a function did not exist, so the 15 tests of the client were run again with those names filled in: 13 failed on behaviour (for example `401 no_session` before any request, two exchanges where one was expected), and 2 passed there because they describe what must stay. The tests written after the review (signal loads, owner of a conversation, late failure, focus, MSAL setting) were **not** seen red first. For the MSAL setting the browser run above shows both states.

**Review:** one reviewer, one round, 11 findings. Fixed: popup, empty technician pane, foreign token, late failure over an open pane, unsent question replaced by the history, failed load of MSAL kept forever, MSAL loaded only after the click, focus between screens, timer not set again, choice of account lost without storage, height of the form at the foot. Left: one rest of "foreign token", see "Chat" 4.

## To look at in a browser

Needs: a local stack, one of the add-ins with `ADDIN_NO_HTTPS=1`, an office worker in a mapped tenant, a linked technician for Outlook.

1. Foot of the pane: the address of the person, "Sign out", then reload: the sign-in screen stays.
2. Chat open with a typed text; delete the session's key in Redis and open "History". Expected: sign-in screen over the pane. Sign in as the same person: text is there, nothing was sent.
3. As 2, but sign in as another person of the same customer: empty pane, new address at the foot.
4. Switch the assistant off for the customer and open the pane: "Disabled" with all ways out. "Check again" says it is still the same. Switch it on, "Check again": chat.
5. Outlook at 320 px width, on the sign-in screen: open "Technician sign-in", "Back", Tab key through all of it.
6. Technician with half a ticket in the form; delete their session in Redis; wait 30 seconds. Sign in again: the half ticket is there.

## To try on a real computer

Windows (Outlook classic, new Outlook, Excel) and Mac (Outlook, Word), and once Office on the web:

1. Open the pane, sign in, leave it open for more than 12 hours with a typed text. Where the add-in is deployed centrally: nothing visible happens, the next question works. Sideloaded: either the same or the sign-in screen over the pane, with the text below.
2. Let the computer sleep over that time and wake it up.
3. Sideloaded add-in: "Sign in with Microsoft". The window must close by itself and the chat must open. This is the popup fix, **the most important step**, above all in Office on the web and on the Mac.
4. "Use another account": Microsoft shows the choice. Choose the second account, close and reopen the pane, look who is at the foot.
5. Close the Microsoft window without signing in: "Microsoft sign-in was cancelled. Try again."
6. Block popups (Office on the web): the sentence about popups, then allow them and try again. On the Mac look whether the first click opens the window.
7. "Sign out", then "Sign in with Microsoft".
8. Outlook: pin the technician pane, let the session run out, click another email, sign in: the new email's tickets appear.
9. VoiceOver (Mac) or Narrator (Windows): when the screen appears it is read out, and nothing below can be reached.

## Decisions for the owner

1. **Technician link on "Access revoked".** Recommendation: keep it. Without it a wrongly revoked person has no way back in the pane.
2. **A sign-out asks nothing and drops a typed text.** Recommendation: keep it; conversations stay in "History".
3. **The technician's session slides on the server (12 hours after the last use, 7 days at most) but the pane counts 12 hours from sign-in.** So an active technician is renewed once in 12 hours. Recommendation: leave it; the renewal is silent for most.

## Lines for files of others

### Chat (`core/chat/chatController.ts`)

1. Put a question that was not sent back into the field. Import `AuthBlockedError` from `'../auth/session'`; in `send()`, take the id before the first `update` and use it there (`id: questionId`), and begin the last `catch` with this:
   ```ts
   const questionId = this.nextId++;
   // …
   } catch (err) {
     if (err instanceof AuthBlockedError || (err instanceof ApiError && err.status === 401)) {
       // Not sent: the sign-in screen is over the pane. Nothing goes out by itself afterwards.
       this.update({
         thread: this.state.thread.filter((m) => m.id !== questionId),
         draft: this.state.draft ? `${text}\n\n${this.state.draft}` : text,
         busy: false,
         banner: null,
       });
       return;
     }
   ```
2. No more "Reload the task pane":
   ```ts
   no_session: 'You were signed out. Sign in, then try again.',
   ```
   and in `onPermanentError` `text: 'Connection to Breeze lost. Start a new chat.'`. It now comes only when another person signed in.
3. Show the server's sentence, and no technical text for a blocked account:
   ```ts
   if (err instanceof AuthBlockedError) return 'You have no access to Breeze at the moment.';
   if (err instanceof ApiError) return ERROR_BANNERS[err.code] ?? err.sentence ?? `Request failed (${err.code}).`;
   ```
4. A controller that was put away must not start a conversation. Without this, a question that is still reading the document at the moment another person is signed in silently could start a conversation as that person:
   ```ts
   private disposed = false; // set to true in dispose()
   // in send(), after `await this.capture(...)`, and in ensureSession(), after `await this.captureName()`:
   if (this.disposed) …; // return in send(); throw new ApiError(401, 'no_session') in ensureSession()
   ```
   `ChatPane` calls `dispose()` in an effect; under React's StrictMode (development) that runs once at the start too, so set `this.disposed = false` in `subscribe()`.

### TechPane (`apps/outlook-addin/src/tech/TechPane.tsx`), not urgent
- `h-screen` → `h-full` in the outermost `<div>`; then `[&>*]:h-full!` in `core/components/App.tsx` can go.

### Outlook start (`apps/outlook-addin/src/main.tsx`), not urgent
- `App` now follows a new session by itself, so `bootId`, `key={bootId}` and `onSessionReady` are no longer needed. Today they only load the technician pane twice after the first link.

### API, for a sign-out that also ends the session on the server
`apps/api/src/routes/clientAi/auth.ts` (imports: `CLIENT_AI_REDIS_KEYS` from `./schemas`):
```ts
clientAiAuthRoutes.post('/auth/logout', async (c) => {
  const header = c.req.header('Authorization');
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
  const redis = getRedis();
  if (!redis) return c.json({ error: 'service_unavailable' }, 503);
  if (token) await redis.del(CLIENT_AI_REDIS_KEYS.session(token));
  return c.json({ success: true });
});
```
`apps/api/src/routes/officeAddin/auth.ts`: the same as `officeAddinAuthRoutes.post('/logout', …)` with `TECH_SESSION_KEYS.session(token)` from `../../services/officeAddin/techSession`. In Outlook an office worker's session is a client session, so the path follows the persona. Both need a test, and the same rate limit and audit entry as the exchange.

Then in `core/auth/session.ts`, first lines of `signOut()`:
```ts
const last = getStoredSession();
if (last) {
  const path = last.persona === 'tech' ? '/office-addin/auth/logout' : '/client-ai/auth/logout';
  void fetch(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    keepalive: true,
    headers: { Authorization: `Bearer ${last.sessionToken}` },
  }).catch(() => {});
}
```
Until then a session that was signed out in the pane stays valid on the server until it runs out.

### Documentation (`apps/docs/src/content/docs/features/ai-for-office.mdx`)
After the steps of "How End-Users Sign In":
> The foot of the pane shows who is signed in, with **Sign out**. If the pane says that access is missing, people can choose **Check again** after you have changed the setting, or **Use another account**. When a session ends and can't be renewed in the background, the sign-in screen appears over the pane. The chat and any typed text stay there.

In "Working Tickets from Outlook", step 2:
> In Outlook, open the Breeze pane and choose **Technician sign-in**. The link is on the sign-in screen and on every screen that says access is missing. The form shows which Microsoft account will be linked; tick **This is my own account** before you link it.

### Generated search index of the documentation (`apps/api/src/data/docsIndex.json`)
It still holds the old sentence ("re-authenticate silently …"), which the assistant would quote. It lies under `apps/api`, so it was left. Run `npx tsx scripts/build-docs-index.ts` from the root and commit the file. I found no CI check that compares it. Not run here.

## Release note

**Office add-ins: signing in again no longer costs you your work.** When a session ends in an open pane, the add-in renews it in the background. If that isn't possible, a sign-in screen appears over the pane, and the chat and typed text are still there afterwards. Every "no access" screen now has **Check again** and **Use another account**, and the foot of the pane shows who is signed in, with **Sign out**. Without a network the pane stays usable and reconnects by itself. Technicians find **Technician sign-in** on every Outlook screen before the chat, and the form says which Microsoft account will be linked. Signing in through the Microsoft window, which did not finish in recent versions, works again.

## Pull request text

fix(addins): sign in again over the open pane, and no dead ends at sign-in

Refs #14905

A pane that stayed open for more than 12 hours was dead: the stored session counted as none, so every request failed before it was sent and no screen offered a sign-in. The sign-in and blocked screens had no way on.

**Session that ran out**
- Renewed silently when its time comes, when the pane gets the focus back, or at the next request. Requests at the same time share one try.
- Only a refusal (401, 403, or Microsoft asking for a person) puts the sign-in or blocked screen over the pane, which stays mounted with its chat and typed text. It takes the focus only when the pane has it.
- Without a network, or after a 429 or 5xx, one line says that the connection is being restored. The next try comes after a random, growing pause, at `online` or with the focus. `Retry-After` is respected.
- No question and no change is sent by itself after the sign-in. A question that could not be sent is back in the field.
- Person, role and tenant are compared: for anybody else the pane starts empty, and a former conversation or question never goes out with the new token.
- A technician stays a technician. The event stream opens again for the same person.

**Ways on**
- "Check again" and "Use another account" (Microsoft's choice of accounts) on every blocked screen, and "Signed in as …" with "Sign out" at the foot of the pane.
- The technician link is on the screens before the chat: the sign-in screen and every blocked screen, "Access revoked" included. It is not in the chat.
- The technician form has "Try again" and "Back". It says which Microsoft account will be linked before it asks for the password, and links only after the tick "This is my own account".

**Microsoft popup**
- MSAL 5 waits for a redirect bridge page that the add-ins do not have, so a popup sign-in never finished. `enableLegacyPolling` reads the answer from the popup as MSAL 4 did.

`ApiError` carries the server's own sentence as `sentence?`, and the chat shows it. The documentation index is built again.

Settings: none added. Migrations: none.

**Tests:** all 95 test files of the shared package and the four add-ins (819 tests), and their type checks. Checked in Chromium at 320 px with a stubbed Office, API and Microsoft.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

| Point | Result |
|---|---|
| 1. Lack of a connection is not a refusal | **Fixed now.** |
| 2. Technician link only before the chat | **Fixed now.** It is on the sign-in screen and every blocked screen, "Access revoked" included. |
| 3. The form names the Microsoft account | **Fixed now.** |
| 4. Focus only when the pane has it | **Fixed now.** |
| 5. `TimeWidget.refresh()` | **Fixed now.** |
| 6. Chat lines 1 to 4 | **Fixed now**, in `chatController.ts`. 4 compares `sessionOwner()`. |
| 7. Documentation index | **Built again.** |

The section "Chat" above is done, and so is "Generated search index". The lines for the API, `TechPane`, `main.tsx` and `ai-for-office.mdx` are still open.

### How 1 works
- The screen comes after 401, 403, the 404 answers "not set up" and "not turned on", or when Microsoft asks for a person.
- Everything else is tried again: after 1 to 2 seconds, then up to 2 minutes, random. `online` and the focus start a try at once, except within a pause that the server asked for. A try that hangs ends after 45 seconds.
- Office gives the same error with and without a network. So after such an error the pane first looks whether the Breeze server answers, and then asks Office once more. Only a second error there brings the screen.
- A question sent meanwhile goes back into the field, with a notice. Requests that are made during a pause start no try.

### Deviations
1. **"Back to where it is on `main`"**: `main` had the link on the sign-in screen and two blocked screens. I kept it on every screen before the chat, as the sentence goes on and as "Access revoked" needs.
2. **A 429 without `Retry-After`** pauses for 5 minutes and longer each time, up to about an hour. The exchange allows 20 calls in 5 minutes for a whole office and counts refused ones too, so shorter pauses of many panes would keep everybody out.
3. **When the pane has just been opened** and there is no connection, the sign-in or "Temporarily unavailable" screen comes as before. There is no pane yet that it could cover.
4. **A token without a readable address**: the form says so and still asks for the tick. It does not block the link, because Microsoft does not put the address into every token.
5. **An account chosen in the form is put back on "Back".** Otherwise the next person who signs in there would silently be the technician.
6. `TimeWidget`: after a 401 at the first load it shows neither "No timer running" nor a timer until the next poll.
7. The request error without a connection is `401 reconnecting` with a sentence, so that everything that ignores a 401 ignores it too.
8. The rebuilt index also takes in changes of other documentation pages that nobody had indexed yet.

### Checks

| Program | Type check | Test files | Tests |
|---|---|---|---|
| `packages/office-addin-core` | ok | 27 of 27 | 382 |
| `apps/outlook-addin` | ok | 23 of 23 | 207 |
| `apps/word-addin` | ok | 13 of 13 | 69 |
| `apps/excel-addin` | ok | 19 of 19 | 100 |
| `apps/powerpoint-addin` | ok | 13 of 13 | 61 |

The four API test files that name the index: 65 tests, all pass. `pnpm pre-pr`: 65 passed, 0 failed, 0 skipped.

**Seen red first:** 39 tests in the shared package and 27 in Outlook. In `session.reconnect.test.ts` part of them failed only because `ReconnectingError` did not exist yet; most of the Outlook ones because the tick did not exist. For the review fixes 9 more were red. The test for a sign-out during the connection check passed at once: it describes what already held.

**Chromium, 320×480, with stubs** (before the review fixes): no network, one line at the foot, no screen, no overflow; the question is back in the field; at `online` the line goes and nothing is sent; the form with a long address fits, and the Tab key goes tick, other account, email, password, code, Back. Not tried: real Office, and what Office really answers without a network.

**Review:** one reviewer, one round, 8 findings. Seven fixed. Left: the double Enter, see below.

### To look at, in addition
1. Real computer: let the session run out in sleep, wake the computer with the network off, wait, switch the network on. Expected: the line at the foot, then it goes; no sign-in screen; the typed text is there. Windows and Mac.
2. Office on the web: type in the document while the session runs out. Expected: the typing stays in the document, and the screen gets the focus at the first click into the pane.
3. Outlook: "Technician sign-in", "Use another account", choose one, "Back", then "Sign in with Microsoft". Expected: the former person, not the chosen account.

### Lines for files of others

**API, recommended before or with this release** (`apps/api/src/routes/clientAi/auth.ts` and `apps/api/src/routes/officeAddin/auth.ts`, the exchange limiter): refused calls no longer count, and the pane learns how long to wait. `Retry-After` is already readable for the add-ins (CORS).
```ts
const rate = await rateLimiter(redis, key, EXCHANGE_RATE_LIMIT.limit, EXCHANGE_RATE_LIMIT.windowSeconds, 1, { refundOnReject: true });
if (!rate.allowed) {
  c.header('Retry-After', String(Math.max(1, Math.ceil((rate.resetAt.getTime() - Date.now()) / 1000))));
  return c.json({ error: 'rate_limited' }, 429);
}
```
Here `key` is the key that each route uses today. Not built or tried; it needs a test.

**Chat, was there before** (`core/chat/chatController.ts`, `send()`): `busy` is set only after the document was read, so a second Enter during that time sends the question twice. Set a private `sending` flag before `this.capture(...)`, return when it is set, and clear it in a `finally`.

### Decision for the owner
- **Ship the API lines together with this?** Recommendation: yes. Without them an office with many open panes behind one address can wait long after an outage, although nobody is locked out for good.
