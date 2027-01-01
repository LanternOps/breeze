# Handoff: the words of the Canadian French web catalog
## State
Finished

Branch `fix/words-fr-ca`, from `fix/shared-parts-joined-22` at `99a0e6ac1e` (the newest when the work began; one commit was added there since, it is not merged in). All 44,096 texts were read beside the English ones, in 44 portions. A second reader checked the 3,647 proposals of the line-by-line reading: 7 struck, 9 amended. The changes of terms were made by script and searched again, but that second reader did not see them.

## Texts changed in each file
| File | Texts changed |
|---|---|
| admin.json | 147 |
| ai.json | 111 |
| aiOperator.json | 8 |
| alerts.json | 202 |
| approvals.json | 12 |
| auth.json | 85 |
| backup.json | 295 |
| billing.json | 132 |
| callerVerificationTech.json | 6 |
| checklists.json | 5 |
| common.json | 387 |
| contactResponsibilities.json | 1 |
| deliverables.json | 6 |
| devices.json | 635 |
| discovery.json | 128 |
| errors.json | 9 |
| factsSecurity.json | 2 |
| fleetDesign.json | 30 |
| flows.json | 39 |
| integrations.json | 234 |
| monitoring.json | 33 |
| networkAssets.json | 7 |
| organizations.json | 24 |
| pages.json | 24 |
| patches.json | 125 |
| peripherals.json | 21 |
| policies.json | 463 |
| portal.json | 3 |
| quick.json | 1 |
| remote.json | 113 |
| reports.json | 119 |
| scriptSchedule.json | 1 |
| scripts.json | 70 |
| security.json | 404 |
| settings.json | 1153 |
| threatActions.json | 2 |
| threatDrawer.json | 2 |
| threats.json | 1 |
| ticketImport.json | 5 |
| tickets.json | 122 |
| toolSources.json | 3 |
| topology.json | 20 |
| vulnerabilities.json | 65 |
| **Total** | **5255** |

Only values changed: no key, order, indentation or line break. Also changed: the fr-CA numbers in `src/lib/i18n/translationCoverage.test.ts`, and the fr-CA line in `src/components/automations/describeCron.test.ts` that quotes two changed texts.

## The 60 most important
| Key | English | Before | After | Why (what the old text said) |
|---|---|---|---|---|
| `common:layout.org.status.trial` | Trial | Procès | Essai | a lawsuit, not a trial period |
| `devices:deviceList.stable` | Stable | Écurie | Stable | a horse stable |
| `security:securityScoreDetailPage.score` | Score | Partition | Score | a music score |
| `devices:deviceGroupsPage.applying` | Applying... | En postulant... | Application en cours... | applying for a job |
| `security:auditBaselinesBaselineApplyTab.emptyApprovals.description` | No baseline apply requests have been created yet. | Aucune demande de candidature de base n’a encore été créée. | Aucune demande d’application de référence n’a encore été créée. | "application" as a job application |
| `security:auditBaselinesBaselineApplyTab.messages.applyFailed` | Failed to apply baseline | Impossible de faire la demande de référence | Impossible d'appliquer la référence | "make the request" instead of "apply" |
| `backup:instantBootStatus.noActiveInstantBoots` | No active instant boots. | Pas de bottes instantanées actives. | Aucun démarrage instantané actif. | boots to wear |
| `security:pamPamRespondModal.form.approvalWindow` | Approval window (minutes) | Fenêtre d’approbation (procès-verbaux) | Fenêtre d’approbation (minutes) | minutes of a meeting |
| `backup:backupOverviewContent.runOverdueBackups` | Run overdue backups | Des refoulements en retard | Lancer les sauvegardes en retard | meaningless |
| `common:nav.ticketing` | Ticketing | Billetterie | Gestion des billets | a box office that sells tickets |
| `patches:patchList.actions.review` | Review | Critique | Examiner | a critic's review; the button opens the patch |
| `patches:patchList.actions.declineCount` | Decline {{count}} | Déclin {{count}} | Refuser {{count}} | a decline, not "refuse" |
| `patches:patchInstallHistory.table.operation` | Operation | Fonctionnement | Opération | "functioning", not an operation |
| `patches:updateRingForm.holdAfterRelease` | Hold after release | Arrêter après la libération | Délai d'attente après la publication | "stop after the liberation" |
| `patches:updateRingForm.approveToggle.ariaLabel` | Auto-approve patches | Correctifs d’approbation automatique | Approuver automatiquement les correctifs | verb read as a noun |
| `patches:patchesPage.scan.failedToQueue` | {{count}} failed to queue | {{count}} n’a pas réussi à faire la queue | {{count}} non mis en file d’attente | standing in a queue of people |
| `settings:partnerDefaults.manual` | Manual (block automatic updates) | Manuel (mises à jour automatiques par blocage) | Manuel (bloquer les mises à jour automatiques) | says updates are made by blocking; it blocks them |
| `settings:orgDefaultsEditor.agentUpdates.manual` | Manual (block automatic updates) | Manuel (mises à jour automatiques par blocage) | Manuel (bloquer les mises à jour automatiques) | same |
| `settings:mFASettings.enabling` | Enabling... | Facilitant... | Activation... | "facilitating" |
| `settings:apiKeysPage.rotating` | Rotating... | Tournant... | Renouvellement... | "turning" |
| `settings:profilePage.restartTour` | Restart tour | Tournée de reprise | Relancer la visite | a tour of concerts |
| `settings:approverDevicesSection.registerThisBrowser` | Register this browser | Inscrivez-vous à ce navigateur | Enregistrer ce navigateur | told the user to sign up to the browser |
| `settings:catalogItemsTab.expandBundle` | Expand bundle | Fibré expanseur | Développer le lot | meaningless |
| `settings:orgRemoteAccessSettings.allowlist.empty` | (No allowlist rules) | (Règles sans liste autorisée) | (Aucune règle d’autorisation) | said there are rules without a list; there are no rules |
| `settings:changePasswordForm.passwordStrength` | Password strength | Puissance du mot de passe | Robustesse du mot de passe | engine power |
| `auth:login.registerMsp` | Register your MSP | Inscrivez-vous à votre MSP | Inscrire votre MSP | register with an MSP; it registers the user's own |
| `discovery:networkBaselinesPanel.alertNames.rogue` | rogue | Voleur | clandestin | a thief |
| `discovery:networkChangeDetailModal.placeholders.ackNotes` | Optional acknowledgement notes | Notes de remerciement optionnelles | Notes d’acquittement facultatives | thank-you notes |
| `discovery:assetDetailModal.proxy.title` | Proxy Access | Accès par procuration | Accès proxy | power of attorney |
| `discovery:discoveryProfileForm.fields.timeout` | Timeout (ms) | Temps mort (ms) | Délai d’expiration (ms) | dead time |
| `discovery:networkTopologyMap.actions.confirmDeleteNode` | Confirm delete node | Confirmer le nœud de suppression | Confirmer la suppression du nœud | garbled |
| `devices:devicePatchStatusTab.copy.shared.pendingThirdPartyTitle` | Pending Third-Party Updates | Mises à jour en attente par un tiers | Mises à jour tierces en attente | "held up by a third party" |
| `devices:deviceVulnerabilitiesTab.stats.patchReady` | Patch Ready | Prêt à la mise à jour | Correctif disponible | "ready to be updated" |
| `devices:deviceMonitoringTab.title` | Service & Process Monitoring | Service et surveillance des processus | Surveillance des services et des processus | word order changed the meaning |
| `devices:deviceGroupsPage.dragDevicesBetweenGroups` | Drag devices between groups | Dispositifs de traînage entre groupes | Faire glisser des appareils entre les groupes | "dragging equipment" |
| `alerts:alertRuleEditPage.createAlertRule` | Create Alert Rule | Règle de création d’alerte | Créer une règle d’alerte | "rule for creating"; it is a button |
| `alerts:alertRuleEditor.overridesOff` | Overrides Off | Annulation des dérogations | Dérogations désactivées | said the overrides are cancelled |
| `alerts:alertRuleEditor.cooldownOverride` | Cooldown override | Désactivation du temps de recharge | Dérogation du délai de repos | said that it is switched off |
| `alerts:alertRuleForm.cooldownPeriodMinutes` | Cooldown Period (minutes) | Période de recharge (minutes) | Délai de repos (minutes) | recharging; no alert is recharged |
| `integrations:securityIntegration.leaveBlankToKeepExisting` | (leave blank to keep existing) | (laisser vide pour continuer à exister) | (laisser vide pour conserver la valeur actuelle) | "to go on existing" |
| `integrations:googleWorkspaceIntegration.adminImpersonated` | Admin (impersonated) | Admin (usurisé d’usurpation) | Administrateur (identité empruntée) | an invented word |
| `integrations:googleWorkspaceIntegration.oauthScopesToAuthorize` | OAuth scopes to authorize: | OAuth permet d’autoriser : | Portées OAuth à autoriser : | lost the scopes |
| `integrations:pax8Integration.mapCompanyFirst` | Map company first | Compagnie de cartes d’abord | Associez d’abord la société | a company that sells maps |
| `common:longTail.oauth.ConsentForm.loading` | Loading authorization request… | Demande d’autorisation de chargement... | Chargement de la demande d’autorisation... | word order changed the meaning |
| `security:pamPamOverviewTab.active.title` | Active elevations | Altitudes actives | Élévations actives | heights above sea level |
| `security:securityThreatDetail.threatDetail` | Threat Detail | Équipe de la menace | Détails de la menace | a team |
| `security:securityTrendsPage.overall` | Overall | Globalisation | Global | globalization |
| `security:securityUserRiskPage.topDrivers` | Top drivers | Meilleurs pilotes | Principaux facteurs | best pilots; they are risk factors |
| `security:securityScoreDetailPage.weighted` | Weighted | Lesté | Pondéré | ballasted |
| `security:cisHardeningCisHardeningPage.tabs.remediations` | Remediations | Réhabilitations | Corrections | rehabilitation of people |
| `security:sensitiveDataDashboardTab.stats.remediated24h` | Remediated (24h) | Réhabilité (24h) | Corrigés (24 h) | rehabilitated |
| `security:dnsSecurityDnsSecurityIntegrationsTab.messages.syncQueued` | Sync queued for {{name}} | Synchronisé pour {{name}} | Synchronisation mise en file d'attente pour {{name}} | said it is synced; it is only queued |
| `security:pamPamRuleModal.fields.pathGlob` | Path glob | Boule de chemin | Motif de chemin (glob) | a ball |
| `security:securityRecommendationsPage.hideSteps` | Hide steps | Cacher les marches | Masquer les étapes | steps of a staircase |
| `peripherals:peripheralPolicyForm.classes.all_usb` | All USB | Tout en USB | Tous les périphériques USB | "everything in USB" |
| `policies:configurationPolicies.featureTabs.backupTab.endTime` | End time | Fin des temps | Heure de fin | the end of times |
| `policies:configurationPolicies.featureTabs.remoteAccessTab.disconnectAfterThisManyMinutesOfInactivity` | Disconnect after this many minutes of inactivity. | Déconnectez-vous après toutes ces minutes d’inactivité. | Déconnecte après ce nombre de minutes d’inactivité. | ordered the user to disconnect |
| `security:securityEncryptionPage.keyEscrowed` | Key escrowed | Clés saisies | Clé en séquestre | "seized" |
| `billing:autopay.status.needs_attention` | Needs attention | Intervention requise | Attention requise | one of seven names |
| `common:longTail.fleet.FindingsFeed.statuses.dismissed` | Dismissed | Rejeté | Ignoré | one of seven names |

## Terms, as rows for TERMINOLOGY.md
| English concept | Canadian French | Context |
|---|---|---|
| Ticketing | Gestion des billets | not "billetterie" (a box office) |
| Device / peripheral | appareil / périphérique | never "dispositif" |
| Fleet | parc | never "flotte" |
| Policy | politique | never "stratégie" |
| Scope | portée | OAuth scopes: "portées" |
| Patch / update ring | correctif / anneau de mise à jour |  |
| Hold (of a version) | mise en attente | a patch that a ring holds is "retenu" |
| Scan / sweep | analyse / balayage | "balayage" only for the sweeps of the AI agents |
| Quote | devis | see the decisions for the owner |
| Acknowledge (an alert) | acquitter |  |
| Dismiss | ignorer (an alert, a finding, a suggestion); fermer (a notice, a banner) |  |
| Suppress (an alert) | suspendre | snooze: "mettre en sourdine" |
| Finding / evidence | constat / preuves |  |
| Schedule / scheduled | planification / planifié | never "programmé" |
| Baseline | référence |  |
| Remediation | correction | never "remédiation", "réhabilitation" |
| Override | dérogation | of a setting or a policy |
| Cooldown (of an alert or an agent) | délai de repos | not "recharge" |
| Heartbeat | signal de vie |  |
| Watchdog | watchdog | name of the Breeze service; left in English |
| Playbook | playbook | established loan word |
| Unattended (a run, an access) | sans surveillance |  |
| Shadow mode / act mode (AI agents) | mode Observation / mode Agir | the names of the modes in the agent's settings |
| Shadow (of a flow beside a job; of a model) | mode fantôme; modèle fantôme | another thing than the mode of an AI agent |
| Retention | conservation |  |
| Legal hold | conservation légale | a lawyer should confirm |
| Disaster recovery | reprise après sinistre |  |
| Bare metal | métal nu |  |
| Bucket (object storage) | bucket |  |
| Maintenance window | fenêtre de maintenance | never "plage" or "entretien" |
| Multi-boot | démarrage multiple |  |
| Installer | programme d'installation |  |
| Decommissioned | mis hors service |  |
| Approver device | appareil d'approbateur |  |
| Assign / assignee | attribuer / attribué à | a device and its site: "affecté à" |
| Remove / delete | retirer / supprimer |  |
| Permission | autorisation | never "permission" |
| Severity | gravité |  |
| Encrypted | chiffré | never "crypté" |
| Cloud / cloud-to-cloud | infonuagique / de nuage à nuage |  |
| Chat (with a person) / chat (with the AI) | clavardage / conversation |  |
| Help desk | centre d'assistance | the source software of an import: "outil d'assistance" |
| Upload / email | téléverser / courriel |  |
| Optional / needs attention / N/A | facultatif / attention requise / S. O. |  |
| Plan / trial / bundle | forfait / essai / lot | of a subscription; of a catalog item |
| Last seen | dernière activité (a device); dernière détection (a finding, a network asset) |  |
| Branding | image de marque |  |
| Framework (compliance) | cadre de référence |  |
| Canned response | réponse préfabriquée |  |

## English texts, or code, that should be changed
Nothing was changed for these.
- `alerts:alertsPage.bulkPast.*`: the participle follows "{{count}} alerts" and cannot agree in French.
- `alerts:alertsPage.failedBulkAction` and `security:pamPamRespondModal.errors.actionFailed`: the code inserts the raw English word of the action.
- `DeviceReliabilityPanel.tsx` passes a fixed English "in 30d"; `AddDeviceModal.tsx` adds the English words "up to N devices".
- `auth:recoveryCodes.downloadText`: a fixed date (2024-01-15) in place of a placeholder.
- `remote:fileManager.selectedCount` and `remote:deleteConfirmDialog.itemCount`: the page passes a count, the text has no `{{count}}`.
- `ai:orgsTab.wizard.afterConsent` and `ai:policyEditor.brandingDescription`: show an internal reference to a plan or a spec.
- `ai:wisp.welcome.body`: "Your first brief arrives each morning".
- `policies:configurationPolicies.featureTabs.*` (`scanHour`, `scanDayOfWeek`, `s3Prefix`, `gfsWeeklyDayOfWeek` and others): names from the code used as English texts.
- `policies:software.softwareVersionManager.released`, `.latest` and `sensitiveDataTab.workers`: the code puts the next word or number against the text without a space.
- `policies:software.builtinPackageDetail.readyToDeployMapped`: `{{suffix}}` is the English plural "s"; it needs `_one` and `_other`.
- `discovery:discoveryPage.schedule.weekly`: the day comes with a capital letter ("le Lundi").
- `settings:changePasswordForm.newPassword2`: the English text is a raw key name.
- `policies:…sensitiveDataTab.sSNsAddressesPhoneNumbers`: says SSN; in Canada the number is the SIN (numéro d'assurance sociale). It depends on what the detector finds.
- `remote:vncViewer.credentials.vncDescription`: the macOS menu path is in English; the French names must be checked on a Mac.
- `fleetDesign:page.designerSetup.status.disabled`: the French adds "au niveau du compte", which the English does not say. Left.

## Texts for a lawyer or an accountant
- Legal hold: `backup:deviceBackupTab.legalHold` and its neighbours, `policies:configurationPolicies.featureTabs.backupTab.legalHold*` ("conservation légale").
- `billing:autopay.fees.rules`: the surcharge rules of US states.
- `tickets:ticketApproval.held.*`: "passer en perte" for "write off"; the time is only marked as not charged.
- `billing:agreements.*`, `billing:contracts.*`: "entente" and "contrat", as TERMINOLOGY.md has them.
- `billing:quotes.editor.deviceSet.types.per_seat` and `billing:quotes.document.deviceSet.setSeats`: a "seat" here counts active users, so it says "utilisateur", as the contracts do.

## Private notes
- one private note for the orchestrator: `common.json`
- one private note for the orchestrator: `pages.json`
- one private note for the orchestrator: `devices.json`
- one private note for the orchestrator: `security.json`
- one private note for the orchestrator: `settings.json`
- one private note for the orchestrator: `integrations.json`
- one private note for the orchestrator: `ai.json`
- one private note for the orchestrator: `policies.json`
- one private note for the orchestrator: `aiOperator.json`
- one private note for the orchestrator: `quick.json`
- one private note for the orchestrator: `toolSources.json`

## Checks
- `npx vitest run` in `apps/web` on 230 of 230 files, on the last commit: 5,393 tests pass, 1 todo. They are the 212 test files that read the source from disk and every test file that mentions fr-CA, 18 more, which includes each test that quotes a changed text.
- `npx vitest run src/locales src/lib/i18n` on the last commit: 58 of 58 files, 1,352 tests pass.
- `pnpm pre-pr` on the last commit: 69 passed, 0 failed, 0 skipped.
- `git diff --stat` against the base: 43 files of `apps/web/src/locales/fr-CA` and the two test files. Each catalog file has the same number of lines as before; the keys and their order are the same.
- Placeholders and tags: 0 differences from the English among 44,096 texts. Plural forms: no key is missing and none is extra.
- Not run: the pages in a browser, end-to-end tests, the full web test suite.

## Decisions for the owner
1. **Quote: "devis" or "soumission"?** "Soumission" is very usual in Quebec; the catalog had "devis" in most places. Recommendation: keep "devis".
2. **Status: "statut" and "état".** Both stand for "status" (most labels: "Statut"). Recommendation: keep both; a change would touch hundreds of right texts.
3. **Space before `?`, `!` and `;`.** The catalog mixes both habits, and straight and curly apostrophes. Recommendation: one mechanical change of its own, by Canadian habit without a space.
4. **"Permission" became "autorisation" everywhere**, as in Microsoft's pages. Recommendation: accept.
5. **"Formulaires d'admission"** (ticket intake forms) sounds like a hospital. Left. Recommendation: "Formulaires de demande", with the menu and the pages together.
6. **AI workers**: "agents de travail" in the menu, "travailleurs IA" in texts. Left. Recommendation: decide the English name first.
7. **"Import" or "importation"** as a noun: both are used. Left. Recommendation: "importation".
8. **The vendor of a USB peripheral** is "fournisseur". Left. Recommendation: "fabricant", all at once.
9. **Still several translations.** 825 English labels of up to 40 characters have more than one French text and 113 have three or more (1,110 and 183 before). Those with most places were looked at one by one: nearly all differ by gender, number, or noun and verb; some are small differences in wording, all correct. Recommendation: leave them.

## Release note
The Canadian French texts of the web application were read as a whole: wrong meanings are corrected and one thing now has one name on every page.

## Pull request text
Title: `fix(web): Canadian French: one word for one thing, and no wrong meanings`

```
Refs #14905

The Canadian French catalog of the web application was translated in hundreds of separate changes and never read as a whole. This reads all 44,096 texts beside the English ones and corrects 5,255 of them in 43 files.

What changes
- Wrong meanings: a trial was a lawsuit ("Procès"), "Stable" a horse stable ("Écurie"), a score a music score ("Partition"), "Applying..." applying for a job ("En postulant..."), minutes the minutes of a meeting ("procès-verbaux").
- One thing, one name: "Needs attention" is "Attention requise" everywhere; device, policy, fleet, scan, permission, severity, cooldown, legal hold, installer and about forty more terms have one word each.
- Left-over English, grammar, agreement, and buttons that read as nouns.

What does not change
- No key, order, indentation or line break; no English text and no other language.
- Two tests: the fr-CA numbers in translationCoverage.test.ts (+13, words that are the same in French, such as "Site" and "Scripts"), and the fr-CA line of describeCron.test.ts that quotes two corrected texts.

Evidence
- 230 of 230 test files pass (5,393 tests, 1 todo): every web test that reads the source from disk and every one that mentions fr-CA.
- `pnpm pre-pr`: 69 passed, 0 failed, 0 skipped.
- `npx vitest run src/locales src/lib/i18n`: 58 of 58 files, 1,352 tests.
- Placeholders and tags: the same as in the English text for all 44,096 texts.
- The number of lines of each catalog file is the same as before.

Not verified
- The pages were not opened in a browser: a longer label could wrap or be cut off.
- No native speaker has read the result; legal and accounting terms need an expert.
- End-to-end tests were not run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
