# Handoff: PR #15426 follow-up (offline skip)

PR: #15426, https://github.com/LanternOps/breeze/pull/15426
Branch `fix/15407-automation-offline-skip`, last pushed head `ac384a2596`. Not merged, issue not closed.

## What was done

| Change | Commits |
|---|---|
| 1. Skipped count | `5d67510160`, `e51e6e36d6` (comment only) |
| 2. Later actions after an offline skip | `5fe91021a5`, `ace0c4efe8` (tests, docs), `49580c445a`, `f3f44379f1` (tests) |

`main` was merged four times with merge commits; no rebase, no force push.
To drop change 2, revert its four commits, newest first. The PR body, the first PR comment and the release note below then need their "later actions" parts removed. The revert was not tried.

## Answers

**Does the API give a reliable sign that a run's counts are final?** No. `/automations/:id/runs` returns the run's own columns only, and a failed run may have been closed before its devices were counted. So the count is derived for `success` and `partial` runs only and is 0 for `failed`. In those runs it can also include a device deleted before the run started.

**Where are the later actions closed?** In the same transaction as the offline skip (`skipLaterAutomationActionsInDispatch`, called from `automationRuntime.ts`). No replay can find them pending, so a stalled or resumed run reaches the same result even if the device came online in between. A replay recognises the device as left out by the stored message. The function does not lock the run row for update, because two devices doing so at once could deadlock.

**Which cases does it cover?** `run_script` and `execute_command`, standalone and configuration policy runs. Stop and Notify skip the later actions; Continue runs them. The device never counts as failed because of the skip, and no failure notification is sent for it. A maintenance window skip is unchanged.

**Do the two engines agree now?** On later actions, yes, under Stop, Notify and Continue. The Flow still counts the offline device as failed and sends the failure notification. The parity suite pins that.

## Review

Review run: in-session reviewer subagent. 8 findings: 0 critical, 0 high, 1 medium, 7 low.

Fixed: docs wording on when the device counts as skipped; web comment about deleted devices; a test comment; missing test for a skip at a later action followed by a deployment. The ones left are under "Decisions for the owner".

## Checks

| Check | Result |
|---|---|
| `automation*` integration, real PostgreSQL and Redis, after the last code and test change | 34 files, 318 passed |
| Wider integration set, before the last test-only commits | 53 files, 510 passed |
| Contract (`npx vitest run contract`), on `e5a74c620e` | 290 files, 9585 passed, 3 skipped |
| API unit (automations, flow built-ins, fleet dispatch, docs), on `e5a74c620e` | 54 files, 910 passed |
| Web (automations, policy automation tab, i18n, locales), on `e5a74c620e` | 95 files, 1634 passed |
| Shared automation validators, on `e5a74c620e` | 2 files, 43 passed |
| `pnpm pre-pr`, on `e5a74c620e` | 59 passed, 1 failed: `typecheck @breeze/api`, killed for lack of memory |
| API source project and 8 changed API test files, typecheck | clean |
| `automation*` service and docs index unit suites, on `ac384a2596` | 41 files, 660 passed |
| Typecheck of `apps/web` and `packages/shared`, on `ac384a2596` | clean |
| CI on `e5a74c620e` | 93 succeeded, 7 skipped, 0 failed; includes Type Check, all 8 Test API shards and all 16 integration shards |
| CI on `ac384a2596` (adds only docs and the docs index from `main`) | still running when this was written |

An earlier `pre-pr` run also failed the integration suite ownership check, because the new test imported a module owned by another suite. Fixed; that check now passes.

## Seen red

- `automationRunData.test.ts`: 2 failed (50 and 48 skipped shown, expected 0).
- `automationOfflineSkip.integration.test.ts`: 16 of the first 24 cases failed; the 8 guards (Continue, maintenance) passed.
- API unit: 9 failed (replay 5, configuration policy 2, action results 2).
- `AutomationForm.storedChannel.test.tsx`: 1 failed.
- With the new transactional skip switched off, 20 of the final 32 integration cases fail.

`49580c445a` was pushed with 4 failing maintenance cases (the test used a kind of window that script dispatch does not read); `f3f44379f1` fixes them.

## Refused calls

None. One write was altered: the comment `@strix-security review` was posted after the last push, but the GitHub tooling of this session added its own footer below it, so that line is not the whole body as the brief asked. It was not posted again. Whether the review started was not checked. If it did not, post the comment by hand:
https://github.com/LanternOps/breeze/pull/15426#issuecomment-8131479818

## Not verified

- CI on the last head had not finished.
- The full API typecheck did not finish locally; the full API unit, web and integration suites were not run locally. CI passed them on `e5a74c620e`.
- No integration run locally after the last two merges of `main`.
- Not checked in a browser or with a real agent.
- Translations, including the release notes below, were not reviewed by native speakers.

## Decisions for the owner

1. **Failed runs always show 0 skipped.** A failed run that really skipped devices does not show them. A true number needs a stored count in the API.
2. **"Offline" means every status other than online** (for example updating, maintenance or pending), and a device whose record is gone. The dispatch core decides that and was not changed, so the message can say "offline" for such a device. This was the medium finding.
3. **A device with an earlier successful action counts as succeeded**, not skipped, and its row does not show the skip reason. The run log and the command panel do.
4. **A monitor response that was only skipped is recorded as completed.**
5. **The policy tab text does not mention offline skip.** That tab has no such option, but a stored value still applies.
6. **The converted Flow still counts the device failed and notifies.** Left alone, as the brief asked.
7. **Two outdated comments** in `scriptFleetDispatch.ts` and `scriptDispatch.ts` describe the old result. Left alone, because the dispatch core was out of scope.

One private note for the orchestrator: `apps/api/src/services/scriptMaintenanceGate.ts` (with `maintenanceService.ts`).

## Release note

No locale file holds release notes, so the text is here only.

- **en**: Automations: a script or command set to "When offline: Skip" now records an offline device as skipped instead of failed, and sends no failure notification for it. With "On failure" set to Stop or Notify, the later actions are skipped on that device too; with Continue they still run. The run list shows the number of skipped devices for completed and partial runs.
- **de-DE**: Automatisierungen: Ein Skript oder Befehl mit der Offline-Einstellung „Überspringen“ erfasst ein Offline-Gerät jetzt als übersprungen statt als fehlgeschlagen und sendet dafür keine Fehlerbenachrichtigung. Bei „Ausführung stoppen“ oder „Stoppen und benachrichtigen“ werden auch die späteren Aktionen auf diesem Gerät übersprungen; bei „Weiter“ laufen sie trotzdem. Die Liste der Ausführungen zeigt für abgeschlossene und teilweise erfolgreiche Ausführungen die Zahl der übersprungenen Geräte.
- **es-419**: Automatizaciones: un script o comando con la opción Omitir para dispositivos sin conexión ahora registra el dispositivo sin conexión como omitido, no como fallido, y no envía una notificación de error por él. Con Detener la ejecución o Detener y notificar, las acciones posteriores también se omiten en ese dispositivo; con Continuar se ejecutan igualmente. La lista de ejecuciones muestra la cantidad de dispositivos omitidos en las ejecuciones completadas y parciales.
- **fr-CA**: Automatisations : un script ou une commande avec l’option Ignorer pour les appareils hors ligne enregistre maintenant l’appareil hors ligne comme ignoré, et non comme échoué, et n’envoie pas de notification d’échec pour celui-ci. Avec Arrêter l’exécution ou Arrêter et notifier, les actions suivantes sont aussi ignorées sur cet appareil ; avec Continuer, elles s’exécutent quand même. La liste des exécutions affiche le nombre d’appareils ignorés pour les exécutions terminées et partielles.
- **fr-FR**: Automatisations : un script ou une commande avec l’option Ignorer pour les appareils hors ligne enregistre désormais l’appareil hors ligne comme ignoré, et non comme échoué, et n’envoie pas de notification d’échec pour celui-ci. Avec Arrêter l’exécution ou Arrêter et notifier, les actions suivantes sont aussi ignorées sur cet appareil ; avec Continuer, elles s’exécutent quand même. La liste des exécutions affiche le nombre d’appareils ignorés pour les exécutions terminées et partielles.
- **it-IT**: Automazioni: uno script o un comando con l’opzione Salta per i dispositivi offline ora registra il dispositivo offline come saltato, non come non riuscito, e non invia una notifica di errore. Con Interrompi esecuzione o Interrompi e notifica, anche le azioni successive vengono saltate su quel dispositivo; con Continua vengono comunque eseguite. L’elenco delle esecuzioni mostra il numero di dispositivi saltati per le esecuzioni completate e parziali.
- **pt-BR**: Automações: um script ou comando com a opção Ignorar para dispositivos offline agora registra o dispositivo offline como ignorado, não como falha, e não envia notificação de falha para ele. Com Interromper execução ou Parar e notificar, as ações seguintes também são ignoradas nesse dispositivo; com Continuar, elas ainda são executadas. A lista de execuções mostra o número de dispositivos ignorados nas execuções concluídas e parciais.
- **tr-TR**: Otomasyonlar: Çevrimdışı cihazlar için Atla seçeneği kullanılan bir betik veya komut artık çevrimdışı cihazı başarısız değil, atlandı olarak kaydeder ve bu cihaz için hata bildirimi göndermez. Yürütmeyi Durdur veya Durdur ve Bildir seçiliyken sonraki işlemler de bu cihazda atlanır; Devam et seçiliyken yine de çalışır. Çalıştırma listesi, tamamlanan ve kısmen tamamlanan çalıştırmalar için atlanan cihaz sayısını gösterir.
