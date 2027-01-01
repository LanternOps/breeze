# What a device page measures is right and arrives

Branch: `fix/device-figures-true`, from `origin/fix/shared-parts-joined-28`. No pull request is open.

| Point | State | What |
|---|---|---|
| F1 bandwidth 8 times too low | fixed now | bytes become bits once, as the answer of the API arrives; axis, tooltip and cards read bits |
| F2 change list above 1 MB refused | fixed now | `changes` is in the 5 MB rule `agent-ingest`, next to its neighbours; 5 MB is the route's own default |
| F3 Collect Now | fixed now | the button is gone; the tab says when the next record comes |
| F4 watchdog log | fixed now | the components `watchdog` and `watchdog.*` both count |
| F5 words of Change History | fixed now | Type and Action in columns and filters; names for the agent's fields; a removed service says what it was |
| F6 ScreenConnect | fixed now | the box reads the categories `rmm` and `remoteAccess` |
| F7 words for `unreachable` | fixed now | "Device was not online" |
| F7 filter value Offline | fixed now | no longer offered; nothing writes it |
| F7 login and logout events | left (needs a file that is not in "Yours") | complete, tested patch below |

**Why the Collect Now button went (F3).** The command only reads the figures on the device and returns them (`agent/internal/heartbeat/handlers.go`). The route returns them without storing them (`routes/devices/bootMetrics.ts`), and the tab never showed them: it read the unchanged history again. The agent records each boot by itself, once, 2 to 10 minutes after it. So a click never changed anything for the person. The endpoint is unchanged; the API and the assistant still use it.

## Deviations

- **F7, login and logout.** The API publishes both (`routes/agents/sessions.ts`, always with a device), the agent sends them, and automations and flows accept them. But `flows/editor/eventDeviceHelp.test.tsx` requires every offered event to have an entry in `flows/editor/eventDeviceHelp.ts`, which is not in "Yours". Configuration policies have a list of their own and do not change.
- **Duplicate counts** in `translationCoverage.test.ts` are unchanged, because every new word equal to English fits the count that is there. `devices.json`, real / allowed: pt-BR 178/197, es-419 132/140, fr 166/171, de-DE 183/186, it-IT 148/161, tr-TR 99/99 (measured before the last three vendor words, which differ from English). Turkish is full: the next equal word needs a higher count.
- **F2** needed no change in `routes/agents/changes.ts`. `CHANGE_INGEST_MAX_BODY_BYTES` can only lower the limit, since the general limit is also 5 MB. The page says so.
- **F4:** today's agent writes only `watchdog`; I found no writer of `watchdog.<part>`. Before this change the endpoint therefore missed everything a current agent sends. The old form still counts.
- **F7 filter:** a saved filter with `offline` still works and can be read, but shows the raw word.
- The Turkish heading of the column Change was a command ("change it") and is now a noun.
- `deviceTabFilters.address.test.tsx` and `deviceHistories.phone.test.tsx` were adapted to the new words. `DeviceBootPerformanceTab.permissions.test.tsx` is now `DeviceBootPerformanceTab.nextRecord.test.tsx`, as no permission is left in the tab.
- Two entries of removed keys left `humanizedKeyBaseline.json`.

## Checks

| Check | Result |
|---|---|
| Web: every test file in `components/{devices,fleet,filters,automations,flows}`, `locales`, `lib/i18n`, `lib/__tests__`, and every web test that reads the source from disk | 825 of 825 files, 15383 passed, 1 todo |
| `npx astro check` in `apps/web` | 7020 files, 0 errors, 0 warnings |
| API: every `*.contract.test.ts` and every unit test that names one of the changed routes or the limit | 249 of 249 files, 8975 passed |
| API integration, real Postgres and Redis: `agentLogReceiptTime`, `agentIngestRoutesDbContext`, `agents/changes` | 3 of 3 files, 22 passed |
| Site scope coverage (`vitest.config.site-scope-coverage.ts`) | 1 of 1 file, 15 passed |
| `pnpm pre-pr` | 71 passed, 0 failed, 0 skipped (with one job; with two, the API type check ran out of memory once) |
| The patch for F7 (applied, tested, taken out again) | 110 of 110 files, 2186 passed |

`astro check` ran before the last commit, which changed words in the locale files, comments and the name of one test file. Not run: the rest of the API integration suite, RLS coverage (no table or policy changed), the e2e tests, a browser.

One reviewer read the finished difference. Fixed from it: the boot text was wrong just after a restart, a comment in `watchdogLogs.ts` named the wrong writer, the vendor word differed from the software list in three languages, the Turkish heading, the test file name. Not fixed here: three points in files of others, listed below.

## Seen red first

- F1: two tests, from the API value to the axis, the tooltip and the cards. The disk test was green before and after (a guard: disk stays in bytes).
- F2: the rule test (1 MB instead of 5), and a 2 MB list through the general limit and the route: 413. The test above 5 MB was green before too (a guard).
- F3: the button was there, the sentence was not.
- F4: unit test on the query, and the integration test on a real database: only `watchdog.start` came back.
- F5: five tests (words, field names, yes/no, removed service). "An unknown field keeps its name" was green before too (a guard).
- F6: three tests (RMM view, MDM view, one answer missing).
- F7: "Device was not online" and the list of watchdog values.

## To look at in a browser

1. Device, Performance, range 24h. Data: a device with traffic, best with a known rate (a 10 MB/s copy must read about 80 Mbps). Look at the axis, the tooltip and the two cards, also in the small copy on Overview: the axis figures are longer now and must not be cut off.
2. Device, More, Boot performance. Data: one device with boot records and one without. The sentence about the next record stands once, there is no Collect Now, and Refresh works with the keyboard. Look at a phone width as well: the sentence is long.
3. Device, More, Change History. Data: an updated program, a changed service (state, startup type), a changed network adapter (yes/no values), a removed service. Look at table and cards, and once in German and once in French.
4. Reports, Fleet Posture. Data: one device with ScreenConnect and one with Splashtop. Open RMM, MDM and Remote Access: the box holds both on the first two and is absent on the last.
5. Start a fix from a fleet finding with one online and one offline device. The skipped one reads "Device was not online".
6. Devices, filter Watchdog Status: Connected and Failover only. Data for a second look: a saved filter with Offline from before; it must open and still be editable.

## Decisions for the owner

1. **Offer "User signed in" and "User signed out" as events?** Recommended: yes, apply the patch below. Sign-ins are frequent, so an automation on them runs often.
2. **Remove `offline` from the API's filter catalog as well?** Recommended: keep accepting it, so that saved filters stay valid, and stop advertising it (lines below).
3. **Store the answer of an on-demand boot collection?** Recommended: no. It reads the same boot that the agent already records.

## Lines for files of others

### F1: every other place that shows the two fields

The source is bytes per second (`agent/internal/collectors/metrics.go`). No other place calls the value bits by mistake. Several show a bare number under a name that ends in `Bps`.

| Place | Unit today | State |
|---|---|---|
| `services/alertConditions/handlers/bandwidthHigh.ts`, `services/monitors/kinds/bandwidth.ts`, `monitoring/monitorKindFields.ts` | Mbps, converted | right |
| `devices/anomalyEpisodeSentence.ts` and its users | B/s to GB/s | right |
| `services/portal/performanceReadModel.ts`, `routes/devices/{metrics,core,diagnose,anomalies}.ts`, tenant export | bytes/s, by name only | contract, leave |
| portal, phone app, helper, viewer, reports service, network pages | the fields are not shown | nothing to do |
| `locales/*/reports.json` `networkThroughput` | no unit | add it |
| `routes/analytics.ts` | raw path gives bytes per sample, hour and day give bytes/s | **wrong, two quantities under one name** |
| `services/aiToolsPerformance.ts`, `services/aiToolsDevice.ts`, `services/aiAgents/runnerPrompt.ts` | name only | say it to the model |
| `services/metricAnomalyPromotion.ts`, `alerts/alertMlContext.ts` | bare numbers | add the unit |
| `openapi.ts` | none | describe |

- `apps/api/src/routes/analytics.ts:209-210` (changes what callers of the raw path get):
  `network_in: 'networkInBytes'` → `network_in: 'bandwidthInBps'`; `network_out: 'networkOutBytes'` → `network_out: 'bandwidthOutBps'`.
- `apps/web/src/locales/*/reports.json:147`, append the unit: en, es-419 and pt-BR ` (bytes/s)`, de-DE ` (Byte/s)`, fr-FR and fr-CA ` (octets/s)`, it-IT ` (byte/s)`, tr-TR ` (bayt/sn)`.
- `apps/api/src/services/aiToolsPerformance.ts:238`, end of the description: ` bandwidthInBps, bandwidthOutBps, diskReadBps and diskWriteBps are BYTES per second, not bits (multiply by 8 for bits per second).`
- `apps/api/src/services/aiToolsDevice.ts:331`, end of the description: ` In recentMetrics, bandwidthInBps, bandwidthOutBps, diskReadBps and diskWriteBps are BYTES per second, not bits; interfaceStats speed is bits per second.`
- `apps/api/src/services/aiAgents/runnerPrompt.ts:2279`: `'Per-metric detail (highest score first):'` → `'Per-metric detail (highest score first; metrics with "_bps" in the name are BYTES per second, not bits):'`.
- `apps/api/src/services/metricAnomalyPromotion.ts:91-96`:
  ```ts
  // `*_bps` metrics hold bytes per second, despite the name.
  const unit = anomaly.metricName.includes('_bps') ? ' bytes per second' : '';
  const figure = (value: number) => `${Number.isFinite(value) ? value.toFixed(2) : String(value)}${unit}`;
  const observed = figure(anomaly.observedValue);
  const baseline = anomaly.baselineValue == null ? 'no baseline' : figure(anomaly.baselineValue);
  ```
- `apps/web/src/components/alerts/alertMlContext.ts:53`: give `formatAnomalyValue` a second parameter `metricName: string | null = null`, and after the null check add `if (metricName?.includes('_bps')) return formatMetricValue(metricName, value);` (import from `../devices/anomalyEpisodeSentence`). Pass `alert.anomalyContext.metricName` in `AlertDetails.tsx:198,202` and `AlertDetailPage.tsx:321,325`.
- `apps/api/src/openapi.ts:544-545`: `bandwidthInBps: { type: 'integer', description: 'Average inbound rate in bytes per second (not bits)' },` and the same with `outbound` for `bandwidthOutBps`.

These F1 lines come from reading the code; none of them was run.

### F4: the assistant's log search has the same fault

`apps/api/src/services/aiToolsAgentLogs.ts:176-177`: the source `watchdog` finds only `watchdog.%`, and the source `agent` does not leave out `watchdog`. Use `or(ilike(agentLogs.component, 'watchdog'), ilike(agentLogs.component, 'watchdog.%'))` for the first and its `not(...)` for the second. `aiToolsAgentLogs.source.test.ts` pins today's form and changes with it.

### F7: the value `offline`

- `apps/api/src/services/filterFieldCatalog.ts:72`: the list may stay, so that old filters are accepted; the web no longer offers the value.
- `apps/web/src/components/filters/filterValueLabels.ts:40`: the branch for `offline` of `watchdogStatus` is never reached now and can go.
- `apps/docs/src/content/docs/reference/schema.mdx:41`: say that no device gets `offline`.

### F3

`apps/web/src/lib/runActionAllowlist.ts:16`: the entry of `DeviceBootPerformanceTab.tsx` is stale and can go.

### Documentation index

`apps/api/src/data/docsIndex.json` is built from the documentation and still holds the old text (Collect Now, 1 MB, Operation). Run `npx tsx scripts/build-docs-index.ts` once all branches are joined.

### F7: patch for the two events

Apply with `git apply` on top of this branch. Words in 8 languages and the documentation table are in it.

```diff
diff --git a/apps/docs/src/content/docs/features/automations.mdx b/apps/docs/src/content/docs/features/automations.mdx
index a490febe76..8ea0ade2f4 100644
--- a/apps/docs/src/content/docs/features/automations.mdx
+++ b/apps/docs/src/content/docs/features/automations.mdx
@@ -427,6 +427,8 @@ Fires when a matching platform event is emitted. The `eventType` field is case-s
 | `device.offline` | A device stops sending heartbeats |
 | `device.enrolled` | A new device completes enrollment |
 | `patch.failed` | A patch deployment fails on a device |
+| `session.login` | A user signs in on a device |
+| `session.logout` | A user signs out of a device |
 | `huntress.incident_created` | A new Huntress incident is reported (see [EDR Integrations](/features/edr-integrations/)) |
 | `huntress.incident_updated` | A Huntress incident changes severity, status, or resolution |
 | `huntress.agent_offline` | A Huntress agent goes offline |
diff --git a/apps/web/src/components/automations/eventTypeOptions.ts b/apps/web/src/components/automations/eventTypeOptions.ts
index 31d13953f5..b56fbf847f 100644
--- a/apps/web/src/components/automations/eventTypeOptions.ts
+++ b/apps/web/src/components/automations/eventTypeOptions.ts
@@ -15,6 +15,8 @@ export const getEventTypeOptions = (t: TFunction<'scripts'>) => [
   { value: 'alert.resolved', label: t('scripts:automationForm.eventTypes.alertResolved') },
   { value: 'script.completed', label: t('scripts:automationForm.eventTypes.scriptCompleted') },
   { value: 'script.failed', label: t('scripts:automationForm.eventTypes.scriptFailed') },
+  { value: 'session.login', label: t('scripts:automationForm.eventTypes.sessionLogin') },
+  { value: 'session.logout', label: t('scripts:automationForm.eventTypes.sessionLogout') },
   { value: 'policy.violation', label: t('scripts:automationForm.eventTypes.policyViolation') },
   { value: 'huntress.incident_created', label: t('scripts:automationForm.eventTypes.huntressIncidentCreated') },
   { value: 'huntress.incident_updated', label: t('scripts:automationForm.eventTypes.huntressIncidentUpdated') },
diff --git a/apps/web/src/components/flows/editor/eventDeviceHelp.ts b/apps/web/src/components/flows/editor/eventDeviceHelp.ts
index a5e649b722..3451830e5a 100644
--- a/apps/web/src/components/flows/editor/eventDeviceHelp.ts
+++ b/apps/web/src/components/flows/editor/eventDeviceHelp.ts
@@ -20,6 +20,8 @@ export const EVENT_DEVICE_BEHAVIOR: Readonly<Record<string, EventDeviceBehavior>
   'alert.resolved': 'no_run',
   'script.completed': 'always',
   'script.failed': 'always',
+  'session.login': 'always',
+  'session.logout': 'always',
   'policy.violation': 'always',
   'huntress.incident_created': 'fails',
   'huntress.incident_updated': 'fails',
diff --git a/apps/web/src/locales/de-DE/scripts.json b/apps/web/src/locales/de-DE/scripts.json
index dd73933294..e2e49fa201 100644
--- a/apps/web/src/locales/de-DE/scripts.json
+++ b/apps/web/src/locales/de-DE/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Warnung behoben",
       "scriptCompleted": "Skript abgeschlossen",
       "scriptFailed": "Skript fehlgeschlagen",
+      "sessionLogin": "Benutzer angemeldet",
+      "sessionLogout": "Benutzer abgemeldet",
       "policyViolation": "Richtlinienverstoß",
       "huntressIncidentCreated": "Vorfall „Huntress“ erstellt",
       "huntressIncidentUpdated": "Huntress-Vorfall aktualisiert",
diff --git a/apps/web/src/locales/en/scripts.json b/apps/web/src/locales/en/scripts.json
index 0ac9c634b4..c560946034 100644
--- a/apps/web/src/locales/en/scripts.json
+++ b/apps/web/src/locales/en/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Alert Resolved",
       "scriptCompleted": "Script Completed",
       "scriptFailed": "Script Failed",
+      "sessionLogin": "User signed in",
+      "sessionLogout": "User signed out",
       "policyViolation": "Policy Violation",
       "huntressIncidentCreated": "Huntress Incident Created",
       "huntressIncidentUpdated": "Huntress Incident Updated",
diff --git a/apps/web/src/locales/es-419/scripts.json b/apps/web/src/locales/es-419/scripts.json
index 614ab3ca92..484ee9d2db 100644
--- a/apps/web/src/locales/es-419/scripts.json
+++ b/apps/web/src/locales/es-419/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Alerta resuelta",
       "scriptCompleted": "Script completado",
       "scriptFailed": "Script fallido",
+      "sessionLogin": "Inicio de sesión de un usuario",
+      "sessionLogout": "Cierre de sesión de un usuario",
       "policyViolation": "Violación de política",
       "huntressIncidentCreated": "Huntress Incidente creado",
       "huntressIncidentUpdated": "Incidente Huntress actualizado",
diff --git a/apps/web/src/locales/fr-CA/scripts.json b/apps/web/src/locales/fr-CA/scripts.json
index da3f0569d5..3d42559d90 100644
--- a/apps/web/src/locales/fr-CA/scripts.json
+++ b/apps/web/src/locales/fr-CA/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Alerte résolue",
       "scriptCompleted": "Script terminé",
       "scriptFailed": "Script en échec",
+      "sessionLogin": "Connexion d’un utilisateur",
+      "sessionLogout": "Déconnexion d’un utilisateur",
       "policyViolation": "Violation de politique",
       "huntressIncidentCreated": "Incident Huntress créé",
       "huntressIncidentUpdated": "Incident Huntress mis à jour",
diff --git a/apps/web/src/locales/fr-FR/scripts.json b/apps/web/src/locales/fr-FR/scripts.json
index 929f53af01..8485df408a 100644
--- a/apps/web/src/locales/fr-FR/scripts.json
+++ b/apps/web/src/locales/fr-FR/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Alerte résolue",
       "scriptCompleted": "Script terminé",
       "scriptFailed": "Script en échec",
+      "sessionLogin": "Connexion d’un utilisateur",
+      "sessionLogout": "Déconnexion d’un utilisateur",
       "policyViolation": "Violation de politique",
       "huntressIncidentCreated": "Incident Huntress créé",
       "huntressIncidentUpdated": "Incident Huntress mis à jour",
diff --git a/apps/web/src/locales/it-IT/scripts.json b/apps/web/src/locales/it-IT/scripts.json
index dcaac34b32..d2472138e7 100644
--- a/apps/web/src/locales/it-IT/scripts.json
+++ b/apps/web/src/locales/it-IT/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Avviso risolto",
       "scriptCompleted": "Script completato",
       "scriptFailed": "Script non riuscito",
+      "sessionLogin": "Accesso di un utente",
+      "sessionLogout": "Disconnessione di un utente",
       "policyViolation": "Violazione dei criteri",
       "huntressIncidentCreated": "Incidente Huntress creato",
       "huntressIncidentUpdated": "Incidente Huntress aggiornato",
diff --git a/apps/web/src/locales/pt-BR/scripts.json b/apps/web/src/locales/pt-BR/scripts.json
index a0eb33cff7..b4a6da9c43 100644
--- a/apps/web/src/locales/pt-BR/scripts.json
+++ b/apps/web/src/locales/pt-BR/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Alerta resolvido",
       "scriptCompleted": "Script concluído",
       "scriptFailed": "Script com falha",
+      "sessionLogin": "Entrada de um usuário",
+      "sessionLogout": "Saída de um usuário",
       "policyViolation": "Violação de política",
       "huntressIncidentCreated": "Incidente do Huntress criado",
       "huntressIncidentUpdated": "Incidente do Huntress atualizado",
diff --git a/apps/web/src/locales/tr-TR/scripts.json b/apps/web/src/locales/tr-TR/scripts.json
index bd4abfb48b..a0e9c92a73 100644
--- a/apps/web/src/locales/tr-TR/scripts.json
+++ b/apps/web/src/locales/tr-TR/scripts.json
@@ -99,6 +99,8 @@
       "alertResolved": "Uyarı Çözümlendi",
       "scriptCompleted": "Komut Dosyası Tamamlandı",
       "scriptFailed": "Komut Dosyası Başarısız",
+      "sessionLogin": "Kullanıcı oturum açtı",
+      "sessionLogout": "Kullanıcı oturumu kapattı",
       "policyViolation": "Politika İhlali",
       "huntressIncidentCreated": "Huntress Olay Oluşturuldu",
       "huntressIncidentUpdated": "Huntress Olay Güncellendi",
```

## Release note

- The bandwidth chart of a device now shows the real speed. It showed bytes as bits, so every figure was 8 times too low. Stored values, the API and the bandwidth monitor were right and have not changed.
- A device that reports many changes at once (up to 5 MB) is no longer refused, so its Change History is complete.
- Change History uses the same words, Type and Action, in its columns and filters, names fields in plain words, and says what was removed.
- The boot performance tab says when the next record comes. The Collect Now button is gone, because its result was never stored or shown. The API endpoint stays.
- The watchdog log endpoint also returns the restarts that a device's watchdog reported.
- Fleet Posture finds ScreenConnect in the box of remote-access agents.
- A device that a fleet fix skipped because it was offline now says so in words. The Watchdog Status filter no longer offers Offline, a value no device has.

## Pull request text

**fix: what a device page measures is right and arrives**

Seven figures and lists of a device were wrong, incomplete or hard to read.

- **Bandwidth chart:** the API sends bytes per second and the chart called them bits, 8 times too low. They are converted once, as they arrive.
- **Change list:** the general body limit refused lists above 1 MB, although the route allows 5 MB. The path is now in the same 5 MB rule as its neighbours.
- **Boot performance:** Collect Now neither stored nor showed its result, so the button is gone. The tab says when the next record comes: 2 to 10 minutes after a boot.
- **Watchdog log:** the endpoint asked for `watchdog.%` only, while the heartbeat and the watchdog write `watchdog`. Both count now. Who may read the log is unchanged.
- **Change History:** Type and Action in columns and filters, plain names for the agent's fields, and a removed service says what it was.
- **Fleet Posture:** the remote-access box also reads the category `rmm`, where the agent files ScreenConnect.
- **Fleet fixes and filters:** the skip reason `unreachable` has words, and the watchdog filter offers only values that are written.

No migration, no new setting, no change of permissions. New text is in all 8 languages and the documentation is updated.

Tests: each fix has a test that failed before it, from the API value to the axis and tooltip for the bandwidth, and on a real database for the watchdog log.

Refs #14905
