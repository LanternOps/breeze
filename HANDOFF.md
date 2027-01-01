# Handoff: the French (France) texts of the web application
## State
Finished

Branch `fix/words-fr-fr`, made from `fix/shared-parts-joined-22`. 5,961 of 44,096 texts changed in 42 of the 53 files. Only values changed: the keys, their order and the number of lines of every file are the same as before. English and the other languages are untouched.

How it was read: terms first, then 16 readers (never more than four at once) read all 38,951 distinct texts beside the English. Every proposal was reviewed by a second reader. The review was split over four runs because of the volume, so it was four reviewers and not one. A last pass by script made the terms the same everywhere; the results of that pass were checked by search, not read one by one by a second reader.

One private note for the orchestrator: `devices.json`
One private note for the orchestrator: `settings.json`

## Texts changed in each file

| File | Texts |
|---|---|
| `admin.json` | 201 |
| `ai.json` | 143 |
| `aiOperator.json` | 10 |
| `alerts.json` | 193 |
| `approvals.json` | 8 |
| `auth.json` | 66 |
| `backup.json` | 377 |
| `billing.json` | 94 |
| `callerVerification.json` | 1 |
| `callerVerificationTech.json` | 24 |
| `common.json` | 542 |
| `contactResponsibilities.json` | 2 |
| `deliverables.json` | 14 |
| `devices.json` | 687 |
| `discovery.json` | 158 |
| `edrOverview.json` | 4 |
| `errors.json` | 14 |
| `factsOnedrive.json` | 2 |
| `factsSecurity.json` | 4 |
| `fleetDesign.json` | 47 |
| `flows.json` | 66 |
| `integrations.json` | 314 |
| `monitoring.json` | 59 |
| `networkAssets.json` | 2 |
| `organizations.json` | 23 |
| `pages.json` | 25 |
| `patches.json` | 101 |
| `peripherals.json` | 44 |
| `policies.json` | 551 |
| `portal.json` | 18 |
| `remote.json` | 103 |
| `reports.json` | 129 |
| `scripts.json` | 58 |
| `security.json` | 394 |
| `settings.json` | 1169 |
| `threatActions.json` | 3 |
| `threatDrawer.json` | 3 |
| `ticketImport.json` | 16 |
| `tickets.json` | 169 |
| `toolSources.json` | 5 |
| `topology.json` | 74 |
| `vulnerabilities.json` | 44 |
| **Total** | **5961** |

## The 60 most important

| Key | English | Before | After | Why |
|---|---|---|---|---|
| `integrations:unifiIntegration.devicesCreated` | Devices added this sync | Les appareils ont ajouté cette synchronisation | Appareils ajoutés lors de cette synchronisation | says the devices added the synchronisation |
| `integrations:unifiIntegration.hosts` | Hosts | Animateurs | Hôtes | "animateurs" are show hosts |
| `integrations:unifiIntegration.collectorAgent` | Collector agent | Agent de recouvrement | Agent collecteur | "recouvrement" is debt collection |
| `integrations:unifiIntegration.updateCollector` | Update collector | Collecteur de mises à jour | Mettre à jour le collecteur | the button read as "collector of updates" |
| `integrations:m365Integration.showSecret` | Show secret | Secret de l’émission | Afficher le secret | "show" taken as a broadcast |
| `integrations:m365Integration.newRegistration` | + New registration | + Nouvelle immatriculation | + Nouvelle inscription | "immatriculation" is a vehicle registration |
| `integrations:m365Integration.copyTheSecretValueImmediately` | Copy the secret Value immediately | Copiez immédiatement la valeur secrète | Copiez immédiatement la valeur du secret | the value of the secret, not a secret value |
| `integrations:securityIntegration.s1Agents` | S1 Agents | Agents de la saison 1 | Agents S1 | S1 is SentinelOne, not "season 1" |
| `integrations:securityIntegration.leaveBlankToKeepExisting` | (leave blank to keep existing) | (laisser vide pour continuer à exister) | (laisser vide pour conserver la valeur existante) | said "leave blank to go on existing" |
| `integrations:securityIntegration.partnerConnection` | Partner connection | Lien entre partenaires | Connexion partenaire | said "link between partners" |
| `integrations:pax8Integration.mapCompanyFirst` | Map company first | Compagnie de cartes d’abord | Associez d’abord la société | said "card company first" |
| `integrations:linkSubscriptionPicker.newManualLine` | + New manual line | + Nouvelle gamme manuelle | + Nouvelle ligne manuelle | a contract line, not a product range |
| `integrations:accountingConnection.automaticOnIssue` | Automatic on issue | Automatique sur la mise en jeu | Automatique à l’émission | "mise en jeu" has nothing to do with issuing an invoice |
| `integrations:psaConnectionWizard.syncTimeEntries` | Sync time entries | Saisies de temps de synchronisation | Synchroniser les saisies de temps | a button, read as "synchronisation time entries" |
| `integrations:psaConnectionWizard.ticketPriority` | Ticket priority | Priorité aux tickets | Priorité du ticket | said "priority to tickets" |
| `integrations:googleWorkspaceIntegration.oauthScopesToAuthorize` | OAuth scopes to authorize: | OAuth permet d’autoriser : | Périmètres OAuth à autoriser : | said "OAuth lets you authorise" |
| `integrations:integrationsPage.psa` | PSA | Annonce principale | PSA | PSA taken as "main advertisement" |
| `discovery:networkEvents.type.rogue_device` | Rogue | Voleur | Non autorisé | "voleur" is a thief |
| `discovery:networkTopologyMap.connectHint` | Tap another node to connect | Appuyez sur un autre nœud pour vous connecter | Appuyez sur un autre nœud pour le relier | said "to sign in" |
| `discovery:networkTopologyMap.actions.confirmDeleteNode` | Confirm delete node | Confirmer le nœud de suppression | Confirmer la suppression du nœud | said "confirm the deletion node" |
| `discovery:networkChangeDetailModal.placeholders.ackNotes` | Optional acknowledgement notes | Notes de remerciement optionnelles | Notes d’acquittement facultatives | acknowledgement taken as thanks |
| `discovery:assetDetailModal.proxy.title` | Proxy Access | Accès par procuration | Accès proxy | "procuration" is a power of attorney |
| `discovery:discoveryProfileForm.fields.timeout` | Timeout (ms) | Temps mort (ms) | Délai d’attente (ms) | "temps mort" is a break in a match |
| `policies:configurationPolicies.featureTabs.maintenanceTab.suppressionDuringWindow` | Suppression During Window | Suppression pendant la fenêtre | Éléments suspendus pendant la fenêtre | "suppression" means deletion in French |
| `policies:configurationPolicies.featureTabs.maintenanceTab.pauseAutomationRunsDuringWindow` | Pause automation runs during window. | L’automatisation de pause s’exécute pendant la fenêtre. | Suspend l’exécution des automatisations pendant la fenêtre. | said the pause automation runs during the window: the opposite |
| `policies:configurationPolicies.featureTabs.helperTab.trayMenuOptions` | Tray Menu Options | Options du menu du plateau | Options du menu de la zone de notification | the notification area, not a tray for plates |
| `policies:configurationPolicies.breezeDefaultsPage.activeDefault` | Active default | Défaut actif | Valeur par défaut active | "défaut actif" is an active fault |
| `policies:configurationPolicies.featureTabs.patchTab.noRingManualApprovalsOnly` | No ring (manual approvals only) | Pas d’anneau (uniquement pour les approbations manuelles) | Aucun anneau (approbations manuelles uniquement) | said "no ring, only for manual approvals" |
| `policies:software.deploymentProgress.retryFailed` | Retry failed | Tentative de reprise échouée | Réessayer les échecs | the button said "the retry failed" |
| `policies:software.addPackageModal.missingPackageId` | Missing package id | Identifiant de colis manquant | Identifiant de paquet manquant | "colis" is a parcel |
| `patches:updateRingForm.holdAfterRelease` | Hold after release | Arrêter après la libération | Retenir après la publication | said "stop after the liberation" |
| `patches:patchesPage.scan.failedToQueue` | {{count}} failed to queue | {{count}} n’a pas réussi à faire la queue | échec de la mise en file d’attente pour {{count}} | "faire la queue" is to stand in line |
| `patches:patchList.actions.declineCount` | Decline {{count}} | Déclin {{count}} | Refuser {{count}} | "déclin" is decay |
| `patches:patchComplianceView.table.thirdParty` | 3rd-Party | Troisième Parti | Tiers | "troisième parti" is a political party |
| `alerts:alertRuleEditor.bindTemplatesToTargetsAndOverrideBehavior` | Bind templates to targets and override behavior. | Associez des modèles aux cibles et supprimez le comportement. | Associez des modèles aux cibles et remplacez leur comportement. | told the user to delete the behaviour |
| `alerts:alertRuleEditor.optionalRuleLevelOverrides` | Optional rule-level overrides. | Des contours optionnels au niveau des règles. | Dérogations facultatives au niveau de la règle. | "contours" are outlines |
| `alerts:alertRulesPage.testAlertRule` | Test Alert Rule | Règle d’alerte de test | Tester la règle d’alerte | a button, read as "a rule for test alerts" |
| `alerts:notificationChannelForm.channelName` | Channel name | Nom de la chaîne | Nom du canal | a notification channel is a "canal", not a TV channel |
| `alerts:notificationChannelForm.validation.fromPhoneFormat` | From number must be in E.164 format (e.g. +1234567890) | Le numéro du nom doit être au format E.164 (par exemple +1234567890) | Le numéro d’expéditeur doit être au format E.164 (par exemple +1234567890) | said "the number of the name" |
| `alerts:notificationChannelsPage.priorityLowerHigher` | Priority (lower = higher) | Priorité (plus bas = plus haut) | Priorité (nombre plus petit = plus prioritaire) | "lower = higher" cannot be understood |
| `monitoring:policyTab.columns.overrides` | Overrides | Outremises | Dérogations | "outremise" is an invented word |
| `backup:hypervDashboard.rct` | RCT | ECR | RCT | product term, translated letter by letter |
| `backup:dRPlanGroupCard.moveGroupUp` | Move group up | Avancez en groupe | Monter le groupe | said "advance as a group" |
| `backup:snapshotBrowser.snapshotTiming` | Snapshot Timing | Chronométrage instantanée | Dates de l’instantané | "timing with a stopwatch", and ungrammatical |
| `backup:restoreWizard.commandTarget` | Command / target | Commandement / cible | Commande / cible | "commandement" is a military command |
| `backup:deviceBackupTab.next` | Next: | À suivre : | Prochaine : | said "to be continued" |
| `billing:contracts.hourBlock.form.extraRate` | Price per extra hour | Prix par heure supplémentaire | Prix par heure au-delà du forfait | "heures supplémentaires" is overtime worked by staff |
| `billing:quotes.pax8ProductLookup.term` | Term | Terme | Durée | the length of the term; "terme" is its end |
| `common:shared.help` | Help | À l’aide | Aide | "à l'aide !" is a cry for rescue |
| `common:layout.search.closeHint` | Esc to close | Esc à la fin | Échap pour fermer | said "Esc at the end" |
| `common:longTail.webhooks.WebhookForm.placeholders.signingSecret` | Enter a signing secret | Entrez dans un secret de signature | Saisissez un secret de signature | "entrez dans" is to walk into |
| `common:longTail.time.TimesheetPage.unapprove` | Unapprove | Désapprouver | Retirer l’approbation | "désapprouver" is to disapprove |
| `common:longTail.time.TimesheetPage.noEntries` | No entries | Aucune participation | Aucune saisie | a time entry, not taking part |
| `common:dashboard.updated.minutesAgo` | {{count}}m ago | {{count}}m | il y a {{count}} min | "ago" was lost and "m" is metres |
| `devices:deviceList.stable` | Stable | Écurie | Stable | "écurie" is a stable for horses |
| `devices:deviceReliabilityPanel.score` | Score | Partition | Score | "partition" is sheet music |
| `devices:deviceSoftwareInventory.filters.thirdParty` | Third Party | Troisième parti | Tiers | a political party |
| `devices:deviceHardwareInventory.coresNotReported` | Cores not reported | Noyau non signalé | Cœurs non communiqués | "noyau" is a kernel, not a processor core |
| `devices:devicePeripheralsTab.eventTypes.policy_override` | Policy Override | Outrelèvement de politique | Dérogation à la politique | an invented word |
| `remote:processManager.details.threads` | Threads | Fils de filage | Threads | "fils de filage" are spinning threads |

## Rows for TERMINOLOGY.md

| English | French (France) | Context |
|---|---|---|
| device | appareil |  |
| fleet | parc |  |
| tenant | tenant | Microsoft, Entra and Breeze tenants |
| site | site | never "emplacement" |
| ticket | ticket | not "billet" or "demande" |
| policy | politique | "stratégie de groupe" only for Windows Group Policy |
| scope | périmètre |  |
| baseline | référence |  |
| override (noun) | dérogation | the verb is "remplacer" |
| patch | correctif |  |
| update ring | anneau de mise à jour |  |
| held version | version suspendue | a patch held back by a ring, or a held restart: "retenu" |
| fix (AI suggestion, fix memory) | solution | not "correctif", which is a patch |
| scan | analyse | "scan for patches": "rechercher des correctifs" |
| security sweep | balayage |  |
| remediation | correction |  |
| finding | constat |  |
| allowlist / blocklist | liste d'autorisation / liste de blocage |  |
| acknowledge (an alert) | acquitter |  |
| dismiss | ignorer | for a notice or a dialog: "fermer" |
| snooze | mettre en veille |  |
| severity | gravité |  |
| cooldown | délai de repos | alert rules |
| monitor / monitoring | moniteur / surveillance |  |
| network, HTTP, DNS check | contrôle |  |
| channel | canal | notification channel |
| alert delivery | diffusion | which channel gets an alert |
| webhook or message delivery | remise |  |
| script | script |  |
| flow | flux |  |
| run | exécution |  |
| job | tâche |  |
| schedule (noun) | planification |  |
| playbook | playbook |  |
| shadow mode | mode observation | AI agents, flows, anomaly model |
| snapshot | instantané |  |
| VSS shadow copy | cliché instantané | Microsoft's term |
| restore / recovery | restauration / récupération |  |
| vault | coffre |  |
| legal hold | conservation légale |  |
| retention | conservation |  |
| reason | raison |  |
| optional | facultatif |  |
| email | e-mail |  |
| display name | nom d'affichage |  |
| passkey | clé d'accès |  |
| status / state / health | statut / état / état de santé |  |
| not reported | non communiqué |  |
| not applicable | sans objet |  |
| permission | autorisation |  |
| manufacturer, hardware vendor | fabricant |  |
| software vendor / supplier | éditeur / fournisseur |  |
| installer | programme d'installation |  |
| heartbeat | signal de vie |  |
| canned response | réponse type |  |
| intake form | formulaire de demande |  |
| assign / assignee | attribuer / assigné |  |
| device group review | examen | "liste d'examen" |
| AI script review / reviewer | relecture / réviseur |  |
| access review | revue d'accès |  |
| tag | étiquette | not for container image tags |
| multi-boot | multi-démarrage |  |
| Quick Support | assistance rapide |  |
| uptime | temps de fonctionnement | "disponibilité" for a percentage in a report |
| timer | minuteur |  |
| mapping (company, site, tenant) | association | columns of an import: "correspondance" |
| seat | siège | licences; on a per-seat billing line: "utilisateur" |
| subscription plan | offre |  |
| concern (Wisp) | point de vigilance |  |
| time entry | saisie de temps |  |

## English texts (or code) that should be changed

Wrong or unclear English:
- `billing:autopay.fees.legal`: "Breeze is not legal advice" → "Breeze does not give legal advice".
- `billing:invoiceEditor.unapprovedTime_one`: "{{count}} line reference" → "references".
- `billing:contracts.contractsList.toast.bulkFailed`, `quotes.page.bulk.failed`, `invoicesPage.bulk.failed`: "Bulk deleted failed"; needs one text for each action.
- `settings:orgNotificationSettings.email.managedSmtp`: "faster deliverability" → "better deliverability".
- `settings:userInviteForm.orgAccess.description`: it is the invited user, not "a partner", who gets the access.
- `settings:timeTrackingSettingsCard.approval.description`: does not read as one sentence.
- `settings:tdSynnexCatalogPanel.saving` and the other progress labels of the two TD SYNNEX panels: "Saving." → "Saving…".
- `tickets:slaTimers.state.metLate`: "Met late" contradicts itself; the target was missed.
- `security:dnsSecurityDnsSecurityEventsTab.empty.allDescription`: "the first 15-minute sync" reads as a sync that lasts 15 minutes.
- `security:aiRiskScriptProposalsPanel.laneOpen`: "Open (paused …)": "open" is meant as in a circuit breaker and reads as the opposite.
- `flows:conversion.finding.targets_over_cap.line`: "more than 400" and "at most 500" do not explain each other.
- `reports:…reportTypes.compliance.description`: the report is named "Compliance" and says that no policy is checked.
- `remote:eventViewer.ranges.*`: "Last24 Hours", "Last7 Days", "Last30 Days" lack a space. `eventViewer.fields.*`: "Date Time", "Event Id", "Raw Xml".
- `remote:remoteTerminalPage.title` is "Title"; `remote:processManager.killConfirm` is "Kill Confirm". Both are key names shown as text. The French now says what is meant.
- `policies:software.removal.keepRemovingPartial_one`: "of the 1 device".
- `policies:…backupTab.dailyRetentionBelowFloor`: "--" instead of a dash.
- `ai:policyEditor.brandingDescription` and its neighbours name paragraphs of an internal document ("spec §11").

Data or English words that the code puts into every language:
- `auth:recoveryCodes.downloadText`: the "Generated" date is fixed text from 2024, and the line breaks are written as a backslash and an "n". Inferred from the source; the file was not downloaded.
- `security:pamPamRespondModal.errors.actionFailed` gets the raw `approve` / `deny`; `alerts:alertsPage.failedBulkAction` gets the raw action id.
- `remote:remoteFilesPage.deviceOfflineDescription` gets the raw device status; `discovery:networkTopologyMap.confidence` gets the raw stored value.
- `devices:deviceAnomaliesPanel.recurrenceNth` gets "3rd"; `devices:deviceReliabilityPanel.noneInWindow` gets "in 30d".
- `reports:…lifecycle.storage.full` gets an English date text from `packages/shared/src/utils/hardwareLifecycleStorage.ts`.
- `policies:…patchTab.hold` and `deadline`: the code adds an English "d" for days.
- Fixed English in `AddDeviceModal.tsx` (token expiry, "up to N devices"), `DeviceComplianceTab.tsx` ("attempt(s)"), `DeviceMetricsChart.tsx` ("Avg:") and `GoogleWorkspaceIntegration.tsx` ("Saving requires MFA verification.").

One key used for two meanings, or a sentence cut in pieces:
- `backup:hypervDashboard.off` is the switch "Off" and also the power state of a virtual machine ("Éteinte"). It needs its own key.
- Glued sentences: `settings:apiKeysPage.areYouSureYouWantTo*`, `policies:configurationPolicies.configPolicyDetailPage.thisPolicyStillCarriesAnExisting` with `configurationThatWillNeverBeApplied`, `security:pamPamRuleModal.toasts.ruleSaved`, `security:pamPamOverviewTab.setup.*`, `backup:dRPlanEditor.covering`, `devices:deviceManagementTab.tool` with `categor` and `ies`, `tickets:ticketsPage.bulk.*Past`, `admin:admin.accountDeletionRequestsList.unauthorized.*`.

Counts without singular and plural:
- `common:longTail.monitors.MonitorDetailModal.consecutiveFailures` (uses the old `_plural`), `common:longTail.psa.PsaCompanyImport.actions.import`, `scripts:scriptExecutionModal.matchCount`, `devices:devicePatchStatusTab.compliance.installed`, `devices:networkDeviceDetailPage.collection.count.*`, `discovery:networkTopologyMap.canvasAriaWithDevices` and `policies:software.builtinPackageDetail.readyToDeployMapped` (both use `{{suffix}}`).
- `vulnerabilities:createVulnTicketModal.crossOrgNote` has a leftover base form beside `_one` and `_other`.

Field names such as `scheduleTime` in `policies.json` are in the catalog as texts. Those searched for have no use in the web source and could be deleted. The half-translated ones are set back to the field name.

## Texts that a lawyer or an accountant should read

Only clear wrong meaning or grammar was corrected in these.

Accountant:
- "Void" an issued invoice is "annuler" (`billing:invoiceActions.*`, `common:…TimesheetPage.friendly.entryBilled`, `settings:…manage_invoices`). In France this is normally done with a credit note ("avoir").
- "Taxe" against "TVA": `billing` says "taxe", `integrations:accountingConnection.settingsStep.taxRate` says "Taux de TVA". `settings:catalogItemEditorDrawer.taxable` and its help text use "taxable" and "imposable".
- Markup on cost and margin on the price are both "marge" (`billing:quotes.*`, `settings:tdSynnexCatalogPanel.markupPercent`). French accounting has "taux de marge" and "taux de marque".
- "Write off" time is "passer en perte" (`tickets:ticketApproval.*`), which is said of receivables.
- `settings:catalogItemEditorDrawer.costBasis` ("coût de base"), `reports:…ar_aging` ("balance âgée"), `integrations:accountingFees.help`, `billing:contracts.currencyMismatches.*` ("re-libeller").

Lawyer:
- Card fees passed on to the customer: `billing:autopay.fees.*`, `billing:autopay.invalidCardFee`, `settings:emailTemplates.variables.fee_text`. The texts are written for US rules; such fees are restricted in France and the EU.
- Cancelling a contract: "annuler" in `billing:contracts.*`, "résilier" in `settings:…manage_contracts.cancel`.
- `organizations:orgRecord.trust.subprocessors.*`: "sous-traitant" and "sous-traitant ultérieur".
- `organizations:orgRecord.trust.access.nda*` ("conditions de confidentialité") and `trust.documents.disclosure*`.
- `policies:…warrantyTab.hpCmslConsentExplainer`: acceptance of HP's licence for the customer.
- `policies:…backupTab.legalHold*` ("conservation légale").
- `auth:partnerRegister.purchase.beta` (price promise) and `auth:partnerRegister.terms.*` (consent sentence).
- `deliverables:occurrence.status.*`, `vulnerabilities:vulnBulkActionModal.consequence.*`, `trustCenter:export.*`, `settings:organizationsPage.archive.consequences.billingStops`, `settings:pax8.*`.

## Checks

- `npx vitest run src/locales src/lib/i18n`: 58 of 58 files, 1,352 tests passed.
- All 73 web test files that name `fr-FR`, which include every test found that quotes a changed text: 73 of 73 files, 1,841 tests passed.
- All web tests that read source from disk: 212 of 212 files, 4,878 tests passed, 1 todo.
- The three groups overlap. They ran together: 247 of 247 files, 5,642 tests passed, 0 failed, 1 todo.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (ESLint, the contract checks, and the type checks of api, docs, web and shared).
- A script found the same keys in the same order, the same number of lines in every catalog file, and no placeholder or tag that differs from the English.
- During the work three tests failed and were put right: the duplicate baselines (new counts), `factsLabels.test.ts` (a product name had been translated; set back) and `localeParity.test.ts` (the name Breeze added to a text; taken out). `describeCron.test.ts` quoted two old texts and was updated.
- Not run: integration tests, end-to-end tests, a look at the pages in a browser.


## Decisions for the owner

1. **Apostrophes.** About 6,700 texts use ’ and 4,300 use '. Left as they are, because no meaning changes and the diff would grow by thousands of lines. Recommendation: one separate mechanical change to ’.
2. **Hardware vendor: "fabricant".** "Constructeur" is also right. Recommendation: keep "fabricant", which was already more frequent.
3. **Shadow mode: "mode observation".** It was "ombre", "fantôme" and "observation". Recommendation: keep.
4. **Fix: "solution".** "Correctif" is a patch everywhere else. Recommendation: keep.
5. **Delivery: "diffusion" for alerts, "remise" for webhooks and messages.** Recommendation: keep both; they are two things.
6. **Price book and rate card are both "grille tarifaire".** Recommendation: name the price book "catalogue tarifaire".
7. **Failback and rollback are both "retour arrière".** Recommendation: "retour au site principal" for failback.
8. **Unattended** is "sans surveillance" in some files and "sans intervention" in the AI agent screens. The first can be read as "without monitoring". Recommendation: "sans intervention" everywhere.
9. **Assignee: "assigné"**, while the verb is "attribuer". Recommendation: keep; "attributaire" is hardly used.
10. **Timer: "minuteur".** It counts up, so "chronomètre" would be more exact. "Minuteur" was more frequent. Recommendation: keep.
11. **Branding** is "identité visuelle" in the editor and "image de marque" in tabs. Recommendation: "identité visuelle" for both.
12. **Evidence** is "preuves", but the files attached to a deliverable are mostly "justificatifs". Recommendation: keep both.
13. **"Date d'accouchement"** (`tickets:ticketsPage.sort.due`, `ticketWorkbench.dueDate`) is still there, because it was said to be corrected by somebody else. Recommendation: make sure that change lands.
14. **Duplicate baselines.** Every fr-FR number in `translationCoverage.test.ts` is now the exact count. Of the 34 that changed, 25 went down and 9 went up (ai, callerVerificationTech, common, deliverables, fleetDesign, monitoring, policies, settings, toolSources). They went up because the right French word is the same as the English one (Ticket, Site, Script, Score, Tenant) or because a field name was set back. Recommendation: accept.

## Release note

The French (France) texts of the web application now use one word for one thing, and about 6,000 wrong, unclear or inconsistent texts are corrected.

## Pull request text

Title: `fix(web): French (France) texts use one word for one thing and say what is meant`

```
Refs #14905

## What changes

- 5,961 texts in 42 files of `apps/web/src/locales/fr-FR` are corrected. Examples: "Agent de recouvrement" (debt collection) is now "Agent collecteur", "Écurie" (horses) is "Stable", "Voleur" (thief) is "Non autorisé", "Suppression pendant la fenêtre" (deletion) is "Éléments suspendus pendant la fenêtre".
- One thing has one name: appareil, parc, site, ticket, tenant, politique, périmètre, dérogation, correctif, analyse, gravité, conservation, instantané, and so on.
- The fr-FR duplicate baselines are the exact counts: 25 go down, 9 go up. They go up where the right French word is the same as the English one, and where half-translated field names are set back.
- `describeCron.test.ts` quotes two of the changed texts and follows them.

Only values change. No key is added, removed, renamed or moved, and every catalog file has the same number of lines. English and the other languages are untouched.

## Evidence

- `npx vitest run src/locales src/lib/i18n`: 58 of 58 files, 1,352 tests passed.
- All 73 web test files that name `fr-FR`, which include every test found that quotes a changed text: 73 of 73 files, 1,841 tests passed.
- All web tests that read source from disk: 212 of 212 files, 4,878 tests passed, 1 todo.
- The three groups overlap. They ran together: 247 of 247 files, 5,642 tests passed, 0 failed, 1 todo.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped (ESLint, the contract checks, and the type checks of api, docs, web and shared).
- A script found the same keys in the same order, the same number of lines in every catalog file, and no placeholder or tag that differs from the English.

## Not verified

- The pages were not opened in a browser, so the width of labels on screen was not measured.
- No native speaker outside this work has read the texts.
- The last pass for terms was checked by search, not read one by one by a second reader.
- Tax, contract and privacy texts were corrected only for clear mistakes; a lawyer or an accountant has not read them.
- Integration tests and end-to-end tests were not run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
