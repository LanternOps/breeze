# Breeze Assist: requests and This computer

Branch `fix/assist-requests-and-computer`, from `origin/main` at `e9c57f19c6`. No pull request is open.

| Point | Result |
|---|---|
| 6. An open request goes silent | Fixed now |
| 10. A list that could not be loaded | Fixed now for the list of requests. Past conversations: left (the brief limits this point to the list of requests) |
| 13. Cancel deletes, Send says nothing | Fixed now |
| 19. Old facts and a false "Offline" | Fixed now |
| 25. Small differences between tabs | Fixed now: the key hint and the failed copy on This computer. Left: the failed copy on Home's card (`H/home`, lines below) and the names of the people (somebody else's) |

None of the points was already fixed.

## What it does now

- **6.** "… is here now" goes with the first refresh that fails. In its place: "Couldn't refresh this conversation. New replies will show here when the connection is back." The line returns with the next refresh that works. When a request is gone or requests are switched off, this is said above the reply box with "Back to your requests". Typed text stays, can be read and copied, and cannot be sent. With nothing typed the reply box goes away.
- **10.** The old lines stay, above them "Your requests could not be refreshed. This list may be out of date." and "Try again".
- **13.** Cancel keeps text, answer, contact line and screenshot. "Delete draft" shows only when there is something to delete and asks in the form. A line above Send says "Say what you need help with before you send." or "Choose Yes or No before you send."
- **19.** The facts are read when the view opens, when the window is shown, and when the network goes or comes back (then once more after 5 seconds, because the new address can arrive late). The footer says "Connection not known yet" until the server answers.
- **25.** Under the reply box: "Enter starts a new line. Ctrl+Enter sends." (on a Mac: "Return starts a new line. ⌘ Return sends."). A failed copy: "Couldn't copy. Try again, or write it down."

## Deviations

1. The key hint is under the reply box, not on the same line as Send: in German it does not fit beside the button in a narrow window.
2. A "slow down" answer from the server (429) does not take "is here now" away. The server did answer, the pause is at most 60 seconds, and an existing test fixes that nothing shown changes.
3. A refresh that hangs counts as failed only after the existing 30 second limit. Until then "is here now" can stand.
4. "Connected" stays for up to one second while the server is asked again, so that it does not blink each time the window comes to the front. "Offline" is taken back at once.
5. An error answer from the server, or no sign-in token from the agent yet, shows "Connection not known yet", not "Offline".
6. If reading the computer fails, the name and the other facts stay and only the IP addresses are removed.
7. The webview also reports mere speed changes as network changes. For those only the addresses are looked at. The server is asked only when they differ.
8. Going back to the list (Cancel, Delete draft, Back) now puts the keyboard focus on "New request". Before, it was lost.
9. New styles are in `H/requests/requests.css`, because `H/styles` is not in "Yours".
10. Cancel on an empty form clears a hidden "wants a person" mark left by "Talk to a person". Otherwise the next ordinary request would carry it.

## Checks

| Check | Result |
|---|---|
| Tests of `apps/helper` (`vitest run`) | 85 of 85 files, 1250 of 1250 tests passed (before the change: 85 files, 1218 tests) |
| Type check of `apps/helper` (`tsc --noEmit`) | passed |
| `pnpm pre-pr` | passed on the final version: 60 passed, 0 failed, 0 skipped |
| Look in Chromium with made-up answers, 820 px light English and 380 px dark German | the states of 6, 10, 13, 19 and the failed copy; no sideways scrolling. Done before the review fixes, not repeated after them |
| Rust tests of `apps/helper/src-tauri` | not run; no Rust file changed. Rust embeds the text files, which got new keys only |
| Real program on Windows or Mac | not run |

No shared package changed. `useThisComputer` and `useCopy` are also used by Home's card; its tests are in the run above. Node here was 22.24.0, the repository pins 22.23.4.

**Seen red first.** 23 tests failed before the change. 21 were new or rewritten for these points; 2 were older tests that only needed the new name `connection` in place of `online`. After the review 9 more were seen red against the first version. Four tests never failed on old code and only guard the new code: nothing is read behind a hidden window; a late failed copy does not hide a later success; a technician who left while the connection was lost is said to have left; an old test of the screenshot reply, whose made-up server now also answers the refresh.

**Review.** One round, 10 findings: 9 fixed, 1 is for other files (below).

## To look at in a browser

Assist outside the real program needs a stand-in for the server. Data: one person, one open request with one reply, a technician live on it.

1. Open the request. "… is here now. Replies are live." stands above the reply box. Block the server: within about 3 seconds the line changes to "Couldn't refresh this conversation…". Unblock: it comes back.
2. Type a reply, then let the server answer 404 for this request. "This request is no longer available." and "Back to your requests" appear, the text stays, Send is grey.
3. The same with 403 and the code `requests_unavailable`.
4. With the list loaded, block the server and cause a refresh (leave the tab and come back). The lines stay under the message. "Try again" works once the server is back.
5. New request: type text only. "Choose Yes or No before you send." Cancel, New request: the text is there. Delete draft, Esc, Delete draft, confirm: the form is empty.
6. Steps 1 to 5 in a window 380 px wide, and with the keyboard only.

## To try on a real computer

1. **Windows and Mac:** open This computer on one network and note the address. Close the window to the tray, join another network, open it from the tray. The new address shows.
2. **Windows and Mac:** the same with the window left open, and with the laptop asleep in between. On a Mac the system may not report a change between two networks without a gap; then the address is new after clicking into the window.
3. **Windows and Mac:** start the computer with Assist and open This computer at once. It never shows a red "Offline" while the network works.
4. **Windows and Mac:** switch the network off. "Offline" shows within some seconds, and the facts stay.
5. **Mac:** the hint under the reply box names ⌘ Return, and ⌘ Return sends. **Windows:** Ctrl+Enter.
6. **Windows (Narrator) and Mac (VoiceOver):** the changes in step 1 and 2 of the browser list are read out once.

## Decisions for the owner

1. **Should the list show that a draft is kept?** After Cancel nothing in the list says so; "New request" opens it. Recommendation: yes, later, as a small "Draft" mark on "New request". I left it out because "All requests" has always behaved this way.
2. **Should "is here now" survive one single failed refresh?** Now it goes at once, as decided. On a shaky network it can come and go every few seconds. Recommendation: keep it, and allow one failure only if people complain.

## Lines for files of others

**`H/home/ComputerCard.tsx`**: say a failed copy on Home too.
```tsx
const { copied, failed, copy } = useCopy();
// after the "ws-computer-name-row" div:
{failed && (
  <p className="ws-card-note" role="alert">
    {t('computer.copyFailed')}
  </p>
)}
```

**`H/assistant/proposalActions.ts`, `proposalToSendForm`**: now that Cancel keeps the draft, opening the form twice from the same card puts the summary in twice.
```ts
text: current.startsWith(c.summary) ? current : current.trim() ? `${c.summary}\n\n${current}` : c.summary,
```
`openSendRequest` in `H/components/shell/AppShell.tsx` builds the text the same way:
```ts
requests.setDraft({ text: cur.startsWith(prefill) ? cur : cur.trim() ? `${prefill}${cur}` : prefill });
```

**`apps/docs/src/content/docs/features/breeze-assist-for-end-users.mdx`**
- This computer, in place of "At the bottom you can see whether the app is connected, …": "At the bottom you can see whether the app is connected, when the computer last checked in, and the app's version. **Connection not known yet** means the app is still finding out. The details are read again each time you open the window and when the network changes."
- Sending a request, after step 6: "If **Send** is grey, the line above it says what is missing. **Cancel** goes back to your requests and keeps what you wrote; **New request** brings it back. **Delete draft** removes it, after asking you."
- Following your requests, after "To answer, type in the box at the bottom and press **Send**.": "Enter starts a new line; Ctrl+Enter (⌘ Return on a Mac) sends."
- When a technician joins you live, at the end: "If the connection drops, the line says that the conversation could not be refreshed. New replies appear when the connection is back."
- When something is not available, new lines: "**"This request is no longer available."** The request was removed. What you typed stays in the box so you can copy it." and "**"Your requests could not be refreshed."** The list may be out of date. Press **Try again**."

## Release note

Breeze Assist now tells people when something is wrong. An open request says when it cannot be refreshed, is gone, or requests are switched off, and a technician is shown as present only while the connection works. The list of requests says when it may be out of date. Cancel keeps a request that is being written, New request is marked "Draft" while there is one, and Delete draft asks first. A reply that was accepted is said to be sent even when the conversation cannot be refreshed. This computer shows the current network address after a change of network and no longer shows "Offline" before it knows.

## Pull request text

fix(assist): an open request says when something is wrong, and This computer shows today's facts

People who use Breeze Assist were left waiting on requests that could no longer be answered, lost what they had written with one click, and read old addresses to the help desk.

**Requests**
- "… is here now" goes with the first refresh that fails. A lost connection, a request that is gone and requests that are switched off are said in the conversation, with the way back to the list. Typed text stays.
- After a failed refresh the list keeps its lines, says that it may be out of date, and offers Try again. It is read again by itself when the connection is back.
- A reply that was accepted is said to be sent when the refresh after it fails.
- Text typed on a request that staff merge into another goes along to that one.
- Cancel keeps the draft, and New request carries a "Draft" mark. Delete draft is separate and asks first. Send says what is missing.
- A hint under the reply box says that Enter starts a new line and Ctrl+Enter (⌘ Return) sends.

**This computer**
- The facts are read when the view opens, when the window is shown and when the network changes.
- The footer says that the connection is not known yet until the server answers, and no longer starts with "Offline". Without an answer it asks again every 30 to 40 seconds while the window shows.
- A copy that failed is said, here and on Home.

New texts are in all eight languages. This adds no setting, no table and no migration.

**Tests:** `apps/helper` 85 files, 1269 tests; type check; `pnpm pre-pr`.

Refs #14905

## Round 2

Same branch, one more commit. The pull request text and the release note above are already changed. The parts "Lines for files of others" for `ComputerCard.tsx`, `proposalActions.ts` and `AppShell.tsx`, and the first decision for the owner, are done; the documentation lines still stand.

| Point | Result |
|---|---|
| 1. Footer stays "Offline" or "not known yet" | Fixed |
| 2. A delivered reply looks lost | Fixed |
| 3. Cancel doubles text | Fixed in both files |
| 4. "could not be refreshed" stays | Fixed |
| 5. "Draft" mark | Done |
| 6. Failed copy on Home | Done; `origin/main` had not changed `apps/helper` since the branch began |
| Older fault: typed text disappears on a merge | Fixed; it was small |

**How it behaves**
- **1.** Without a good answer the next read comes 30 to 40 seconds after the last one ended, only if the window and the page show at that moment. Behind a hidden window it stops, and showing the window reads. The read gives up after 30 seconds (`REQUEST_TIMEOUT_MS`). While it repeats by itself, the last answer stays in the footer, so that it does not blink. The second read 5 seconds after a network change now also checks the window first.
- **2.** "Your reply was sent." stands in a live region of its own until a refresh works, so a second failed refresh does not read it out again. It also shows when the server asks for a pause, or the request is gone or switched off.
- **3.** The text is not put in again when the draft already holds it. If the person changed the summary itself in the form, it counts as other text and is put in again. In `AppShell.tsx` one condition changed and one comment line is new.
- **4.** The list is read when an open conversation can be refreshed again, when the system reports the network, and otherwise every 30 to 40 seconds while the window shows, because with no conversation open nothing else shows that the server is back. The first read that works ends it. A list that was refused (403) or asked to pause (429) is not tried again by itself.
- **5.** The mark shows for text, an answer, a contact line or a screenshot, also while the form is open.
- **Merge.** Text and screenshot go to the other request, below what was typed there. If a reply is on its way at that moment, only what is left after its answer goes along, with the reason if it was refused.

**Limits**
- The first read when Assist starts is made even if the window starts hidden, as before this branch. It does not repeat there.
- After a merge the view is a new one, so the keyboard focus leaves the reply box and goes to the title. The text is kept; the person clicks into the box to go on.
- Once the footer says "Connected" it is not checked again until the window is shown or the network changes, as the brief asks.

**Checks**

| Check | Result |
|---|---|
| Tests of `apps/helper` | 85 of 85 files, 1269 of 1269 tests passed |
| Type check of `apps/helper` | passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| Look in Chromium with made-up answers, 820 px light English and 380 px dark German | the "Draft" mark and "Your reply was sent." |
| Real program on Windows or Mac | not run |

**Seen red first:** 19 tests. Two more failed only as a consequence of one of them. Three new tests passed on the old code and only guard the new: nothing is read behind a hidden window, the repeat stops when the view goes away, and an accepted reply during a merge leaves an empty box. One older Home test read the computer name before the answer was certain to be there; it now waits for it. No second reviewer read this round.

**To try on a real computer (Windows and Mac)**
1. Open This computer, switch Wi-Fi off and on, and keep the window in front. Within about a minute the footer says "Connected" without a click.
2. Hide the window to the tray while offline, go online, wait two minutes, open it. "Connected" shows at once.
3. Send a reply and cut the network right after. "Your reply was sent." stands until the conversation is refreshed.
4. Have a technician merge the request while text stands in the reply box. The text is in the box of the other request.
