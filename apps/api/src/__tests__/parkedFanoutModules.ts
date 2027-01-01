/**
 * The execution-side classification of parkedFanout.contract.test.ts: modules
 * that select target devices or orgs for background work and must carry a
 * parked-device predicate, with the number of guard sites pinned per file.
 *
 * Kept in its own (non-test) module so the holding-org visibility contract
 * (unassignedPoolVisibility.contract.test.ts) can skip exactly these files —
 * execution sites keep their Quick Support exclusion plus the parked
 * predicate and never switch to the visibility list.
 */
/** Target selection for background work: must reference a parked-device predicate. */
export const FANOUT_MODULES: Record<string, { guards: number; reason: string }> = {
  'services/psaAlertTicketing/workerStorage.ts': { guards: 1, reason: 'new creates exclude holding organizations; existing remote tickets still reconcile on their pinned connection' },
  'services/partnerGroupEvaluation.ts': { guards: 2, reason: 'system-context evaluator: partner organization discovery and per-org eligibility exclude holding organizations' },
  // --- shared resolvers -----------------------------------------------------
  'services/postureEvidence.ts': { guards: 1, reason: 'posture evidence device population (report + trust page)' },
  'services/partnerFanoutOrgs.ts': { guards: 1, reason: 'the live partner-org predicate shared by the scheduled AI agent sweep fan-out (jobs/aiAgentSweepScheduler.ts loadPartnerOrgIds, also partner-wide flow schedules) and the partner-wide flow event trigger (#5219): holding org and Quick Support out' },
  'services/flows/builtins/fleetTargets.ts': { guards: 1, reason: "run-org target resolution of the flow fleet steps (#5221 W06): the typed fleetFilter selector (#12418) selects devices itself over deviceStats fleetConditions, which carries notParkedDeviceCondition, plus the explicit guard pinned here; target/condition selectors go through automationRuntime's resolveAutomationTargetsDetailed (its own entry), and the id re-read only narrows" },
  'services/softwareRemoval/scope.ts': { guards: 1, reason: 'removal targets (#8959 W3a): devices that report a title, in the caller\'s organizations, for the preview and the confirmed removal; ephemeral and parked devices left out' },
  'services/externalDeviceMatching/candidates.ts': { guards: 1, reason: 'candidate devices for external vendor endpoint matching carry the parked-device predicate' },
  'services/featureConfigResolver.ts': { guards: 7, reason: 'per-device config resolution, partner-wide assignment fan-out, backup and scan device sets, batched security_agents winner walk (no partner-level assignment for a parked device); the batched backup legal-hold lookup gives a parked device no partner-wide hold' },
  'services/configurationPolicy.ts': { guards: 1, reason: 'effective configuration for a device (no partner-level assignment for a parked device)' },
  'services/policyEvaluationService.ts': { guards: 3, reason: 'policy scope and assignment-target device resolution' },
  'services/monitors/monitorResolver.ts': { guards: 1, reason: 'monitor assignments resolved for a device' },
  'services/configPolicyAssignmentDevices.ts': { guards: 2, reason: 'shared patch assignment expansion for the patch scheduler and update rings (#8442): partner-level fan-out leaves the holding org out; the update-ring partner clamp leaves it out of every subset level' },
  'services/networkExecutorSelection.ts': { guards: 1, reason: 'network monitor executor candidates' },
  'services/automationRuntime.ts': { guards: 2, reason: 'automation owner orgs and target devices' },
  'services/executionGroupMemberRows.ts': { guards: 1, reason: "the shared execution member reader's rows (#13824): a reviewed group's admitted devices in effect leave the holding org out; stored members are read as the callers read them, each caller classified here on its own" },
  'services/partnerGroupTargets.ts': { guards: 2, reason: "a partner group as an execution target (a partner-wide automation's groups target, a partner user's script run): the partner's owner organizations leave Quick Support and the holding org out, and stored members carry the parked-device predicate" },
  'services/deviceListQuery/scope.ts': { guards: 1, reason: 'POST /devices/query (#13852): the device list scope keeps Quick Support and parked devices out of every page, total and (later) select-all-matching resolution' },
  'services/automationWebhookContext.ts': { guards: 1, reason: 'partner-wide automation webhook: owner-context org allowlist the run targets' },
  // --- workers and schedulers ---------------------------------------------
  'jobs/alertWorker.ts': { guards: 2, reason: 'scheduled alert rule evaluation over orgs and devices, filtered through alertSweepEligibility' },
  'services/alertSweepScope.ts': { guards: 2, reason: 'backup monitors of devices that are not online (#13899): org and device filtered through alertSweepEligibility; the chunk read of the per-minute sweep (#13616) only narrows the ids that sweep selected' },
  'services/monitors/networkCheckAlertSweep.ts': { guards: 2, reason: 'network-check alert sweep org enumeration' },
  'services/alertSweepEligibility.ts': { guards: 9, reason: 'the one alert evaluation eligibility definition (live org, not Quick Support, not the holding org, not ephemeral): SQL conditions for the sweeps, row predicates for the per-org gates and the run-time re-check of one queued device; counts its four helper declarations, their internal calls and the holding-org predicates they carry' },
  'services/monitors/diskRunway/orgSweep.ts': { guards: 2, reason: 'disk runway nightly alert sweep (#13090): org eligibility leaves Quick Support and the holding org out, and candidate devices exclude parked and ephemeral devices' },
  'jobs/monitorWorker.ts': { guards: 1, reason: 'partner-wide network monitor org fan-out' },
  'jobs/monitorScriptWorker.ts': { guards: 2, reason: 'partner-wide script monitor org and device fan-out' },
  'jobs/automationWorker.ts': { guards: 2, reason: 'automation assignment devices and event triggers' },
  'jobs/backupSeedMonitor.ts': { guards: 1, reason: 'open series sweep for continuation and stall detection' },
  'services/backupSeedContinuation.ts': { guards: 2, reason: 'selection eligibility rechecked under lock before a seed slice starts, and read without it for the "Run all" preview' },
  'jobs/backupWorker.ts': { guards: 3, reason: 'scheduled backup org enumeration and dispatch' },
  'jobs/backupCatchUp.ts': { guards: 1, reason: 'per-tick sweep of connected devices with a backup waiting for them (#11013)' },
  'jobs/cisJobs.ts': { guards: 1, reason: 'scheduled CIS scan targets' },
  'jobs/securityScanJobs.ts': { guards: 1, reason: 'scheduled security scans' },
  'services/securityScanSweepTargets.ts': { guards: 1, reason: 'IOC sweep target selection' },
  'jobs/securityScanSweepPump.ts': { guards: 1, reason: 'IOC sweep pump admission (online, unparked devices)' },
  'jobs/sensitiveDataJobs.ts': { guards: 2, reason: 'scheduled sensitive-data scans' },
  'jobs/auditBaselineJobs.ts': { guards: 4, reason: 'audit policy collection' },
  'services/auditBaselineService.ts': { guards: 1, reason: 'default audit baseline seeding over orgs' },
  'jobs/maintenanceRebootWorker.ts': { guards: 1, reason: 'maintenance reboot candidates' },
  'services/patchCompliance/store.ts': { guards: 1, reason: 'patch compliance rows (#15191): Quick Support and parked devices get none, so the worker never judges them' },
  'jobs/oemUpdatesWorker.ts': { guards: 1, reason: 'vendor update not-returned monitor over armed status rows' },
  'services/oemUpdates/candidates.ts': { guards: 1, reason: 'due-device selection for scheduled vendor update runs' },
  'services/oemUpdates/rebootSweep.ts': { guards: 1, reason: 'overnight reboots owed by scheduled vendor update runs' },
  'services/oemUpdates/laneDelivery.ts': { guards: 1, reason: 'which update classes a vendor lane delivers on a device: a parked device has none, so its patch jobs are unchanged' },
  'services/oemUpdates/releaseSweep.ts': { guards: 1, reason: 'vendor schedule releases for devices with no enabled lane' },
  'services/oemUpdates/overdueSweep.ts': { guards: 1, reason: 'devices that are overdue for a vendor update run or restart, for their alerts' },
  'services/oemUpdates/policySideStore.ts': { guards: 1, reason: 'the per-device vendor update policy side the fleet view counts from (#11242): every fleet device, the holding org left out' },
  'services/oemUpdates/resolver.ts': { guards: 1, reason: 'vendor updates link resolution for a device set (no partner-level assignment for a parked device)' },
  'services/oemUpdates/observe.ts': { guards: 2, reason: 'the read-only vendor observation seam refuses a parked device with its own code, and its weekly canary sweep leaves parked devices out' },
  'services/oemUpdates/dispatch.ts': { guards: 2, reason: 'the one seam that queues a vendor update run or release refuses a parked device with its own code' },
  'jobs/softwareRemediationWorker.ts': { guards: 2, reason: 'software remediation per device' },
  'jobs/softwareComplianceWorker.ts': { guards: 1, reason: 'software policy compliance checks' },
  'jobs/peripheralJobs.ts': { guards: 3, reason: 'peripheral policy distribution and reconciliation' },
  'jobs/discoveryWorker.ts': { guards: 1, reason: 'discovery scan executor selection (requested-agent lookup)' },
  'jobs/discoveryAgentSelection.ts': { guards: 2, reason: 'discovery agent selection: site candidates and the pinned-agent lookup (#7969)' },
  'services/learnedNetworks/eligibility.ts': { guards: 3, reason: 'guarded discovery agent eligibility, the per-agent explanation and the no-agent reason' },
  'jobs/snmpWorker.ts': { guards: 1, reason: 'SNMP poll executor selection' },
  'services/wisp/wake.ts': { guards: 1, reason: 'Wisp wake coordinator (#9917): live partner orgs a grant\'s floor tick / onboarding / event fan-out may assess (Quick Support and holding org out)' },
  'services/aiAgents/patchPlan.ts': { guards: 1, reason: 'AI patch-plan evidence devices' },
  'services/aiAgents/sweepFindings.ts': { guards: 1, reason: 'AI sweep finding devices' },
  'jobs/fleetFindings.ts': { guards: 1, reason: 'fleet findings org scan' },
  'services/fleetFindings/producers.ts': { guards: 3, reason: 'fleet finding eligible devices' },
  'jobs/securityPostureWorker.ts': { guards: 1, reason: 'security posture org scan' },
  'jobs/metricRollups.ts': { guards: 1, reason: 'metric rollup org scan' },
  'jobs/metricAnomalies.ts': { guards: 1, reason: 'metric anomaly org scan' },
  'jobs/reliabilityWorker.ts': { guards: 1, reason: 'reliability org scan' },
  'services/volumeForecastRun.ts': { guards: 1, reason: 'nightly volume forecast: parked and Quick Support devices get no stored forecast (cleared)' },
  'services/warrantySync.ts': { guards: 2, reason: 'warranty vendor lookups' },
  'services/warrantyAlertEvaluator.ts': { guards: 1, reason: 'warranty alerts' },
  'services/dnsThreatAlerts.ts': { guards: 1, reason: 'DNS threat alerts' },
  'services/offlineEffectsStore.ts': { guards: 2, reason: 'offline event and offline alert plan (no alerts, notifications or tickets for parked devices)' },
  // --- AI tools (model-visible device and org lookups) ----------------------
  'services/aiToolsDevice.ts': { guards: 1, reason: 'the tag vocabulary (query_devices reads through deviceListReachConditions, aiToolsSiteScope.ts)' },
  'services/aiToolsSiteScope.ts': { guards: 1, reason: 'deviceListReachConditions: the query_devices list reach, shared with the Wisp standing state offline count (#11677)' },
  'services/aiToolsOrgs.ts': { guards: 2, reason: 'organization and site listings' },
  'services/aiToolsAgentMgmt.ts': { guards: 2, reason: 'device verifier and agent-version rollup' },
  'services/aiToolsPeripherals.ts': { guards: 1, reason: 'partner-wide peripheral policy fan-out' },
  'services/aiToolsAuditBaselines.ts': { guards: 2, reason: 'audit-baseline compliance (visible devices) and apply-request targets (W11, #6781)' },
  'services/timeSync/fleet.ts': { guards: 1, reason: 'fleet time report and list_time_sync_issues AI device lookup' },
  // --- org administration -----------------------------------------------------
  'services/orgImport/index.ts': { guards: 1, reason: 'org import never name-matches the holding org' },
  // --- examined device readers (jobs, services, ee) ---
  'jobs/pamActuationWorker.ts': { guards: 1, reason: 'refuses privileged actuation for a parked device' },
  'services/aiTools.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsAudit.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsBackup.ts': { guards: 5, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsBackupVm.ts': { guards: 2, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsCisBenchmark.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsDiagnosticAccess.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsFilesystem.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsNetwork.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsPam.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsPerformance.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsPlaybooks.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsRemote.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsScripts.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsSecurity.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/aiToolsVault.ts': { guards: 4, reason: 'device lookup carries the parked-device predicate' },
  'services/backupProviders/alerts.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/backupProviders/deviceMatching.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/commandDispatch.ts': { guards: 1, reason: '1 guarded site: the narrowed (parked) batch claim reads the org type and cancels refused rows. The single-row push claim hands the org type to partitionClaimable (commandClaimEligibility.ts), which carries the parked cancel for both legs and is pinned by parkedCommandDelivery.contract.test.ts' },
  'services/commandQueue.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/dispatchDeviceCommand.ts': { guards: 1, reason: '1 guarded site: prepareDeviceCommand checks isParkedDevice before persisting a command' },
  'services/securityAgents/coverageReconcileRun.ts': { guards: 2, reason: 'security agent coverage fan-out (#6960 W03): partner and org lists leave the holding org out' },
  'services/edrProviders/alerts.ts': { guards: 2, reason: 'Phase 4 detection and endpoint-health alerts leave the holding org out (#8166)' },
  'services/edrProviders/deviceMatching.ts': { guards: 1, reason: 'stale-link validation drops links to parked devices; candidates come from externalDeviceMatching/candidates.ts' },
  'services/monitors/conversion/convert.ts': { guards: 2, reason: 'device lookup carries the parked-device predicate' },
  'services/monitors/conversion/legacyBaseline.ts': { guards: 2, reason: 'device lookup carries the parked-device predicate' },
  'services/peripheralPolicyState.ts': { guards: 1, reason: '1 guarded site' },
  'services/scriptDispatch.ts': { guards: 1, reason: '1 guarded site' },
  'services/subjectAlertOutbox.ts': { guards: 1, reason: 'device lookup carries the parked-device predicate' },
  'services/unifi/unifiCollectorService.ts': { guards: 1, reason: '1 guarded site' },
  'services/wakeOnLan.ts': { guards: 2, reason: '2 guarded sites' },
  // #14129: broken installs (apps a winget update left missing).
  'jobs/brokenInstallSweep.ts': { guards: 2, reason: 'the broken-install sweep queues verify_packages for devices with an open record or an unsettled install; both selectors leave parked devices out' },
  'services/patchOutcomes/alerts.ts': { guards: 2, reason: '"App missing after update": the deferred-alert pass leaves parked devices out, and the raise of one record skips any device alert evaluation does not run on (parked, Quick Support, org not active)' },
};

// services/wakeAttempts.ts is ledger-only: it neither reads devices nor selects
// work, so parkedFanout.contract.test.ts does not discover it. dispatchWake
// (classified above) gates both target and relay before opening an attempt;
// result ingestion only updates an existing pending row in the caller context.

/** These lookups follow an existing backup command or job and never choose work. */
export const SEED_EXEMPT_MODULES = {
  'services/backupStartup.ts': 'agent startup checks the authenticated install for previously dispatched work on its own device',
  'services/backupProgressiveSeedingFlag.ts': 'delivery rechecks helper capability for the exact queued job and device under the command delivery gate',
  'services/backupSeedBlock.ts': 'dispatch reads the helper version for one in-flight job on the device already checked by backupWorker, then validates its base',
  'services/backupAutoSlice.ts': 'publication checks the one device already bound to the backup result and selects no work targets',
  'services/backupSeedPromotion.ts': 'publication reads the result device version for the selection lock, and settlement follows one series pending snapshot',
};
