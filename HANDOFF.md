| Point | Result | Where |
|---|---|---|
| 1. A blocked tab says so | fixed now | `1be0ee12b4`, `4d0b206145` |
| 2. A printer without a web page | left: the server's answer does not say it | missing field below |
| 3. Names of queued actions | fixed now; 14 of the waiting types have no name yet | `9c8ae04d73`, `4d0b206145` |
| 4. Five rows, then "Show all" | fixed now | `7a9975085d`, `4d0b206145`, `730d4c953b` |
| 5. Questions that can only be refused | fixed now for the ticket list; the dashboard is another person's file, lines below | `1a6d061ec6` |

**Before a merge:** add one line to `.github/scripts/classify-pr-paths.sh` (below), or one contract test stays red.

Branch: `fix/printer-page-and-queued-actions`, from `origin/fix/shared-parts-joined-45` (`35f59e180a`). No pull request is open.

## What changed

1. **Blocked tab.** The panel stays open, says that the browser blocked the tab, and puts the focus on a link to the web page. A screen reader hears the same words. While that tunnel can still be opened, Connect opens it again and makes no second one. After 9.5 minutes (the server gives an unvisited tunnel up after 10) the panel says that the link has expired. If the panel was closed before the answer came, a toast says it and has the link.
2. **Printer row.** Nothing changed. `PrinterFleetRow` has no field about web pages, and `toPrinterRows` sets `facts: null`, so the button finds out on a press, as before.
3. **Names.** Queued actions take their names from the audit words (`admin:audit.actions`, `agent.command.<type>`), which the Activity tab and the audit trail read too. 56 names are new there, in 8 languages, so those two places are translated as well.
4. **Limit.** Five rows, the running commands first, then "Show all (n)". The choice stays while the page is open, also after a change of tab. A full answer of 50 reads "(50 or more)".
5. **Refused questions.** `TicketsPage` asks for `/tickets/stats` only with `tickets:read`, and waits until the rights are known.

## Deviations

- `apps/web/src/components/devices/NetworkDeviceDetailPage.test.tsx` is not on the list "Yours". Its mock of `window.open` answered `null`, which now means "blocked", so six places answer a window instead. No assertion changed.
- Two commits follow the five points: one with the fixes of the review, one for a phone. Point 2 has no commit, since it changes nothing.
- The phone fix is beyond the letter of point 4: on 360 px the German text of a running command stood in a narrow column and a word ran under "Mark failed". The button now goes below the text.
- "Show all" counts the running commands that hold a restart back and the waiting ones together, since both are rows of the card.
- After "Show all" on a full answer the card shows 50 waiting rows. It does not say again that there may be more.
- The test for a second page chosen before the answer was added after its fix and was not seen red.

## Checks

**One contract test is red on this branch and needs one line in a file that is not mine.** `.github/scripts/ci-area-gating.test.mjs` (240 of 241 passed) asks that a change of `apps/api/src/services/commandOfflinePolicy.ts` also runs the web tests, because `queuedActionName.test.tsx` now reads that file. The line is the first one under "Lines for files of others". With it, in a scratch copy, 241 of 241 passed. CI stays red without it.

| Check | Result |
|---|---|
| Web tests: the changed folders, `lib/i18n`, `lib/auditFormat*`, the printers page, and every test that reads files from disk (227) | 794 of 794 files green, of 3,705 in `apps/web`; 15,616 tests passed, 1 todo |
| `npx astro check` in `apps/web` | 0 errors, 0 warnings |
| `pnpm pre-pr` | 79 passed, 2 failed |

The two failures of `pnpm pre-pr`: the contract test above, and `golangci-lint`, which could not build because `pcap.h` is not installed here. This branch changes no Go file; the lint ran because the base branch does.

No file under `apps/api` changed, so there was no API, contract or integration test to run.

### Seen red first

- Point 1: 6 of 7 tests. The seventh is the control "the browser lets the tab through".
- Point 3: 3 of 4. Point 4: 7 of 8. Point 5: 1 (asked once instead of never).
- Fixes of the review: 7 of 7 (next person who signs in, a computer that slept, time over while the panel is drawn again, a list row closed before the answer, the middle button, reading again after a cancel, the live region).
- The phone fix has no test: jsdom has no layout. It was measured in the browser.

### Measured in Chromium

Four pages, at 360, 768, 1024 and 1280 px, in English and German, light and dark: 64 views before and 64 after. The API was made up and the tab was blocked.

| Page | Before | After |
|---|---|---|
| Network device, Connect | panel gone, "Web UI opened in a new tab" although no tab opened (16 of 16) | panel stays inside the window, focus on the link, true words (16 of 16) |
| Printers, Connect | the same (16 of 16) | the same as above (16 of 16) |
| Queued actions, 50 waiting and 2 running | 50 rows, 3288 to 3628 px high, "Backup Verify" also in German | 5 rows, 408 to 553 px high, "Verify backup" / "Sicherung überprüfen", "Show all (52 or more)", focus stays on the button |
| Tickets without `tickets:read` | `/tickets` and `/tickets/stats` refused | only `/tickets` refused |

No page scrolled sideways. With Chromium's own pop-up blocker and an answer after 6 seconds, the tab was really blocked; the left and the middle button on the link each opened it and closed the panel. An answer at once opened the tab as before.

## To look at in a browser

The looks above had a made-up API. With a real one:

1. Block pop-ups for the console. Open a network device that has a found web page and an online agent at its site, press "Open Web UI", then "Connect". The link opens the device's page.
2. The same, but wait 11 minutes before the link. The panel says that the link has expired, and "Connect" makes a new tunnel.
3. The same in Firefox and Safari, which block in their own way.
4. An offline device with more than five waiting commands, one of them a restart: names, "Show all", and Cancel on a row.
5. A person whose role cannot read tickets opens the ticket list: the console shows no 403 for `/tickets/stats`.

## Decisions for the owner

1. **May the printers answer say which web pages were found?** I recommend yes: one field, lines below. Until then the button stays on every printer.
2. **Should the 11 types below get names?** I recommend yes. `agent_rollback_v1`, `time_resync` and the others now read as built English words in every language. Three more (`oem_update_release`, `pam_reconcile_v2`, `pam_request_notify`) are inner steps of the product and can stay.
3. **Should the expanded card say that only the newest 50 are shown?** I recommend no for now: 50 waiting commands on one device are rare.

## Lines for files of others

**`.github/scripts/classify-pr-paths.sh`**, needed before a merge, before the comment "orgMergeGroups.test.ts reads the merge registry" (about line 286):

```sh
    # queuedActionName.test.tsx reads which commands can wait, so a new one gets its name in the web app.
    apps/api/src/services/commandOfflinePolicy.ts) web=true ;;
```

**`packages/shared/src/types/networkPrinters.ts`**, in `PrinterFleetRow`:

```ts
  /** What the last scan found, as on the other network lists. */
  webPages: WebPages;
```

**`apps/api/src/services/networkPrinterFleet.ts`**: select `openPorts: discoveredAssets.openPorts` with the assets, and in the row of each printer (about line 438):

```ts
      webPages: findWebPages(a.openPorts),
```

Then, in `W/networkAssets`, the row passes `printer.webPages` on and `NetworkAssetListView.tsx` hides the button when the state is not `unchecked` and no page was found, as it does for the other lists.

**`apps/web/src/components/dashboard/DashboardPage.tsx`** (three reads that are refused without the right; the pattern is the one of `activity` there). `/alerts/summary` and the alerts list ask for `alerts:read`, `/tickets/stats` for `tickets:read`:

```ts
  const mayReadAlerts = hasPermission(user?.permissions, 'alerts', 'read');
  const alertsSummary = useDashboardQuery<AlertsSummary>('/alerts/summary', tick, (j: any) => j, { enabled: mayReadAlerts });
  const alerts = useDashboardQuery<AlertsFeedData>(
    ALERTS_PATH,
    tick,
    (j: any) => ({ rows: j.data ?? [], total: typeof j.pagination?.total === 'number' ? j.pagination.total : null }),
    { enabled: mayReadAlerts }
  );
  const tickets = useDashboardQuery<TicketStats>('/tickets/stats', tick, (j: any) => j.data, { enabled: hasPermission(user?.permissions, 'tickets', 'read') });
```

These lines were not run.

**`apps/web/src/lib/auditFormat.ts`**, in `AGENT_COMMAND_NAMES`:

```ts
  agent_rollback_v1: 'Roll back the agent',
  encryption_collect_keys: 'Collect recovery keys',
  encryption_rotate_key: 'Rotate recovery key',
  system_cleanup_list: 'List system cleanup items',
  system_cleanup_run: 'Run system cleanup',
  security_collect_status: 'Collect security status',
  system_state_collect: 'Collect system state',
  time_apply_policy: 'Apply time policy',
  time_resync: 'Sync clock',
  time_set_timezone: 'Set time zone',
  update: 'Update agent',
```

With them go the words `agent.command.<type>` in the eight `admin.json`, each after the language's "Queued command: ", and the 11 types leave `WITHOUT_A_NAME` in `queuedActionName.test.tsx`:

| type | en | de-DE | es-419 | fr-FR, fr-CA | it-IT | pt-BR | tr-TR |
|---|---|---|---|---|---|---|---|
| `agent_rollback_v1` | Roll back the agent | Agent zurücksetzen | Revertir el agente | Restaurer la version précédente de l'agent | Ripristina la versione precedente dell'agente | Reverter o agente | Ajanı geri al |
| `encryption_collect_keys` | Collect recovery keys | Wiederherstellungsschlüssel erfassen | Recopilar claves de recuperación | Collecter les clés de récupération | Raccogli chiavi di ripristino | Coletar chaves de recuperação | Kurtarma anahtarlarını topla |
| `encryption_rotate_key` | Rotate recovery key | Wiederherstellungsschlüssel rotieren | Rotar clave de recuperación | Renouveler la clé de récupération | Ruota chiave di ripristino | Rotacionar chave de recuperação | Kurtarma anahtarını yenile |
| `system_cleanup_list` | List system cleanup items | Elemente der Systembereinigung auflisten | Listar elementos de limpieza del sistema | Lister les éléments de nettoyage du système | Elenca elementi di pulizia del sistema | Listar itens de limpeza do sistema | Sistem temizliği öğelerini listele |
| `system_cleanup_run` | Run system cleanup | Systembereinigung ausführen | Ejecutar limpieza del sistema | Exécuter le nettoyage du système | Esegui pulizia del sistema | Executar limpeza do sistema | Sistem temizliğini çalıştır |
| `security_collect_status` | Collect security status | Sicherheitsstatus erfassen | Recopilar estado de seguridad | Collecter l'état de sécurité | Raccogli stato di sicurezza | Coletar status de segurança | Güvenlik durumunu topla |
| `system_state_collect` | Collect system state | Systemstatus erfassen | Recopilar estado del sistema | Collecter l'état du système | Raccogli stato del sistema | Coletar estado do sistema | Sistem durumunu topla |
| `time_apply_policy` | Apply time policy | Zeitrichtlinie anwenden | Aplicar la política de hora | Appliquer la politique d'heure | Applica il criterio dell'ora | Aplicar a política de horário | Saat ilkesini uygula |
| `time_resync` | Sync clock | Uhr synchronisieren | Sincronizar el reloj | Synchroniser l'horloge | Sincronizza l'orologio | Sincronizar o relógio | Saati eşitle |
| `time_set_timezone` | Set time zone | Zeitzone festlegen | Establecer la zona horaria | Définir le fuseau horaire | Imposta il fuso orario | Definir o fuso horário | Saat dilimini ayarla |
| `update` | Update agent | Agent aktualisieren | Actualizar el agente | Mettre à jour l'agent | Aggiorna l'agente | Atualizar o agente | Ajanı güncelle |

**Documentation.** Step 4 of `apps/docs/src/content/docs/features/remote-access.mdx` is changed on the branch. No other page needs lines.

**The list row's button (`announce`)** clears the live text and sets it again. A screen reader may hear the same sentence twice. Not changed.

## Release note

- When the browser blocks the new tab of a device's web page, Breeze now says so and offers a link.
- Queued actions on the device page have proper names in every language, and the list shows five rows with "Show all".
- The ticket list no longer asks for counts that the person may not see.

## Pull request text

**fix(web): a blocked tab says so, and queued actions have names**

Refs #14905

**A blocked tab.** When the browser blocked the new tab of a device's web page, the panel closed and the page said "Web UI opened in a new tab". Now the panel stays, says that the tab was blocked, and has a link with the focus on it. Connect opens the same tunnel again while it can still be opened, and the panel says when the link has expired.

**Names of queued actions.** The card built English words from the type, such as "Backup Verify", in every language. It now takes the names of the audit words, which the Activity tab uses too. 56 names are new, in all 8 languages. A test goes through every command type that can wait and lists the 14 that have no name.

**Five rows.** The card shows five rows, the running commands first, then "Show all (n)". With 50 waiting commands it was 3,300 px high.

**Ticket counts.** The ticket list asks for `/tickets/stats` only when the person may read tickets.

**Checks.** 794 web test files, `astro check`, the type checks and ESLint are green. Looked at in Chromium at four widths, in English and German, light and dark, before and after, with a made-up API and once with the browser's own pop-up blocker.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburpM2byGSwVhURy8po
