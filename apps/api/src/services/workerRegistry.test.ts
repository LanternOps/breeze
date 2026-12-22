import { describe, it, expect, beforeEach } from 'vitest';
import {
  WORKER_REGISTRY,
  selectWorkers,
  startRegisteredWorkers,
  buildWorkerShutdownTasks,
  _startWorkersForTest,
  _buildShutdownTasksForTest,
  _resetLoadedShutdownsForTest,
  type WorkerRegistration,
} from './workerRegistry';

// The canonical names, in today's `index.ts:1325-1433` order (see the plan
// doc, Task 1) plus every entry added since (e.g. `agentNotifyRetry`, wave 4a
// Task 6, #3826; `aiUnattendedExposureRetention`, wave 5B Task 4, #3827;
// `authBrowserTransitionCleanup`, auth browser transition Phase 1, #3852;
// `fixWatchWorker`, wave 6 PR 2 Task 3, #3828; `ticketOutboxPublisher`, wave
// 6 PR 3 Task 2, #3828; `metricAnomalyIncidentPublisher`, wave 6 PR 4 Task 2,
// #3828; `alertVerdictScheduler`, Phase 2 wave P2-1 Task 13; `aiAgentImpactRollup`,
// Phase 2 wave P2-6 Task A5, #4193; `aiAgentGraduation`, Phase 2 wave P2-5
// Task 9, #4192; `accountingReconcileWorker`, QuickBooks Phase D Task 4;
// `ticketOutboxRetention` / `intentOutboxRetention` /
// `metricAnomalyIncidentRetention`, #4210; `deviceGroupJobs`, dynamic device
// group re-evaluation, #4630; `aiOperatorTaskOutboxPublisher`, #5205 W05
// #5210; `aiOperatorTaskWorker`, #5205 W06 #5211; `m365SyncRetention`, M365
// tenant sync W02, #5329; `m365SyncWorker`, M365 tenant sync W04, #5331).
// This list is duplicated here deliberately — the whole point of the test is
// to catch drift between the plan's documented contract and the actual
// registry, so it must not import the list from the module under test.
const EXPECTED_WORKER_NAMES = [
  'psaTicketingWorker',
  'psaTicketingReconciler',
  'topologyReconcileWorker',
  'topologyCollectionRetentionWorker',
  'topologyOutboxWorker',
  'topologyTemplateApplyWorker',
  // M1 Task 18 — durable diagnostic dispatch and its expiry sweeper.
  'topologyDiagnosticWorker',
  'topologyMonitoringWorker',
  'topologyDiagnosticSweeper',
  // M3 Task 5 — interface sample partitions, retention and rollups.
  'topologyTelemetryMaintenance',
  // Site location W2 — presence read-model evaluation.
  'topologyPresenceWorker',
  'alertWorkers', 'monitorConversionPreviewWorker', 'alertCorrelationWorker', 'metricRollupsWorker', 'metricRollupMaintenance',
  'metricAnomaliesWorker', 'aiBudgetAlertDeliveryWorker', 'connectionHealthReconcileWorker', 'connectionHealthDigestWorker', 'aiArtifactSweeper', 'helperScreenshotRetentionWorker', 'endpointMessageRetention', 'brokenInstallSweep', 'patchAdvisoryAggregator', 'patchAdvisoryFeedSync', 'fleetFindingsWorker', 'fleetRemediationDispatchWorker', 'mlOutputRetention', 'aiToolOutputRetention', 'aiTranscriptRetention', 'aiTranscriptSweeper',
  'offlineDetector', 'notificationDispatcher', 'webhookDelivery', 'webhookDeliveryRecovery',
  'policyEvaluationWorker', 'softwareComplianceWorker', 'softwareRemediationWorker', 'aiAgentRunner',
  'agentNotifyRetry', 'fixWatchWorker',
  'auditBaselineJobs', 'cisJobs', 'automationWorker', 'securityPostureWorker', 'trustPageSnapshotWorker',
  'reliabilityWorker', 'userRiskWorker', 'abuseSignalsWorker', 'userRiskRetention',
  'backupVerificationJobs', 'eventLogRetention', 'hardwareHealthRetention', 'timeSyncRetention', 'logCorrelationWorker', 'agentLogRetention',
  'ticketOutboxRetention', 'intentOutboxRetention', 'metricAnomalyIncidentRetention', 'wispConcernRetention', 'aiChatSessionExpirySweep', 'wispNudgeDigest', 'aiActionReviewShadow',
  'ipHistoryRetention', 'deviceVolumeUsageRetention', 'volumeForecast', 'reliabilityRetention', 'processSampleRetention', 'deviceMetricsRetention',
  'm365SyncRetention',
  'serviceProcessCheckRetention', 'changeLogRetention',
  // Disk Cleanup v2 W03 (#6329) — daily sweep of the cleanup-run table.
  'filesystemCleanupRunRetention',
  // #8581 — daily prune of device_restore_point_attempts.
  'restorePointAttemptRetention',
  'wakeAttemptSweep',
  'wakeAttemptRetention',
  'helperPrincipalTokenRetention',
  // #9128 — daily prune of terminal webhook_deliveries rows.
  'webhookDeliveryRetention',
  // #10019/#10020 — DNS events/aggregations retention + background integration delete.
  'dnsSecurityRetention',
  'oauthCleanup', 'authBrowserTransitionCleanup', 'stripeAccountCacheRefresh',
  'exchangeRateSync', 'oauthRevocationRetryWorker', 'mtlsCertificateRevocationWorker', 'authEmailWorker',
  'quoteSendWorker', 'enrollmentKeyCleanup',
  // Ticket migration windows (#8313) — the per-minute window sweep.
  'migrationWindowSweep',
  // Ticket import framework (#8313 W4) — self-continuing import slices.
  'ticketImportWorker',
  // Partner API tickets wave 3 — daily reaper for X-Idempotency-Key claims.
  'partnerApiIdempotencyRetention',
  // Expired device-provisioning credential handle sweep.
  'provisionCredentialHandleSweep',
  'quickSupportReaper', 'wispGrantReconciler', 'softwareUploadSessionCleanup',
  'softwareRemediationRequestCleanup', 'auditRetention', 'pamEvidenceRetention', 'auditChainVerify', 'auditChainAnchor',
  'tenantErasure', 'orgMerge', 'deviceBulkPurge', 'removedDevicePurge', 'parkedDeviceExpiry', 'parkedDevicePurge', 'deployKeyExpiryWarning', 'deviceReattachIntentSweep', 'desktopSessionFinalization', 'desktopSessionOrphanRecovery', 'playbookRetention',
  'discoveryWorker', 'networkBaselineWorker', 'snmpWorker', 'monitorWorker',
  // #5291 W04 — dispatches `script` monitors' diagnostic probes.
  'monitorScriptWorker',
  'unifiWorker', 'unifiTelemetryWorker', 'snmpRetention', 'patchComplianceReportWorker', 'patchReportRetention',
  'reportScheduleWorker', 'cveEnrichmentWorker', 'wingetIndexSyncWorker', 'vulnerabilityJobs',
  'dnsSyncWorker', 's1SyncWorker', 'huntressSyncWorker',
  // Backup provider integration W02 (#6008 / #6010).
  'backupProviderSyncWorker',
  // EDR provider framework W01 (#8164).
  'edrProviderSyncWorker',
  // Security agent coverage reconciliation (#6960 W03).
  'securityAgentCoverageWorker',
  'm365SyncWorker', 'pax8SyncWorker',
  'tdSynnexSftpSyncWorker', 'logForwardingWorker', 'patchJobWorker', 'patchSchedulerWorker',
  'oemUpdatesWorker', 'maintenanceRebootWorker', 'backupWorker', 'backupSnapshotCleanupWorker', 'backupSnapshotFileIndexWorker', 'backupSnapshotAttestationWorker', 'backupWriteSessionJanitor', 'sensitiveDataWorker',
  // YARA/IOC scanning W01 (#6263) — dispatches security.scan agent commands.
  'securityScanWorker',
  'peripheralJobs',
  'deviceGroupJobs',
  'partnerGroupEvaluationJobs',
  // Device groups absorb saved filters W1a (#13184): org-group evaluation queue.
  'orgGroupEvaluationJobs',
  'timeRelativeGroupSweep',
  'savedFilterConversion',
  'browserSecurityWorker', 'c2cBackupWorker', 'backupSlaWorker', 'backupSeedMonitor', 'drExecutionWorker',
  'recoveryMediaWorker', 'warrantyWorker', 'ssoDomainRecheckWorker', 'portalDomainRecheckWorker',
  'incidentCorrelationWorker', 'incidentTimelineEnricher', 'incidentSlaMonitor', 'staleCommandReaper',
  'softwareDeploymentScheduler', 'pamJobs', 'networkIsolationSweeper', 'approvalExpiryReaper', 'workspaceReaper', 'offboardingDrainReaper',
  'intentOutboxPublisher', 'aiOperatorTaskOutboxPublisher', 'aiOperatorTaskWorker',
  'pamActuationWorker', 'intentExpiryReaper', 'intentReleaseWorker', 'stripeReconcileSweep', 'stripeSessionRevocationSweep',
  'ticketAttachmentReaper', 'quoteExpiryReaper', 'agreementRequestExpiryReaper',
  // Retired BullMQ queue cleanup (portal registration W10 retired the W3 drift report).
  'retiredQueueCleanup',
  // Portal registration W8 — directory deprovisioning.
  'portalDirectoryWorker',
  'agreementRequestAutoReminder', 'suppressionExpiryReaper', 'ticketNotifyWorker', 'ticketOutboxPublisher',
  'callerVerificationPublisher', 'callerVerificationReconciliation', 'ticketSlaWorker', 'businessCalendarRecomputeWorker', 'inboundEmailWorker', 'gmailMarkHandledWorker', 'ticketMailboxPollWorker', 'invoiceWorker', 'autopayWorker',
  'metricAnomalyIncidentPublisher', 'contractWorker', 'deliverableWorker', 'aiUnattendedExposureRetention',
  'aiInvocationRetention', 'llmEgressRetention',
  // High-volume table retention W5 (#4342, #11592) — report-only.
  'historyRetention',
  // AI chargeback W10 (#7608) — daily monthly-close sweep.
  'aiChargebackWorker',
  'alertVerdictScheduler', 'aiAgentSweepScheduler',
  // Wisp W05b Task 9 (#9917) — wake tick + debounced assess jobs.
  'wispWakeScheduler',
  'accountingSyncWorker', 'accountingReconcileWorker',
  'aiAgentImpactRollup',
  'aiAgentGraduation',
  'scriptReviewWorker',
  'scriptVerifyWorker',
  // High-volume table retention W2 (#4342, #11589) — report-only.
  'scriptExecutionRetention',
  'aiBudgetReservationSweep',
  // #5306 — MFA enrolment grace window email nudge (daily sweep).
  'mfaEnrollmentNoticeWorker',
  // #5290 (Monitoring & automation unification, W03) — daily prune of closed
  // monitor_episodes rows past the 400-day retention window.
  'monitorEpisodeRetention',
  // EDR provider framework W02 (#8164) — daily prune of terminal edr_detections.
  'edrDetectionRetentionWorker',
  // #4342 W3 — closed-alert retention.
  'alertRetention',
  // #4248 W03 (AI Scorecard #5757) — narrative delivery reconciliation sweep.
  'reportRunDeliveryReconciler',
  // Tool Catalog W1 (#5215 / #5216), Task A6.
  'toolSourceDiscoveryWorker',
  // Tool catalog W04 (#5219), Task A8 — flow run slices, the 60 s run
  // reconciler and daily run-body retention.
  'flowRunner',
  'flowRunReconciler',
  'flowRunRetention',
  // Task A9 — the schedule-trigger tick.
  'flowScheduleTick',
  // Partner sending domains W03 (#6183) — the one place that calls the
  // email-domain provider; registered only when EMAIL_DOMAINS_PROVIDER is set.
  'sendingDomainsWorker',
  // AI Suggested Fixes W1 — fix-outcome sweeper.
  'fixOutcomeWorker',
  // AI model registry W01 (#7599).
  'aiModelDiscoveryWorker',
  // Workload image currency W05 (#8194).
  'imageCurrencyWorker',
  // Portal registration W6 (#11383).
  'portalSelfRegistrationWorker',
  // Observation retention (#11737) — report-only.
  'observationRetention',
  // Network printer daily readings retention (#13018 W01b) — report-only.
  'networkPrinterReadingsRetention',
  // High-volume table retention W1 (#4342, #11588) — report-only.
  'deviceCommandRetention', 'filesystemSnapshotRetention', 'networkMonitorResultRetention', 'deviceSessionRetention',
  // Learned networks W01b (#12369).
  'learnedNetworkMaintenance',
];

describe('workerRegistry: losslessness', () => {
  it('contains exactly the known names, in order', () => {
    expect(WORKER_REGISTRY.map((e) => e.name)).toEqual(EXPECTED_WORKER_NAMES);
  });

  it('has exactly the expected number of entries', () => {
    expect(WORKER_REGISTRY.length).toBe(EXPECTED_WORKER_NAMES.length);
  });

  it('runs the SDK transcript sweeper on api and all roles only (#9050: transcripts live on API disks, not workers)', () => {
    const has = (role: 'all' | 'api' | 'worker') => selectWorkers(role).some((w) => w.name === 'aiTranscriptSweeper');
    expect(has('api')).toBe(true);
    expect(has('all')).toBe(true);
    expect(has('worker')).toBe(false);
  });

  it('registers the Wisp grant reconciler (W02) as global placement', async () => {
    const entry = WORKER_REGISTRY.find((w) => w.name === 'wispGrantReconciler');
    expect(entry, 'wispGrantReconciler is not in the worker registry').toBeDefined();
    expect(entry!.placement).toBe('global');
    const loaded = await entry!.load();
    expect(typeof loaded.init).toBe('function');
    expect(typeof loaded.shutdown).toBe('function');
  }, 60_000);

  it('registers the m365 sync retention worker as global placement', async () => {
    const entry = WORKER_REGISTRY.find((w) => w.name === 'm365SyncRetention');
    expect(entry, 'm365SyncRetention is not in the worker registry').toBeDefined();
    expect(entry!.placement).toBe('global');
    const loaded = await entry!.load();
    expect(typeof loaded.init).toBe('function');
    expect(typeof loaded.shutdown).toBe('function');
    // #9198: first dynamic import of the job's module graph is slow on a loaded runner.
  }, 60_000);

  it('registers the m365 sync worker as a global-placement entry', () => {
    // Its import closure used to reach routes/agentWs.ts (m365Sync/run.ts ->
    // readActionService -> aiTools -> commandQueue); it is clean now, so it is
    // placed global (#4142). workerEntrypointClosure.contract.test.ts enforces
    // placement in both directions.
    const entry = WORKER_REGISTRY.find((e) => e.name === 'm365SyncWorker');
    expect(entry).toBeDefined();
    expect(entry!.placement).toBe('global');
  });

  it('every entry has a well-formed shape', () => {
    for (const entry of WORKER_REGISTRY) {
      expect(typeof entry.name).toBe('string');
      expect(entry.name.length).toBeGreaterThan(0);
      expect(['global', 'socket-owner']).toContain(entry.placement);
      expect(typeof entry.load).toBe('function');
    }
  });

  it('has no duplicate names', () => {
    const names = WORKER_REGISTRY.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('workerRegistry: selectWorkers', () => {
  it("'all' selects every entry", () => {
    expect(selectWorkers('all').length).toBe(EXPECTED_WORKER_NAMES.length);
    expect(selectWorkers('all')).toEqual(WORKER_REGISTRY);
  });

  it("'api' and 'worker' partition the set with no overlap and no loss", () => {
    const api = selectWorkers('api');
    const worker = selectWorkers('worker');
    expect(api.length + worker.length).toBe(EXPECTED_WORKER_NAMES.length);

    const apiNames = new Set(api.map((e) => e.name));
    const workerNames = new Set(worker.map((e) => e.name));
    for (const name of apiNames) {
      expect(workerNames.has(name)).toBe(false);
    }
    const union = new Set([...apiNames, ...workerNames]);
    expect(union.size).toBe(EXPECTED_WORKER_NAMES.length);
  });

  it("'api' selects only socket-owner placements", () => {
    for (const entry of selectWorkers('api')) {
      expect(entry.placement).toBe('socket-owner');
    }
  });

  it("'worker' selects only global placements", () => {
    for (const entry of selectWorkers('worker')) {
      expect(entry.placement).toBe('global');
    }
  });
});

describe('workerRegistry: startRegisteredWorkers / buildWorkerShutdownTasks (injectable seam)', () => {
  function makeEntry(
    name: string,
    placement: 'global' | 'socket-owner',
    opts: { failInit?: boolean; noShutdown?: boolean } = {},
  ): WorkerRegistration {
    return {
      name,
      placement,
      load: async () => ({
        init: async () => {
          if (opts.failInit) throw new Error(`${name} init failed`);
        },
        shutdown: opts.noShutdown ? undefined : async () => {},
      }),
    };
  }

  beforeEach(() => {
    _resetLoadedShutdownsForTest();
  });

  it('loads only entries selected for the role', async () => {
    const entries = [
      makeEntry('fakeGlobalA', 'global'),
      makeEntry('fakeSocketA', 'socket-owner'),
    ];
    const loaded: string[] = [];
    const wrapped = entries.map((e) => ({
      ...e,
      load: async () => {
        loaded.push(e.name);
        return e.load();
      },
    }));

    const results: Array<[string, boolean]> = [];
    await _startWorkersForTest(wrapped, 'worker', {
      onResult: (name, ok) => results.push([name, ok]),
    });

    expect(loaded).toEqual(['fakeGlobalA']);
    expect(results).toEqual([['fakeGlobalA', true]]);
  });

  it("role 'all' loads every entry in the injected set", async () => {
    const entries = [makeEntry('fakeGlobalB', 'global'), makeEntry('fakeSocketB', 'socket-owner')];
    const results: Array<[string, boolean]> = [];
    await _startWorkersForTest(entries, 'all', {
      onResult: (name, ok) => results.push([name, ok]),
    });
    expect(results.map((r) => r[0]).sort()).toEqual(['fakeGlobalB', 'fakeSocketB']);
    expect(results.every((r) => r[1])).toBe(true);
  });

  it('isolates a failing init to its own entry and reports it via onResult', async () => {
    const entries = [
      makeEntry('fakeOk', 'global'),
      makeEntry('fakeFail', 'global', { failInit: true }),
    ];
    const results: Array<[string, boolean, unknown]> = [];
    await _startWorkersForTest(entries, 'worker', {
      onResult: (name, ok, err) => results.push([name, ok, err]),
    });

    const byName: Record<string, { ok: boolean; err: unknown }> = Object.fromEntries(
      results.map(([n, ok, err]) => [n, { ok, err }]),
    );
    expect(byName.fakeOk?.ok).toBe(true);
    expect(byName.fakeFail?.ok).toBe(false);
    expect(byName.fakeFail?.err).toBeInstanceOf(Error);
    expect((byName.fakeFail?.err as Error).message).toBe('fakeFail init failed');
  });

  it('buildWorkerShutdownTasks returns shutdowns only for loaded entries, in registry order', async () => {
    const entries = [
      makeEntry('fakeShutA', 'global'),
      makeEntry('fakeShutB', 'global', { failInit: true }),
      makeEntry('fakeShutC', 'global'),
      makeEntry('fakeShutSocket', 'socket-owner'),
    ];
    await _startWorkersForTest(entries, 'worker', { onResult: () => {} });

    const tasks = await _buildShutdownTasksForTest(entries, 'worker');
    // fakeShutB's module still LOADED (only its init() threw), so its
    // shutdown fn is registered same as fakeShutA/fakeShutC — a partially
    // initialized worker still needs to be torn down on shutdown. Only
    // fakeShutSocket is excluded, because it wasn't selected for the
    // 'worker' role at all (never loaded).
    expect(tasks.length).toBe(3);
    // All returned tasks must be callable without throwing.
    await Promise.all(tasks.map((t) => t()));
  });

  it('an entry whose module loads but whose init() throws still contributes its shutdown task', async () => {
    const loadedNames: string[] = [];
    const entry: WorkerRegistration = {
      name: 'fakePartialInit',
      placement: 'global',
      load: async () => {
        loadedNames.push('fakePartialInit'); // module loaded...
        return {
          init: async () => {
            throw new Error('fakePartialInit init failed');
          },
          shutdown: async () => {},
        };
      },
    };

    const results: Array<[string, boolean]> = [];
    await _startWorkersForTest([entry], 'worker', {
      onResult: (name, ok) => results.push([name, ok]),
    });

    expect(loadedNames).toEqual(['fakePartialInit']); // ...even though init() threw
    expect(results).toEqual([['fakePartialInit', false]]);

    const tasks = await _buildShutdownTasksForTest([entry], 'worker');
    expect(tasks.length).toBe(1);
    await expect(tasks[0]!()).resolves.toBeUndefined();
  });

  it('an entry with no shutdown contributes no shutdown task even though it loaded', async () => {
    const entries = [makeEntry('fakeNoShutdown', 'global', { noShutdown: true })];
    await _startWorkersForTest(entries, 'worker', { onResult: () => {} });
    const tasks = await _buildShutdownTasksForTest(entries, 'worker');
    expect(tasks.length).toBe(0);
  });

  it('an entry never selected for the role contributes no shutdown task', async () => {
    const entries = [makeEntry('fakeSocketOnly', 'socket-owner')];
    await _startWorkersForTest(entries, 'api', { onResult: () => {} });
    // Now build for 'worker' — this entry is socket-owner, so it's excluded
    // by role filtering regardless of whether it loaded.
    const tasks = await _buildShutdownTasksForTest(entries, 'worker');
    expect(tasks.length).toBe(0);
  });
});

describe('workerRegistry: real startRegisteredWorkers / buildWorkerShutdownTasks wiring', () => {
  beforeEach(() => {
    _resetLoadedShutdownsForTest();
  });

  it('exposes the public entry points against the real registry without loading anything for an empty role selection', async () => {
    // Smoke-check the exported (non-test-seam) functions exist and are wired
    // to selectWorkers/the shared loaded-shutdown map, without actually
    // dynamic-importing all 104 real job modules (too heavy for a unit test).
    expect(typeof startRegisteredWorkers).toBe('function');
    expect(typeof buildWorkerShutdownTasks).toBe('function');
    // No entries have been started yet in this process, so shutdown tasks for
    // any role should be empty (no loaded-shutdown state accumulated).
    const tasks = await buildWorkerShutdownTasks('all');
    expect(tasks).toEqual([]);
  });
});
