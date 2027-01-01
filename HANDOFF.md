# Handoff: English sentences in stores and services

Branch: `fix/english-in-stores`, from `origin/fix/shared-parts-joined-34`. No pull request is open.

| Point | Result |
|---|---|
| `services/deviceActions.ts`, 16 places | **fixed now**: 14 new keys `devices:deviceActions.errors.*`. "Failed to link devices" stood twice and is one key. "Failed to move device" uses `devices:deviceGroupsPage.failedToMoveDevice`, which was there with the same words. |
| `services/fleetFindings.ts` | **fixed now**: 7 new keys `common:fleetFindings.*`. The four "could not be loaded / started" texts use the keys of the fleet pages (`common:longTail.fleet.*.errors.*`), same English. |
| `stores/authenticator.ts` | **fixed now**: 8 new keys `auth:authenticator.errors.*` |
| `stores/aiStore.ts` | **fixed now**: 4 new keys `ai:errors.*`. The other texts use `ai:workspaceChatPanel.errors.*`, which the chat page already uses for the same failures. |
| `stores/scriptAiStore.ts` | **fixed now**: 6 new keys `ai:scriptAssistant.errors.*`, the rest with the keys of `aiStore.ts` |
| `stores/aiSessionAttach.ts` 70, 72, 96, 151 | **left**: no person sees these. Both users of the file only write the message to the browser console (`stores/aiStore.ts:907`, `stores/workspaceStore.ts:696`), and the retry looks at `kind` only. A log stays English. |
| `lib/mfaStepUp.ts` | **fixed now**: 4 new keys `common:stepUp.errors.*` |
| `lib/timerActions.ts` | **fixed now**: 8 new keys `tickets:timerActions.*`. "Failed to start timer" uses `tickets:ticketTimeBilling.toast.startTimerFailed`. |
| `lib/softwarePackageUpload.ts` 228, 251–254, 342, 380, 397 | **fixed now**: 5 new keys `policies:software.upload.errors.*` |
| `lib/softwarePackageUpload.ts` 278 | **fixed now, without a key**: the sentence could never appear, because the last of the four attempts always returns or throws before it. The sentence is removed; the line now only throws the last network error. |
| `hooks/useMlFeatureFlags.ts` 79, 85 | **left**, as the brief says: no page reads `error` of this hook (looked at all 11 places that use it). |

## Deviations
- English that changed. The first two because a key with the same meaning was already in the namespace, the third because of the vocabulary test:
  - "Failed to start timer" → "Failed to start timer." (full stop)
  - "Failed to interrupt the response" → "Could not interrupt the response" (both the side panel and the script assistant; the chat page already says it this way)
  - "The assistant ran an apply step but produced no changes to insert. Please try again." → "Breeze AI ran an apply step but …"
- "Verification failed." and "Unexpected server response." are in `auth` and in `common`. The brief names a namespace for each file, and keys are shared only inside one.
- Two new test files instead of additions: `services/fleetFindings.language.test.ts` and `stores/aiStore.language.test.ts`. The existing files replace `fetchWithAuth` in a way that does not fit these cases.

**What stays English, and why**
- `console.*` texts in these files, and the messages of `aiSessionAttach.ts` and `useMlFeatureFlags.ts`: logs or never shown.
- `NoApproverDeviceError` and the other error names and codes: code compares them. Only the message beside the name is translated.
- Every sentence that the server sent is shown as it came.
- `bytesReceived` and `uploadId` inside two upload errors are names of fields.

## Checks
| Check | Result |
|---|---|
| Whole web suite (holds every test that reads the source from disk), on the first commit | 3591 of 3591 files ran: 3587 passed, 4 failed (7 tests). One failure was mine and is fixed; the other 6 tests in 3 files fail the same way on the untouched base, see below. |
| After the last change: `src/services`, `src/stores`, `src/hooks`, `src/locales`, `src/lib/i18n`, the changed files of `src/lib`, the vocabulary tests | 158 of 158 files passed, 3028 tests |
| `npx astro check` in `apps/web` | 7082 files, 0 errors, 0 warnings. Run before the last commit, which changes only language files and one line of a test; `pre-pr` checked the types after it. |
| `pnpm pre-pr` | 72 passed, 0 failed, 0 skipped |
| API, contract and integration tests | none run: no route or service of the API was changed |
| `translationCoverage.test.ts` | passes with unchanged counts: no new text is equal to its English |
| Review by one subagent | no functional bug; 3 points of wording. The two in my keys are fixed, the third is in keys of others (below). |

**My failure, fixed:** `aiVocabulary.chat.test.ts` does not allow "the assistant" in the English language files. `ai:scriptAssistant.errors.nothingToApply` now begins with "Breeze AI", in all 8 languages.

**Red on the base, too** (run on `716aac57a2` and on this branch, the same 6 tests). Nothing was changed there:
- `src/lib/__tests__/siteLimitPages.test.tsx`: 4 tests about alert delivery channels
- `src/lib/__tests__/no-fixed-inset-overlay.test.ts`: `components/layout/CommandPalette.tsx` no longer offends and must leave the baseline
- `src/components/admin/LlmProviderCatalog.test.tsx`: "a refused request is one alert, and the focus stays on the button for the next try"

## Seen red
Before the code changed, 77 new tests failed and the 94 old ones in the same 10 files passed. Each failure compared the German text with the English one that came, for example `expected 'Failed to pause AI' to be 'Die KI konnte nicht angehalten werden.'`. The language is switched after the modules are loaded, so a text made at load time would fail these tests, too.

Not seen red on their own: the assertions that a sentence of the server is shown as it came. They were true before and guard that they stay true.

`aiSessionAttach.ts` and `useMlFeatureFlags.ts` have no new test, because nothing changed in them.

## To look at in a browser
Nothing was looked at in a browser. Each step: set the language to German in the profile first. To get a failure without a reason from the server, answer the request with status 500 and the body `{}` (request override in the developer tools).

1. Devices: mark two devices of one organization, link them as one machine, override `POST /devices/link-groups`. The message reads "Die Geräte konnten nicht verknüpft werden".
2. Devices, filter on removed devices: mark one, delete it permanently, override `POST /devices/bulk/permanent-delete`. "Das endgültige Löschen konnte nicht gestartet werden".
3. A ticket with time tracking: start the timer, then stop it in the header within 8 hours. "Timer gestartet", then "Zeiteintrag gespeichert".
4. Start a timer with the browser set to offline, and look at what the message says and that it fits on a screen 360 px wide.
5. Fleet findings with at least one open finding: acknowledge, dismiss and reopen it. "Befund bestätigt", "Befund verworfen", "Befund wieder geöffnet".
6. The assistant at the side of a page: send a message with `POST …/messages` overridden. The red line reads "Die Nachricht konnte nicht gesendet werden.", and the text is back in the input field.
7. A script in the editor with the script assistant open: the same override. Same sentence above the input.
8. Software, a package with an upload larger than 8 MB: override the `…/chunks` request with status 200 and `{}`. The long German sentence wraps inside the dialog, at 360 px, too.
9. Approver devices in the profile: register this browser, override `POST /authenticator/devices/webauthn/options`. "Die Registrierung des Geräts konnte nicht gestartet werden."
10. Steps 3 and 6 once more in French (Canada) and Turkish, for the length of the texts.

## Decisions for the owner
1. **"No response body"** is what an English reader sees when an answer of the assistant comes without content. The other languages already say "The answer was empty". Recommendation: change the English of `ai:errors.noResponseBody` to "The answer was empty". Left as it is, because the brief keeps the English.
2. **The upload error with `bytesReceived`** is written for a developer. Recommendation: "The server gave an unexpected answer, so the upload cannot continue. Please try again." in all languages.

## Lines for files of others
`apps/web/src/stores/workspaceStore.ts` (keys are in all 8 languages; `i18n` is already imported):
```ts
// 1114
if (!reader) throw new Error(i18n.t('ai:errors.noResponseBody'));
// 1237
i18n.t('ai:errors.approval'),
// 1276
i18n.t('ai:errors.planApproval'),
```

Language files, keys that are not mine:
- `es-419/tickets.json`, `startTimer` (line 297): "Iniciar temporizador" → `"Iniciar cronómetro"`. The header and the new messages say "cronómetro".
- `pt-BR/tickets.json`, `startTimer` (line 297): "Iniciar timer" → `"Iniciar cronômetro"`; `ticketTimeBilling.toast.startTimerFailed` (line 327): → `"Falha ao iniciar o cronômetro."`
- `tr-TR/common.json`, `longTail.fleet.FindingDrawer.actions.acknowledge` (line 2549): "Teşekkür ederim" means "thank you" → `"Onayla"`
- `fr-FR/settings.json`, `approverDevicesSection.failedToLoadApproverDevices` (line 5922): "appareils appositeurs" is not a French term → `"Impossible de charger les appareils d’approbation"`

`apps/web/src/lib/__tests__/baselines/no-fixed-inset-overlay.txt`: delete the line `components/layout/CommandPalette.tsx` (red on the base).

Documentation: no change needed. No page describes these messages.

## Release note
Error messages and confirmations for device actions, fleet findings, approver devices, the AI assistant, the script assistant, sign-in confirmations, ticket timers and software uploads now appear in the language you chose. Before, they were always in English. Messages that come from the server are unchanged.

## Pull request text
fix(web): errors and messages of stores and services in the language of the page

**What changes**

A person who uses Breeze in another language still read English when a device action failed, a timer started, a fleet finding was acknowledged, a package upload stopped or the assistant could not answer. These sentences stood in the code of the stores and services. They now come from the language files, in all 8 languages.

- The text is made when it is needed, so it follows a change of language without a reload.
- A sentence that the server sent is shown as it came.
- Error names, codes and statuses are unchanged, and so is what callers do with them.
- Where a page already had a key with the same meaning, that key is used. Two English texts change slightly because of it: "Failed to start timer." has a full stop, and "Failed to interrupt the response" reads "Could not interrupt the response".
- One message of the script assistant says "Breeze AI" in place of "The assistant", as the vocabulary test asks.
- In the package upload, an error text that could never be reached is removed.

**Settings:** none added or changed.

**Tests**

Each changed file has tests in German that switch the language after the module was loaded. 77 of them failed on the English text before the change.
The web suite, `astro check` and `pnpm pre-pr` were run. Six web tests in three files (`siteLimitPages`, `no-fixed-inset-overlay`, `LlmProviderCatalog`) fail, and fail the same way without this change.

Refs #14905

🤖 Generated with [Claude Code](https://claude.com/claude-code)
