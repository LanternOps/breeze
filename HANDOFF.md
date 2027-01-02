# Small leftovers: starting the desktop, saving, testing a destination

Branch `fix/small-leftovers-starting-and-saving`, from `origin/fix/shared-parts-joined-35` (`6b4686c8a3`). No pull request was opened.

| Point | State |
|---|---|
| 1. Starting the desktop a second time shows the card of the first; a session is ended unread | **Fixed now** |
| 2. A phone is offered a program for a Mac or for Linux | **Fixed now** |
| 3. Save loses the focus; the error of the event log form is not announced | **Fixed now.** One part read differently: "Remove logo" was not disabled while saving. It takes itself off the page when pressed, and that lost the focus. |
| 4. "Test connection" loses its name | **Fixed now** |
| 5. The list of shortcuts does not name F8 | **Left, as the brief says.** The key is not in the base (`F8` is in no handler there). The lines stand below. |

## What changed

1. Every start drops the VNC card of an earlier one. Before, that card came back when the next start timed out, and its 30-second limit could close the new card. The page ends a session that was handed to the viewer only after reading `pending` from the server. After an unreadable answer the next press on the download looks again.
2. `detectOS` answers null for an iPhone, an iPad (also one that calls itself a Mac) and an Android device. The card then lists all downloads with the general steps.
3. Save in both forms is `aria-disabled` with a guard in the handler. "Remove logo" hands the focus to the upload beside it. The error box has `role="alert"`.
4. The button always reads "Test connection". The result stands beside it in a `role="status"`. No new words were needed: all texts existed in the 8 languages.

## Deviations

- The brief names `W/devices/ConnectDesktopButton.tsx`. The file is `W/remote/ConnectDesktopButton.tsx`; it is the only one of that name.
- Point 1, "at every new start", includes **Open in browser**. Until now a VNC card stayed on purpose when the browser tab was opened, and two tests said so. Those tests now say that it goes.
- Point 1: **Open in browser** on the download card also ended the waiting session without reading it. It follows the same rule now: the tab opens in the click, the session is read and, if it still waits, ended after that.
- Point 1: when the connect code cannot be created, the new session is still ended without a read. No link was ever handed out, so no viewer can have taken it.
- Point 1: the 30-second limit of the VNC card became an effect in place of a timer that four places had to start and stop. This is what keeps an old limit from closing a new card.
- Point 2: an Android phone used to get the browser desktop as the main click, only because it was taken for Linux. To keep that, and to give an iPhone the same, the button tells `connectMenuModel` "linux" for a phone. It applies only where the browser desktop is switched on and no other default tool is set up.
- Point 2: `quick/QuickLandingPage.tsx` has its own detection of phones. It lives in a page component that `lib/` should not import, so it was not reused.
- Point 2: an Android browser set to "desktop site" can hide everything that tells it apart and then still counts as Linux.
- Point 3: `OrgPortalSettingsEditor.tsx`, named as an example, still uses `disabled` in this base. `OrgAiDataPolicyCard.tsx` was the pattern.
- Point 4: the button also keeps the focus while it tests (`aria-disabled` and a guard).
- Point 4: `BackupTab.test.tsx` was changed too. One assertion looked for the button by its result; two others used the button's name as proof that an old result was gone.

## Checks

| Check | Result |
|---|---|
| Web tests: all of `components/remote`, `components/settings`, `components/configurationPolicies`, `lib`, and the tests that read the source from disk | 955 of 955 chosen files ran (of 3,602 web test files). 17,682 tests passed, 1 was red once, 1 is a `todo`. |
| The red one | `ScriptAuthoringPage.test.tsx`, "shows the MCP ceiling that somebody else stored…": red once in the full run with 4 workers, green in 3 runs of its own (66 of 66). This branch does not change that page or its test. |
| After the review's fixes: backup tab and Connect Desktop tests again | 18 of 18 files, 399 tests passed |
| `npx astro check` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 73 passed, 0 failed, 0 skipped |
| API, contract and integration tests | not run: no route or service was changed |
| A browser | not used; the list stands below |

Seen red first, each for the reason of its point:

- Point 1: 13 tests (the old card and its time limit, `/end` sent after an unreadable answer, `/end` sent before any read).
- Point 2: 6 phone and tablet cases, the list of all downloads on both phones, and the main click on an iPhone. The same main click on Android was green before; it guards what was there.
- Point 3: 9 tests (focus, `aria-disabled`, `role="alert"`, the focus after Remove logo).
- Point 4: 5 tests (the name of the button, the status region, the focus while testing).

One reviewer read the finished difference. It found no defect in the behaviour and three small points, all fixed: a test that no longer reached a failing `/end`, two assertions that could no longer fail, and one comment.

Seen and left:

- `ConnectDesktopButton.tsx`, `pollVnc`: when the button changes to another device while a VNC hand-off waits (Quick Support), the card for the earlier device can still appear. The WebRTC path already checks this.
- A viewer that starts between the read and the end of its session can still be cut off. Only the server could close that gap.

## To look at in a browser

1. **Two starts.** Data: a device that is reached over VNC (an unsupported macOS, VNC Relay allowed), on a computer without Breeze Viewer. Press Connect Desktop and wait about 8 seconds for the card with "Open in Browser". Let the device report a desktop that works, then press Connect Desktop again. The card with the download steps appears and stays for over 30 seconds.
2. **Unreadable answer.** Data: any online device, no viewer installed. When the card shows, switch the network off in the developer tools and press a download. No "attempt has ended" appears. Switch the network on and press again: now it appears.
3. **Phone.** Data: an iPhone or iPad and an Android phone, a device that is online. With the browser desktop off: all three downloads and the general steps, and the card fits the screen. With it on and no default tool: Connect Desktop opens the browser desktop.
4. **Save, event logs.** Data: an organization with its own forwarding. Press Save with the keyboard: the focus ring stays on Save. Save an address that the server refuses: a screen reader reads the error.
5. **Save, branding.** Data: an organization with a logo. Save with the keyboard: the focus stays on Save, which looks dimmed once nothing is left. Press Remove logo: the focus ring is on Upload.
6. **Test connection.** Data: a backup destination that works, one that fails, and a local one. Test each: the result stands left of Edit and Test connection, and the two buttons do not move. Repeat at 360 px and in German, where the row may wrap.

## Decisions for the owner

1. **Should the VNC card go when a person chooses Open in browser?** It does now. Recommendation: keep it, because one rule for every start is easier to follow. The cost: the VNC connection that still waits can then no longer be cancelled from the card, and the server clears it.
2. **Should a phone see downloads at all?** The card still says "install it on this computer" there, as decided. Recommendation: later, a sentence of its own that says the viewer needs a computer.

## Lines for files of others

**`W/layout/KeyboardShortcutsHelp.tsx`** (point 5), in `general`, before the `Esc` row, once the branch that brings F8 is joined:

```tsx
    { keys: ['F8'], label: t('layout.shortcuts.newestMessage') },
```

`common.json`, `layout.shortcuts.newestMessage`:

| Language | Text |
|---|---|
| en | `Go to the newest message with a button, such as Undo` |
| de-DE | `Zur neuesten Meldung mit einer Schaltfläche gehen, z. B. Rückgängig` |
| es-419 | `Ir al mensaje más reciente con un botón, como Deshacer` |
| fr-FR | `Aller au message le plus récent avec un bouton, comme Annuler` |
| fr-CA | `Aller au message le plus récent avec un bouton, comme Annuler` |
| it-IT | `Vai al messaggio più recente con un pulsante, ad esempio Annulla` |
| pt-BR | `Ir para a mensagem mais recente com um botão, como Desfazer` |
| tr-TR | `Geri Al gibi düğmesi olan en yeni iletiye git` |

`KeyboardShortcutsHelp.test.tsx`, "documents the single-key and modifier shortcuts": add `'F8'` to the list of keys.

**`D/backup/storage.mdx`**, step 3 under "test that Breeze can reach it" (about line 338), first sentence:

```
3. The result stands beside the button: **Connected**, **Failed** or **Not tested here**. Click **Test connection** again to repeat the test.
```

**`D/features/remote-access.mdx`**, "Installing the Breeze Viewer the first time", step 1 (about line 51):

```
1. Download the viewer from the card. If the connection attempt is still waiting, this ends it, and the card says so. The card stays open with the steps.
```

and after the steps:

```
The Breeze Viewer runs on Windows, macOS and Linux computers, not on phones or tablets.
```

**`W/configurationPolicies/featureTabs/BackupTab.tsx`** (about line 2714), the second test button, which still loses the focus while it tests:

```tsx
                  onClick={() => { if (testStatus !== "testing") void handleTestConnection(); }}
                  disabled={!selectedConfigId}
                  aria-disabled={testStatus === "testing" || undefined}
```

with `aria-disabled:cursor-not-allowed aria-disabled:opacity-50` added to its classes.

**`W/settings/OrgPortalSettingsEditor.tsx`** (about line 613): Save still uses `disabled` while it saves. `handleSave` already has a guard for `saving`; the "nothing changed" case needs one too.

## Release note

- Connect Desktop: a second start no longer shows the card of the first, and a session is ended only when it is certain that no viewer has opened it.
- Phones and tablets are no longer offered the Breeze Viewer for macOS or Linux as if they were computers. Where the browser desktop is switched on, Connect Desktop opens it there.
- Organization settings: Save keeps the keyboard focus in Branding and Event logs, and a failed save of Event logs is read out by screen readers.
- Backup destinations: **Test connection** keeps its name after a test, with the result beside it.

## Pull request text

**fix(web): small leftovers in starting the desktop, saving and testing a destination**

Refs #14905

**Connect Desktop**
- Every new start drops the card of an earlier VNC start. That card came back when the next start timed out, and its time limit could close the new card.
- The page ends a session handed to the viewer only after reading that it is still `pending`. An answer that cannot be read ends nothing.
- `detectOS` answers null for phones and tablets, so the card lists every download with the general steps. Where the browser desktop is on, it is the main click there.

**Organization settings**
- Save in Branding and Event logs is `aria-disabled` with a guard, so the focus stays on it. Remove logo hands the focus to the upload. The event log error has `role="alert"`.

**Backup destinations**
- The button always reads "Test connection"; the result stands beside it in a `role="status"`.

**Behaviour to know:** choosing Open in browser now also closes an open VNC card, which used to stay.

**Tests:** new tests for every point, each seen red first. The web tests of the changed folders and those that read the source pass, with one unrelated test red once under load and green alone; `astro check` is clean.
