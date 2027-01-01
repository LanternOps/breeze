| Point | Result | In short |
|---|---|---|
| 14a The card of a viewer that did not open gives no next step on Windows and Mac | **fixed now** | On every system three numbered steps: download, install (words for Windows, macOS and Linux), press "Connect Desktop" again. After a pick of "Built-in viewer" from the menu, the last step names that entry. |
| 14b The card closes by itself after 20 seconds | **fixed now** | It stays until the person closes it, connects again, or the session starts. For 2.5 minutes it looks every 3 seconds whether the viewer did open after all. |
| 14c Download closes the card and ends the session without a word | **fixed now**; the session still ends | The card stays and says "This connection attempt has ended. The last step starts a new one." |
| 14d The viewer shows a raw error when its links could not be registered | **fixed now** | A sentence with the next step; the technical text stays below it, small. |
| Documentation of the remote desktop | **fixed now** | New part "Installing the Breeze Viewer the first time", a fourth Linux step, and an entry under Troubleshooting. |

Nothing was fixed already, nothing was left out.

Branch: `fix/connect-desktop-first-use`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

## Deviations

1. **Download still ends the session.** The server does not need it in order to work: a new press replaces a waiting session of the same person on the same device, and a waiting session is given up after 5 minutes. Until then it counts against the limits (by default 5 per person, 10 per organization), and its link is valid for only 2 minutes, which an installation outlasts. So it ends and the card says so, as the brief allows.
2. **Download asks for the state of the session first.** If the session has started meanwhile, nothing is ended and the card goes.
3. **The card for VNC is unchanged** and still closes after 30 seconds. It offers no download. See decision 1.
4. **The card goes when the button changes to another device** (Quick Support keeps the button when another session is chosen). Otherwise "Connect Desktop again" would have meant the other device.
5. **Closing the card puts the focus back on the button**, because the person now always closes it. Not on the phone view of the device record: its menu belongs to the host.
6. The download link and the new texts use the colours of the design tokens; the rest of the card keeps its old ones, like the other cards of the button.
7. Two old tests said that the card closes by itself. They now say that it stays.

## Checks

| Check | Result |
|---|---|
| Web tests: the folder `components/remote`, every test that reads source from disk, every test that names the button or its dialog | 287 of 287 files, 6594 tests passed, 1 todo |
| Viewer tests | 12 of 12 files, 142 of 142 tests passed |
| `npx astro check` in `apps/web` | 7020 files, 0 errors, 0 warnings, 513 hints |
| `pnpm pre-pr` | 72 checks passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route or service changed |
| Review by one subagent, one round | 7 points: 3 fixed, 2 fixed in part, 2 left (see "Left from the review") |
| Browser | not looked at |

`translationCoverage.test.ts` needed no new count: no new text equals the English one.

**Left from the review**
- Left: the phone view of the device record does not get the focus back (deviation 5).
- Left: phones and tablets are taken for Mac or Linux computers; that is in a file of others (below).
- Fixed in part: a development build of the viewer also shows the advice to install again, though it refuses on purpose. Its technical text says so, and the documentation does too.
- Fixed in part: tests were added for the cases above, but not for the steps in the small variants of the button, nor for a late answer "failed" without the login window or "revoked".

## Seen red

- Web, first round: 14 of 16 new tests failed: no list of steps, no announcement, the card gone by itself, no look for a late start, the card gone after Download. The two that passed guard behaviour that was right already.
- Web, after the review: 4 of 22 failed: Download ended a session that had just started, the card stayed for another device, a card of the first device came up on the second, the VNC card was replaced by the login-window card.
- Viewer: the sentence with the next step was missing; after the review, its last part about the administrator was missing. The very first run failed on the test's own stand-in and was corrected before the change.

## To look at in a browser

1. Windows computer without the viewer, a device that is online, role with remote access. Press Connect Desktop, wait 8 seconds. The card shows three steps. Wait a minute: it is still there.
2. Press Download there. The file loads, the card stays and says that the attempt has ended. Install, press Connect Desktop: the viewer opens.
3. The same on a Mac (drag to Applications, open once) and on Linux (long card: limit, chmod, FUSE). On Linux reach the card with "Built-in viewer" from the menu where the browser desktop is switched on; the last step then names "Built-in viewer".
4. Viewer installed, first connection to this server: leave its question open for 15 seconds, then choose Connect. The card in the console goes by itself within about 3 seconds.
5. The card at 360 pixels: on the device record, in a ticket (small button), on Quick Support, and in the dialog of the session history. Nothing is cut off, in German as well.
6. Keyboard only: Tab reaches the download and "Dismiss"; after Dismiss the focus is on Connect Desktop. With a screen reader: the title is read when the card comes, and the sentence about the ended attempt after Download.
7. Viewer on Linux with `~/.local/share/applications` not writable, started by hand: the window shows the next step and the small technical text. Everything can be read in the small window; it scrolls if the text is long.

## Decisions for the owner

1. **Should the VNC card also stay until it is closed?** Recommendation: yes, in a change of its own. It closes after 30 seconds and leaves its tunnel waiting. It was left because this finding is about the download.
2. **Should Download go on ending the session?** Recommendation: yes, for the reasons in deviation 1.

## Lines for files of others

- `apps/web/src/lib/viewerDownload.ts`, first lines inside the `try` of `detectOS`. An iPhone is taken for a Mac and an Android phone for Linux, so they are offered a wrong download. With this, they see all downloads with the general steps (an iPad that calls itself a Mac is still not recognised). `detectOS` also decides the main click on Linux, so its tests need a look:

  ```ts
  // The viewer runs on computers only.
  if (/android|iphone|ipad|ipod/i.test(navigator.userAgent ?? '')) return null;
  ```

- Documentation: no lines for other pages.

## Release note

**Connect Desktop explains the first use.** If the Breeze Viewer is not installed, the console now shows the steps for Windows, macOS and Linux: download it, install it, press Connect Desktop again. The message stays until you close it or the session starts. If the viewer cannot register its links on your computer, it now says what to do. The new text in the viewer comes with the next viewer version.

## Pull request text

**Title:** fix(web,viewer): Connect Desktop says what to do when the viewer is missing

**Body:**

## Summary

- The card "Viewer didn't open?" lists three steps on every system: download, install, press Connect Desktop again. After a pick of "Built-in viewer" from the menu, the last step names that entry.
- The card stays until the person closes it, connects again, or the session starts. While the link is valid it looks for a late start, for example when the viewer first asks about a new server.
- Download keeps the card open. It still ends the waiting session, which would otherwise count against the session limits, and the card now says so. A session that has just started is not ended.
- The card belongs to one device: it goes when the button changes to another.
- The viewer's window "Breeze links aren't registered" names the next step, with the technical text below it.
- The remote desktop documentation describes the first installation and that window.

All texts are in the 8 languages. es-419, fr-FR, fr-CA, de-DE, and it-IT strings are machine-drafted pending native review. pt-BR strings are machine-drafted pending native review. The tr-TR strings are machine-drafted, too.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the message under Connect Desktop, and one window of the viewer

## Type of Change

- [x] Bug fix

## Testing

- [x] Existing tests pass: web 287 files with 6594 tests (the remote folder, all tests that read the source, all tests of the button's hosts), viewer 12 files with 142 tests, `astro check` 0 errors, `pnpm pre-pr` 72 of 72
- [x] Added new tests
- [ ] Manual testing

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [ ] I have tested on the relevant platforms
- [x] No secrets, credentials, or personal data included
- [x] Overlay in `apps/web`: changes the existing message under the button. It adds 0 hand-written tables, overlays, tab strips, search boxes and formatters.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburKLXK2BhAc7AqQrqc
