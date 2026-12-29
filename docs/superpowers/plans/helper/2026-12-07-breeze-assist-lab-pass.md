---
title: Breeze Assist first-class, lab pass
date: 2026-12-07
plan: docs/superpowers/plans/helper/2026-12-04-breeze-assist-first-class.md (Task 37)
spec: docs/superpowers/specs/helper/2026-12-04-breeze-assist-first-class-design.md
tracking_issue: LanternOps/breeze#13240
sub_issue: LanternOps/breeze#13249
---

# Breeze Assist first-class: lab pass

The record of the lab legs for #13240. Run every leg on **Windows first, then macOS, then Linux**, on release builds of the agent and Assist from the release that carries the feature. Fill in the result table under each leg as you go: **Result** is Pass, Fail (with an issue number) or N/A (with the reason); **Build** is the agent and Assist versions.

Items marked **MUST-PASS** gate moving any partner to `canary`. The rollout switches stay `off` on our own servers until every MUST-PASS row passes on all three operating systems.

## Set-up

1. A lab server on the release build, with a test partner and one organization with Service Management on.
2. `ASSIST_IDENTITY_ROLLOUT=canary`, `ASSIST_IDENTITY_PARTNER_IDS=<test partner>`; for legs 5 to 10 also `ASSIST_REQUESTS_ROLLOUT=canary`, `ASSIST_REQUESTS_PARTNER_IDS=<test partner>`. Restart the API.
3. The agent's constant `minPrincipalCapableAssistVersion` (`agent/internal/heartbeat/principal_tokens.go`) is set in source, before the rc tag, to the release's Breeze version without any `-rc` suffix, and is higher than every Assist version already shipped (release to-do in `docs/release-notes/next-release-draft.md`). Use release builds of the agent and Assist for every leg: a build from source carries its own version, which never qualifies.
4. A configuration policy at the partner with the **Breeze Assist** feature: **Deploy Breeze Assist to devices** on, **Requests in Assist** on, **This computer tab** on, **Assistant** on, two custom links (one with `&` in its label), **First-run notice** on, and an **Assist branding** display name of 60 characters.
5. Under **Settings → Partner**: a company name, a logo, a brand colour that passes contrast and (for one run) a mid-grey one that does not, a support phone and email, a default business calendar, and an Assist tray icon (square PNG, 256 px).
6. Test computers: Windows 11, macOS (current release, Apple Silicon), Ubuntu LTS with GNOME (X11 and Wayland sessions). Each has two local accounts, **A** and **B**, with notifications allowed.
7. A technician account in the console with ticket edit permission, and a second technician for the takeover rows.

## Leg 1: first open and Welcome

Steps:
1. Install the agent with the policy above. Sign in as **A**. Do not touch the tray for 5 minutes.
2. Confirm the first-run notice appears once and the Assist window does **not** open on its own.
3. Click the notice. The window opens on Welcome.
4. Read Welcome: the band, the three rows, the tray hint for this OS, **Get started**.
5. Press **Get started**, then **What is this app?** on Home.
6. Switch the OS between light and dark with the window open.
7. Resize the window to its minimum (360×520) and to 920×640.
8. Run the OS screen reader (Narrator, VoiceOver, Orca) over Welcome and Home.
9. Turn on Windows high contrast / macOS Increase contrast and look at the band, tiles and focus rings.

Expected:
- **MUST-PASS:** the Assist window opens from the release build on this OS, from the tray icon and from the menu's **Open** item, and stays on Assist's own pages.
- Welcome shows once per account; **What is this app?** brings it back.
- Band in the brand colour with the logo; with the mid-grey colour, the default band. The 60-character name truncates with an ellipsis and the tabs stay on screen at 360×520.
- The greeting uses the account's first name when the OS has a full name, and no name otherwise.
- The tray hint matches where the icon really is on this OS.
- Light and dark follow the OS live. High contrast keeps text, focus and tiles visible.
- The screen reader reads the band, each tile and **Get started** in order.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 2: offline Home

Steps:
1. With Assist open once and the identity delivered, disconnect the network.
2. Close and reopen the window; restart the computer and open Assist with the network still off.
3. Open **This computer**, press **Copy name** and **Copy all details**, and paste both into a text editor.
4. Reconnect.

Expected:
- Home shows the computer card and the support phone from the last-known identity. **This computer** shows name, account, IP addresses, serial, model, system, last restart, storage and memory, with **Offline** in the footer.
- Serial and model are real values on Windows and Linux hardware: the serial comes from the server record on both, and so does the model where the OS does not expose it.
- **Copy all details** holds local facts only.
- On reconnect the footer reads **Connected** with a fresh check-in time.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 3: the tray icon, links and first-run notice

Steps:
1. With the partner tray icon set, look at the tray (Windows), the menu bar in light and dark (macOS), and the panel (Linux).
2. Hover for the tooltip. Open the menu.
3. Click each custom link, then change one link's address in the policy and click its old menu item before the menu refreshes.
4. Change a policy setting (for example turn **This computer tab** off) and wait one minute (the #13016 check: the change reaches the device).
5. Remove the tray icon in **Settings → Partner → Branding**; wait for the next sync. Upload it again.
6. Stop the agent service for 6 minutes, then start it.
7. Sign in as **B** for the first time with **First-run notice** on; then turn the notice off and sign in as a third new account.
8. Click a first-run notice from the notification centre after its toast has gone.

Expected:
- The partner icon draws crisply at the OS's tray size; on macOS it reads on both menu bars. Removing it brings back the Breeze icon; uploading brings it back again.
- Tooltip "*display name* Support". Menu: **Open** *name*, **Send a request**, **This computer**, **Open Breeze Portal**, the two links (the `&` shows as written), no **Exit**.
- A link opens in the default browser. A link changed after the menu was built opens nothing and the menu rebuilds.
- The policy change shows in the menu within a minute.
- The partner icon stays through a short agent stop and returns to the Breeze icon after five minutes without the agent, then back to the partner icon when the agent returns.
- The notice shows once per account, never opens the window by itself, and a click opens Welcome. A new account with the switch off gets no notice.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 4: two accounts on one computer (MUST-PASS)

Steps:
1. As **A**: start two assistant conversations and send two requests.
2. Switch to **B** (fast user switching where the OS has it, and once with a full sign-out of **A**).
3. As **B**: open the Assistant history and the Requests tab. Start one conversation and send one request.
4. Switch back to **A**.
5. As **A**, sign out; in the console, confirm the credential for **A** is revoked within a minute (`helper_principal_tokens.revoked_at`, reason `session_ended`).
6. Stop the agent service while **A** has the Assistant tab open; send a message; start the service.
7. Run the mixed-version check: an agent from this release with the previous Assist build, and the previous agent with this release's Assist.

Expected:
- **MUST-PASS:** **B** sees none of **A**'s conversations or requests, and **A** none of **B**'s, through every switch and sign-out.
- Each account gets its own credential; two Assist windows of the same account share one.
- While the agent is stopped, Assistant shows "Reconnecting to *company*…" with the support phone; Home and **This computer** keep working; the message is sent once when the agent is back.
- **MUST-PASS:** in both mixed-version cases, Assist keeps the device-level behaviour (no per-person credential is issued, no Requests tab) and the assistant works.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 5: a request from the form with a screenshot

Steps:
1. As **A**: Home → **Send a request**. Type a two-line problem, answer **Yes**, fill **Best way to reach you**.
2. Paste a screenshot taken with the OS tool (Windows Snipping Tool, macOS Shift-Cmd-4 to clipboard, GNOME Screenshot). Remove it. Drop a PNG from the file manager. Drop a text file. Use **Add a screenshot** and pick a JPEG.
3. Check the preview, press **Attach**, then **Send to** *company*.
4. Repeat with the network cut just before Send; reconnect; send again.
5. In the console, open the ticket.
6. Drop a link and a file onto the Assistant tab.
7. Send six requests in ten minutes.

Expected:
- The native file dialog opens; paste and drop each attach; the text file is ignored; one picture per message.
- After a failed send the draft is kept; the retry creates **one** ticket.
- The ticket: source **Breeze Assist**, priority High, the device, "OS account *a* on *computer*, confirmed by the Breeze agent. Not linked to a contact.", "Best way to reach them", "Stopping their work", the subject from the first line, and the screenshot in the attachments, without the original file's metadata.
- Dropping on the Assistant tab leaves the window on Assist.
- The sixth request in ten minutes is refused with a plain message and the draft kept.
- The decoded picture shows in the thread thumbnail and the larger viewer in this OS's webview.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux (X11) | | | |
| Linux (Wayland) | | | |

## Leg 6: a hand-off from the assistant

Steps:
1. As **A**: in the Assistant tab, describe a problem the assistant cannot fix ("my office printer shows error 59.F0").
2. When a request card appears, press **Edit**, change the subject, press **Send**.
3. Start a new chat; type two messages; press **Talk to a person**; press **Not now**; press it again and **Send**.
4. In an empty chat press **Talk to a person**.
5. At 360 px wide, in dark mode, with the screen reader on, repeat step 3.
6. In the console, open both tickets and **View the assistant conversation**.

Expected:
- With a live model provider, the assistant proposes a card and never says a request was sent before **Send**. Nothing is filed until **Send**.
- The card names what is included and that *company* can read the conversation.
- **Talk to a person** drafts a card from the last messages; with an empty chat it opens the form. Its tickets show **Wants a person** in the queue and the filter lists them.
- The header fits at 360 px; the card is announced; dark mode is readable.
- The conversation panel shows the person's and the assistant's text up to the send, and the audit log records "Opened the assistant conversation".

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 7: a technician reply with Assist closed

Steps:
1. As **A**, close the Assist window to the tray.
2. In the console, post a public reply on **A**'s request, then an internal note.
3. Wait one check-in (60 seconds).
4. Lock the screen; post another public reply; read the lock-screen notification.
5. Unlock. Leave the toast until it is gone, then click the notice in the notification centre.
6. Open the thread. Then, with an unread request, run the read-state checks: close the window to the tray before the thread loads; minimize it while loading; show it from the tray; leave the thread open while another app has focus.
7. Reply from Assist with a screenshot. Resolve the ticket in the console; reply from Assist. Close the ticket; reply from Assist.
8. With two Assist processes for **A** (open Assist from the Start menu or Finder while it runs), post a reply.

Expected:
- Within one check-in: a dot on the tray icon at the OS's real size, **My requests (n)** in the menu, one notification "*company* replied to your request." with "Open your requests from the tray to read the reply." The internal note raises nothing.
- The lock screen shows the company name and the generic body only.
- Clicking the notice (toast or notification centre) opens **Requests**.
- No notice while the window is in front; the reply appears.
- Read state: stays unread while hidden or minimized; marked read once shown, without a click, including when unfocused.
- A reply on a resolved ticket reopens it; on a closed ticket it opens a new ticket, Assist shows one conversation, and the old ticket shows "This conversation continues on ticket T-…".
- One notice per change, not one per Assist process.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 8: Join live

Steps:
1. As **A**, open a request's thread and keep the window visible.
2. In the console, open the ticket and press **Join live**. Post two public replies and one internal note.
3. Reply from Assist while live. Hide the Assist window, then minimize it, then bring it back.
4. A second technician presses **Join live** on the same ticket.
5. The first technician's tab goes to the background for a minute; then they press **Leave**; then close the page while joined.
6. Run the console at 320 px wide and in dark mode, with a screen reader.
7. Read the Assist line and button in light and dark with the screen reader on.

Expected:
- Assist shows "● *name* is here now. Replies are live." within a few seconds; replies arrive within a few seconds; the internal note never appears; typing in the reply box is not interrupted.
- Hidden or minimized, Assist pauses refreshes and catches up on return.
- The second technician takes over; the first sees that they are no longer live.
- A background tab leaves after about 25 seconds; **Leave** and closing the page end presence (closing the page within 45 seconds); Assist then shows "*name* has left. This request is still open."
- The console composer, status line and button read correctly at 320 px and in dark mode; both screen readers announce the live line once.
- The ticket gains no comment or activity entry from joining or leaving.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 9: a device re-enrolment

Steps:
1. As **A**, with Assist open and two requests sent, re-enrol the device (the same enrolment flow the MSP uses), then reattach a replacement computer to the old device record once.
2. Open Assist as **A**.
3. In the console, open **A**'s earlier tickets.

Expected:
- The credential from before is refused and a new one is issued; Assist shows "Reconnecting…" briefly, then works.
- **A**'s request list in Assist starts empty; the earlier tickets stay in the console with their conversations.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Leg 10: a device moved to another customer

Steps:
1. As **A**, with Assist open and one open request, move the device to a second organization under the same partner.
2. Reply from Assist on the open request before the move finishes, then after.
3. Open Assist as **A**; send a new request.
4. In the console, look at the earlier ticket in the second organization.

Expected:
- The earlier credential is refused after the move; a new one is issued.
- **A**'s request list starts again in the new organization; the new request lands there.
- The earlier ticket moved with the device, with its request details; technicians in the new organization see it.

| OS | Result | Date | Build |
|---|---|---|---|
| Windows | | | |
| macOS | | | |
| Linux | | | |

## Further checks

Fill in the same way.

| Item | OS | Result | Date | Build |
|---|---|---|---|---|
| Windows second session: in a Remote Desktop session or a second signed-in session (not the console), Assist does not connect, and no per-person credential or Requests tab appears there | Windows | | | |
| Tray left-click: record whether a left-click on the icon shows the menu, the window, or both, and that the end-user page's wording ("If a menu appears, choose **Open**") fits | Windows, macOS, Linux | | | |
| An Assist install that was present before **Deploy Breeze Assist to devices** was turned on: no per-person credential is issued until the agent reinstalls or updates Assist; after it does, per-person sign-in starts | Windows, macOS, Linux | | | |
| **Settings → AI Usage** for an Assist session: record what a staff member with the AI sessions read-all permission sees (first line of the conversation, turn count, flag) and confirm it matches the Welcome privacy line | n/a (browser) | | | |

## Also owed (from the merged pull requests)

Each item below was named as a lab check in a merged pull request and is not covered by a leg above. Fill in the same way.

| Item | From | OS | Result | Date | Build |
|---|---|---|---|---|---|
| Console: the **Assist tray icon** upload control and its focus ring, and the **Custom links** editor, rendered in a browser | #13434, #13424 | n/a | | | |
| Native-speaker read of the Assist, tray and console strings in de-DE, es-419, fr-FR, fr-CA, it-IT, pt-BR and tr-TR (the tr-TR `{partnerName}` phrasing first) | #13401, #13414, #13463, #13486, #13487 | n/a | | | |
| The Files tab beside the assistant at 720 px | #13401 | Windows, macOS, Linux | | | |
| A full name read from the OS on a domain-joined Windows account and on macOS and Linux accounts without a full name | #13401 | Windows, macOS, Linux | | | |
| Join live with `keepalive`: close the browser tab while joined and confirm presence ends at once | #13486 | n/a (browser) | | | |
| The ticket queue and focus header at 320 px, and the **Wants a person** chip's tone on the selected row and in the header, in light and dark | #13458 | n/a (browser) | | | |

Not a lab item: the presence store's behaviour when it accepts connections and never answers (#13488) is a repository-wide client timeout follow-up.

## Sign-off

| | Name | Date |
|---|---|---|
| All MUST-PASS rows pass on Windows, macOS and Linux | | |
| Identity `canary` for our own partner | | |
| Requests `canary` for our own partner (a release later) | | |
