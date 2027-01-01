# Handoff: the Italian texts of the web application
## State
Finished

Branch `fix/words-it-it`, from `fix/shared-parts-joined-22` at `99a0e6ac1e`. The whole Italian catalog (44,096 texts) was read. 3,221 texts in 42 files changed. No key was added, removed, renamed or moved, no line count changed, and English and the other languages are untouched.

How it was done: a script corrected the spelling variants (AI/IA, e-mail/email, rapporto/report, partner-wide). Then the catalog was read in 13 parts by read-only subagents. One more subagent read the proposed changes as an Italian technician, in two passes: it struck 11 changes and gave a better text for others. The identical pairs of English and Italian in other places got the same new text, by script, and were part of the second pass. After that pass about 65 more texts were changed on its remarks (spare parts, patch gender, time entries, denied, void, confidence); these were checked by script and by me, not read a third time by a subagent.

## Texts changed in each file
| File | Texts changed |
|---|---|
| admin.json | 128 |
| ai.json | 91 |
| aiOperator.json | 19 |
| alerts.json | 64 |
| approvals.json | 17 |
| auth.json | 7 |
| backup.json | 83 |
| billing.json | 149 |
| callerVerification.json | 1 |
| callerVerificationTech.json | 19 |
| common.json | 329 |
| contactResponsibilities.json | 1 |
| deliverables.json | 14 |
| devices.json | 392 |
| discovery.json | 40 |
| edrOverview.json | 1 |
| errors.json | 19 |
| fleetDesign.json | 53 |
| flows.json | 54 |
| integrations.json | 149 |
| monitoring.json | 70 |
| networkAssets.json | 2 |
| organizations.json | 42 |
| pages.json | 12 |
| patches.json | 59 |
| peripherals.json | 11 |
| policies.json | 185 |
| portal.json | 1 |
| quick.json | 1 |
| remote.json | 10 |
| reports.json | 67 |
| scripts.json | 41 |
| security.json | 182 |
| settings.json | 754 |
| threatActions.json | 1 |
| threatSources.json | 4 |
| threats.json | 2 |
| ticketImport.json | 36 |
| tickets.json | 45 |
| toolSources.json | 8 |
| topology.json | 50 |
| vulnerabilities.json | 8 |
| **Total (42 of 53 files)** | **3221** |

Also changed: `apps/web/src/lib/i18n/translationCoverage.test.ts`, only the numbers of `it-IT` (12 files went up, each with a comment). More texts are now equal to English because the catalog's own loan words (Email, OS, Ticket, Provider, Endpoint, Offline, Escalation, Workspace) are now used everywhere.

## The 60 most important changes
| Key | English | Before | After | Why |
|---|---|---|---|---|
| `settings:partnerAiBudgets.description` | A value you set here applies to every organization and locks it. A field you leave empty is configured per organization. Dollar amounts are stored in cents internally. | Un valore impostato qui si applica a tutte le organizzazioni e le blocca. Un campo lasciato vuoto viene configurato per organizzazione. Gli importi in dollari sono archiviati internamente in centesimi. | Un valore impostato qui si applica a tutte le organizzazioni, che non possono modificarlo. Un campo lasciato vuoto viene configurato per organizzazione. Gli importi in dollari sono archiviati internamente in centesimi. | the old text said that the organizations are locked, not the value |
| `settings:partnerSettingsPage.tabs.defaults.description` | Maintenance, agent pins | Manutenzione, PIN agent | Manutenzione, versioni bloccate degli agenti | "PIN" is a secret number; here it is a version that is pinned |
| `security:pamPamRuleModal.form.negate` | Negate (does not match) | Nega (non corrisponde) | Inverti (non corrisponde) | "Nega" reads as "deny" in an access rule |
| `security:pamPamRuleModal.fields.parentImage` | Parent image | Immagine padre | Processo padre | parent process, not a picture |
| `common:account.deletion.processedByPrefix` | We've notified an administrator on your organization. Your account will be processed by | Abbiamo inviato una notifica a un amministratore della tua organizzazione. Il tuo account verrà elaborato da | Abbiamo inviato una notifica a un amministratore della tua organizzazione. Il tuo account verrà elaborato entro il | the date is a deadline, the old text read as "processed by (whom)" |
| `policies:configurationPolicies.breezeDefaultsPage.behaviors.containment` | Not enforced — isolation uses the fixed defaults: 72 h TTL, remote relay on, no extra permits, no dead-man. | Non applicato: l’isolamento usa i valori fissi: durata di 72 ore, inoltro remoto attivo, nessuna autorizzazione aggiuntiva, nessun dispositivo di uomo morto. | Non applicato: l’isolamento usa i valori fissi: durata di 72 ore, inoltro remoto attivo, nessuna autorizzazione aggiuntiva, nessun dead-man switch. | word-for-word translation nobody understands |
| `common:longTail.psa.PsaConnectionForm.fields.clientSecret` | Client Secret | Segreto del cliente | Segreto client | "client" of an app, not a customer |
| `toolSources:form.auth.clientId` | Client ID | ID cliente | ID client | "client" of an app, not a customer |
| `common:nav.workersHeading` | Workers | Lavoratori | Worker | workers are processes, not people |
| `ai:transcriptRetention.removedOn` | Transcript removed by retention on {{date}} | Trascrizione rimossa dalla conservazione il {{date}} | Trascrizione rimossa il {{date}} per fine del periodo di conservazione | the old text said that something was removed from retention |
| `policies:configurationPolicies.featureTabs.featureTabShell.revertToParent` | Reset to parent | Ripristina il criterio padre | Ripristina dal criterio padre | the old text said that the parent policy is changed |
| `policies:configurationPolicies.featureTabs.featureTabShell.revertConfirmTitle` | Reset to the parent policy? | Ripristinare il criterio padre? | Ripristinare dal criterio padre? | the same in the question before it happens |
| `policies:configurationPolicies.featureTabs.monitorsTab.inheritance.replaceHint` | Only this policy's monitors apply; parent attachments are ignored. Set by conversion to keep inline rules' behavior. | Si applicano solo i monitor di questa policy; gli allegati superiori vengono ignorati. Impostato dalla conversione per mantenere il comportamento delle regole inline. | Si applicano solo i monitor di questo criterio; quelli collegati ai criteri padre vengono ignorati. Impostato dalla conversione per mantenere il comportamento delle regole inline. | "allegati" are file attachments |
| `ticketImport:mappings.status.on_hold` | On hold | In attesa | In sospeso | one word for the status as on the ticket page |
| `ticketImport:mappings.statesHelp` | By default each state follows its type (open, pending, closed…). Override a custom state here. | Per impostazione predefinita ogni stato segue il suo tipo (aperto, in sospeso, chiuso…). Sovrascrivi qui uno stato personalizzato. | Per impostazione predefinita ogni stato segue il suo tipo (aperto, in attesa, chiuso…). Sovrascrivi qui uno stato personalizzato. | the status type "pending" is "In attesa" on the ticket page |
| `scripts:executionDetails.customFields.reasons.unknown_field` | No custom field with this key — check the spelling against the field key in Settings → Custom Fields | Nessuna definizione di campo corrispondente | Nessun campo personalizzato con questa chiave: confrontala con la chiave del campo in Impostazioni → Campi personalizzati | the instruction that helps was missing |
| `scripts:executionDetails.customFields.reasons.not_script_writable` | Field is not script-writable — turn on "Allow scripts to write this field" in Settings → Custom Fields | Il campo non è scrivibile da script | Il campo non è scrivibile dagli script: attiva «Consenti agli script di scrivere questo campo» in Impostazioni → Campi personalizzati | the instruction that helps was missing |
| `scripts:scriptExecutionModal.actions.clear` | Clear ({{count}}) | Cancella ({{count}}) | Deseleziona ({{count}}) | the button clears the selection, it deletes nothing |
| `settings:aiAgentsPage.catalog.capabilities.patching_software.description` | Approve, install or roll back patches, run deployments, and manage software and update-ring policies. | Approvare, installare o ripristinare patch, avviare distribuzioni e gestire le policy software e degli anelli di aggiornamento. | Approvare e installare patch o eseguirne il rollback, avviare distribuzioni e gestire i criteri software e degli anelli di aggiornamento. | rollback is not restore |
| `settings:aiAgentsPage.catalog.actions.apply_cis_remediation.rollback` | Roll back CIS remediation | Ripristinare la remediation CIS | Annullare la correzione CIS | rollback is not restore |
| `settings:aiAgentsPage.catalog.actions.manage_patches.rollback` | Roll back a patch | Ripristinare una patch | Eseguire il rollback di una patch | rollback is not restore |
| `settings:portalAccessPolicy.stranded.toasts.emailFailed` | {{count}} account(s) moved to invited, but their invite email couldn't be sent. Use Resend on the portal users list. | {{count}} account sono passati a invitato, ma non è stato possibile inviare l'email di invito. Usa Invia di nuovo nell'elenco degli utenti del portale. | Account passati allo stato Invitato: {{count}}. Non è stato però possibile inviare l'email di invito. Usa Reinvia nell'elenco degli utenti del portale. | name of the button and of the status |
| `billing:contracts.currency.dialog.description` | This contract bills in {{currency}}. Restamping affects future invoices only — invoices already issued and past billing periods are never changed. | Questo contratto viene fatturato in {{currency}}. La rimarcatura riguarda solo le fatture future: le fatture già emesse e i periodi di fatturazione passati non vengono mai modificati. | Questo contratto viene fatturato in {{currency}}. Il cambio di valuta riguarda solo le fatture future: le fatture già emesse e i periodi di fatturazione passati non vengono mai modificati. | "rimarcatura" is not a word for this |
| `billing:contracts.currency.blockers.BROKEN_CONTRACT_LINEAGE` | The invoice lineage check failed for these invoices. Resolve them before restamping: | Il controllo della discendenza è fallito per queste fatture. Risolvile prima di rimarcare: | Il controllo della provenienza non è riuscito per queste fatture. Risolvi il problema prima di cambiare la valuta: | the cause and the next step could not be understood |
| `settings:businessHoursCard.apply.breached` | Of those, would become breached immediately: {{count}} | Di questi, scaduti immediatamente: {{count}} | Di questi, con SLA subito violato: {{count}} | the old text said "expired", it is a breached SLA |
| `integrations:stripePaymentsIntegration.defaultCurrency` | Settles in {{currency}} | Regola in {{currency}} | Accrediti in {{currency}} | "Regola in EUR" cannot be understood |
| `reports:reports.reportPreview.lifecycle.unknownAge` | Purchase date unknown | Età sconosciuta | Data di acquisto sconosciuta | the purchase date is unknown, not the age |
| `reports:analytics.storageRunway.dueNow` | {{date}} (due now) | {{date}} (scaduto) | {{date}} (imminente) | "scaduto" says overdue, it is due now |
| `integrations:stripePaymentsIntegration.live` | Live | In tempo reale | Modalità live | Stripe live mode, not "in real time" |
| `settings:partnerCompany.addressDescription` | Used for branded PDFs, invoices, and email footers. | Usato per PDF brandizzati, fatture e firme email. | Usato per PDF brandizzati, fatture e piè di pagina delle email. | footer, not signature |
| `settings:m365Mailbox.gatewayHint` | If mail reaches this mailbox through an inline gateway such as Avanan, Mimecast, Proofpoint or Barracuda, Microsoft's own check may fail legitimate mail. List the gateway's ARC sealing domain, the d= value in the ARC-Seal header o… | Se la posta raggiunge questa casella tramite un gateway in linea come Avanan, Mimecast, Proofpoint o Barracuda, il controllo di Microsoft respinge posta legittima. Indica il dominio di sigillatura ARC del gateway, cioè il valore d… | Se la posta raggiunge questa casella tramite un gateway in linea come Avanan, Mimecast, Proofpoint o Barracuda, il controllo di Microsoft può respingere posta legittima. Indica il dominio di sigillatura ARC del gateway, cioè il va… | "may" was missing: the old text said that legitimate mail is refused |
| `settings:aiModels.residency.previewFailed` | Couldn't check what residency would affect. | Impossibile verificare cosa influenzerebbe la residenza. | Impossibile verificare su cosa inciderebbe la residenza dei dati. | the relation was the wrong way round |
| `devices:devicesPage.confirmRunOffline_one` | {{count}} device is offline and runs it only if it is back online in time; after that the run expires. | {{count}} dispositivo è offline e lo esegue solo se torna online in tempo; dopo l’esecuzione scade. | {{count}} dispositivo è offline e lo esegue solo se torna online in tempo; trascorso quel tempo, l’esecuzione scade. | the old text said that it expires after the run |
| `devices:devicesPage.confirmRunOfflineAtLeast_other` | At least {{count}} devices are offline. An offline device runs it only if it is back online in time; after that the run expires. | Almeno {{count}} dispositivi sono offline. Un dispositivo offline lo esegue solo se torna online in tempo; dopo l’esecuzione scade. | Almeno {{count}} dispositivi sono offline. Un dispositivo offline lo esegue solo se torna online in tempo; trascorso quel tempo, l’esecuzione scade. | the old text said that it expires after the run |
| `devices:deviceReliabilityPanel.baseline.bannerProvisional` | Scoring since {{reason}} on {{date}} by {{who}} — provisional, {{days}} of {{required}} days reported | Punteggio dal {{date}} ({{reason}}) da parte di {{who}} — provvisorio, {{days}} di {{required}} giorni riportati | Punteggio calcolato dal {{date}}: {{reason}}, registrato da {{who}} — provvisorio, {{days}} di {{required}} giorni segnalati | the sentence had no meaning |
| `devices:deviceReliabilityPanel.baseline.bannerMature_other` | Scoring since {{reason}} on {{date}} by {{who}} ({{count}} days) | Punteggio dal {{date}} ({{reason}}) da parte di {{who}} ({{count}} giorni) | Punteggio calcolato dal {{date}}: {{reason}}, registrato da {{who}} ({{count}} giorni) | the sentence had no meaning |
| `devices:bulkGroupMembership.failedToLoadGroups` | Could not load the groups of this organization. Close the dialog and try again. | Impossibile caricare i gruppi | Impossibile caricare i gruppi di questa organizzazione. Chiudi la finestra e riprova. | the instruction that helps was missing |
| `alerts:alertsPage.failedBulkAction` | Failed to {{action}} alerts | Impossibile {{action}} gli avvisi | Impossibile eseguire l'azione "{{action}}" sugli avvisi | a raw action word stood in the place of a verb |
| `alerts:deliveryPage.routing.everythingElseHint` | Catches every alert no row above matches. Empty its channels for inbox only. | Cattura ogni avviso che nessuna riga sopra intercetta. Svuota i canali per «solo posta in arrivo». | Cattura ogni avviso che nessuna riga sopra intercetta. Svuota i canali per «solo elenco avvisi». | the page is the alert list, not a mail inbox |
| `alerts:deliveryPage.routing.inboxOnly` | Inbox only | Solo posta in arrivo | Solo elenco avvisi | the page is the alert list, not a mail inbox |
| `callerVerification:public.disable_user` | Disable the account for {{target}} | Disattivare l’account di {{target}} | Disabilitare l’account di {{target}} | disable an account = disabilitare, as on the button |
| `policies:software.addPackageModal.installScriptsHelp` | Required for zip packages, optional otherwise. Scripts run as SYSTEM on Windows or root on macOS and Linux, time out after 10 minutes, need the devices.execute permission and exactly one target OS. | Obbligatori per i pacchetti zip, facoltativi negli altri casi. Gli script vengono eseguiti come SYSTEM su Windows o root su macOS e Linux, scadono dopo 10 minuti, richiedono il permesso devices.execute ed esattamente un sistema op… | Obbligatori per i pacchetti zip, facoltativi negli altri casi. Gli script vengono eseguiti come SYSTEM su Windows o root su macOS e Linux, vengono interrotti dopo 10 minuti, richiedono l'autorizzazione devices.execute ed esattamen… | a script that runs into the time limit is stopped, it does not expire |
| `tickets:ticketFocus.requester.assist.account` | OS account {{name}} on {{host}}, confirmed by the Breeze agent. | Account di sistema {{name}} su {{host}}, confermato dall’agente Breeze. | Account OS {{name}} su {{host}}, confermato dall’agente Breeze. | an OS account, not a system account |
| `tickets:ticketFocus.requester.assist.accountUnknown` | An OS account, confirmed by the Breeze agent. | Un account di sistema, confermato dall’agente Breeze. | Un account OS, confermato dall’agente Breeze. | an OS account, not a system account |
| `settings:loginBranding.accentColor` | Accent color | Colore principale | Colore di accento | accent colour, not the main colour |
| `ai:orgsTab.wizard.enableDescription` | Enable Breeze AI for Office for this org. This writes <code>enabled: true</code> to the org policy with safe defaults (all users, read/write with end-user approval, DLP redaction for financial/credential types). Tune everything in… | Abilita Breeze AI for Office per questa organizzazione. Questo scrive <code>enabled: true</code> nel criterio dell'organizzazione con impostazioni predefinite sicure (tutti gli utenti, read/write con approvazione dell'utente final… | Abilita Breeze AI for Office per questa organizzazione. Questo scrive <code>enabled: true</code> nel criterio dell'organizzazione con impostazioni predefinite sicure (tutti gli utenti, lettura/scrittura con approvazione dell'utent… | DLP hides text, it does not write it |
| `admin:admin.llmProviderCatalog.actions.list` | List | Elenca | Inserisci nell'elenco | the button puts the model on the list, it does not show a list |
| `admin:admin.llmProviderCatalog.actions.delist` | Delist | Rimuovi | Rimuovi dall'elenco | counterpart of the button before |
| `topology:coveragePanel.reasons.collection_timeout` | A collection timed out. | Una raccolta è scaduta. | Una raccolta è andata in timeout. | timed out, not expired |
| `security:securityUserRiskPage.topDrivers` | Top drivers | Driver principali | Fattori principali | "driver" is a device driver in this product |
| `ai:scriptProposal.rollback` | Rollback | Ripristino | Come annullare le modifiche | the heading stands over the note that says how to undo |
| `settings:aiAgentsPage.catalog.tools.manage_support_sessions` | Manage Quick Support sessions | Gestire le sessioni di Quick Support | Gestire le sessioni di Supporto rapido | one name for the page |
| `integrations:linkSubscriptionPicker.linkSubscription` | Link subscription | Collega sottoscrizione | Collega abbonamento | one word for subscription |
| `tickets:ticketPartsCard.addPart` | Add part | Aggiungi parte | Aggiungi ricambio | "parte" is a piece of the ticket; billing already says "ricambi" |
| `common:account.devices.title` | Trusted devices | Dispositivi affidabili | Dispositivi attendibili | one word for trusted |
| `backup:mssqlDashboard.deviceToDiscover` | Device to discover | Dispositivo da rilevare | Dispositivo su cui eseguire il rilevamento | the device is where the discovery runs, it is not what is discovered |
| `policies:configurationPolicies.appliesToPanel.preview.removalProposed_one` | {{count}} device proposed for removal still applies | {{count}} dispositivo proposto per la rimozione continua ad applicarsi | {{count}} dispositivo proposto per la rimozione riceve ancora il criterio | the old text said that the device applies |
| `settings:aiAgentsPage.runs.patch.classes.chase` | Chase failure | Sollecito per errore | Nuovo tentativo dopo un errore | "sollecito" is a payment reminder |
| `ai:wisp.welcome.body` | Your first brief arrives each morning once I have had a look. Ask me anything in the meantime. | Il tuo primo riepilogo arriva ogni mattina, appena ho dato un’occhiata. Nel frattempo, chiedimi pure qualsiasi cosa. | Riceverai un riepilogo ogni mattina, a partire da quando avrò dato una prima occhiata. Nel frattempo, chiedimi pure qualsiasi cosa. | the old text said that the first brief comes every morning |
| `settings:aiAgentsPage.catalog.actions.manage_invoices.void` | Void an invoice | Annullare una fattura | Stornare una fattura | the button is "Storna fattura" |

## Terms decided (rows for TERMINOLOGY.md)
| English concept | it-IT | Context |
|---|---|---|
| AI | IA | the products Breeze AI, Breeze AI for Office and AI for Office keep their names |
| email | email | never e-mail |
| report | report | never rapporto |
| partner-wide | a livello di partner | |
| policy | criterio | configuration policy = criterio di configurazione |
| site (of a customer) | sito | never sede; website = sito web |
| fleet | flotta | |
| agent (software) | agente | |
| template | modello | |
| hostname | nome host | |
| OS | OS | labels; account of the OS = account OS |
| vendor, maker of a device, software or security product | produttore | |
| vendor, company one buys from | fornitore | |
| provider (SSO, AI, DNS, backup) | provider | "service provider" and "IT provider" (the MSP) = fornitore |
| asset | asset | never risorsa; asset tag = tag asset |
| ticket | ticket | never richiesta or segnalazione |
| pending | in sospeso | ticket status Pending = In attesa, On hold = In sospeso |
| job (backup, patch, restore, discovery) | processo | the old page Jobs = Attività |
| override (noun) | override | the verb stays sovrascrivere or sostituire |
| remediation / remediate | correzione / correggere | |
| finding, detection | rilevamento | |
| failed | non riuscito | never fallito in a status |
| skipped | saltato | ignorato is "dismissed" |
| optional | facoltativo | |
| enable / disable; enabled / disabled | abilita / disabilita; abilitato / disabilitato | |
| turn on / turn off; on / off | attiva / disattiva; attivo / disattivato | |
| deny (a request) / denied | rifiuta / rifiutato | access denied = accesso negato |
| dismiss | ignora (alert, suggestion), chiudi (message) | |
| acknowledge (an alert) | conferma | |
| suppress (an alert) | sopprimi | |
| last seen | ultimo contatto (device), ultimo rilevamento (event, threat), ultimo accesso (person) | |
| trusted (device, app) | attendibile | |
| rollback | rollback; "ripristina lo stato precedente" for a threat | restore = ripristino |
| held (patch) | bloccata | |
| audit log, audit trail | registro di controllo | |
| shadow mode / act mode / unattended lane | modalità ombra / modalità azione / modalità non presidiata | |
| recommendation | raccomandazione | |
| deployment (of software) / deployment (the Breeze server) | distribuzione / installazione | |
| service principal | entità servizio | |
| catalog item | articolo | |
| confidence (of a guess) | affidabilità | never confidenza |
| subscription | abbonamento | never sottoscrizione |
| time entry | voce di tempo | never registrazione ore |
| part (used on a ticket, billed) | ricambio | never parte |
| seat (licence) | posto licenza | |
| void (an invoice) | stornare | void an agreement request or a payment = annullare |
| Quick Support | Supporto rapido | |
| Fleet Design / Fleet Designer | Progettazione della flotta / Progettista della flotta | |
| Trust Center, trust page | Centro di fiducia, pagina del Centro di fiducia | |
| collector | agente di raccolta | |
| approver device | dispositivo di approvazione | |
| form of address | tu | never voi, never Lei |

## English texts and code that should be changed
Nothing was changed here. Code that puts sentences together, so that no translation can be right:
- `alerts:alertsPage.failedBulkAction`: `AlertsPage.tsx` puts the raw action word into the sentence. `security:pamPamRespondModal.errors.actionFailed`: the same with the raw words approve and deny.
- `policies:software.builtinPackageDetail.readyToDeployMapped`: `BuiltinPackageDetail.tsx` adds an English plural "s" with `{{suffix}}`, so Italian shows "orgs". `discovery:networkTopologyMap.canvasAriaWithDevices`: `NetworkTopologyMap.tsx` does the same.
- `policies:configurationPolicies.featureTabs.peripheralControlTab.exception` and `policies:configurationPolicies.featureTabs.peripheralControlTab.s`: `PeripheralControlTab.tsx` joins number, "exception" and "s" without a space.
- `devices:deviceManagementTab.tool` … `devices:deviceManagementTab.y`: sentence built from pieces of words.
- `devices:deviceReliabilityPanel.noneInWindow`: the window comes as the fixed English text "in 30d". `devices:deviceAnomaliesPanel.recurrenceNth`: the ordinal number is made with English endings.
- `GoogleWorkspaceIntegration.tsx` (about line 329): the sentence " Saving requires MFA verification." is not in the catalog.
- `devices:timeSync.findings.timezone_mismatch.hint`: a reader sees the text "{site or policy}".
- `auth:recoveryCodes.downloadText`: the file of recovery codes always shows the same sample date.
- No plural forms, or "(s)" in the text: `billing:billingUi.margin.missingCost`, `patches:patchComplianceView.summary.reboot`, `scripts:scriptExecutionModal.matchCount`, `settings:aiModels.models.defaultFor`, `settings:orgPortalUsersEditor.toasts.pendingInvited`, `settings:accessReviewPage.completeWithRevocations`, `settings:aiAgentsPage.subsystemDisabled.skips`, `policies:software.complianceDashboard.installAttempts`, `policies:software.policyForm.dryRunResult`, `policies:software.remediateConfirm.message`, `discovery:networkChangesPanel.messages.acknowledgedCount`, `fleetDesign:result.applied`, `remote:trashView.deleteConfirm`. `billing:invoiceEditor.unapprovedTime_one`: the form for one says "1 line reference".

Words in English that cannot be understood or are wrong:
- `policies:configurationPolicies.breezeDefaultsPage.settings.maxSessionDurationHours`: "Longest session" is a limit, so "Maximum session length".
- `admin:admin.orgConnectedAppsPage.toast.blocked`: "Users will sign out" → "Users are signed out".
- `settings:userInviteForm.orgAccess.description`: "a partner can access" → "this user can access".
- `ai:wisp.welcome.body`: "Your first brief arrives each morning".
- `billing:quotes.page.bulkDelete.message_one` and `billing:quotes.page.bulkDelete.message_other`: "DRAFT" is the code word for a draft.
- `settings:aiAgentsPage.runs.patch.classes.chase` "Chase failure", `settings:aiAgentsPage.impact.pdf.metrics.fixWatchesHeld` "Fix watches held", `settings:aiAgentsPage.impact.pdf.metrics.fixWatchesRecurred` "Fix watches recurred", `settings:aiAgentsPage.runs.patch.ineligible.not_outstanding` "Not outstanding", `settings:partnerAiBudgets.alertThresholdsHelp` "at each rung", `settings:aiAgentsPage.wispTrust.unattended.rows.claimed` and `settings:aiAgentsPage.wispTrust.unattended.caveat.claim_not_write` "claimed", `settings:aiAgentsPage.wispTrust.unattended.rows.exposureUsed` "allowed exposure": words from inside the code.
- `settings:orgSettingsPage.archived.drainBanner` "drain finishes", `settings:pax8.orders.description` "Open staged work", `settings:aiAgentsPage.catalog.actions.manage_software_inventory.keep_removing_off` "Turn off keep removing", `backup:mssqlDashboard.deviceToDiscover` "Device to discover", `monitoring:conversion.ledger.deadline` "legacy alerting retirement removes the source runtime".
- `settings:inboundEmail.quarantineDescription`: names the page "Review"; `integrations:m365Integration.useConnectWithMicrosoft` "Use Connect with Microsoft above instead" has no quotes around the button name; `billing:partnerBillingSettings.defaults.aiStyleHelp` names buttons.
- `billing:autopay.fees.legal`: "Breeze is not legal advice" → "Breeze does not give legal advice".
- `reports:analytics.queryBuilder.coverageOnline_one`: "the 1 device". `remote:deleteConfirmDialog.itemCount` "Item Count", `remote:eventViewer.eventCount` "Event Count", `remote:eventViewer.ranges.last24Hours` "Last24 Hours": texts that look like made from a key.
- `policies:configurationPolicies.appliesToPanel.preview.removalProposed_one` and `policies:configurationPolicies.appliesToPanel.preview.removalProposed_other`: a device does not "apply". `policies:configurationPolicies.restricting.peripheralDetail`: a sentence of 40 words with two "them".
- `scripts:automationForm.placeholders.description`: says "automation" on a page that is now called Jobs.
- `topology:pinned_overlap`: "Saved devices overlap. Unpin them": saved or pinned.
- `security:dnsSecurityDnsSecurityEventsTab.empty.allDescription`: "the first 15-minute sync" reads as a sync that takes 15 minutes.
- `billing:contracts.shared.lineType.perSeat`, `billing:contracts.contractEditor.estimate.includesLiveCounts` and `billing:quotes.document.deviceSet.setSeats`: "seat" counts active people, not licences.

## Texts that a lawyer or an accountant should read
Left as they are, except for a wrong meaning, the grammar and the decided terms.
- Deletion of an account: `common:account.deletion.description`, `common:account.deletion.processedByPrefix`.
- Invoices, tax, VAT: `pages:settingsOrganizationBillingPage.description`, `settings:catalogItemEditorDrawer.taxable` and the texts around it, `integrations:accountingConnection.settingsStep.demoBadge` … `integrations:accountingFees.attention`, `integrations:stripePaymentsIntegration.revocationCredentialUnavailable`, `reports:reports.reportPreview.reportTypes.ar_aging`, `reports:reports.reportTemplates.templates.ar_aging.description`. "Unpaid" and "outstanding": `organizations:orgRecord.overview.account.invoices`.
- Storno (void) and write-off: `billing:invoice.status.void`, `billing:invoiceDetail.void.button` … `billing:invoiceDetail.void.success`, `billing:invoiceDetail.accountingSync.voidedHint`, `common:longTail.time.TimesheetPage.friendly.entryBilled`, `tickets:ticketTimeBilling.deleteRefusal.entryBilled`, `tickets:ticketApproval.errors.nothingHeld` … `tickets:ticketApproval.held.writeOffFailed`. In Italy an issued invoice is corrected with a credit note, so an accountant should say whether "stornare" is the right word.
- Hours on invoices: `tickets:ticketTimeBilling.invoiceDay` … `tickets:ticketTimeBilling.deleteRefusal.entryBilled`, `tickets:ticketWorkbench.invoice.allBlockedByCurrency` … `tickets:ticketWorkbench.invoice.heldForHourBlock_other`, `tickets:ticketWorkbench.move.blockedCurrency`, `billing:orgBillingSettings.currency.retention`.
- Contracts: `billing:contracts.shared.billingTiming.advance`, `billing:contracts.contractEditor.content.termsPlaceholder`, `billing:contracts.templatesTab.description`, `billing:quotes.editor.contract.labelPlaceholder`, `billing:quotes.detail.terms`, `billing:invoiceEditor.success.termsSaved`, `billing:agreements.recordSigned.consequence`, `billing:quotes.detail.acceptedOnBehalf`; notice and cancellation fee `settings:pax8.subscriptions.feeWarning`, `settings:pax8.subscriptions.description`.
- Card fees and bank payments: `billing:autopay.achRisk`, `billing:autopay.fees.inactive` … `billing:autopay.fees.missingAuthorizationOrg`, `settings:emailTemplates.variables.fee_text`, `settings:emailTemplates.variables.approval_expires`.
- Legal hold and protection against deletion: `backup:deviceBackupTab.theseActionsApplyOnlyToTheSelectedRestore`, `backup:snapshotBrowser.theseActionsApplyToTheSelectedSnapshotOnly`, `backup:retentionBlocked.policyLegalHold`, `policies:configurationPolicies.featureTabs.backupTab.legalHoldCoversExistingAndFutureSnapshots`, `policies:configurationPolicies.featureTabs.backupTab.applicationLevelProtectionBlocksDeletionInBreeze`, `policies:configurationPolicies.featureTabs.backupTab.storageKeys.confirmPrompt`.
- Trust Center: `organizations:orgRecord.trust.declarations.description`, `organizations:orgRecord.trust.subprocessors.description`, `organizations:orgRecord.trust.access.ndaLabel`.
- Information that AI wrote a reply: `settings:ticketing.aiReplyDisclosure.title` … `settings:ticketing.aiReplyDisclosure.placeholder`, `settings:aiAgentsPage.fields.ticketReplyModeHint`.
- Consent to the licence of a third party: `policies:configurationPolicies.featureTabs.warrantyTab.hpCmslConsentExplainer`, `policies:configurationPolicies.copyPolicy.notices.consent_required`. Prices and terms at registration: `auth:partnerRegister.purchase.beta`, `auth:partnerRegister.terms.prefix`.
- Retention: `settings:aiDataPolicy.transcriptHelp`, `settings:orgAuditRetentionSettings.pendingReduction`. Authorization of an app: `common:longTail.oauth.ConsentForm.unverifiedDescription`. Waived service: `deliverables:occurrence.status.missed`, `deliverables:toast.waived`.

## Checks
All on the final text, except where it is said.
- `npx vitest run src/locales src/lib/i18n` plus `src/components/backup/backupTexts.test.tsx`: 59 of 59 files passed, 1,372 of 1,372 tests.
- Tests that read the source from disk (212 files), together with every other test that names `it-IT` (230 files in all): files 230 passed (230); tests 5393 passed | 1 todo (5394).
- Tests that quote a changed text: a script compared the quoted strings of all web, API and end-to-end tests with the changed texts. Only `backupTexts.test.tsx` quotes one of the words ("Attivo"), for another key that did not change; it passes. One change was taken back because a test pins the name "Windows Security".
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (lint, contract tests and the type checks of api, docs, web and shared). Twelve texts changed while it ran; no code changed.
- Scripts: 42 of 42 changed catalogs have the same keys, the same order and the same number of lines; the placeholders and tags are the same as in English, except for one text that differed before, too (`devices:deviceManagementTab.s`, an English plural "s").
- Not run: the whole web test suite, and no page was opened in a browser.

## One private note for the orchestrator
- one private note for the orchestrator: `approvals.json`
- one private note for the orchestrator: `common.json`

## Decisions for the owner
Each was decided in the conservative way, so nothing waits for an answer.
1. **Seat** is now "posto licenza". The number counts active people. Recommendation: change English to "user" and then Italian to "utente".
2. **Part** on a ticket is now "ricambio". The order of parts from a quote stays "ordine dei componenti", because those are new goods. Recommendation: keep.
3. **Outstanding invoices** stay "Fatture in sospeso". Recommendation: "Fatture da incassare", after an accountant agrees.
4. **Override** is an English noun in Italian, and a price override stays "prezzo sostitutivo" on the catalog page. Recommendation: keep.
5. **Acknowledge** is "Conferma" for an alert, and "Prendi in carico" for findings and failures of Wisp, as before. Recommendation: one decision for all languages.
6. **Map (a tenant, a company)** is "mappa" on some pages and "associa" on others, each page the same within itself. Recommendation: "associa" everywhere, as a separate change.
7. **Unattended** is "non presidiato" in names and "senza supervisione" in sentences. Recommendation: keep.
8. **Dry run** is "simulazione" on most pages and "esecuzione di prova" in the ticket import. Recommendation: keep; each page is the same within itself.
9. **Patch advisory** is "avviso", the same word as alert. Recommendation: "bollettino".
10. **Quotation marks and apostrophes** are mixed (« », " ", ' and ’). Not touched. Recommendation: one script for all languages.
11. The macOS menu path in `remote:vncViewer.credentials.vncDescription` was not compared with an Italian Mac. Recommendation: look at one.

## Release note
The Italian texts of the web application now use one word for one thing, and wrong or unclear translations are corrected.

## Pull request text
Title: `fix(web): Italian texts: one word for one thing, and no wrong meanings`

```
Refs #14905

The whole Italian catalog (44,096 texts) was read. 3,221 texts in 42 files are corrected:

- wrong meanings (a pinned agent version was a "PIN", a parent process was a picture, "rollback" was "restore", a limit "locked the organizations");
- several names for one thing (policy, site, template, asset, audit log, subscription, time entry, spare part and others);
- English left in the text, grammar, agreement and the form of address (always "tu").

Only values in `apps/web/src/locales/it-IT/*.json` change, and the `it-IT` numbers in `translationCoverage.test.ts`. No key is added, removed, renamed or moved; the line count of each catalog is the same.

Evidence:
- catalog and i18n tests: 59 of 59 files, 1,372 tests passed;
- tests that read the source from disk or name it-IT: files 230 passed (230); tests 5393 passed | 1 todo (5394).
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped;
- a script compared keys, order, line counts, placeholders and tags.

Not verified:
- No page was opened in a browser, so the width of longer labels was not looked at.
- Legal, tax and accounting texts were not read by a lawyer or an accountant. HANDOFF.md lists them.
- Sentences that the code puts together from English pieces stay wrong in Italian. HANDOFF.md lists them.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
