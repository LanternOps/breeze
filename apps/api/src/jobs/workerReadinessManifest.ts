import type { BreezeRole } from '../config/env';
import type { WorkerReadinessRegistry } from '../services/workerReadinessRegistry';
import { selectWorkers } from '../services/workerRegistry';

export type ConsumerRequirementRule =
  | 'redis'                   // required whenever Redis is available
  | 'abuse_or_partner_trust_enabled' // shared abuse/partner-trust consumer
  | 'audit_chain_verify_enabled' // audit verification kill switch
  | 'event_dispatch_enabled'  // D3a: eventDispatch (EVENT_DISPATCH_MODE !== 'off')
  | 'ai_agents_enabled'       // D3a: aiAgentRunner (AI_AGENTS_ENABLED)
  | 'sending_domains_configured'; // W03: sendingDomainsWorker (EMAIL_DOMAINS_PROVIDER set)

export type WorkerInitializerClassification =
  | {
      kind: 'consumers';
      initializer: string;
      consumers: readonly string[];
      requiredWhen: ConsumerRequirementRule;
      /** D3a: declared (expect(name, false)) and attached, never required, never disabled. Subset of `consumers`. */
      optionalConsumers?: readonly string[];
    }
  | {
      kind: 'non_consumer';
      initializer:
        | 'psaTicketingReconciler'
        | 'desktopSessionOrphanRecovery'
        | 'oauthRevocationRetryWorker'
        | 'topologyOutboxWorker'
        | 'topologyReconcileWorker'
        | 'topologyCollectionRetentionWorker'
        | 'topologyTemplateApplyWorker'
        | 'topologyDiagnosticWorker'
        | 'topologyDiagnosticSweeper'
        | 'topologyMonitoringWorker'
        | 'topologyTelemetryMaintenance'
        | 'topologyPresenceWorker'
        | 'patchComplianceWorker'
        | 'incidentCorrelationWorker'
        | 'incidentTimelineEnricher'
        | 'incidentSlaMonitor'
        // W10 (#11387): boot-time Redis cleanup of retired queues; no Worker.
        | 'retiredQueueCleanup';
    };

const consumers = (
  initializer: string,
  names: readonly string[] = [initializer],
  requiredWhen: ConsumerRequirementRule = 'redis',
): WorkerInitializerClassification => ({
  kind: 'consumers',
  initializer,
  consumers: names,
  requiredWhen,
});

export const WORKER_READINESS_MANIFEST: readonly WorkerInitializerClassification[] = [
  consumers('psaTicketingWorker'),
  { kind: 'non_consumer', initializer: 'psaTicketingReconciler' },
  consumers('alertWorkers', ['alertWorker']),
  consumers('monitorConversionPreviewWorker'),
  consumers('alertCorrelationWorker'),
  consumers('metricRollupsWorker'),
  consumers('metricRollupMaintenance'),
  consumers('metricAnomaliesWorker'),
  consumers('fleetFindingsWorker'),
  consumers('fleetRemediationDispatchWorker'),
  consumers('mlOutputRetention'),
  consumers('aiToolOutputRetention'),
  consumers('aiTranscriptRetention'),
  consumers('aiTranscriptSweeper'),
  consumers('offlineDetector'),
  consumers('notificationDispatcher'),
  // #5306 — daily MFA enrolment grace notices. Plain Redis-required consumer:
  // it constructs and attaches unconditionally wherever it is placed.
  consumers('mfaEnrollmentNoticeWorker'),
  consumers('webhookDelivery', ['webhookDeliveryWorker']),
  consumers('policyEvaluationWorker'),
  consumers('softwareComplianceWorker'),
  consumers('softwareRemediationWorker'),
  // D3a (spec section 4, C1): main's initializeAiAgentRunner returns before
  // constructing/attaching when BREEZE_AI_AGENTS_ENABLED is off (default).
  // socket-owner placement — a plain-required row would pin every api/all
  // process not-ready on the default configuration.
  consumers('aiAgentRunner', ['aiAgentRunner'], 'ai_agents_enabled'),
  consumers('auditBaselineJobs'),
  consumers('cisJobs'),
  consumers('automationWorker'),
  consumers('securityPostureWorker'),
  consumers('trustPageSnapshotWorker'),
  consumers('reliabilityWorker'),
  consumers('userRiskWorker'),
  consumers('abuseSignalsWorker', ['abuseSignalsWorker'], 'abuse_or_partner_trust_enabled'),
  consumers('userRiskRetention'),
  consumers('backupVerificationJobs', ['backupVerificationWorker']),
  consumers('eventLogRetention'),
  consumers('hardwareHealthRetention'),
  consumers('timeSyncRetention'),
  consumers('logCorrelationWorker'),
  consumers('agentLogRetention'),
  // One Worker, no flag gate; attaches under 'helperScreenshotRetention',
  // which differs from its registry key.
  consumers('helperScreenshotRetentionWorker', ['helperScreenshotRetention']),
  consumers('endpointMessageRetention'),
  consumers('brokenInstallSweep'),
  // #14135: a plain Redis-required consumer. PATCH_ADVISORY_AGGREGATION_ENABLED=false removes its
  // schedule, but the Worker is still created, so it is not flag-gated.
  consumers('patchAdvisoryAggregator'),
  // #14137: a plain Redis-required consumer. Its schedule exists only while the feed is enabled and
  // configured, but the Worker is created either way (a forced sync uses the same queue).
  consumers('patchAdvisoryFeedSync'),
  consumers('ipHistoryRetention'),
  consumers('deviceVolumeUsageRetention'),
  // A plain Redis-required consumer, no flag gate (disk space over time W03a).
  consumers('volumeForecast'),
  consumers('reliabilityRetention'),
  consumers('processSampleRetention'),
  consumers('deviceMetricsRetention'),
  consumers('m365SyncRetention'),
  consumers('serviceProcessCheckRetention'),
  consumers('changeLogRetention'),
  // Disk Cleanup v2 W03. Plain Redis-required consumer: it constructs and
  // attaches unconditionally wherever it is placed, with no feature flag.
  consumers('filesystemCleanupRunRetention'),
  // #8581. Plain Redis-required consumer, no feature flag.
  consumers('restorePointAttemptRetention'),
  consumers('wakeAttemptSweep'),
  consumers('wakeAttemptRetention'),
  consumers('helperPrincipalTokenRetention'),
  // #9128. Plain Redis-required consumer, no feature flag.
  consumers('webhookDeliveryRetention'),
  // #10019/#10020. Plain Redis-required consumer, no feature flag.
  consumers('dnsSecurityRetention'),
  consumers('oauthCleanup'),
  consumers('stripeAccountCacheRefresh'),
  consumers('exchangeRateSync'),
  { kind: 'non_consumer', initializer: 'oauthRevocationRetryWorker' },
  consumers('mtlsCertificateRevocationWorker'),
  consumers('authEmailWorker'),
  consumers('quoteSendWorker'),
  consumers('enrollmentKeyCleanup'),
  consumers('migrationWindowSweep'),
  consumers('ticketImportWorker'),
  consumers('partnerApiIdempotencyRetention'),
  consumers('provisionCredentialHandleSweep'),
  consumers('quickSupportReaper'),
  consumers('wispGrantReconciler'),
  consumers('softwareUploadSessionCleanup'),
  consumers('softwareRemediationRequestCleanup'),
  consumers('auditRetention'),
  consumers('pamEvidenceRetention'),
  consumers('auditChainVerify', ['auditChainVerify'], 'audit_chain_verify_enabled'),
  consumers('auditChainAnchor'),
  consumers('tenantErasure'),
  consumers('desktopSessionFinalization', ['desktopSessionFinalizationWorker']),
  { kind: 'non_consumer', initializer: 'desktopSessionOrphanRecovery' },
  consumers('playbookRetention'),
  consumers('discoveryWorker'),
  // Database-backed interval repair; no BullMQ consumer to declare.
  { kind: 'non_consumer', initializer: 'topologyOutboxWorker' },
  { kind: 'non_consumer', initializer: 'topologyReconcileWorker' },
  { kind: 'non_consumer', initializer: 'topologyCollectionRetentionWorker' },
  { kind: 'non_consumer', initializer: 'topologyTemplateApplyWorker' },
  { kind: 'non_consumer', initializer: 'topologyDiagnosticWorker' },
  { kind: 'non_consumer', initializer: 'topologyDiagnosticSweeper' },
  { kind: 'non_consumer', initializer: 'topologyMonitoringWorker' },
  { kind: 'non_consumer', initializer: 'topologyTelemetryMaintenance' },
  { kind: 'non_consumer', initializer: 'topologyPresenceWorker' },
  { kind: 'non_consumer', initializer: 'patchComplianceWorker' },
  consumers('networkBaselineWorker'),
  consumers('snmpWorker'),
  consumers('monitorWorker'),
  consumers('monitorScriptWorker'),
  consumers('unifiWorker'),
  consumers('unifiTelemetryWorker'),
  consumers('snmpRetention'),
  consumers('patchComplianceReportWorker'),
  consumers('patchReportRetention'),
  consumers('reportScheduleWorker'),
  consumers('cveEnrichmentWorker'),
  consumers('wingetIndexSyncWorker'),
  consumers('vulnerabilityJobs', ['vulnerabilityJobs', 'vulnerabilityMaintenance']),
  consumers('dnsSyncWorker'),
  consumers('s1SyncWorker'),
  consumers('huntressSyncWorker'),
  consumers('backupProviderSyncWorker'),
  consumers('edrProviderSyncWorker'),
  // #6960 W03 — security agent coverage reconciliation; one Worker, no flag gate.
  consumers('securityAgentCoverageWorker'),
  // The Worker is constructed unconditionally and attached unconditionally;
  // M365_TENANT_SYNC_ENABLED gates the TICK registration and the processor
  // body, not the construction. A flag-gated construction would need its own
  // ConsumerRequirementRule and would leave every api/all process not-ready on
  // the default configuration.
  consumers('m365SyncWorker'),
  consumers('pax8SyncWorker'),
  consumers('aiModelDiscoveryWorker'),
  consumers('imageCurrencyWorker'),
  consumers('tdSynnexSftpSyncWorker'),
  consumers('logForwardingWorker'),
  consumers('patchJobWorker', ['patchJobWorker', 'patchJobDeviceWorker']),
  consumers('patchSchedulerWorker'),
  consumers('maintenanceRebootWorker'),
  consumers('oemUpdatesWorker'),
  consumers('backupWorker'),
  consumers('backupSnapshotCleanupWorker'),
  consumers('backupSnapshotFileIndexWorker'),
  consumers('backupSnapshotAttestationWorker'),
  consumers('backupWriteSessionJanitor'),
  consumers('sensitiveDataWorker'),
  consumers('securityScanWorker'),
  consumers('peripheralJobs', ['peripheralAnomalyWorker', 'peripheralPolicyDistributionWorker']),
  consumers('c2cBackupWorker'),
  consumers('backupSlaWorker'),
  consumers('backupSeedMonitor'),
  consumers('drExecutionWorker'),
  consumers('recoveryMediaWorker'),
  consumers('warrantyWorker'),
  consumers('ssoDomainRecheckWorker'),
  consumers('portalDomainRecheckWorker'),
  { kind: 'non_consumer', initializer: 'incidentCorrelationWorker' },
  { kind: 'non_consumer', initializer: 'incidentTimelineEnricher' },
  { kind: 'non_consumer', initializer: 'incidentSlaMonitor' },
  consumers('staleCommandReaper'),
  consumers('softwareDeploymentScheduler'),
  consumers('pamJobs', ['pamExpiryEnforcerWorker', 'pamStaleRequestWorker']),
  consumers('approvalExpiryReaper'),
  consumers('networkIsolationSweeper'),
  consumers('workspaceReaper'),
  consumers('offboardingDrainReaper'),
  consumers('intentOutboxPublisher'),
  consumers('aiOperatorTaskOutboxPublisher'),
  // #5205 W06 (#5211). The string must match the one passed to
  // `attachWorkerObservability` in jobs/aiOperatorTaskWorker.ts exactly —
  // `workerReadinessCoverage.test.ts` AST-scans every `new Worker(...)` site
  // and diffs the two lists for an exact set match.
  consumers('aiOperatorTaskWorker'),
  consumers('intentExpiryReaper'),
  consumers('intentReleaseWorker'),
  consumers('stripeReconcileSweep'),
  consumers('stripeSessionRevocationSweep'),
  consumers('quoteExpiryReaper'),
  consumers('agreementRequestExpiryReaper'),
  // Portal registration W10: removes retired queues' repeat keys at boot (no consumer).
  { kind: 'non_consumer', initializer: 'retiredQueueCleanup' },
  // Portal registration W8: directory deprovisioning (apply-run, Google pass, recover).
  consumers('portalDirectoryWorker'),
  // #9075 W4a: automatic agreement-request reminders.
  consumers('agreementRequestAutoReminder'),
  consumers('suppressionExpiryReaper'),
  consumers('ticketNotifyWorker'),
  // Caller verification (#6354 W01) — post-commit effects publisher; one
  // consumer named for its initializer, Redis-required like its neighbours.
  consumers('callerVerificationPublisher'),
  // W02: workstation decision repair (terminal results + late rejections).
  consumers('callerVerificationReconciliation'),
  consumers('ticketSlaWorker'),
  // #8973 W4: business-calendar holiday recompute (one-shot jobs).
  consumers('businessCalendarRecomputeWorker'),
  consumers('inboundEmailWorker'),
  consumers('gmailMarkHandledWorker'),
  consumers('ticketMailboxPollWorker'),
  consumers('invoiceWorker'),
  consumers('autopayWorker'),
  consumers('contractWorker'),
  // ONE initializer constructing TWO Workers, so both stable names are declared.
  // They must match the attachWorkerObservability strings character for
  // character — workerReadinessCoverage.test.ts diffs the two sets.
  consumers('deliverableWorker', ['deliverableWorker', 'deliverableContractEventsWorker']),
  // Registry entries main added after Track C's merge base (wave 3.5d-b names;
  // registry entry name == consumer name). Rows 1-3 and 10-12 already attached
  // under exactly these names on main; rows 4-9 (authBrowserTransitionCleanup
  // through metricAnomalyIncidentPublisher) received their
  // attachWorkerObservability hook when the manifest was rekeyed to the registry.
  consumers('webhookDeliveryRecovery'),
  consumers('agentNotifyRetry'),
  consumers('fixWatchWorker'),
  consumers('authBrowserTransitionCleanup'),
  consumers('orgMerge'),
  consumers('pamActuationWorker'),
  consumers('ticketAttachmentReaper'),
  consumers('aiArtifactSweeper'),
  consumers('ticketOutboxPublisher'),
  consumers('metricAnomalyIncidentPublisher'),
  consumers('aiUnattendedExposureRetention'),
  consumers('aiInvocationRetention'),
  consumers('llmEgressRetention'),
  consumers('aiChargebackWorker'),
  consumers('alertVerdictScheduler'),
  consumers('aiAgentSweepScheduler'),
  // Wisp W05b (#9917): one Worker constructed and attached unconditionally
  // under its registry-key name; the Wisp flag is read inside the tick and
  // the assess job, not before construction — plain-required (`redis`).
  consumers('wispWakeScheduler'),
  // Task 8 merge-forward (origin/main fcd5b498a): three more `global` registry
  // entries, each constructing one Worker and attaching unconditionally (no
  // flag gate before the attach — aiAgentImpactRollup reads
  // BREEZE_AI_AGENTS_ENABLED inside its job processor, not before construction).
  // aiAgentImpactRollup attaches under a name that differs from its registry key.
  consumers('accountingSyncWorker'),
  consumers('aiAgentImpactRollup', ['aiAgentImpactRollupWorker']),
  consumers('aiAgentGraduation'),
  // W02 (#5612): plain-required (`redis`) — scriptReviewWorker constructs
  // exactly one Worker unconditionally (it has no feature-flag gate of its
  // own; BREEZE_AI_SCRIPT_AUTHORING_ENABLED is checked upstream, before any
  // proposal is ever enqueued) and attaches it under its own registry-key
  // name.
  consumers('scriptReviewWorker'),
  // W03 (#5612): same shape as scriptReviewWorker — one Worker, no flag gate
  // of its own (the producer is gated), attached under its registry-key name.
  consumers('scriptVerifyWorker'),
  // AI budget reservation expiry sweep. Plain-required (`redis`): read, not inferred —
  // aiBudgetReservationSweep reads no feature flag anywhere in the module and
  // constructs exactly one Worker unconditionally, attaching it under its own
  // registry-key name.
  consumers('aiBudgetReservationSweep'),
  // Task 8 merge-forward (origin/main ff9e10aec): five more `global` registry
  // entries. Each was read, not inferred from its name — none is feature-flag
  // gated, every one constructs exactly one Worker and attaches it
  // unconditionally inside a rethrowing try/catch, so all five are
  // plain-required (`redis`).
  // aiBudgetAlertDeliveryWorker attaches under AI_BUDGET_ALERT_QUEUE
  // ('ai-budget-alert-delivery'), which differs from its registry key, so the
  // row maps the key to that consumer name. Despite the name it reads no AI
  // flag at all (no env/*_ENABLED reference anywhere in the module);
  // accountingReconcileWorker likewise reads no integrations flag — its
  // per-connection gating happens inside the sweep job, at job time.
  consumers('aiBudgetAlertDeliveryWorker', ['ai-budget-alert-delivery']),
  // Connection health W1 (#8845) — one Worker, no flag gate, constructed and
  // attached unconditionally under CONNECTION_HEALTH_QUEUE, which differs from
  // the registry key.
  consumers('connectionHealthReconcileWorker', ['connection-health-reconcile']),
  consumers('connectionHealthDigestWorker', ['connection-health-digest']),
  consumers('ticketOutboxRetention'),
  consumers('intentOutboxRetention'),
  consumers('metricAnomalyIncidentRetention'),
  // #4342 W5. Plain Redis-required consumer, no feature flag.
  consumers('historyRetention'),
  // Wisp W05b (#9917): daily concern retention — same shape (one Worker, no
  // flag gate before construction, attached under its registry-key name).
  consumers('wispConcernRetention'),
  // #11430: 15-minute chat session expiry sweep — one Worker, no flag gate,
  // constructed and attached unconditionally under its registry-key name.
  consumers('aiChatSessionExpirySweep'),
  // Wisp W06a (#9912): 15-minute nudge digest + morning brief — same shape
  // (one Worker constructed and attached unconditionally; flag read per run).
  consumers('wispNudgeDigest'),
  // #11990: AI action review trial — same shape (partner list read per run).
  consumers('aiActionReviewShadow'),
  // #5290 (W03) — daily monitor breach-episode retention prune, same shape as
  // mlOutputRetention/metricAnomalyIncidentRetention/agentLogRetention: one
  // Worker, no flag gate, constructs and attaches unconditionally under its
  // own registry-key name.
  consumers('monitorEpisodeRetention'),
  // #8164 W02 — one Worker, unconditional, attached under its registry name.
  consumers('edrDetectionRetentionWorker'),
  // #4342 W3. Plain Redis-required consumer, no feature flag.
  consumers('alertRetention'),
  // #4248 W03 — one Worker, unconditional, attached under its registry name.
  consumers('reportRunDeliveryReconciler'),
  consumers('accountingReconcileWorker'),
  // Merge-forward (origin/main 2026-09-06): three more registry entries
  // (`socket-owner` when added; deviceGroupJobs is `global` now), each read
  // rather than inferred. None is feature-flag gated and
  // each constructs exactly one Worker unconditionally, so all three are
  // plain-required (`redis`). removedDevicePurge already attached under its
  // registry key on main; deviceGroupJobs attaches as
  // 'deviceGroupReevaluationWorker'; deviceBulkPurge received its
  // attachWorkerObservability hook in this merge-forward.
  consumers('deviceBulkPurge'),
  consumers('removedDevicePurge'),
  // Pre-assignment holding area — one Worker each, unconditional, attached
  // under its registry name.
  consumers('parkedDeviceExpiry'),
  consumers('parkedDevicePurge'),
  // #8318 wave D-2 — the daily deploy-key expiry warning. One Worker,
  // unconditional (it skips its own work while the platform flag is off),
  // attached under its registry name.
  consumers('deployKeyExpiryWarning'),
  // #8318 wave 1b — reinstall reattach: the per-minute intent expiry sweep.
  // One Worker, unconditional, attached under its registry name.
  consumers('deviceReattachIntentSweep'),
  consumers('deviceGroupJobs', ['deviceGroupReevaluationWorker']),
  consumers('partnerGroupEvaluationJobs', ['partnerGroupEvaluationWorker', 'partnerGroupSweepWorker']),
  consumers('orgGroupEvaluationJobs', ['orgGroupEvaluationWorker']),
  consumers('timeRelativeGroupSweep', ['timeRelativeGroupSweepWorker']),
  consumers('savedFilterConversion', ['savedFilterConversionWorker']),
  // Started outside WORKER_REGISTRY, role-gated in index.ts / worker.ts.
  // D3a: the dispatch consumer is constructed only when EVENT_DISPATCH_MODE is
  // on (or an off-mode backlog remains — that drain then attaches as
  // optional-running, no readiness effect). Maintenance registration is an
  // isolated failure domain on main (a Redis blip during boot must not pin
  // /ready for a housekeeping job), so it is declared, attached, and never
  // required — and never disabled, since it constructs regardless of the flag.
  {
    kind: 'consumers',
    initializer: 'eventDispatch',
    consumers: ['eventDispatch', 'eventDispatchMaintenance'],
    requiredWhen: 'event_dispatch_enabled',
    optionalConsumers: ['eventDispatchMaintenance'],
  },
  consumers('agentCommandRelay'),
  // Tool Catalog W1 (#5215 / #5216), Task A6 — one Worker, unconditional,
  // attached under its registry name. Not flag-gated at the readiness layer:
  // TOOL_SOURCES_ENABLED gates the job PROCESSOR body (discoverSource is
  // skipped), not whether the Worker itself constructs and attaches.
  consumers('toolSourceDiscoveryWorker'),
  // Tool catalog W04 (#5219), Task A8 — each constructs and attaches one
  // Worker unconditionally under its registry name (FLOWS_ENABLED gates
  // what a slice does, not whether the Worker exists).
  consumers('flowRunner'),
  consumers('flowRunReconciler'),
  consumers('flowRunRetention'),
  // #4342 W2. Plain Redis-required consumer, no feature flag.
  consumers('scriptExecutionRetention'),
  // Task A9 — the schedule trigger tick (FLOWS_ENABLED gates the tick body).
  consumers('flowScheduleTick'),
  // Partner sending domains W03. initializeSendingDomainsWorker returns before
  // constructing a Worker when EMAIL_DOMAINS_PROVIDER is unset — the default on
  // every self-hosted install and on hosted until W05 — so a plain-required row
  // would leave every api/all process permanently not-ready. Same shape and
  // same reason as aiAgentRunner above.
  // AI Suggested Fixes W1 — attachWorkerObservability name == registry name.
  consumers('fixOutcomeWorker'),
  consumers('sendingDomainsWorker', ['sendingDomainsWorker'], 'sending_domains_configured'),
  // Portal registration W6 (#11383): one Worker, constructed unconditionally
  // (the kill switch gates the public route, not the consumer), attached under
  // its registry name.
  consumers('portalSelfRegistrationWorker'),
  // #11737 — plain Redis-required consumer, no feature flag.
  consumers('observationRetention'),
  // #13018 W01b — plain Redis-required consumer, no feature flag.
  consumers('networkPrinterReadingsRetention'),
  // #4342 W1. Plain Redis-required consumers, no feature flag.
  consumers('deviceCommandRetention'),
  consumers('filesystemSnapshotRetention'),
  consumers('networkMonitorResultRetention'),
  consumers('deviceSessionRetention'),
  // Learned networks W01b (#12369). Plain Redis-required consumer: the ingest kill switch gates the heartbeat
  // learner, not this worker (refresh and retention keep running so confirmations age out).
  consumers('learnedNetworkMaintenance'),
] as const;

export function consumersForInitializer(initializer: string): readonly string[] {
  const classification = WORKER_READINESS_MANIFEST.find(
    (entry) => entry.initializer === initializer,
  );
  return classification?.kind === 'consumers' ? classification.consumers : [];
}

function ruleEnabled(
  rule: ConsumerRequirementRule,
  input: {
    partnerTrustEnabled: boolean;
    auditChainVerifyEnabled: boolean;
    abuseSignalsEnabled: boolean;
    eventDispatchEnabled: boolean;
    aiAgentsEnabled: boolean;
    sendingDomainsConfigured: boolean;
  },
): boolean {
  switch (rule) {
    case 'redis':
      return true;
    case 'abuse_or_partner_trust_enabled':
      return input.abuseSignalsEnabled || input.partnerTrustEnabled;
    case 'audit_chain_verify_enabled':
      return input.auditChainVerifyEnabled;
    case 'event_dispatch_enabled':
      return input.eventDispatchEnabled;
    case 'ai_agents_enabled':
      return input.aiAgentsEnabled;
    case 'sending_domains_configured':
      return input.sendingDomainsConfigured;
  }
}

export function declareExpectedConsumers(input: {
  role: BreezeRole;
  redisAvailable: boolean;
  abuseSignalsEnabled: boolean;
  partnerTrustEnabled: boolean;
  auditChainVerifyEnabled: boolean;
  eventDispatchEnabled: boolean;
  aiAgentsEnabled: boolean;
  sendingDomainsConfigured: boolean;
  registry: WorkerReadinessRegistry;
}): void {
  if (!input.redisAvailable) return;

  // Only consumers this process will actually start exist for readiness.
  // Entries not selected for the role are not declared at all (not optional,
  // not disabled) — the public aggregate must not count them.
  const selected = new Set(selectWorkers(input.role).map((entry) => entry.name));
  if (input.role !== 'api') selected.add('eventDispatch');
  if (input.role !== 'worker') selected.add('agentCommandRelay');

  for (const entry of WORKER_READINESS_MANIFEST) {
    if (entry.kind === 'non_consumer') continue;
    if (!selected.has(entry.initializer)) continue;
    const enabled = ruleEnabled(entry.requiredWhen, input);
    const isOptional = (name: string): boolean => entry.optionalConsumers?.includes(name) ?? false;
    for (const name of entry.consumers) input.registry.expect(name, enabled && !isOptional(name));
    if (!enabled) {
      for (const name of entry.consumers) {
        if (!isOptional(name)) input.registry.disable(name, 'feature_disabled');
      }
    }
  }
}
