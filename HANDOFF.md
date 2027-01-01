# Handoff: the Latin American Spanish texts of the web application
## State
Finished

Branch `fix/words-es-419`, from `origin/fix/shared-parts-joined-22`. 8,104 of about 44,000 texts changed, in 47 files. No key, no order, no line break and no other language changed.

## Texts changed in each file

| File | Texts changed |
|---|---|
| settings.json | 1,498 |
| devices.json | 994 |
| billing.json | 550 |
| policies.json | 546 |
| security.json | 501 |
| common.json | 491 |
| integrations.json | 382 |
| backup.json | 371 |
| alerts.json | 275 |
| admin.json | 264 |
| ai.json | 249 |
| scripts.json | 238 |
| tickets.json | 210 |
| flows.json | 186 |
| reports.json | 158 |
| patches.json | 151 |
| remote.json | 146 |
| discovery.json | 102 |
| monitoring.json | 95 |
| auth.json | 92 |
| vulnerabilities.json | 77 |
| topology.json | 65 |
| approvals.json | 60 |
| organizations.json | 48 |
| errors.json | 46 |
| pages.json | 38 |
| ticketImport.json | 38 |
| callerVerificationTech.json | 33 |
| fleetDesign.json | 28 |
| aiOperator.json | 27 |
| peripherals.json | 25 |
| deliverables.json | 22 |
| portal.json | 22 |
| toolSources.json | 19 |
| checklists.json | 17 |
| callerVerification.json | 8 |
| networkAssets.json | 5 |
| quick.json | 5 |
| threatActions.json | 5 |
| restorePoints.json | 3 |
| threatFilters.json | 3 |
| trustCenter.json | 3 |
| factsOnedrive.json | 2 |
| factsSecurity.json | 2 |
| threats.json | 2 |
| edrOverview.json | 1 |
| threatSources.json | 1 |
| **47 files** | **8,104** |

Also changed: `src/lib/i18n/translationCoverage.test.ts` (the numbers for es-419), `src/locales/navigationNames.test.ts` (3 quoted texts) and `src/components/automations/describeCron.test.ts` (2 quoted texts).

## The 60 most important changes

| key | English | before | after | why |
|---|---|---|---|---|
| `common:longTail.catalog.PolishButton.preview.description` | This cleans up wording and formatting. Your numbers, measurements, and prices are kept as entered — review the before/after below before applying. | Esto limpia la redacción y el formato. Sus números, medidas y precios se mantienen tal como los ingresó; revise el antes y el después a continuación antes de presentar la solicitud. | Esto mejora la redacción y el formato. Sus números, medidas y precios se mantienen tal como los ingresó; revise el antes y el después a continuación antes de aplicar los cambios. | "apply" taken as applying for a job ("presentar la solicitud") |
| `devices:deviceBootPerformanceTab.bootsTracked` | Boots Tracked | Botas rastreadas | Arranques registrados | "boots" taken as footwear |
| `devices:deviceBootPerformanceTab.cpuTime` | CPU Time | CPU Hora | Tiempo de CPU | words left in English order |
| `devices:deviceInfoTab.osBuild` | OS Build | OS Construir | Compilación del SO | "Build" taken as an order to build |
| `devices:deviceIpHistoryTab.noIpAssignmentsMatchYourFilters` | No IP assignments match your filters. | Ninguna tarea IP coincide con sus filtros. | Ninguna asignación de IP coincide con sus filtros. | an IP assignment, not an IP task |
| `devices:deviceMonitoringTab.status.notFound` | Not found | Extraviado | No encontrado | not found is not "mislaid" |
| `devices:devicePeripheralsTab.emptyPolicies` | No active peripheral policies. | No hay políticas periféricas activas. | No hay políticas de periféricos activas. | policies for peripherals, not peripheral (marginal) policies |
| `devices:devicesPage.confirmBulkCommand.verbs.wake` | Wake | Activar (Wake) | Encender | Wake-on-LAN starts the machine; "Activar" means enable |
| `devices:deployKeys.switch.turnOn` | Turn on | Encender | Activar | a switch of a feature, not of a lamp |
| `alerts:notificationChannelForm.highBypassQuietHours` | High (bypass quiet hours) | Alto (evite las horas de silencio) | Alta (omite las horas de silencio) | said that you should avoid quiet hours |
| `alerts:notificationChannelForm.twilioFromNumberOptional` | Twilio From Number (optional) | Twilio Del número (opcional) | Número de remitente de Twilio (opcional) | word-for-word, not understandable |
| `alerts:notificationChannelsPage.matchSeverities` | Match Severities | Severidades del partido | Gravedades que coinciden | "match" taken as a sports match ("del partido") |
| `monitoring:editor.clearsWhen.hint` | Clears only on an event logged after the alert's trigger event. | Solo se borra con un evento registrado después del evento que activó la alerta. | Solo se resuelve con un evento registrado después del evento que activó la alerta. | an alert resolves; "borrar" means it is deleted |
| `monitoring:conversion.retirement.reasons.child_kind_not_composable` | condition cannot be part of a composite monitor | la condición no admite un monitor compuesto | la condición no puede formar parte de un monitor compuesto | said that the condition does not support it |
| `tickets:slaChip.breached` | Breached | violado | Incumplido | an SLA is missed, not violated |
| `tickets:ticketFeed.system.collapsed` | {{count}} changes. Show | cambios {{count}}. Espectáculo | {{count}} cambios. Mostrar | "Show" taken as a show; number after the noun |
| `tickets:ticketsPage.tabs.breaching` | Breaching soon | rompiendo pronto | Por incumplirse | same; a half-translated label |
| `approvals:diagnosticAccess.classes.browser_secrets` | Browser passwords, cookies and their encryption keys | Contraseñas, cookies del navegador y sus claves | Contraseñas y cookies del navegador, y sus claves de cifrado | left out what the keys are for |
| `scripts:automationForm.cron.presets.weeklySunday` | Weekly Sunday | Domingo semanal | Semanal, domingo | said "weekly Sunday" |
| `scripts:automationRunHistory.summary` | {{shown}} of {{total}} runs | {{shown}} de {{total}} se ejecuta | {{shown}} de {{total}} ejecuciones | "runs" taken as a verb |
| `scripts:automationRunHistory.commandOutput.truncated` | Output truncated — the full text is not kept in this view. | Salida truncada: el texto completo no se muestra en esta vista. | Salida truncada: el texto completo no se conserva en esta vista. | said "not shown" for "not kept" |
| `scripts:executionDetails.customFields.reasons.unknown_field` | No custom field with this key — check the spelling against the field key in Settings → Custom Fields | No hay una definición de campo coincidente | No hay ningún campo personalizado con esta clave: compruebe que coincida con la clave del campo en Configuración → Campos personalizados | gave no hint where to look, the English does |
| `scripts:executionDetails.customFields.reasons.not_script_writable` | Field is not script-writable — turn on "Allow scripts to write this field" in Settings → Custom Fields | El campo no admite escritura por script | El campo no admite escritura por script: active “Permitir que los scripts escriban en este campo” en Configuración → Campos personalizados | left out the way to fix it |
| `scripts:scriptForm.availability.description` | Change which organizations can see and run this script. “All my organizations” makes it partner-wide. | Cambie qué organizaciones pueden ver y ejecutar este script. "Todas mis organizaciones" significa que abarca a todos los socios. | Cambie qué organizaciones pueden ver y ejecutar este script. “Todas mis organizaciones” hace que se aplique en todo el socio. | said that it covers all partners; it covers one partner |
| `scripts:scriptForm.execution.timeoutHint` | Script is killed after this duration. Default 300s (5 min) is suitable for most tasks. Maximum 3600s (1 hour). | El script se elimina después de esta duración. Los 300 segundos (5 min) predeterminados son adecuados para la mayoría de las tareas. Máximo 3600s (1 hora). | El script se detiene de forma forzada después de esta duración. El valor predeterminado de 300 s (5 min) es adecuado para la mayoría de las tareas. Máximo: 3600 s (1 hora). | the run is killed; it said the script is deleted |
| `flows:runDetail.error.too_many_items` | A step would have repeated for more items than allowed. | Un paso habría repetido más elementos de los permitidos. | Un paso se habría repetido para más elementos de los permitidos. | the step repeats; it said that it repeats more items |
| `flows:conversion.finding.schedule_outage_catch_up.line` | After downtime the flow runs the latest missed time once; the job ran none. | Tras una interrupción, el flujo ejecuta una vez la última hora perdida; el trabajo no ejecutaba ninguna. | Tras una interrupción, el flujo realiza una sola vez la última ejecución programada que se perdió; el trabajo no realizaba ninguna. | a missed run, not a lost hour |
| `patches:updateRingForm.approveToggle.ariaLabel` | Auto-approve patches | Parches de aprobación automática | Aprobar parches automáticamente | button rendered as a noun ("patches of automatic approval") |
| `patches:updateRingForm.installEnforcement.title` | Install enforcement | Instalar aplicación | Exigencia de instalación | said "install an application" |
| `security:aiRiskRateLimitStatus.rateLimitConfiguration` | Rate Limit Configuration | Configuración del límite de velocidad | Configuración de límites de frecuencia | a limit of requests, not of speed |
| `security:securityEncryptionPage.escrowed` | Escrowed | En depósito en garantía | En custodia | keys in custody; it was a term of real estate |
| `security:securityThreatList.quarantineSelected` | Quarantine selected | Cuarentena seleccionada | Poner en cuarentena la selección | button rendered as a state ("selected quarantine") |
| `security:securityUserRiskPage.topDrivers` | Top drivers | Mejores conductores | Factores principales | "drivers" taken as people who drive |
| `security:pamPamRuleModal.fields.parentImage` | Parent image | Imagen principal | Proceso padre | the image of the parent process, not a main picture |
| `security:auditBaselinesBaselineComplianceTab.summary` | Summary shows {{compliant}} compliant and {{nonCompliant}} non-compliant devices. Click a device in the Devices page to see per-device audit baseline details. | El resumen muestra los dispositivos compatibles con {{compliant}} y los no compatibles con {{nonCompliant}}. Haga clic en un dispositivo en la página Dispositivos para ver los detalles de referencia de la auditoría por dispositivo. | El resumen muestra {{compliant}} dispositivos conformes y {{nonCompliant}} no conformes. Haga clic en un dispositivo en la página Dispositivos para ver los detalles de la línea base de auditoría de ese dispositivo. | said "compatible with 12" where 12 is the count |
| `settings:billablesExport.title` | Billables export | Exportación de facturas | Exportación de conceptos facturables | billable items, not invoices |
| `settings:loginBranding.title` | Login Branding | Iniciar sesión | Marca de inicio de sesión | said "Sign in" |
| `settings:inboundEmail.dropSilently` | Drop silently | Caer silenciosamente | Descartar sin aviso | said "fall silently" |
| `settings:accessReviewPage.completeWithRevocations_other` | This will complete the review and revoke access for {{count}} users. Continue? | Esto completará la revisión y revocará el acceso de los usuarios de {{count}}. ¿Continuar? | Esto completará la revisión y revocará el acceso de {{count}} usuarios. ¿Continuar? | said "the users of 12" |
| `settings:aiAgentsPage.runs.detail.anomalyLink` | Open device anomalies | Anomalías del dispositivo abierto | Abrir anomalías del dispositivo | the button opens the anomalies; it read "anomalies of the open device" |
| `settings:mFASettings.backup` | Backup | Respaldo | Método alternativo | a second sign-in method, not a data backup |
| `settings:ssoProviderForm.email` | email | correo electrónico | email | the name of an OIDC claim was translated |
| `settings:tdSynnexEcExpressPanel.onOrder` | On order | En orden | En pedido | ordered, not "in order" |
| `settings:pax8.subscriptions.commitmentUnavailable` | The active commitment cannot be identified safely. Refresh Pax8 data before ordering. | No se puede identificar con seguridad el compromiso activo. Actualiza los datos de Pax8. | No se puede identificar con seguridad el compromiso activo. Actualice los datos de Pax8 antes de pedir. | left out "before ordering" |
| `settings:organizationForm.validation.slugRequired` | Slug is required | Se requiere babosa | El slug es obligatorio | "slug" taken as the animal |
| `settings:siteForm.placeholders.addressLine2` | Suite 500 | habitación 500 | Oficina 500 | a suite of offices, not a bedroom |
| `billing:contracts.shared.billingTiming.arrears` | In arrears | en mora | Por período vencido | billed after the period; "en mora" means in default |
| `billing:contracts.contractEditor.estimate.saveFirst` | Save the contract, then add lines to see an estimate. | Guarde el contrato y luego agregue líneas para ver un presupuesto. | Guarde el contrato y luego agregue líneas para ver una estimación. | an estimate, not a quote |
| `billing:quotes.editor.actions.moveTo` | Move to | Convidar a | Mover a | "Move to" read as "invite to" |
| `billing:quotes.editor.deposit.label` | Deposit | Depósito | Anticipo | an advance payment, not a warehouse or bank deposit |
| `billing:quotes.editor.line.markup` | Markup | Margen | Recargo | markup on the cost is not the margin |
| `billing:quotes.editor.liveTotals.srUpdated` | Totals updated. One-time {{oneTime}}, monthly recurring {{monthly}}, annual recurring {{annual}}, due on acceptance {{due}}. | Totales actualizados. {{oneTime}} por única vez, {{monthly}} recurrente mensual, {{annual}} recurrente anual, vence al momento de la aceptación {{due}}. | Totales actualizados. {{oneTime}} por única vez, {{monthly}} recurrente mensual, {{annual}} recurrente anual, {{due}} a pagar al aceptar. | due = to be paid, not expires |
| `billing:quotes.detail.empty` | This quote has no content yet. | Esta cita aún no tiene contenido. | Esta cotización aún no tiene contenido. | "quote" taken as an appointment |
| `billing:invoicesPage.bulkVoid.description` | Voiding releases billed work so it can be re-invoiced. This cannot be undone. | La anulación de liberaciones libera el trabajo facturado para que pueda volver a facturarse. Esto no se puede deshacer. | Al anular las facturas se libera el trabajo facturado para que pueda volver a facturarse. Esto no se puede deshacer. | "voiding releases" read as one noun |
| `integrations:googleWorkspaceIntegration.open` | , open | , abierto | , abra | an instruction, not "open" as a state |
| `remote:processManager.details.parentPid` | Parent Pid | PID de los padres | PID del proceso padre | the parent process, not the parents |
| `ai:policyEditor.actions.redact` | Redact | Redactar | Ocultar | hide data; "redactar" means to write |
| `policies:software.softwareCatalog.md` | md | Maryland | md | a file ending read as the US state |
| `portal:assetHistory.actions.check-in` | check in | registrarse | devolución | an asset is given back; it said "register" |
| `portal:assetHistory.actions.check-out` | check out | verificar | préstamo | an asset is lent; it said "verify" |

## Terms decided (rows for TERMINOLOGY.md)

TERMINOLOGY.md itself is not changed, because six languages would edit it at once.

| English concept | es-419 | Context |
|---|---|---|
| partner (the account of the IT service company) | socio | partner-wide: "en todo el socio" |
| backup (noun) | copia de seguridad | a backup AI model is "modelo de respaldo"; a second sign-in method is "método alternativo" |
| enable / disable; enabled / disabled | habilitar / deshabilitar; habilitado / deshabilitado | |
| turn on / turn off; on / off | activar / desactivar; activado / desactivado | a switch of a feature; "encender/apagar" only for electric power |
| wake (Wake-on-LAN) | encender | |
| failed (status) | fallido/a | in a sentence "falló"; "Failed to load x" is "No se pudo cargar x" |
| succeeded, success (status) | correcto/a | |
| completed | completado/a | not "terminado" |
| expired / expires | vencido/a / vence | |
| overdue | atrasado (work, a run, updates) / vencido (an invoice, a due date) | |
| healthy / unhealthy / degraded | en buen estado / en mal estado / degradado | |
| acknowledge (an alert) | reconocer | |
| dismiss / skipped / stale / drift | descartar / omitido / desactualizado / desviación | |
| offline / disconnected | sin conexión / desconectado | a device / a session or a connection |
| severity; critical, high, medium, low, info | gravedad; crítica, alta, media, baja, informativa | feminine, also for priority; "riesgo" is masculine |
| reason | motivo | not "razón" |
| add / remove / delete | agregar / quitar / eliminar | |
| enter (type in) | ingresar | not "introducir" |
| schedule (noun) | programación | not "cronograma" |
| trigger | desencadenador | |
| scan | escaneo, escanear | |
| discovery | descubrimiento | |
| check / verification | comprobación / verificación | |
| poll / probe | consulta / sondeo | SNMP, network assets |
| monitoring, monitor | monitoreo, monitor | not "supervisión" |
| baseline | línea base | |
| override | anulación | "valor propio" or "precio propio" where "anular" reads like "cancel"; "excepción" for the schedules of AI agents |
| default / built-in | predeterminado / integrado | |
| target (of a job) / target (a goal) | destino / objetivo | |
| mapping, map to, unmapped | asignación, asignar, sin asignar | not "mapeo" |
| remediation / fix | remediación / corrección | |
| deploy, deployment / rollback | implementar, implementación / reversión | "this deployment" for the Breeze server is "esta instalación" |
| defer / hold (patch) | aplazar / retener | |
| Group Policy (Microsoft) | directiva de grupo | the one exception to "política" |
| passkey | clave de acceso | the access key of a cloud storage is "ID de clave de acceso" where both could be confused |
| authenticator code / authenticator app | código del autenticador / aplicación de autenticación | |
| bearer token | token de portador | |
| service principal | entidad de servicio | the principal of a ticket import is "entidad de importación" |
| OAuth grant | autorización | |
| firewall, endpoint, malware, ransomware, phishing, script, playbook, runbook, token, host, slug, bucket | unchanged | established loan words |
| OS / AI | SO / IA | product names keep "AI" |
| link (a web address) / link (a relation), unlink, detach | enlace / vínculo, vincular, desvincular | |
| owner / assignee | propietario / asignado | |
| quote / deposit | cotización / anticipo | |
| markup / margin | recargo / margen | on the cost / on the price |
| in arrears (billing) | por período vencido | not "en mora" |
| taxable / not taxable | imponible / no imponible | |
| per seat | por puesto | |
| part (of a ticket) | pieza | |
| vendor, supplier / manufacturer | proveedor / fabricante | |
| parent process | proceso padre | |
| VNC relay | relé VNC | |
| redact (hide data) | ocultar | never "redactar", which means to write |
| caller verification | verificación de llamadas | |
| Quick Support | Soporte rápido | |
| act mode / shadow mode (AI agents) | modo Actuar / modo sombra | |
| heartbeat | latido | |
| canned response | respuesta predefinida | |
| logged-in user | usuario con sesión iniciada | never "usuario registrado" |
| approver device | dispositivo de aprobación | |
| breached / breaching soon (SLA) | incumplido / por incumplirse | |
| rate limit | límite de frecuencia | |
| key escrow | custodia de claves | |
| language of a script / of the page | lenguaje / idioma | |
| Try again / Retry (buttons) | Intentar otra vez / Reintentar | in a sentence "Inténtelo de nuevo." |
| Clear (a field, filters) | Limpiar | |
| clears (an alert) | se resuelve | |

## English texts that should be changed

Where the cause is the code, a catalog text cannot repair it. Nothing was changed in the English catalog or the code.

- `remote:remoteTerminalPage.title`: the English is the literal word "Title", and the page shows it as its heading. It should be "Remote terminal".
- `remote:eventViewer.ranges.last24Hours`, `remote:eventViewer.ranges.last30Days`, `remote:eventViewer.ranges.last7Days`: "Last24 Hours", "Last30 Days", "Last7 Days": a space is missing.
- `remote:deleteConfirmDialog.itemCount`, `remote:eventViewer.eventCount`, `remote:fileManager.selectedCount`, `remote:processManager.killConfirm` and 3 more next to them: "Item Count", "Kill Confirm" and the like look like key names.
- `devices:processDrilldownPanel.table.cpu`, `devices:processDrilldownPanel.table.pid`, `devices:processDrilldownPanel.table.ram`: "Cpu", "Pid", "Ram" should be "CPU", "PID", "RAM".
- `ai:orgsTab.wizard.afterConsent`, `ai:policyEditor.brandingDescription`: point to internal documents ("Plan-4 decision 1", "spec §11") that users do not have.
- `policies:configurationPolicies.featureTabs.peripheralControlTab.exception`, `policies:software.builtinPackageDetail.readyToDeployMapped`, `discovery:networkTopologyMap.canvasAriaWithDevices`: the code adds an English plural "s"; the Spanish page shows a wrong plural. Needs `_one`/`_other`.
- `alerts:alertsPage.failedBulkAction`, `security:pamPamRespondModal.errors.actionFailed`, `discovery:networkTopologyMap.confidence`: the code puts an untranslated English word into the sentence.
- `devices:addDeviceModal.validFor`, `devices:deviceAnomaliesPanel.recurrenceNth`, `devices:deviceReliabilityPanel.noneInWindow`: English words come from the code ("downloads", "2nd", "in 30d").
- `integrations:backupProviders.portalLabelHelp`: the customers see a fixed English label, so the Spanish text names it in English too.
- `backup:hypervDashboard.off`: one key for "RCT off" and for a virtual machine that is off. Spanish needs two words.
- `common:longTail.fleet.FleetOrchestrationPage.cards.failedCount`, `common:longTail.fleet.FleetOrchestrationPage.status.failed`, `alerts:correlatedAlertGroups.status.acknowledged`, `security:securityRecommendationsPage.completed` and 2 more next to them: one key for a masculine and a feminine noun. Needs one key for each.
- `devices:devicePatchStatusTab.compliance.installed`, `devices:devicePatchStatusTab.compliance.pending`, `devices:devicePatchStatusTab.controls.pendingApprovalCount`, `scripts:automationRunHistory.resultCount.passed` and 23 more next to them: a count without plural forms; wrong for 1 or for many.
- `policies:software.complianceDashboard.installAttempts`, `policies:software.policyForm.autoInstallCatalogWarning`, `policies:software.policyForm.dryRunResult`, `remote:trashView.deleteConfirm` and 3 more next to them: "(s)" in the place of plural forms.
- `vulnerabilities:softwareGroupTable.patch.ready_one`: the plural follows the first number, the noun belongs to the second ("1/5 device").
- `billing:quotes.page.bulk.failed`, `billing:invoicesPage.bulk.failed`: "Bulk {{verb}} failed": Spanish cannot build this sentence. One text for each action is better.
- `alerts:alertRulesPage.areYouSureYouWantToDelete`, `alerts:alertRulesPage.thisActionCannotBeUndone`, `scripts:scriptsPage.deleteDialog.confirmPrefix`, `scripts:scriptsPage.deleteDialog.confirmSuffix` and 4 more next to them: a question glued around a name; the opening question mark has no certain place.
- `devices:addDeviceModal.noSitesAvailablePlease`, `devices:addDeviceModal.createASite`, `devices:addDeviceModal.first`, `devices:addDeviceModal.installerDownloadedRunItOn` and 61 more next to them: sentences glued from fragments; the order of the words is fixed by the code.
- `integrations:m365Integration.pickAnExistingAppOrClick`: a second full stop after a text that already ends with one.
- `scripts:automationForm.placeholders.description`, `scripts:automationForm.sections.deviceTargetingDescription`, `scripts:automationForm.sections.actionsDescription`, `scripts:automationForm.webhook.postHint` and 3 more next to them: "automation" on pages that call the same thing a "job".
- `ai:wisp.home.needsYouTitle`, `ai:wisp.paused.partnerDisabled`, `ai:wispConcerns.proposal.attempt.why.grant`: the same thing is a "grant", a "delegation" and a "permission".
- `flows:conversion.panel.title`, `flows:conversion.shadow.divergence.trigger_mismatch`, `flows:conversion.switch.currentTargets_one`, `flows:conversion.switch.liveMembership`: hard to read ("switch" without an object, "Targets today", "worked out fresh").
- `security:aiRiskScriptProposalsPanel.laneOpen`, `security:aiRiskScriptProposalsPanel.laneClosed`: "Open (paused …)": open and paused at once.
- `admin:admin.aiKillSwitch.fields.epoch`, `admin:admin.trustQueue.evidence.matchedAxes`, `billing:contracts.currencyMismatches.columns.eligibility`, `security:securityUserRiskPage.scoresEvidenceAndLabelsWillAppearHere`: internal words ("Epoch", "suspended axes", "restamp", "v0 producer").
- `settings:aiAgentsPage.catalog.tools.resolve_device_context`: "Resolve a device" marks a note about the device as resolved.
- `settings:ticketing.aiReplyDisclosure.placeholder`: the example speaks of "Your company" in a message to the customer.
- `quick:download.hintChrome`: describes the download bar of older Chrome versions.
- `auth:recoveryCodes.downloadText`: a fixed date in the downloaded file of recovery codes.
- `settings:ssoProviderForm.yourClientSecret`, `settings:ssoProviderForm.openidProfileEmail`, `settings:ssoProviderForm.email`, `settings:ssoProviderForm.name` and 4 more next to them: values for a computer (names of claims, file endings) that should not be in the catalog.
- `settings:aiAgentsPage.impact.freshnessNeverRebuilt`, `security:dnsSecurityDnsSecurityEventsTab.empty.allDescription`, `organizations:orgRecord.trust.unpublish.message`: unclear: when, how often, or what the reader sees.

## Texts that a lawyer or an accountant should read

In these only a wrong meaning, grammar, the form of address and the terms above were corrected.

**Lawyer**
- `organizations:orgRecord.trust.declarations.confirm`, `organizations:orgRecord.trust.declarations.description`, `organizations:orgRecord.trust.frameworks.description`, `organizations:orgRecord.trust.faq.description` and 5 more next to them: declarations, confidentiality, authorization
- `organizations:orgRecord.trust.subprocessors.description`, `organizations:orgRecord.trust.subprocessors.name`, `organizations:orgRecord.trust.subprocessors.purpose`, `organizations:orgRecord.trust.subprocessors.location` and 13 more next to them: list of subprocessors
- `billing:quotes.actions.acceptOnBehalf.consequenceDraft`, `billing:quotes.actions.acceptOnBehalf.submit`, `billing:quotes.actions.acceptOnBehalf.success`, `billing:quotes.actions.acceptOnBehalf.error` and 26 more next to them: acceptance or refusal of a quote recorded for the customer
- `tickets:ticketApproval.panel.decidedOnBehalf`, `tickets:ticketApproval.record.intro`: a decision recorded for the customer
- `settings:ticketing.aiReplyDisclosure.description`, `settings:ticketing.aiReplyDisclosure.placeholder`: notice to customers that AI is used
- `billing:contracts.contractDetail.cancelConfirm.message`, `billing:contracts.relatedNotice.overlapWarning`, `billing:contracts.relatedNotice.activateConfirm.message`, `billing:contracts.relatedNotice.adopt.deleted` and 2 more next to them: effects on contracts, evidence of a signature
- `backup:snapshotBrowser.legalHold`, `backup:snapshotBrowser.releaseLegalHold`, `backup:retentionBlocked.legalHold`, `backup:retentionBlocked.policyLegalHold` and 2 more next to them: legal hold
- `ai:orgsTab.wizard.enableDescription`, `ai:policyEditor.retentionDays`, `ai:policyEditor.retentionScope`, `ai:transcriptRetention.removedHelp`: how long AI conversations are kept
- `policies:configurationPolicies.featureTabs.warrantyTab.hpCmslConsentExplainer`, `policies:configurationPolicies.featureTabs.warrantyTab.hpCmslNoAcceptanceRecordedYet`, `policies:configurationPolicies.featureTabs.warrantyTab.hpCmslTermsChangedSaveAgain`, `policies:configurationPolicies.copyPolicy.notices.consent_required` and 1 more next to them: acceptance of the licence of a hardware maker for a customer
- `policies:configurationPolicies.featureTabs.remoteAccessTab.sessionPromptHelp`, `policies:configurationPolicies.featureTabs.remoteAccessTab.promptOff`, `policies:configurationPolicies.featureTabs.remoteAccessTab.promptNotify`, `policies:configurationPolicies.featureTabs.remoteAccessTab.promptConsent` and 6 more next to them: consent of the end user in a remote session
- `aiOperator:startRecipe.autoReply.defaultWithInheritor`, `aiOperator:startRecipe.autoReply.defaultNoInheritor`, `aiOperator:startRecipe.keepMailbox.help`: automatic replies and mailboxes of people who leave
- `auth:partnerRegister.terms.and`, `auth:partnerRegister.terms.prefix`, `auth:validation.acceptTerms`: acceptance of terms and privacy policy
- `reports:reports.reportTemplates.templates.security_compliance_posture.description`: evidence shown to insurers

**Accountant**
- `common:longTail.time.TimesheetPage.friendly.entryBilled`, `common:longTail.time.TimesheetPage.friendly.entryBilledEdit`, `common:longTail.time.TimesheetPage.friendly.entryDrawnByBlock`, `common:longTail.time.TimesheetPage.noteInvoiceCue` and 7 more next to them: time records on invoices, rounding, prepaid hours
- `common:money.approximateTotal`, `common:money.approximateFailed`, `common:money.approximateUnavailableMissing`, `common:money.approximateUnavailableStale` and 20 more next to them: currencies: approximate totals, change of the currency
- `tickets:ticketApproval.errors.sourceAwaitingApproval`, `tickets:ticketApproval.held.writeOffMessage`: writing off held time
- `settings:emailTemplates.variables.setup_link`, `settings:emailTemplates.variables.ach_mode_text`, `settings:emailTemplates.variables.payment_method`, `settings:emailTemplates.variables.schedule_text` and 60 more next to them: automatic payment, card and bank fees
- `settings:catalogItemEditorDrawer.taxable`, `settings:catalogItemEditorDrawer.taxableHint`, `settings:catalogItemEditorDrawer.taxableBundleHint`, `settings:catalogItemsTab.notTaxable` and 14 more next to them: taxable, not taxable, exempt; payment terms
- `billing:invoiceDetail.void.contractDescription`, `billing:invoiceDetail.void.description`, `billing:invoicesPage.bulkVoid.contractNote`, `billing:invoicesPage.bulkVoid.description` and 4 more next to them: effect of voiding; invoices to be collected by hand
- `integrations:linkSubscriptionPicker.subscriptionLinked`, `integrations:linkSubscriptionPicker.billingQuantityHelp`, `integrations:linkSubscriptionPicker.billingQuantityRequired`, `integrations:linkSubscriptionPicker.billingQuantityInvalid` and 2 more next to them: which quantity of licences is billed
- `reports:reports.reportTemplates.templates.ar_aging.description`, `reports:reports.reportTemplates.templates.mrr_renewals.description`, `reports:reports.reportTemplates.templates.quote_win_rate.description`, `reports:reports.reportTemplates.templates.client_profitability.description` and 4 more next to them: definitions of receivables, revenue and win rate
- `billing:orgBillingSettings.tax.taxId`: "ID fiscal": countries have their own names (RFC, NIT, CUIT, RUT)
- `auth:partnerRegister.purchase.beta`, `auth:partnerRegister.purchase.perDeviceFloor`, `auth:partnerRegister.purchase.perDeviceTier`, `auth:partnerRegister.purchase.wispNote` and 1 more next to them: promises about the price

## Private notes

- one private note for the orchestrator: `admin.json`
- one private note for the orchestrator: `ai.json`
- one private note for the orchestrator: `aiOperator.json`
- one private note for the orchestrator: `approvals.json`
- one private note for the orchestrator: `backup.json`
- one private note for the orchestrator: `billing.json`
- one private note for the orchestrator: `callerVerificationTech.json`
- one private note for the orchestrator: `common.json`
- one private note for the orchestrator: `devices.json`
- one private note for the orchestrator: `flows.json`
- one private note for the orchestrator: `integrations.json`
- one private note for the orchestrator: `pages.json`
- one private note for the orchestrator: `patches.json`
- one private note for the orchestrator: `policies.json`
- one private note for the orchestrator: `quick.json`
- one private note for the orchestrator: `reports.json`
- one private note for the orchestrator: `restorePoints.json`
- one private note for the orchestrator: `security.json`
- one private note for the orchestrator: `settings.json`
- one private note for the orchestrator: `ticketImport.json`
- one private note for the orchestrator: `tickets.json`
- one private note for the orchestrator: `toolSources.json`
- one private note for the orchestrator: `topology.json`

## Checks

- `npx vitest run src/locales src/lib/i18n`, every web test that names es-419, and every web test that reads the source from disk (212 files), in one run: 235 files passed of 235; 5,475 tests passed, 1 is a `todo`.
- `src/locales` and `src/lib/i18n` alone before any change: 58 files passed of 58.
- A script looked in the web test files for the old Spanish wording of each changed text (texts of several words or with an accent); the two test files that quoted some are updated.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (lint, contracts, type checks of API, docs, web and shared).
- Placeholders and tags: a script compared each changed text with the English one; 0 differences. Key order and number of lines are the same as before in all 47 files.

## Decisions for the owner

1. **"socio" for partner.** The catalog had "socio" and "partner". Recommendation: keep "socio"; it was the more frequent one (362 against 273).
2. **"copia de seguridad" for backup.** Longer than "respaldo", but it is the word of the Microsoft and Google pages and was the more frequent one (329 against 258). Recommendation: keep it.
3. **"recargo" for markup.** "Margen" was used for markup and for margin on the same screen. Recommendation: keep "recargo" and let an accountant confirm.
4. **"reconocer" for acknowledge.** Right for alerts; for a message that an end user confirms, "confirmar" would be more natural. Recommendation: give the end-user button its own text later.
5. **"vencido" and "atrasado" for overdue.** Recommendation: keep the split between invoices and work.
6. **Left as they were, because they are used consistently:** "Revisar" for "Revise quote" (also means "check"), "Seguir eliminando" for "Keep removing", "Objetivo" for the target of a privileged access request, "proveedor" for the maker of a software package. Recommendation: change each one in all places or not at all.
7. **"Finalizado" kept** as the label of a time when the run may have failed; "Completado" would mislead there. Recommendation: keep.
8. **The cap for texts equal to English was raised for 10 files**, by 33 in total. The added ones are words of the trade (Firewall, Malware, Endpoint, Ticket), names and input examples that had been translated. Recommendation: accept.
9. **The three descriptions of the customer portal switches that name the button "Activar toda la visibilidad"** do not follow the new name of that button, "Habilitar toda la visibilidad". Recommendation: align them together with the private notes.
10. **A small number of texts keep the old wording**, "tú" included, in the places of the private notes. Recommendation: decide them together with the notes.

## Release note

The Latin American Spanish interface now uses one word for one thing, addresses you as "usted", and no longer has about a thousand texts with a wrong meaning.

## Pull request text

Title: `i18n(es-419): one word for one thing, and no wrong meanings`

````markdown
## What

Corrects 8,104 of about 44,000 Latin American Spanish texts in `apps/web/src/locales/es-419`.

- **Wrong meanings:** "Boots Tracked" was "Botas rastreadas" (footwear), "Slug is required" was "Se requiere babosa" (the animal), "Redact" was "Redactar" (to write), "In arrears" was "en mora" (in default).
- **One word for one thing:** for example failed is "fallido", expired is "vencido", backup is "copia de seguridad", trigger is "desencadenador", scan is "escaneo".
- **Form of address:** "usted", except in a small number of texts that are left for a separate decision.
- **Grammar, half sentences, English left over,** and spaces that were missing between joined texts.

Only values changed. No key was added, removed, renamed or moved, and the files have the same number of lines as before. English and the other languages are untouched.

Refs #14905

## How it was checked

The whole catalog was read beside the English one. A second reader then went through the proposals, struck 41 and corrected 86.

- `npx vitest run src/locales src/lib/i18n`, every web test that names es-419, and every web test that reads the source from disk (212 files), in one run: 235 files passed of 235; 5,475 tests passed, 1 is a `todo`.
- `src/locales` and `src/lib/i18n` alone before any change: 58 files passed of 58.
- A script looked in the web test files for the old Spanish wording of each changed text (texts of several words or with an accent); the two test files that quoted some are updated.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (lint, contracts, type checks of API, docs, web and shared).
- Placeholders and tags: a script compared each changed text with the English one; 0 differences. Key order and number of lines are the same as before in all 47 files.

The caps for texts equal to English rise for 10 files, because words of the trade, names and input examples had been translated.

## Not verified

- No native speaker from outside has read the texts.
- The pages were not opened in a browser, so the width of labels in tables and buttons was not seen.
- Texts about invoices, taxes, contracts and privacy were corrected only for meaning and grammar; a lawyer and an accountant have not read them.
- Sentences that the code glues from fragments, and counts without plural forms, can still read wrong. They need a change in the code.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXFpisFbh3bxegYJXnp
````
