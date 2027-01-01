# Breeze Assist: the question before a remote session says what the technician sees

Branch `fix/assist-says-what-is-seen`. No pull request was opened.

| Point | State | Why / what |
|---|---|---|
| 1. The question does not say what the technician can do | **fixed now** | The card and the older window say "… wants to see and control this computer's screen, mouse and keyboard." in 8 languages. The session marker says "… can see your screen", also while it is closed; opened, it adds that the mouse and keyboard can be used. |
| 16. Questions not tied to their text for a screen reader | **fixed now** | Every card has a name and a description that starts with who asks. A message and the caller check take the focus, on the card itself and only when the person is not busy elsewhere. |
| 18. English text in an app with eight languages | **fixed now** for Notifications and the cards | The Files panel was left, as decided. |
| 25. Several names for the same people | **fixed now** for the names | "Your IT team" in the catalog and in Assist. The keys for Enter and for copying belong to somebody else and were not touched. |

## Which kinds of session ask

Only two commands of the agent ask with this card: `start_desktop` and `desktop_stream_start` (`agent/internal/heartbeat/handlers_desktop.go`). Both start a full desktop session. A terminal and a file transfer do not ask with it. The agent knows no session that can only look: "View only" is a switch inside the technician's viewer, and nothing about it reaches the agent. So there is one sentence, and no second one for "look only".

When a person is asked, what the answers do and how long is waited did not change.

## Which text is seen when versions differ

The agent writes the text of the new cards; Assist writes the text of the older window.

| Agent | Assist | What the person sees |
|---|---|---|
| older, sends the new kind of card | newer | The card with the **old** sentence, and "… is connected" on the marker. Assist's own texts around it are new. |
| older, sends the older request | newer | The older window with the **new** sentence. |
| newer, sends the new kind of card | older, knows that card | The card with the **new** sentence, and the new marker. |
| newer, sends the older request | older | The older window with the **old** sentence. |
| newer | none | The agent's own plain dialog. In the new kind it shows the new sentence; the older one says "view and control this computer", as before. |

## Deviations

- **The title of the marker changed too**, not only its sentence. The closed marker shows nothing but the title, so "is connected" became "can see your screen". In Spanish and Portuguese it says "the screen of this computer", because "su pantalla" / "sua tela" can also mean the technician's own screen.
- **The focus goes to the card, never to a button.** A message or the caller check can open while a person is typing; a key pressed at that moment must not acknowledge or answer anything.
- **The description leaves out the line that counts down.** It changes each second. The countdown still has its announcements at 60, 30 and 10 seconds.
- **Large text:** the older window, the cards, the marker, the message card and the caller check now scroll instead of cutting. The question stays at the top when the card opens; with very large text a person scrolls to reach the buttons.
- **Texts from the Rust side** ("Not connected to …" and three more) arrive in English. Assist translates these four (`prompt/hostText.ts`); a test reads the Rust files and fails when one is added or reworded. Any other text is shown as it arrives.
- **fr-CA** had two names of its own in Assist. It is now "votre équipe TI" everywhere; a test of the catalog requires fr-CA to differ from fr-FR.
- **es-419:** the new texts on the cards use "usted", like the texts of the agent beside them. The rest of Assist still uses "tú".
- **it-IT:** "Da il tuo team IT" was wrong; it is now "Da: …".
- **Tests outside "Yours"** that held the old texts were changed, only the expected texts: agent (`promptcatalog`, `promptkinds`, `heartbeat`, `userhelper`), API (`endpointMessaging/{brandingSnapshot,chat}.test.ts`, `endpointMessages/send.test.ts`), Assist (`RequestProposalCard`, `ScreenshotCapture`, `screenshotCopy`, `uiContext`), and one assertion inside the test module of `apps/helper/src-tauri/src/notify.rs`. No Go or Rust program code changed.

## Checks

| Check | Result |
|---|---|
| Assist, all tests | 86 of 86 files, 1245 tests passed |
| Assist, Rust tests (`cargo test --locked`) | 581 passed, 0 failed |
| `packages/shared`, all tests | 437 of 437 files, 10208 passed, 1 skipped |
| API, only the files that use the catalog | 32 of 32 selected files, 564 tests passed. The whole API suite was **not** run; only three API test files changed. |
| Agent: `promptcatalog`, `promptkinds`, `prompthost`, `promptidentity`, `userhelper`, `ipc` | all 6 packages passed |
| Agent: `internal/heartbeat`, whole package with `-race` | 2598 tests, 4 failed, see below |
| Type checks (Assist, shared, API, web) | passed |
| `pnpm pre-pr` | 65 passed, 0 failed, 0 skipped (with `golangci-lint`) |
| Browser measurement with made-up data, 6 windows, 8 languages, 100/150/200 % | 144 cases, no sideways overflow; one flagged, see below |

- **The 4 failures in `heartbeat`:** `TestPamOutcomeNoticeGermanLiteral` held the old text; it is corrected and passes. `TestHandleNotifyUserUsesPreferredNotifySession` ran out of time in the full run and passes alone. `TestPrincipalClaimFromInstalledReceipt` and `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` fail the same way on unchanged `main` in this container. The whole package was not run again after the correction; its tests for prompts, consent, restart, notices and remote sessions were, and only the last of these four failed.
- **The flagged case:** the closed marker at 200 % with very long names is taller than its window. It scrolls, and a click opens it.
- **After the last change to the older window** it was measured again: 24 cases, all reachable. At 200 % the buttons are below the edge when it opens, and a person scrolls to them.
- **Not checked:** the real program on Windows or Mac, and a real screen reader.
- One reviewer read the finished difference (12 findings). What was right and in "Yours" was fixed; the rest is under "Decisions for the owner" and "Lines for files of others".

## Seen red first

- Catalog (14 tests): "Dana wants to start a remote session …" instead of the decided sentence; "is connected" on the marker; "Your IT support team" and "IT sent you a message".
- Assist (92 tests, most of them one table that expects the generic name): no description on the consent card, other cards, message and caller check; the focus stayed on the page; English state names, errors and notes in a German card; second names for the IT team in all 8 languages.
- In a browser, older window at 150 % and 200 % text: the Allow button, and at 200 % also the sentence, were outside the window with no way to scroll.

## To look at in a browser

Run `pnpm --filter breeze-helper dev` and give the page a stand-in for the Tauri commands named here.

1. `#consent`, 380 by 300. `get_consent_request` answers with a long technician name, an email, an organization and 60 seconds. Look at the sentence, then at 150 % and 200 % zoom: everything can be scrolled to, nothing is cut at the sides.
2. `#prompt/p1`, 420 by 340. `get_prompt_view` answers with kind `remote.consent`, locale `de-DE`. "Ablehnen" has the focus; the accessibility view shows the name and a description that starts with the provider's name.
3. `#prompt/p1`, 360 by 56. Kind `remote.session` with a long name and organization. The whole title is readable. Open it (360 by 340): the sentence, End session, Report a problem.
4. The same with `lastOutcome: "timed_out"` and locale `de-DE`: the message is German.
5. `#message/m1`, 400 by 300. `get_message_view` with an empty `branding`: "From your IT team". The card has the focus, not the button; Tab goes to the button.
6. `#caller-verify/v`, 520 by 680, also at 200 %: "This is not me" can be reached.
7. The main window, Notifications, with `get_ui_context` locale `de-DE` and one entry of each state: no English is left.

## To try on a real computer

**Windows, with Assist**

1. Set the policy to Consent. Start a remote session from the console. Read the sentence, press Esc: the session is refused. Start again, press Allow: the marker says that the technician can see the screen.
2. Windows Settings, Accessibility, Text size 200 %. Start again. Sentence and both buttons can be reached by mouse and by keyboard.
3. Turn on Narrator, then NVDA. Start a session: who asks and the whole sentence are read, and the focus is on Deny.
4. Type in an editor while a normal message arrives: typing is not interrupted. Click the message: Narrator reads the sender and the text.
5. Type in an editor while a critical message and then a caller check open. Keys pressed at that moment answer nothing.
6. Stop the agent, press a button on a card: the error is in the language of the system.

**Windows, without Assist:** start a session and read the plain dialog and the native marker. A long title must still be readable.

**Mac, with Assist:** steps 1, 4 and 5, and step 3 with VoiceOver. Check also that a card that scrolls can be scrolled with the keyboard.

## Decisions for the owner

1. **The caller check calls an unknown provider "Breeze"** ("hang up and call Breeze on the number you already have"). An existing test expects it, and each language needs its own sentence. *Recommendation:* change it to "your IT team" in a small separate change in `callerVerifyMessages.ts`.
2. **"Your IT team's agent"** in two error texts can sound like a person. *Recommendation:* later say "the Breeze program on this computer".
3. **Spanish uses "usted" in the agent's texts and "tú" in Assist.** *Recommendation:* choose one for both, in a change of its own.

## Lines for files of others

- `agent/internal/heartbeat/consent_gate.go`, `bannerLabel` (the older marker, English only): `return technicianLine(prompt) + " can see your screen"`. The expectations in `consent_test.go`, `remote_prompts_test.go` and `remote_prompts_review_test.go` change with it.
- `agent/internal/userhelper/banner.go:47`: `label = "A technician can see your screen"`
- `agent/internal/prompthost/branding.go:40`: `const genericIdentityName = "your IT team"`
- `apps/helper/src-tauri/src/ipc/prompt.rs:98` and `ipc/message.rs:493`: `"Not connected to your IT team's agent. Try again in a moment."`. Change the same key in `apps/helper/src/prompt/hostText.ts`, or its test fails.
- `apps/helper/src/components/shell/AppShell.tsx:186`: the name of the Notifications tab is English until the agent has sent a language. Use `chromeString('chrome.notifications', identity.locale ?? locale)` with `const { locale } = useUiContext();`. The heading inside the tab already does this.
- `apps/web/src/locales/<language>/policies.json`, `rebootPreviewDefaultBody` (the preview of the restart card must match the card):
  - en: `Your IT team needs to restart this computer to finish installing updates.`
  - de-DE: `Ihr IT-Team muss diesen Computer neu starten, um die Installation der Updates abzuschließen.`
  - es-419: `Su equipo de TI necesita reiniciar esta computadora para terminar de instalar las actualizaciones.`
  - fr-FR: `Votre équipe informatique doit redémarrer cet ordinateur pour terminer l'installation des mises à jour.`
  - fr-CA: `Votre équipe TI doit redémarrer cet ordinateur pour terminer l'installation des mises à jour.`
  - it-IT: `Il tuo team IT deve riavviare questo computer per completare l'installazione degli aggiornamenti.`
  - pt-BR: `Sua equipe de TI precisa reiniciar este computador para concluir a instalação das atualizações.`
  - tr-TR: `BT ekibiniz, güncellemelerin yüklenmesini tamamlamak için bu bilgisayarı yeniden başlatmalı.`
  - and line 41 of `RebootPromptPreview.test.tsx`.
- `apps/api/src/lib/reservedBrandName.ts` and `apps/api/src/routes/agents/elevationRequests.ts`, comments only: "Your IT support team" becomes "Your IT team".

**Documentation**

- `apps/docs/src/content/docs/features/end-user-experience.mdx:12`: `A device that has never received a name shows "Your IT team".`
- The same file, Remote support, row Body: `"… wants to see and control this computer's screen, mouse and keyboard." Names the technician and organization, to the level of **Technician identity shown** (name and email, name only, or "A technician")`
- The same file, Session indicator: `While a session runs, a small pill shows who is connected and that they can see the screen ("*Jordan Lee* can see your screen") with a live timer.`
- `apps/docs/src/content/docs/reference/organizations-and-sites.mdx:133`: `show **Your IT team** in prompts instead`
- Then build `apps/api/src/data/docsIndex.json` again.

## Release note

Before a remote session, Breeze Assist now says in plain words that the technician wants to see and control the computer's screen, mouse and keyboard. During the session the marker says that the technician can see the screen. Screen readers read who is asking and why. Notifications and prompt cards appear fully in the person's language, and when your company name is not known they always say "your IT team". The new wording on the cards needs the new agent.

## Pull request text

**fix(assist): the question before a remote session says what the technician sees**

Refs #14905

An employee was asked whether a technician may "start a remote session" and was not told what that means. The question now says that the technician wants to see and control the computer's screen, mouse and keyboard, and the marker during the session says that the technician can see the screen. Only desktop sessions ask with this card, and the agent knows no kind that can only look, so one sentence is true for all of them. When a person is asked, what the answers do and how long is waited are unchanged.

- **Screen readers:** each card has a description that starts with who asks. Message cards and the caller check take the focus on the card itself, never on a button, and wait while the person works in another window.
- **Languages:** the Notifications tab and the prompt cards had English states, errors and notes in every language. They now use the language of the prompt, including the four fixed error texts that come from the Rust side.
- **One name:** "your IT team" replaces "your IT support team", "your support team" and "your IT provider" in the catalog and in Assist.
- **Large text:** the older consent window, the cards and the caller check scroll instead of cutting the sentence or a button.

The two copies of the prompt catalog stay identical. An older agent keeps sending the old sentence to a newer Assist. No Go or Rust program code changed.

**Tests:** all tests of Assist (86 files, 1245) and of `packages/shared` (437 files, 10208), the Rust tests of Assist (581), the 32 API test files that use the catalog, and the agent packages for prompts; `pnpm pre-pr` passed. Two tests in `internal/heartbeat` fail in the container used, also on unchanged `main`. Not tried yet: the real program on Windows and Mac, and a real screen reader.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXESa5ZQv7uzY1EhRRx
