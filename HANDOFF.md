# German texts of the web application: one word for one thing, no wrong meanings
## State
Finished: all 44,096 texts were read beside the English, 5010 were changed, the checks below ran on the final texts.

Branch: `fix/words-de-de`, made from `origin/fix/shared-parts-joined-22`. This branch holds the same commits plus this file. The base has got one commit since then; it changes one web test (`intentApprovals.test.ts`) and merges without a conflict.

How it was done: scripts counted the German words for each English term and the terms were decided first; four readers read every text beside its English and proposed; one more reader went through all proposals as a German technician (4 struck, 30 corrected); a script then replaced only the values.

## Changed texts per file

5010 of 44096 texts in 43 files.

| File | Changed | Texts |
| --- | ---: | ---: |
| `admin.json` | 155 | 1456 |
| `ai.json` | 68 | 1103 |
| `aiOperator.json` | 8 | 440 |
| `alerts.json` | 242 | 992 |
| `approvals.json` | 8 | 205 |
| `auth.json` | 5 | 386 |
| `backup.json` | 331 | 2120 |
| `billing.json` | 238 | 2537 |
| `callerVerification.json` | 0 | 20 |
| `callerVerificationTech.json` | 17 | 217 |
| `checklists.json` | 2 | 90 |
| `common.json` | 342 | 2829 |
| `contactResponsibilities.json` | 0 | 18 |
| `deliverables.json` | 3 | 243 |
| `deviceThreats.json` | 0 | 1 |
| `devices.json` | 466 | 5357 |
| `discovery.json` | 101 | 541 |
| `edrOverview.json` | 1 | 16 |
| `errors.json` | 6 | 127 |
| `factsOnedrive.json` | 0 | 25 |
| `factsSecurity.json` | 0 | 57 |
| `fleetDesign.json` | 10 | 182 |
| `flows.json` | 142 | 858 |
| `incidentsPage.json` | 0 | 1 |
| `integrations.json` | 300 | 1577 |
| `monitoring.json` | 84 | 790 |
| `networkAssets.json` | 4 | 106 |
| `organizations.json` | 23 | 721 |
| `pages.json` | 32 | 300 |
| `patches.json` | 133 | 809 |
| `peripherals.json` | 8 | 131 |
| `policies.json` | 326 | 3003 |
| `portal.json` | 3 | 65 |
| `quick.json` | 1 | 50 |
| `remote.json` | 126 | 933 |
| `reports.json` | 84 | 1117 |
| `restorePoints.json` | 4 | 33 |
| `scriptSchedule.json` | 1 | 29 |
| `scripts.json` | 94 | 1088 |
| `security.json` | 308 | 2686 |
| `settings.json` | 1063 | 8106 |
| `threatActions.json` | 3 | 34 |
| `threatDrawer.json` | 2 | 26 |
| `threatFilters.json` | 0 | 36 |
| `threatIncident.json` | 0 | 5 |
| `threatSources.json` | 0 | 19 |
| `threats.json` | 0 | 25 |
| `ticketImport.json` | 17 | 454 |
| `tickets.json` | 143 | 1043 |
| `toolSources.json` | 14 | 149 |
| `topology.json` | 41 | 679 |
| `trustCenter.json` | 1 | 6 |
| `vulnerabilities.json` | 50 | 255 |

## The 60 most important changes

| Key | English | Before | After | Why |
| --- | --- | --- | --- | --- |
| `settings:tdSynnexCatalogPanel.environment` | Environment | Umwelt | Umgebung | "Umwelt" is nature, not a system environment |
| `settings:organizationForm.actions.save` | Save organization | Organisation retten | Organisation speichern | "retten" is to rescue, not to save data |
| `settings:roleManager.loadingPermissions` | Loading permissions... | Ladeberechtigungen... | Berechtigungen werden geladen... | read as "charging permissions" |
| `settings:themingSettings.theming` | Theming | Thematisierung | Design | "Thematisierung" means bringing up a topic |
| `settings:partnerSettingsPage.inheritance.badge.locks` | Locks orgs | Sperrt Organisationen | Für Organisationen fest | read as if organizations were being locked out |
| `settings:ticketCategoriesPage.reorderFailedRetry` | Reorder failed. Retry. | Nachbestellung fehlgeschlagen. Wiederholen. | Neuanordnung fehlgeschlagen. Versuchen Sie es erneut. | "Nachbestellung" is a repeat purchase, not a new sort order |
| `settings:tdSynnexEcExpressPanel.onOrder` | On order | Auf Bestellung | Bestellt | "Auf Bestellung" means made to order; these units are already ordered |
| `settings:emailTemplates.variables.days_overdue` | Days overdue | Überfällige Tage | Tage überfällig | number of days since the due date, not "days that are overdue" |
| `settings:agentVersionPins.globalLatestVersion` | Global latest promoted ({{version}}) | Global zuletzt beworben ({{version}}) | Global neueste freigegebene ({{version}}) | "beworben" means advertised; the version was released |
| `settings:agentVersionPins.components.agent` | Agent target | Agentenziel | Zielversion des Agenten | "Agentenziel" is a goal; this is the version to install |
| `settings:ssoProviderForm.clientID` | Client ID | Kunden-ID | Client-ID | a client is an application here, not a customer |
| `settings:ssoProviderForm.leaveBlankToKeepExisting` | (leave blank to keep existing) | (Leer lassen, um vorhanden zu bleiben) | (leer lassen, um den vorhandenen Wert beizubehalten) | the old text said "leave empty in order to stay present" |
| `settings:aiAgentsPage.graduation.states.eligible` | Eligible | Berechtigt | Geeignet | "Berechtigt" means authorized; the operation is suitable |
| `settings:catalogItemEditorDrawer.overridePrice` | Override price | Preis überschreiben | Überschreibungspreis | a field for a price, not a command |
| `settings:brandingEditor.lightLogoPreview` | Light logo preview | Leichte Logo-Vorschau | Vorschau des hellen Logos | "leicht" is light in weight; here light as opposed to dark |
| `billing:invoiceDetail.paymentMethods.check` | Check | Überprüfen | Scheck | payment by cheque, the old text was the command "review" |
| `billing:contracts.shared.billingTiming.arrears` | In arrears | Im Rückstand | Nachträglich | billing afterwards, not a debt |
| `billing:quotes.workspace.tabs.editor` | Editor | Herausgeber | Editor | "Herausgeber" is a publisher |
| `billing:quotes.actions.sendError` | Could not send the proposal. | Der Vorschlag konnte nicht gesendet werden. | Das Angebot konnte nicht gesendet werden. | a proposal is an "Angebot"; "Vorschlag" is a suggestion |
| `billing:quotes.page.stats.outForSignature` | Out for signature | Zur Unterschrift bereit | Wartet auf Unterschrift | already sent and waiting, not ready to be sent |
| `billing:invoicesPage.dialog.assembleFromWork` | Assemble from work | Von der Arbeit zusammenbauen | Aus Arbeiten zusammenstellen | the old text meant "put together from the job" |
| `billing:orgBillingSettings.terms.paymentTermsDays` | Payment terms (days) | Zahlungsbedingungen (Tage) | Zahlungsziel (Tage) | the number of days is the "Zahlungsziel" |
| `billing:contracts.contractEditor.estimate.title` | Estimated this period | Geschätzter Zeitraum | Schätzung für diesen Zeitraum | the amount is estimated, not the period |
| `backup:sLAConfigDialog.targetScope` | Target Scope | Zielfernrohr | Zielbereich | "Zielfernrohr" is a rifle scope |
| `backup:backupJobList.stalled` | Stalled | Blockiert | Kein Fortschritt | no progress is not the same as blocked |
| `backup:recoveryBootstrapTab.signedAt` | Signed at: | Unterzeichnet bei: | Signiert am: | a time, not a place |
| `backup:dRPlanGroupCard.coreServices` | Core services | Kerndienstleistungen | Kerndienste | IT services, not services sold to customers |
| `devices:deviceEventLogViewer.actor` | Actor | Schauspieler | Akteur | "Schauspieler" is a stage actor |
| `devices:deviceFilesystemTab.estimatedRecovery` | Estimated Recovery | Geschätzte Erholung | Geschätzter Platzgewinn | "Erholung" is rest after work; here disk space gained |
| `devices:deviceInfoTab.timeToFull` | Time to Full | Zeit bis zur Vollendung | Zeit bis zur vollen Ladung | battery charge, not completion of a work |
| `devices:deviceCompare.noSharedSoftwareDetected` | No shared software detected. | Keine freigegebene Software erkannt. | Keine gemeinsame Software erkannt. | in common, not shared with somebody |
| `devices:devicePeripheralsTab.emptyPolicies` | No active peripheral policies. | Keine aktiven Randpolitiken. | Keine aktiven Peripherierichtlinien. | "Randpolitiken" is no German word |
| `devices:deviceReliabilityPanel.scoreBands.poor` | Poor | Arm | Schlecht | "Arm" means without money |
| `devices:deviceReliabilityPanel.showOffenders` | Show offending services & components | Zeigen Sie anstößige Dienste und Komponenten an | Störende Dienste und Komponenten anzeigen | "anstößig" means indecent |
| `devices:deviceIpHistoryTab.allAssignments` | All Assignments | Alle Aufgaben | Alle Zuweisungen | "Aufgaben" are tasks; here IP assignments |
| `common:longTail.time.TimesheetPage.rate` | Rate | Bewerten | Stundensatz | the old text was the command "rate this"; here an hourly rate |
| `common:longTail.incidents.IncidentsPage.status.contained` | contained | enthalten | eingedämmt | "enthalten" means included; the incident is contained |
| `common:longTail.oauth.ConsentForm.tenantPickerLabel` | Connect to which tenant? | Mit welchem Mieter verbinden? | Mit welchem Mandanten verbinden? | "Mieter" rents a flat; a tenant is a "Mandant" |
| `common:longTail.time.TimesheetPage.toasts.bulkUnapproved` | {{count}} unapproved | {{count}} nicht genehmigt | Genehmigung für {{count}} aufgehoben | the approval was withdrawn, not refused |
| `common:filters.value.watchdogStatus.failover` | Failover | Ausfallmodus | Failover | "Ausfallmodus" is a failure mode |
| `alerts:correlatedAlertGroups.avgNoiseCut` | Avg noise cut | Durchschnittlicher Lärmschutz | Durchschn. Rauschreduzierung | "Lärmschutz" is protection against loud sound |
| `alerts:notificationChannelForm.headers` | Headers | Überschriften | Header | HTTP headers, not headings |
| `alerts:notificationChannelsPage.leaveEmptyToMatchAllSeverities` | Leave empty to match all severities. | Lassen Sie das Feld leer, um allen Schweregraden gerecht zu werden. | Leer lassen, damit alle Schweregrade zutreffen. | the old text meant "to do justice to all severities" |
| `tickets:ticketFeed.system.collapsed_one` | {{count}} change. Show | {{count}} Wechselgeld. Zeigen | {{count}} Änderung. Zeigen | "Wechselgeld" is the coins you get back |
| `tickets:inboundReviewQueue.noSubject` | (no subject) | (kein Thema) | (kein Betreff) | a subject line, not a topic |
| `security:cisHardeningCisRemediationsTab.table.checkId` | Check ID | Ausweis prüfen | Prüfungs-ID | "Ausweis prüfen" means check the passport |
| `security:pamPamRuleModal.fields.pathGlob` | Path glob | Pfadglobus | Pfadmuster (Glob) | "Globus" is a model of the earth |
| `security:pamPamRuleModal.form.verdict` | Verdict | Urteil | Entscheidung | "Urteil" is a court ruling |
| `security:securityUserRiskPage.scoreImpact` | {{value}} impact | {{value}} Schlag | Auswirkung {{value}} | "Schlag" is a blow |
| `security:securityPasswordPolicyPage.fail` | Fail | Scheitern | Nicht bestanden | result of a check, not "to fail in life" |
| `security:pamPamOverviewTab.stats.activeElevations` | Active elevations | Aktive Erhebungen | Aktive Rechteerhöhungen | "Erhebungen" are surveys; here raised rights |
| `security:dnsSecurityDnsSecurityPoliciesTab.title` | Block / Allow policies | Richtlinien blockieren/zulassen | Sperr-/Zulassungsrichtlinien | a heading; the old text said that policies are blocked |
| `integrations:unifiIntegration.clients2` | Clients ( | Kunden ( | Clients ( | network clients, not customers |
| `integrations:securityIntegration.myS1Tenant` | My S1 Tenant | Mein S1-Mieter | Mein S1-Mandant | "Mieter" rents a flat |
| `integrations:unifiIntegration.devicesUpdated` | Devices updated this sync | Geräte haben diese Synchronisierung aktualisiert | Bei dieser Synchronisierung aktualisierte Geräte | the old text said that the devices updated the sync |
| `reports:analytics.analyticsPage.widgets.complianceGauge.policiesEvaluated` | {{count}} policies evaluated | {{count}} Policen ausgewertet | {{count}} Richtlinien ausgewertet | "Policen" are insurance contracts |
| `policies:configurationPolicies.featureTabs.patchTab.rebootGrace` | Reboot grace: | Gnade beim Neustart: | Karenzzeit für Neustart: | "Gnade" is mercy; here a grace period |
| `policies:software.complianceDashboard.updatePolicy` | Update Policy | Update-Richtlinie | Richtlinie aktualisieren | a button; the old text named an update policy |
| `discovery:networkBaselinesPanel.alertNames.rogue` | rogue | Schurke | nicht autorisiert | "Schurke" is a villain; here an unauthorized device |
| `vulnerabilities:vulnerabilityFleetPage.stats.kev.label` | KEV exposure | KEV Belichtung | KEV-Gefährdung | "Belichtung" is exposure in photography |

## Terms decided (rows for TERMINOLOGY.md)

| English concept | German | Context |
| --- | --- | --- |
| alert | Warnung | not Alarm, Warnmeldung; compounds Warnungsregel, Warnungsvorlage |
| acknowledge | bestätigen | |
| resolve (alert, ticket) | lösen / Gelöst | |
| dismiss | verwerfen / schließen | alert, finding, suggestion: verwerfen; notice, banner, dialog: schließen |
| needs attention | Erfordert Aufmerksamkeit | |
| approve, approval | genehmigen, Genehmigung | the page name "Aktionsfreigaben" stays; release, admit and share are "freigeben" |
| approver | Genehmiger | approver device: Genehmigergerät |
| backup | Sicherung | not in product names |
| job | Auftrag | |
| flow | Ablauf | |
| run (noun) | Ausführung | AI agent, patch run, sweep: Lauf (Agentenlauf) |
| run history | Ausführungsverlauf | |
| remediate | beheben, Behebung | |
| mitigate | entschärfen, Entschärft | |
| contained | Eingedämmt | |
| retire | stilllegen, Stillgelegt | an AI model that its vendor ends: Eingestellt |
| discovery | Erkennung | network discovery |
| tool | Tool | not Werkzeug |
| credentials | Anmeldedaten | |
| client ID, client secret | Client-ID, Client-Geheimnis | not Kunden-ID |
| domain | Domain / Domäne | internet, DNS, e-mail: Domain; Active Directory: Domäne |
| disk | Datenträger | the macOS permission keeps Apple's name "Festplattenvollzugriff" |
| vendor / supplier | Hersteller / Anbieter | |
| vendor updates | Herstellerupdates | |
| patch management | Patch-Management | |
| installer | Installationsprogramm | |
| audit log | Audit-Protokoll | |
| finding, evidence | Befund, Nachweis | |
| remote session, remote access | Remotesitzung, Remotezugriff | one word, as Microsoft writes it |
| software inventory, software policy | Softwareinventar, Softwarerichtlinie | one word |
| routing rule | Routingregel | "Weiterleitung" stays for redirects and forwarded mail |
| elevation (PAM) | Rechteerhöhung | |
| verdict (PAM) | Entscheidung | |
| caller verification | Anruferverifizierung | |
| authenticator app, authenticator code | Authenticator-App, Authenticator-Code | |
| endpoint protection | Endpoint-Schutz | |
| client AI | Kunden-KI | the AI of the MSP's customer |
| requester | anfragende Person | |
| assignee | Bearbeiter | |
| tag / label | Tag / Bezeichnung | |
| seat | Lizenzplatz | |
| proposal (billing) | Angebot | |
| compliance, compliant | Compliance, konform | |
| stale | Veraltet | |
| degraded | Beeinträchtigt | |
| cancelled | Abgebrochen | invoice, order: Storniert; contract: Gekündigt |
| account deletion request | Kontolöschantrag | |
| organization name | Organisationsname | |

Style: buttons, menu items, headings and placeholders are infinitives ("Gerät auswählen"); full sentences use "Sie"; "z. B." has a space.

## English texts that should be changed

Both languages were left as they are, or the German was written from what the code does.

- `remote:eventViewer.ranges.*`: "Last24 Hours", "Last7 Days" lack a space.
- `remote:processManager.killConfirm`: "Kill Confirm" is shown as the sentence that asks for confirmation.
- `remote:eventViewer.clearAll`: says "clear", but it clears the filters, not the events.
- `security:securityUserRiskPage.scoresEvidenceAndLabelsWillAppearHere`: "user-risk v0 producer" is internal wording.
- `security:pamPamRespondModal.errors.actionFailed`: inserts the raw words approve/deny in every language; it needs one key per decision.
- `security:pamPamOverviewTab.setup.step1AfterLink`: "feature link" is hard to understand.
- `ai:wisp.welcome.body`: "Your first brief arrives each morning" contradicts itself.
- `ai:orgsTab.wizard.afterConsent` ("Plan-4 decision 1") and `ai:policyEditor.brandingDescription` ("spec §…"): references to planning documents.
- `admin:admin.aiKillSwitch.impactNote`: "Killing the switch" means switching it.
- `settings:aiAgentsPage.catalog.tools.resolve_device_context`: "Resolve a device"; the tool marks an entry of the device context as resolved.
- `settings:scriptAuthoringPage.mcpCeiling.description`: "touch classes" and "lane" are hard to understand.
- `settings:partnerDefaults.maintenance*`: the field accepts only English day names, so the German example must show "Sun".
- `settings:ticketingSettingsTabs.timeTracking` and `.timeCapture`: two tabs with almost the same name; in German both read "Zeiterfassung".
- `billing:partnerBillingSettings.defaults.aiStyleHelp`: names a button "Polish with AI" that is called "Tidy with AI" elsewhere.
- `integrations:m365Integration.searchAllApplicationsFirst2` with `.pickAnExistingAppOrClick`: two full stops in a row; the sentences of this page are put together from fragments, which other languages cannot follow.
- `integrations:backupProviders.portalLabelHelp`: quotes "Managed cloud backup", a text that is fixed in English in the API.
- `policies:software.builtinPackageDetail.readyToDeployMapped` and `discovery:networkTopologyMap.canvasAriaWithDevices`: the plural is an English "s" that is inserted; they need `_one`/`_other` keys.

## For a lawyer or an accountant

Only grammar, wrong meanings and the decided terms were touched here.

- `settings:catalogItemEditorDrawer.taxableHint`, `.taxableBundleHint`; `integrations:accountingFees.help`: statements about tax.
- `billing:contracts.relatedNotice.*`, `billing:contracts.currency.dialog.*`: double billing and change of currency.
- `billing:agreements.signedPage.certifiedUnavailable`: "beglaubigte Kopie" sounds like a notary's certificate.
- `billing:quotes.actions.acceptOnBehalf.*`: acceptance in the name of the customer.
- `billing:quotes.detail.void.*`, `billing:invoiceDetail.void.*`: voiding and issuing again.
- `billing:autopay.fees.*`, `billing:autopay.achRisk`: surcharges, duties towards the acquirer, chargebacks.
- `integrations:stripePaymentsIntegration.reconciliationError`: "Zahlungsstornierungen" for payment reversals.

## Private notes

- one private note for the orchestrator: `settings.json`
- one private note for the orchestrator: `ai.json`
- one private note for the orchestrator: `admin.json`

## Checks

| Check | Result |
| --- | --- |
| Script over all 44,096 texts | 0 missing or extra keys, same order of keys, 0 placeholder or tag differences, 0 "du" forms, same number of lines in all files |
| `npx vitest run src/locales src/lib/i18n` with one more file | 60 of 60 files passed, 1,358 tests |
| All tests that read the source from disk (212 files), mention de-DE or quote a changed text, in one run that includes the line above | 346 of 346 files passed, 8,237 tests passed, 1 todo |
| `pnpm pre-pr` | 68 passed, 1 failed: the type check of `apps/api` was ended by the system for lack of memory |
| The same type check of `apps/api` alone, with a smaller heap (`--max-old-space-size=11500`) | passed (exit 0) |

22 test files that quote a German text were changed to the new text, and the de-DE numbers in `translationCoverage.test.ts`. No test was removed or skipped. One assertion is narrower: in `deviceRecordLanguage.test.tsx` the word "Desktop" left the list of forbidden English words, because it is the German name of that Windows folder.

## Decisions for the owner

Each was decided in the conservative way; nothing waits for an answer.

1. Backup: "Sicherung" everywhere. Many technicians say "Backup", but the files already used "Sicherung" most. Recommendation: keep.
2. The page "Aktionsfreigaben" keeps its name from TERMINOLOGY.md although approvals are "Genehmigungen". Recommendation: rename the page to "Aktionsgenehmigungen" together with the glossary.
3. "Genehmiger" and "Bearbeiter" stay in the masculine form, because they are short labels; "anfragende Person" stays for the requester. Recommendation: keep, unless the product gets a rule for neutral wording.
4. Workstation ("Arbeitsplatz" / "Arbeitsstation"), access point ("Zugangspunkt"), log level ("Stufe" / "Ebene"), plural of agent ("Agents" / "Agenten"), consent ("Zustimmung" / "Einwilligung"), inherit ("erben" / "übernehmen"), rate ("Tarif" / "Satz") and rollout ("Rollout" / "Bereitstellung") still have two words, because neither is wrong and the sources do not settle it. Recommendation: Arbeitsstation, Access Point, Stufe, Agents, Zustimmung (Einwilligung only for privacy), übernehmen, Satz, Bereitstellung.
5. Two tabs of the ticket settings are both called "Zeiterfassung" (see the English list). Recommendation: give the English tabs clearly different names first.
6. Sweep, Baseline and Playbook stay English as established words; "early access" stays "früher Zugriff", because a test asks for a German wording. Recommendation: keep.
7. The duplicate limits for de-DE in `translationCoverage.test.ts` were set to the measured values: some words are now the same as in English on purpose (Client-ID, Tool, Failover, Domain). Files with fewer equal texts got a lower number, so later English copies are noticed sooner.

## Release note

The German texts of the web application now use the same word for the same thing much more consistently, and wrong translations were corrected.

## Pull request text

Title: `fix(web): German texts use one word for each thing and no wrong meanings`

```
Refs #14905

## What changes

- 5010 of 44096 German texts in 43 files. Only values changed: no key was added, removed, renamed or moved, and each file has the same number of lines as before.
- Wrong meanings are corrected, for example "Organisation retten" for "Save organization", "Zielfernrohr" for "Target Scope" and "Wechselgeld" for "change".
- One thing has one name: alert is Warnung, approval is Genehmigung, backup is Sicherung, job is Auftrag, run is Ausführung, discovery is Erkennung. The full list is in the handoff, as rows for TERMINOLOGY.md.
- English and half-translated texts, grammar, plural forms and the form of address (Sie) are corrected.
- The de-DE limits in translationCoverage.test.ts are set to the measured values. Tests that quote a German text have the new text.

## Evidence

- 346 test files were run (everything that reads the source from disk, mentions de-DE or quotes a changed text): 346 passed, 8,237 tests.
- pnpm pre-pr: 68 of 69 checks passed. The type check of apps/api ran out of memory there; run alone with a smaller heap it passed.
- A script compared all texts with the English: no placeholder or tag differs, no key is missing.

## Not verified

- No page was opened in a browser, so the width of the new labels in narrow columns and buttons was not checked.
- No person who works as a German technician has read the texts.
- The wording about taxes, contracts and payments needs a specialist; the list is in the handoff.
- The German names that Apple shows for macOS permissions were not checked on a Mac.
- The other languages were not read.
- A few terms still have two German words (workstation, log level, consent, rollout and some more); they wait for a decision and are listed in the handoff.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
