/**
 * Declarative, lazily-loaded worker registry (wave 3.5d-b, #4086).
 *
 * Replaces the static array that used to live in `index.ts`
 * (`initializeWorkers()` / `workerShutdownTasks`). Every entry's module is
 * loaded via a dynamic `import()` thunk instead of a static top-of-file
 * import, so a process that only wants a subset of workers (the `worker`
 * entrypoint, `src/worker.ts`) never pulls in the modules for the workers it
 * doesn't run — in particular, never pulls in the route graph or
 * `routes/agentWs.ts` for a `global`-placement-only process. This is what
 * `workerEntrypointClosure.contract.test.ts` (#4086 Task 5) enforces for each
 * registry entry.
 *
 * This file is itself deliberately EXCLUDED as a seed from that same test's
 * separate SEEDED walk of `worker.ts`'s own `await import(...)` specifiers —
 * this registry's whole point is its `load()` thunks that must stay
 * unfollowed, and the seeded walk is static-only regardless (an entry's own
 * runtime closure, dynamic-follow included, is what the per-entry
 * `global`/`socket-owner` test above checks instead). That seeded walk is
 * what actually proves `worker.ts`'s real boot closure — not just its static
 * top-of-file imports — never reaches `routes/agentWs.ts`; see `worker.ts`'s
 * own header for the one explicitly allowlisted residue
 * (`routes/auth/schemas.ts`, an inert schemas/env-flag module).
 *
 * `placement` classifies each entry by whether its module's *runtime* import
 * closure (transitive relative imports, ignoring `import type`) reaches
 * `routes/agentWs.ts` or `services/agentCommandAwait.ts`:
 *
 *   - `'global'`       — safe to run on a process with no agent sockets.
 *   - `'socket-owner'` — reaches socket-local dispatch, or has a process-local
 *                        reason recorded in `KEEP_SOCKET_OWNER`, and must stay
 *                        on a process that can own agent WebSocket connections
 *                        (today, every `BREEZE_ROLE=all`/`api` process).
 *
 * This first-pass classification was produced mechanically (a transitive
 * relative-import closure walk from each entry's module, stopping at
 * `routes/agentWs.ts` / `services/agentCommandAwait.ts`, ignoring
 * `import type`) — see the plan doc's placement note. It intentionally does
 * NOT tree-shake by which export is actually used, so it can over-approximate
 * (e.g. a retention job that merely imports a big shared route-helpers module
 * which itself imports `services/commandQueue` counts as reaching it). That
 * is deliberate: this is the same mechanism `workerEntrypointClosure.contract.test.ts`
 * (Task 5) uses to hold the registry to account, and getting this "loose but
 * mechanical" is safer than a tighter but judgment-based call that the
 * contract test can't independently verify. Task 5's contract test is the
 * final authority and will flip any entry this pass got wrong.
 *
 * Placement is mechanical in both directions: a `global` entry whose closure
 * reaches socket-local dispatch must flip to `socket-owner`, and a clean
 * `socket-owner` entry must flip to `global` or carry a `KEEP_SOCKET_OWNER`
 * reason in `workerEntrypointClosure.contract.test.ts`.
 *
 * End state after the dispatch facade pass (#4142): every entry is `global`
 * unless its closure pins it or `KEEP_SOCKET_OWNER` names a process-local
 * reason (files on the api container's own disk). Services reach agent
 * sockets only through the role-safe facades (`services/agentCommandRelay.ts`,
 * `services/agentCommandRelayEvict.ts`, `services/remoteSessionSocketLocal.ts`),
 * so no entry's closure pins it today. New code that needs an agent socket
 * goes through a facade, never `routes/agentWs.ts` directly.
 *
 * DO NOT relitigate placement values by guessing — see CLAUDE.md and the plan
 * doc: run the closure tool (`pnpm --filter @breeze/api worker:closure`),
 * don't reason about it from memory.
 */
import type { BreezeRole } from '../config/env';
import type { JobSchedulerLossDetector } from './jobSchedulerLoss';

export type WorkerPlacement = 'global' | 'socket-owner';

export interface WorkerModule {
  init: () => Promise<void> | void;
  shutdown?: () => Promise<void>;
  /**
   * Redis-less degraded mode (#7105). Called INSTEAD of `init` when the
   * process booted without Redis and skipped every BullMQ worker. Required
   * when the registration sets `runsWithoutRedis`.
   */
  startWithoutRedis?: () => Promise<void> | void;
}

export interface WorkerRegistration {
  name: string;
  placement: WorkerPlacement;
  load: () => Promise<WorkerModule>;
  /**
   * #7105: this entry does work that must not stop just because Redis was
   * down at boot, and its module exports `startWithoutRedis`. Only these
   * entries are loaded by `startRedisIndependentWorkers`.
   */
  runsWithoutRedis?: true;
}

export interface StartWorkersHooks {
  onResult: (name: string, ok: boolean, err?: unknown) => void;
  /**
   * Ends the process in the normal way, so that its supervisor starts a new
   * one. Called when a recurring job cannot be registered again
   * (`jobSchedulerLoss.ts`). Only a process that serves nothing else passes it.
   */
  endProcess?: () => void;
}

/**
 * The 104-entry registry, in the exact order the entries used to appear in
 * `index.ts`'s `initializeWorkers()` array (`index.ts:1305-1433` as of the
 * commit that introduced this module). Order matters for the losslessness
 * contract test, not for runtime semantics — every selected entry's `init()`
 * runs concurrently via `Promise.allSettled`, same as today.
 */
export const WORKER_REGISTRY: readonly WorkerRegistration[] = [
  {
    name: 'psaTicketingWorker', placement: 'global',
    load: async () => {
      const m = await import('../jobs/psaTicketingWorker');
      return { init: m.initializePsaTicketingWorker, shutdown: m.shutdownPsaTicketingWorker };
    },
  },
  {
    name: 'psaTicketingReconciler', placement: 'global', runsWithoutRedis: true,
    load: async () => {
      const m = await import('../jobs/psaTicketingReconciler');
      return { init: m.initializePsaTicketingReconciler, startWithoutRedis: m.initializePsaTicketingReconciler, shutdown: m.shutdownPsaTicketingReconciler };
    },
  },
  {
    name: 'topologyReconcileWorker', placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyReconcileWorker');
      return { init: m.initializeTopologyReconcileWorker, shutdown: m.shutdownTopologyReconcileWorker };
    },
  },
  {
    name: 'topologyCollectionRetentionWorker', placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyCollectionRetentionWorker');
      return { init: m.initializeTopologyCollectionRetentionWorker, shutdown: m.shutdownTopologyCollectionRetentionWorker };
    },
  },
  {
    name: 'topologyOutboxWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyOutboxWorker');
      return { init: m.initializeTopologyOutboxWorker, shutdown: m.shutdownTopologyOutboxWorker };
    },
  },
  {
    name: 'topologyTemplateApplyWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyTemplateApplyWorker');
      return { init: m.initializeTopologyTemplateApplyWorker, shutdown: m.shutdownTopologyTemplateApplyWorker };
    },
  },
  {
    name: 'topologyDiagnosticWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyDiagnosticWorker');
      return { init: m.initializeTopologyDiagnosticWorker, shutdown: m.shutdownTopologyDiagnosticWorker };
    },
  },
  {
    name: 'topologyMonitoringWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyMonitoringWorker');
      return { init: m.initializeTopologyMonitoringWorker, shutdown: m.shutdownTopologyMonitoringWorker };
    },
  },
  {
    name: 'topologyDiagnosticSweeper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyDiagnosticSweeper');
      return { init: m.initializeTopologyDiagnosticSweeper, shutdown: m.shutdownTopologyDiagnosticSweeper };
    },
  },
  {
    // M3 Task 5 — interface sample partitions, retention and rollups.
    name: 'topologyTelemetryMaintenance',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyTelemetryMaintenance');
      return { init: m.initializeTopologyTelemetryMaintenanceWorker, shutdown: m.shutdownTopologyTelemetryMaintenanceWorker };
    },
  },
  {
    // Site location W2 (#7886) — presence read-model evaluation (never moves a device).
    name: 'topologyPresenceWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/topologyPresenceWorker');
      return { init: m.initializeTopologyPresenceWorker, shutdown: m.shutdownTopologyPresenceWorker };
    },
  },
  {
    // #15191 — each device's pending patches against its ring's rules and deadline.
    name: 'patchComplianceWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchComplianceWorker');
      return { init: m.initializePatchComplianceWorker, shutdown: m.shutdownPatchComplianceWorker };
    },
  },
  {
    name: 'alertWorkers',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/alertWorker');
      return { init: m.initializeAlertWorkers, shutdown: m.shutdownAlertWorkers };
    },
  },
  {
    name: 'monitorConversionPreviewWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/monitorConversionPreviewWorker');
      return { init: m.initializeMonitorConversionPreviewWorker, shutdown: m.shutdownMonitorConversionPreviewWorker };
    },
  },
  {
    name: 'alertCorrelationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/alertCorrelation');
      return { init: m.initializeAlertCorrelationWorker, shutdown: m.shutdownAlertCorrelationWorker };
    },
  },
  {
    name: 'metricRollupsWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/metricRollups');
      return { init: m.initializeMetricRollupsWorker, shutdown: m.shutdownMetricRollupsWorker };
    },
  },
  {
    name: 'metricRollupMaintenance',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/metricRollupMaintenance');
      return { init: m.initializeMetricRollupMaintenanceWorker, shutdown: m.shutdownMetricRollupMaintenanceWorker };
    },
  },
  {
    name: 'metricAnomaliesWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/metricAnomalies');
      return { init: m.initializeMetricAnomaliesWorker, shutdown: m.shutdownMetricAnomaliesWorker };
    },
  },
  {
    name: 'aiBudgetAlertDeliveryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiBudgetAlertDelivery');
      return { init: m.initializeAiBudgetAlertWorker, shutdown: m.shutdownAiBudgetAlertWorker };
    },
  },
  {
    name: 'connectionHealthReconcileWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/connectionHealthReconcile');
      return { init: m.initializeConnectionHealthReconcileWorker, shutdown: m.shutdownConnectionHealthReconcileWorker };
    },
  },
  {
    name: 'connectionHealthDigestWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/connectionHealthDigest');
      return { init: m.initializeConnectionHealthDigestWorker, shutdown: m.shutdownConnectionHealthDigestWorker };
    },
  },
  {
    name: 'aiArtifactSweeper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiArtifactSweeper');
      return { init: m.initializeAiArtifactSweeper, shutdown: m.shutdownAiArtifactSweeper };
    },
  },
  {
    name: 'helperScreenshotRetentionWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/helperScreenshotRetention');
      return {
        init: m.initializeHelperScreenshotRetentionWorker,
        shutdown: m.shutdownHelperScreenshotRetentionWorker,
      };
    },
  },
  {
    // #8742 W02: endpoint message body purge, expiry close-out, history delete.
    // #8743 W03: also the live-chat idle close, which tells the agent
    // (chat_close). Command dispatch goes through the relay facade since
    // #4142, so the closure is clean and the entry is `global`
    // (workerEntrypointClosure.contract.test.ts).
    name: 'endpointMessageRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/endpointMessageRetention');
      return {
        init: m.initializeEndpointMessageRetentionWorker,
        shutdown: m.shutdownEndpointMessageRetentionWorker,
      };
    },
  },
  {
    // #14129 W2a: re-checks apps a winget update left missing, raises the "App missing after
    // update" alerts a maintenance window deferred, and settles interrupted / reboot-pending
    // installs. Queues verify_packages through the relay facade, so the entry is `global`.
    name: 'brokenInstallSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/brokenInstallSweep');
      return {
        init: m.initializeBrokenInstallSweepWorker,
        shutdown: m.shutdownBrokenInstallSweepWorker,
      };
    },
  },
  {
    // #14129 W4a (#14135): instance advisories for third-party patch versions, every 15 minutes in
    // one system-scope transaction. Reads outcome rows and writes patch_advisories only; queues no
    // command and touches no socket, so `global`.
    name: 'patchAdvisoryAggregator',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchAdvisoryAggregator');
      return {
        init: m.initializePatchAdvisoryAggregatorWorker,
        shutdown: m.shutdownPatchAdvisoryAggregatorWorker,
      };
    },
  },
  {
    // #14129 W5a (#14137): hourly pull of the signed patch advisory feed (scheduled only when a
    // feed URL and key are configured). A few outbound GETs (manifest, signature, new pages), then
    // patch_advisories and signed_feed_cursors in one system transaction; no command, no socket,
    // so `global`.
    name: 'patchAdvisoryFeedSync',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchAdvisoryFeedSync');
      return {
        init: m.initializePatchAdvisoryFeedSyncWorker,
        shutdown: m.shutdownPatchAdvisoryFeedSyncWorker,
      };
    },
  },
  {
    name: 'fleetFindingsWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/fleetFindings');
      return { init: m.scheduleFleetFindingsJobs, shutdown: m.shutdownFleetFindingsJobs };
    },
  },
  {
    name: 'fleetRemediationDispatchWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/fleetRemediationDispatch');
      return { init: m.scheduleFleetRemediationDispatchJobs, shutdown: m.shutdownFleetRemediationDispatchJobs };
    },
  },
  {
    name: 'mlOutputRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/mlOutputRetention');
      return { init: m.initializeMlOutputRetention, shutdown: m.shutdownMlOutputRetention };
    },
  },
  {
    // #8852 W03 (#8855): nightly AI tool output retention. db + services only.
    name: 'aiToolOutputRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiToolOutputRetention');
      return { init: m.initializeAiToolOutputRetention, shutdown: m.shutdownAiToolOutputRetention };
    },
  },
  {
    // #4342 W4 (#11591): nightly AI transcript retention (stub sessions past
    // their window, delete stubs past the audit window). Report-only until
    // AI_TRANSCRIPT_RETENTION_ENFORCE. `global`: db + services only; the SDK
    // transcript delete is best effort, as aiToolOutputRetention's.
    name: 'aiTranscriptRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiTranscriptRetention');
      return { init: m.initializeAiTranscriptRetention, shutdown: m.shutdownAiTranscriptRetention };
    },
  },
  {
    // #9050: nightly sweep of orphaned SDK transcripts on this container's own
    // disk. socket-owner ON PURPOSE (not the mechanical `global` its closure
    // would classify it as): transcripts are written by the API role, so it
    // must run there and not on a `worker`. The contract test only forbids a
    // `global` entry from reaching socket dispatch, not the reverse. With a
    // shared transcript directory (#14253, opt-in) one queue serves every API
    // process; the placement stays because the default shares none.
    name: 'aiTranscriptSweeper',
    placement: 'socket-owner',
    load: async () => {
      const m = await import('../jobs/aiTranscriptSweeper');
      return { init: m.initializeAiTranscriptSweeper, shutdown: m.shutdownAiTranscriptSweeper };
    },
  },
  {
    name: 'offlineDetector',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/offlineDetector');
      return { init: m.initializeOfflineDetector, shutdown: m.shutdownOfflineDetector };
    },
  },
  {
    name: 'notificationDispatcher',
    placement: 'global',
    load: async () => {
      const m = await import('../services/notificationDispatcher');
      return { init: m.initializeNotificationDispatcher, shutdown: m.shutdownNotificationDispatcher };
    },
  },
  {
    name: 'webhookDelivery',
    placement: 'global',
    load: async () => {
      // Separate wiring avoids the worker/record-service import cycle; this
      // registry entry owns both the BullMQ worker and queue shutdown.
      const m = await import('../services/webhookDeliveryInit');
      return { init: m.initializeWebhookDeliveryWorker, shutdown: m.shutdownWebhookDeliveryWorker };
    },
  },
  {
    name: 'webhookDeliveryRecovery',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/webhookDeliveryRecovery');
      return { init: m.initializeWebhookDeliveryRecovery, shutdown: m.shutdownWebhookDeliveryRecovery };
    },
  },
  {
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'policyEvaluationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/policyEvaluationWorker');
      return { init: m.initializePolicyEvaluationWorker, shutdown: m.shutdownPolicyEvaluationWorker };
    },
  },
  {
    name: 'softwareComplianceWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/softwareComplianceWorker');
      return { init: m.initializeSoftwareComplianceWorker, shutdown: m.shutdownSoftwareComplianceWorker };
    },
  },
  {
    name: 'softwareRemediationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/softwareRemediationWorker');
      return { init: m.initializeSoftwareRemediationWorker, shutdown: m.shutdownSoftwareRemediationWorker };
    },
  },
  {
    name: 'aiAgentRunner',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiAgentRunner');
      return { init: m.initializeAiAgentRunner, shutdown: m.shutdownAiAgentRunner };
    },
  },
  {
    // Durable retry lane for run-finished notifications (wave 4a Task 6,
    // #3826). Its only real dependency is `services/aiAgents/runFinishedNotify.ts`
    // (db + recipients + userNotifications) — deliberately NOT `runLoop.ts`'s
    // full SDK-tool graph, so its closure stays `global` (verified by
    // workerEntrypointClosure.contract.test.ts), like `aiAgentRunner` above.
    name: 'agentNotifyRetry',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/agentNotifyRetryWorker');
      return { init: m.initializeAgentNotifyRetryWorker, shutdown: m.shutdownAgentNotifyRetryWorker };
    },
  },
  {
    // The fix-held watch's two-phase delayed consumer (wave 6 PR 2, Task 3,
    // #3828). Its only real dependency is `services/aiAgents/fixWatch.ts`
    // (db + alerts/aiAgents schema + recipients + userNotifications) —
    // deliberately NOT `runLoop.ts`'s SDK-tool graph, same reasoning as
    // `agentNotifyRetry` above, so its closure stays `global` (verified by
    // workerEntrypointClosure.contract.test.ts).
    name: 'fixWatchWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/fixWatchWorker');
      return { init: m.initializeFixWatchWorker, shutdown: m.shutdownFixWatchWorker };
    },
  },
  {
    name: 'auditBaselineJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/auditBaselineJobs');
      return { init: m.initializeAuditBaselineJobs, shutdown: m.shutdownAuditBaselineJobs };
    },
  },
  {
    name: 'cisJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/cisJobs');
      return { init: m.initializeCisJobs, shutdown: m.shutdownCisJobs };
    },
  },
  {
    name: 'automationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/automationWorker');
      return { init: m.initializeAutomationWorker, shutdown: m.shutdownAutomationWorker };
    },
  },
  {
    name: 'securityPostureWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/securityPostureWorker');
      return { init: m.initializeSecurityPostureWorker, shutdown: m.shutdownSecurityPostureWorker };
    },
  },
  {
    // Hourly trust-page snapshot refresh + serving-set self-heal + snapshot prune.
    name: 'trustPageSnapshotWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/trustPageSnapshotWorker');
      return { init: m.initializeTrustPageSnapshotWorker, shutdown: m.shutdownTrustPageSnapshotWorker };
    },
  },
  {
    name: 'reliabilityWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/reliabilityWorker');
      return { init: m.initializeReliabilityWorker, shutdown: m.shutdownReliabilityWorker };
    },
  },
  {
    name: 'userRiskWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/userRiskJobs');
      return { init: m.initializeUserRiskJobs, shutdown: m.shutdownUserRiskJobs };
    },
  },
  {
    name: 'abuseSignalsWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/abuseSignalsSweep');
      return { init: m.initializeAbuseSignalsWorker, shutdown: m.shutdownAbuseSignalsWorker };
    },
  },
  {
    name: 'userRiskRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/userRiskRetention');
      return { init: m.initializeUserRiskRetention, shutdown: m.shutdownUserRiskRetention };
    },
  },
  {
    name: 'backupVerificationJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupVerificationJobs');
      return { init: m.initializeBackupVerificationJobs, shutdown: m.shutdownBackupVerificationJobs };
    },
  },
  {
    name: 'eventLogRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/eventLogRetention');
      return { init: m.initializeEventLogRetention, shutdown: m.shutdownEventLogRetention };
    },
  },
  {
    name: 'hardwareHealthRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/hardwareHealthRetention');
      return { init: m.initializeHardwareHealthRetention, shutdown: m.shutdownHardwareHealthRetention };
    },
  },
  {
    name: 'timeSyncRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/timeSyncRetention');
      return {
        init: m.initializeTimeSyncRetention,
        shutdown: m.shutdownTimeSyncRetention,
      };
    },
  },
  {
    name: 'logCorrelationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/logCorrelation');
      return { init: m.initializeLogCorrelationWorker, shutdown: m.shutdownLogCorrelationWorker };
    },
  },
  {
    name: 'agentLogRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/agentLogRetention');
      return { init: m.initializeAgentLogRetention, shutdown: m.shutdownAgentLogRetention };
    },
  },
  {
    // #4210 — prunes ticket_outbox rows once ticketOutboxPublisher has
    // drained them (delivered or permanently stuck). No agent-socket-local
    // dispatch dependency, so 'global'.
    name: 'ticketOutboxRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketOutboxRetention');
      return { init: m.initializeTicketOutboxRetention, shutdown: m.shutdownTicketOutboxRetention };
    },
  },
  {
    // #4210 — same shape as ticketOutboxRetention, for intent_outbox.
    name: 'intentOutboxRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/intentOutboxRetention');
      return { init: m.initializeIntentOutboxRetention, shutdown: m.shutdownIntentOutboxRetention };
    },
  },
  {
    // #4210 — same shape as ticketOutboxRetention, for metric_anomaly_incidents.
    name: 'metricAnomalyIncidentRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/metricAnomalyIncidentRetention');
      return {
        init: m.initializeMetricAnomalyIncidentRetention,
        shutdown: m.shutdownMetricAnomalyIncidentRetention,
      };
    },
  },
  {
    // Wisp W05 (#9917): daily concern retention + concern_outcome memory
    // retention; returns zeros while BREEZE_WISP_ENABLED is off.
    name: 'wispConcernRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wispConcernRetention');
      return { init: m.initializeWispConcernRetention, shutdown: m.shutdownWispConcernRetention };
    },
  },
  {
    // #11430: 15-minute sweep that stamps idle/over-age chat sessions 'expired'
    // and finalizes their Wisp thread summaries. NOT gated on
    // BREEZE_WISP_ENABLED: chat sessions exist without Wisp.
    name: 'aiChatSessionExpirySweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiChatSessionExpirySweep');
      return { init: m.initializeAiChatSessionExpirySweep, shutdown: m.shutdownAiChatSessionExpirySweep };
    },
  },
  {
    // Wisp W06a (#9912): 15-minute digest + morning-brief sweep; the Worker is
    // constructed unconditionally and each sweep returns zeros while
    // BREEZE_WISP_ENABLED is off.
    name: 'wispNudgeDigest',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wispNudgeDigest');
      return { init: m.initializeWispNudgeDigestWorker, shutdown: m.shutdownWispNudgeDigestWorker };
    },
  },
  {
    // #11990: 15-minute silent trial of the AI action reviewer over approvals a
    // person already decided; returns zeros, with no read, while
    // BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS is empty.
    name: 'aiActionReviewShadow',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiActionReviewShadow');
      return { init: m.initializeAiActionReviewShadow, shutdown: m.shutdownAiActionReviewShadow };
    },
  },
  {
    name: 'ipHistoryRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ipHistoryRetention');
      return { init: m.initializeIPHistoryRetention, shutdown: m.shutdownIPHistoryRetention };
    },
  },
  {
    name: 'deviceVolumeUsageRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceVolumeUsageRetention');
      return { init: m.initializeDeviceVolumeUsageRetention, shutdown: m.shutdownDeviceVolumeUsageRetention };
    },
  },
  // Disk space over time W03a: nightly per-volume forecasts. The disk_runway
  // alert pass (#13090) is enqueued from the forecast hook, so the hook is
  // registered in the process that runs the forecast job.
  {
    name: 'volumeForecast',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/volumeForecast');
      const hook = await import('./monitors/diskRunway/forecastHook');
      hook.registerDiskRunwayForecastHook();
      return { init: m.initializeVolumeForecastWorker, shutdown: m.shutdownVolumeForecastWorker };
    },
  },
  {
    name: 'reliabilityRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/reliabilityRetention');
      return { init: m.initializeReliabilityRetention, shutdown: m.shutdownReliabilityRetention };
    },
  },
  {
    name: 'processSampleRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/processSampleRetention');
      return { init: m.initializeProcessSampleRetention, shutdown: m.shutdownProcessSampleRetention };
    },
  },
  {
    name: 'deviceMetricsRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceMetricsRetention');
      return { init: m.initializeDeviceMetricsRetention, shutdown: m.shutdownDeviceMetricsRetention };
    },
  },
  {
    // #5329 (M365 tenant sync W02) — daily stale-snapshot + score-detail prune.
    name: 'm365SyncRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/m365SyncRetentionWorker');
      return { init: m.initializeM365SyncRetention, shutdown: m.shutdownM365SyncRetention };
    },
  },
  {
    name: 'serviceProcessCheckRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/serviceProcessCheckRetention');
      return { init: m.initializeServiceProcessCheckRetention, shutdown: m.shutdownServiceProcessCheckRetention };
    },
  },
  {
    name: 'changeLogRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/changeLogRetention');
      return { init: m.initializeChangeLogRetention, shutdown: m.shutdownChangeLogRetention };
    },
  },
  {
    name: 'filesystemCleanupRunRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/filesystemCleanupRunRetention');
      return {
        init: m.initializeFilesystemCleanupRunRetention,
        shutdown: m.shutdownFilesystemCleanupRunRetention,
      };
    },
  },
  {
    // #8581 — daily prune of device_restore_point_attempts.
    name: 'restorePointAttemptRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/restorePointAttemptRetention');
      return {
        init: m.initializeRestorePointAttemptRetention,
        shutdown: m.shutdownRestorePointAttemptRetention,
      };
    },
  },
  {
    name: 'wakeAttemptSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wakeAttemptSweep');
      return { init: m.initializeWakeAttemptSweep, shutdown: m.shutdownWakeAttemptSweep };
    },
  },
  {
    name: 'wakeAttemptRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wakeAttemptRetention');
      return { init: m.initializeWakeAttemptRetention, shutdown: m.shutdownWakeAttemptRetention };
    },
  },
  {
    name: 'helperPrincipalTokenRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/helperPrincipalTokenRetention');
      return { init: m.initializeHelperPrincipalTokenRetention, shutdown: m.shutdownHelperPrincipalTokenRetention };
    },
  },
  {
    // #9128 — daily prune of terminal webhook_deliveries rows.
    name: 'webhookDeliveryRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/webhookDeliveryRetention');
      return {
        init: m.initializeWebhookDeliveryRetention,
        shutdown: m.shutdownWebhookDeliveryRetention,
      };
    },
  },
  {
    // #10019/#10020 — daily prune of DNS security events + aggregations, and
    // the background delete of a DNS filter integration.
    name: 'dnsSecurityRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/dnsSecurityRetention');
      return {
        init: m.initializeDnsSecurityRetention,
        shutdown: m.shutdownDnsSecurityRetention,
      };
    },
  },
  {
    name: 'oauthCleanup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/oauthCleanup');
      return { init: m.initializeOauthCleanupWorker, shutdown: m.shutdownOauthCleanupWorker };
    },
  },
  {
    name: 'authBrowserTransitionCleanup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/authBrowserTransitionCleanup');
      return {
        init: m.initializeAuthBrowserTransitionCleanupWorker,
        shutdown: m.shutdownAuthBrowserTransitionCleanupWorker,
      };
    },
  },
  {
    name: 'stripeAccountCacheRefresh',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/stripeAccountCacheRefresh');
      return { init: m.initializeStripeAccountCacheRefreshWorker, shutdown: m.shutdownStripeAccountCacheRefreshWorker };
    },
  },
  {
    name: 'exchangeRateSync',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/exchangeRateSync');
      return { init: m.initializeExchangeRateSyncWorker, shutdown: m.shutdownExchangeRateSyncWorker };
    },
  },
  {
    name: 'oauthRevocationRetryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/oauthRevocationRetryWorker');
      return { init: m.initializeOAuthRevocationRetryWorker, shutdown: m.shutdownOAuthRevocationRetryWorker };
    },
  },
  {
    name: 'mtlsCertificateRevocationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/mtlsCertificateRevocation');
      return { init: m.initializeMtlsCertificateRevocationWorker, shutdown: m.shutdownMtlsCertificateRevocationWorker };
    },
  },
  {
    name: 'authEmailWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/authEmailWorker');
      return { init: m.initializeAuthEmailWorker, shutdown: m.shutdownAuthEmailWorker };
    },
  },
  {
    name: 'quoteSendWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/quoteSendQueue');
      return { init: m.initializeQuoteSendWorker, shutdown: m.shutdownQuoteSendWorker };
    },
  },
  {
    name: 'enrollmentKeyCleanup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/enrollmentKeyCleanup');
      return { init: m.initializeEnrollmentKeyCleanupWorker, shutdown: m.shutdownEnrollmentKeyCleanupWorker };
    },
  },
  {
    name: 'migrationWindowSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/migrationWindowSweep');
      return { init: m.initializeMigrationWindowSweepWorker, shutdown: m.shutdownMigrationWindowSweepWorker };
    },
  },
  {
    // Ticket import framework (#8313 W4): one slice of an import run per job,
    // self-continuing, under the per-partner + global lease. 'global': no
    // socket-local dispatch (verified by workerEntrypointClosure.contract.test.ts).
    name: 'ticketImportWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketImportWorker');
      return { init: m.initializeTicketImportWorker, shutdown: m.shutdownTicketImportWorker };
    },
  },
  {
    name: 'partnerApiIdempotencyRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/partnerApiIdempotencyRetention');
      return { init: m.initializePartnerApiIdempotencyRetentionWorker, shutdown: m.shutdownPartnerApiIdempotencyRetentionWorker };
    },
  },
  {
    // Deletes expired device-provisioning credential handles and retires the
    // pending device credentials they carry. DB only, no socket dispatch.
    name: 'provisionCredentialHandleSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/provisionCredentialHandleSweep');
      return { init: m.initializeProvisionCredentialHandleSweepWorker, shutdown: m.shutdownProvisionCredentialHandleSweepWorker };
    },
  },
  {
    // Global since #4142 W3: its closure no longer reaches agentWs
    // (workerEntrypointClosure.contract.test.ts). Session end evicts the agent
    // socket through the relay facade (services/quickSupportEnd.ts).
    name: 'quickSupportReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/quickSupportReaper');
      return { init: m.initializeQuickSupportReaper, shutdown: m.shutdownQuickSupportReaper };
    },
  },
  {
    // Wisp W02 (#9908): 5-minute grant standing sweep; skips every tick while
    // BREEZE_WISP_ENABLED is off.
    name: 'wispGrantReconciler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wispGrantReconciler');
      return { init: m.initializeWispGrantReconciler, shutdown: m.shutdownWispGrantReconciler };
    },
  },
  {
    // socket-owner for a recorded process-local reason (KEEP_SOCKET_OWNER in
    // workerEntrypointClosure.contract.test.ts): upload session temp files live
    // under tmpdir()/breeze-uploads on the api container that received the
    // chunks, and the api and worker containers each mount their own /tmp
    // tmpfs. Run from the worker container, the reap's unlinks and the orphan
    // sweep would see an empty directory.
    // A shared upload directory (#14253, opt-in) makes any process's tick as
    // good as another's, but no shipped topology has one, so this stays.
    name: 'softwareUploadSessionCleanup',
    placement: 'socket-owner',
    load: async () => {
      const m = await import('../jobs/softwareUploadSessionCleanup');
      return { init: m.initializeSoftwareUploadSessionCleanupWorker, shutdown: m.shutdownSoftwareUploadSessionCleanupWorker };
    },
  },
  {
    name: 'softwareRemediationRequestCleanup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/softwareRemediationRequestCleanup');
      return { init: m.initializeSoftwareRemediationRequestCleanupWorker, shutdown: m.shutdownSoftwareRemediationRequestCleanupWorker };
    },
  },
  {
    name: 'auditRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/auditRetention');
      return { init: m.initializeAuditRetentionWorker, shutdown: m.shutdownAuditRetentionWorker };
    },
  },
  {
    name: 'pamEvidenceRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/pamEvidenceRetention');
      return { init: m.initializePamEvidenceRetentionWorker, shutdown: m.shutdownPamEvidenceRetentionWorker };
    },
  },
  {
    name: 'auditChainVerify',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/auditChainVerify');
      return { init: m.initializeAuditChainVerifyWorker, shutdown: m.shutdownAuditChainVerifyWorker };
    },
  },
  {
    name: 'auditChainAnchor',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/auditChainAnchor');
      return { init: m.initializeAuditChainAnchorWorker, shutdown: m.shutdownAuditChainAnchorWorker };
    },
  },
  {
    name: 'tenantErasure',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/tenantErasure');
      return { init: m.initializeTenantErasureWorker, shutdown: m.shutdownTenantErasureWorker };
    },
  },
  {
    // org-lifecycle Wave 2, Task 4 (#4111): Phase C (audit + erasure handoff)
    // of a completed org merge. Added during the 3.5d-b merge with main —
    // main's static array placed it exactly here, before desktopSessionFinalization.
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'orgMerge',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/orgMerge');
      return { init: m.initializeOrgMergeWorker, shutdown: m.shutdownOrgMergeWorker };
    },
  },
  {
    // #2787: async bulk permanent delete of removed devices.
    //
    // socket-owner for a recorded process-local reason, not the closure (clean
    // since #4142 W3): it unlinks each purged device's screenshot files under
    // SCREENSHOT_DIR, which defaults to the api container's own /tmp tmpfs and
    // is not shared with the worker container. KEEP_SOCKET_OWNER in
    // workerEntrypointClosure.contract.test.ts records the reason. Shared
    // storage (#14253) is opt-in and no shipped topology has it, so this stays;
    // drop both when the shipped topology mounts one directory everywhere.
    name: 'deviceBulkPurge',
    placement: 'socket-owner',
    load: async () => {
      const m = await import('../jobs/deviceBulkPurge');
      return { init: m.initializeDeviceBulkPurgeWorker, shutdown: m.shutdownDeviceBulkPurgeWorker };
    },
  },
  {
    // #2787 item 4: daily purge of removed devices past their org's
    // device_lifecycle retention window.
    //
    // socket-owner for the same recorded process-local reason as
    // deviceBulkPurge above (screenshot files on the api container's /tmp,
    // until a shipped topology shares that directory, #14253); its closure is
    // clean since #4142 W3.
    name: 'removedDevicePurge',
    placement: 'socket-owner',
    load: async () => {
      const m = await import('../jobs/removedDevicePurge');
      return { init: m.initializeRemovedDevicePurge, shutdown: m.shutdownRemovedDevicePurge };
    },
  },
  {
    // Pre-assignment holding area: hourly expiry of devices parked past the
    // window. Global since #4142 W3: it evicts the expired agent's socket
    // through the relay facade, which reaches the owning instance from any role.
    name: 'parkedDeviceExpiry',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/parkedDeviceExpiry');
      return { init: m.initializeParkedDeviceExpiry, shutdown: m.shutdownParkedDeviceExpiry };
    },
  },
  {
    // Pre-assignment holding area: daily hard purge of expired parked
    // devices. Global since #4142 W3: services/deviceLifecycle ->
    // services/deviceDeletion no longer reaches routes/ (the device cascade
    // lists moved to services/deviceCascadeTables.ts).
    name: 'parkedDevicePurge',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/parkedDevicePurge');
      return { init: m.initializeParkedDevicePurge, shutdown: m.shutdownParkedDevicePurge };
    },
  },
  {
    // #8318 wave D-2: daily in-app warning to full partner admins 30 days
    // before a holding-area deploy key expires. `global`: its closure is db,
    // Redis and the notification service, never routes/agentWs.ts.
    name: 'deployKeyExpiryWarning',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deployKeyExpiryWarning');
      return { init: m.initializeDeployKeyExpiryWarning, shutdown: m.shutdownDeployKeyExpiryWarning };
    },
  },
  {
    // #8318 reinstall reattach: every minute, expires reattach intents past
    // their deadline (discarding the staged set, revoking the pending
    // certificate) and prunes terminal ones older than 30 days. `global`: its
    // closure is db + the certificate lifecycle + the audit service, never
    // routes/agentWs.ts.
    name: 'deviceReattachIntentSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceReattachIntentSweep');
      return { init: m.initializeDeviceReattachIntentSweep, shutdown: m.shutdownDeviceReattachIntentSweep };
    },
  },
  {
    name: 'desktopSessionFinalization',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/desktopSessionFinalizationWorker');
      return { init: m.initializeDesktopSessionFinalizationWorker, shutdown: m.shutdownDesktopSessionFinalizationWorker };
    },
  },
  {
    name: 'desktopSessionOrphanRecovery',
    placement: 'global',
    load: async () => {
      const m = await import('../services/desktopSessionOrphanRecovery');
      return { init: m.initializeDesktopSessionOrphanRecovery, shutdown: m.shutdownDesktopSessionOrphanRecovery };
    },
  },
  {
    name: 'playbookRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/playbookRetention');
      return { init: m.initializePlaybookRetention, shutdown: m.shutdownPlaybookRetention };
    },
  },
  {
    name: 'discoveryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/discoveryWorker');
      return { init: m.initializeDiscoveryWorker, shutdown: m.shutdownDiscoveryWorker };
    },
  },
  {
    name: 'networkBaselineWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/networkBaselineWorker');
      return { init: m.initializeNetworkBaselineWorker, shutdown: m.shutdownNetworkBaselineWorker };
    },
  },
  {
    name: 'snmpWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/snmpWorker');
      return { init: m.initializeSnmpWorker, shutdown: m.shutdownSnmpWorker };
    },
  },
  {
    name: 'monitorWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/monitorWorker');
      return { init: m.initializeMonitorWorker, shutdown: m.shutdownMonitorWorker };
    },
  },
  {
    // #5291 W04 — dispatches `script` monitors' diagnostic probes. Global:
    // it reaches agents through the agentCommandRelay facade (via
    // services/scriptDispatch.ts), which relays to the instance that owns the
    // socket (#4142). The repeatable tick is still consumed once per fleet:
    // the queue, not the placement, is what serialises it.
    name: 'monitorScriptWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/monitorScriptWorker');
      return { init: m.initializeMonitorScriptWorker, shutdown: m.shutdownMonitorScriptWorker };
    },
  },
  {
    name: 'unifiWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/unifiWorker');
      return { init: m.initializeUnifiWorker, shutdown: m.shutdownUnifiWorker };
    },
  },
  {
    name: 'unifiTelemetryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/unifiTelemetryWorker');
      return { init: m.initializeUnifiTelemetryWorker, shutdown: m.shutdownUnifiTelemetryWorker };
    },
  },
  {
    name: 'snmpRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/snmpRetention');
      return { init: m.initializeSnmpRetention, shutdown: m.shutdownSnmpRetention };
    },
  },
  {
    name: 'patchComplianceReportWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchComplianceReportWorker');
      return { init: m.initializePatchComplianceReportWorker, shutdown: m.shutdownPatchComplianceReportWorker };
    },
  },
  {
    name: 'patchReportRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchReportRetention');
      return { init: m.initializePatchReportRetentionWorker, shutdown: m.shutdownPatchReportRetentionWorker };
    },
  },
  {
    name: 'reportScheduleWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/reportScheduleWorker');
      return { init: m.initializeReportScheduleWorker, shutdown: m.shutdownReportScheduleWorker };
    },
  },
  {
    name: 'cveEnrichmentWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/cveEnrichmentWorker');
      return { init: m.initializeCveEnrichmentWorker, shutdown: m.shutdownCveEnrichmentWorker };
    },
  },
  {
    name: 'wingetIndexSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wingetIndexSyncWorker');
      return { init: m.initializeWingetIndexSyncWorker, shutdown: m.shutdownWingetIndexSyncWorker };
    },
  },
  {
    name: 'vulnerabilityJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/vulnerabilityJobs');
      return { init: m.initializeVulnerabilityJobs, shutdown: m.shutdownVulnerabilityJobs };
    },
  },
  {
    name: 'dnsSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/dnsSyncJob');
      return { init: m.initializeDnsSyncJob, shutdown: m.shutdownDnsSyncJob };
    },
  },
  {
    name: 's1SyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/s1Sync');
      return { init: m.initializeS1SyncJob, shutdown: m.shutdownS1SyncJob };
    },
  },
  {
    name: 'huntressSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/huntressSync');
      return { init: m.initializeHuntressSyncJob, shutdown: m.shutdownHuntressSyncJob };
    },
  },
  {
    // Backup provider integration W02 (#6008 / #6010). 'global': its runtime
    // import closure reaches alertService + eventBus but no socket-local
    // dispatch — the same shape as monitorWorker and warrantyWorker, both
    // 'global'. Verified mechanically by workerEntrypointClosure.contract.test.ts.
    name: 'backupProviderSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupProviderSync');
      return { init: m.initializeBackupProviderSyncJob, shutdown: m.shutdownBackupProviderSyncJob };
    },
  },
  {
    // EDR provider framework (#8164). 'global': its import closure reaches no socket-local
    // dispatch. Re-verified in W02 (#8166) after the Phase 4 notifier added alertService +
    // eventBus imports: workerEntrypointClosure.contract.test.ts stays green.
    name: 'edrProviderSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/edrProviderSync');
      return { init: m.initializeEdrProviderSyncJob, shutdown: m.shutdownEdrProviderSyncJob };
    },
  },
  {
    // Security agent coverage reconciliation (#6960 W03). 'global': its import
    // closure reaches alertService + eventBus (createSourcedAlert) but no
    // socket-local dispatch, the same shape as edrProviderSyncWorker.
    name: 'securityAgentCoverageWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/securityAgentCoverageWorker');
      return { init: m.initializeSecurityAgentCoverageWorker, shutdown: m.shutdownSecurityAgentCoverageWorker };
    },
  },
  {
    // global: the runtime import closure no longer reaches routes/agentWs.ts or
    // services/agentCommandAwait.ts (it once did, via m365Sync/run.ts ->
    // readActionService -> aiTools -> commandQueue; M365 tenant sync W04, #5331).
    // Flipped from socket-owner in #4142 when the closure oracle found it clean;
    // workerEntrypointClosure.contract.test.ts now guards it in both directions.
    name: 'm365SyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/m365SyncWorker');
      return { init: m.initializeM365SyncWorker, shutdown: m.shutdownM365SyncWorker };
    },
  },
  {
    name: 'pax8SyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/pax8SyncWorker');
      return { init: m.initializePax8SyncWorkers, shutdown: m.shutdownPax8SyncWorkers };
    },
  },
  {
    name: 'cippSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/cippSyncWorker');
      return { init: m.initCippSyncWorker, shutdown: m.shutdownCippSyncWorker };
    },
  },
  {
    name: 'tdSynnexSftpSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/tdSynnexSftpSyncWorker');
      return { init: m.initializeTdSynnexSftpWorkers, shutdown: m.shutdownTdSynnexSftpWorkers };
    },
  },
  {
    name: 'logForwardingWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/logForwardingWorker');
      return { init: m.initializeLogForwardingWorker, shutdown: m.shutdownLogForwardingWorker };
    },
  },
  {
    name: 'patchJobWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchJobExecutor');
      return { init: m.initializePatchJobWorkers, shutdown: m.shutdownPatchJobWorkers };
    },
  },
  {
    name: 'patchSchedulerWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/patchSchedulerWorker');
      return { init: m.initializePatchSchedulerWorker, shutdown: m.shutdownPatchSchedulerWorker };
    },
  },
  {
    // Vendor updates (#11065): the not-returned monitor, scheduled runs, nightly
    // reboots and schedule releases. It dispatches device commands through the
    // relay facade (#4142), so it is `global`.
    name: 'oemUpdatesWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/oemUpdatesWorker');
      return { init: m.initializeOemUpdatesWorker, shutdown: m.shutdownOemUpdatesWorker };
    },
  },
  {
    name: 'maintenanceRebootWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/maintenanceRebootWorker');
      return { init: m.initializeMaintenanceRebootWorker, shutdown: m.shutdownMaintenanceRebootWorker };
    },
  },
  {
    name: 'backupWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupWorker');
      return { init: m.initializeBackupWorker, shutdown: m.shutdownBackupWorker };
    },
  },
  {
    // Expired-snapshot cleanup on its own single-slot queue, so a long run
    // never holds a backupWorker slot (#12061).
    name: 'backupSnapshotCleanupWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupSnapshotCleanupWorker');
      return { init: m.initializeBackupSnapshotCleanupWorker, shutdown: m.shutdownBackupSnapshotCleanupWorker };
    },
  },
  {
    name: 'backupSnapshotFileIndexWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupSnapshotFileIndexWorker');
      return { init: m.initializeBackupSnapshotFileIndexWorker, shutdown: m.shutdownBackupSnapshotFileIndexWorker };
    },
  },
  {
    name: 'backupSnapshotAttestationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupSnapshotAttestationWorker');
      return { init: m.initializeBackupSnapshotAttestationWorker, shutdown: m.shutdownBackupSnapshotAttestationWorker };
    },
  },
  {
    // Brokered backup writes: durable multipart aborts, sealing completion
    // and abandonment of snapshot id reservations (every 5 minutes).
    name: 'backupWriteSessionJanitor',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupWriteSessionJanitor');
      return { init: m.initializeBackupWriteSessionJanitor, shutdown: m.shutdownBackupWriteSessionJanitor };
    },
  },
  {
    name: 'sensitiveDataWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/sensitiveDataJobs');
      return { init: m.initializeSensitiveDataWorkers, shutdown: m.shutdownSensitiveDataWorkers };
    },
  },
  {
    // #6263 W01. Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'securityScanWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/securityScanJobs');
      return { init: m.initializeSecurityScanWorkers, shutdown: m.shutdownSecurityScanWorkers };
    },
  },
  {
    name: 'peripheralJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/peripheralJobs');
      return { init: m.initializePeripheralJobs, shutdown: m.shutdownPeripheralJobs };
    },
  },
  {
    // #4630 — dynamic device group membership re-evaluation. global: its closure
    // (services/groupMembership.ts -> jobs/peripheralJobs.ts) is clean of
    // socket-local dispatch and peripheralJobs is itself global. Verified by
    // workerEntrypointClosure.contract.test.ts, not by guessing.
    name: 'deviceGroupJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceGroupJobs');
      return { init: m.initializeDeviceGroupJobs, shutdown: m.shutdownDeviceGroupJobs };
    },
  },
  {
    // global: groupMembership reaches peripheralJobs, and neither reaches
    // socket-local dispatch (closure verified clean by
    // workerEntrypointClosure.contract.test.ts).
    name: 'partnerGroupEvaluationJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/partnerGroupEvaluationJobs');
      return { init: m.initializePartnerGroupEvaluationJobs, shutdown: m.shutdownPartnerGroupEvaluationJobs };
    },
  },
  {
    // global: the org-group evaluation queue (#13184 W1a). groupMembership
    // reaches peripheralJobs, and neither reaches socket-local dispatch
    // (closure verified by workerEntrypointClosure.contract.test.ts).
    name: 'orgGroupEvaluationJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/orgGroupEvaluationJobs');
      return { init: m.initializeOrgGroupEvaluationJobs, shutdown: m.shutdownOrgGroupEvaluationJobs };
    },
  },
  {
    // global: four times an hour, queues an evaluation of every dynamic group
    // with a time-relative rule (#13184 C5). It evaluates nothing itself.
    name: 'timeRelativeGroupSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/timeRelativeGroupSweep');
      return { init: m.initializeTimeRelativeGroupSweep, shutdown: m.shutdownTimeRelativeGroupSweep };
    },
  },
  {
    // global: hourly, converts saved filters into dynamic org groups (#13184 C7).
    // SAVED_FILTER_CONVERSION_MODE: off | report (writes nothing) | enforce (default).
    name: 'savedFilterConversion',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/savedFilterConversion');
      return { init: m.initializeSavedFilterConversion, shutdown: m.shutdownSavedFilterConversion };
    },
  },
  {
    name: 'c2cBackupWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/c2cBackupWorker');
      return { init: m.initializeC2cBackupWorker, shutdown: m.shutdownC2cBackupWorker };
    },
  },
  {
    name: 'backupSlaWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupSlaWorker');
      return { init: m.initializeBackupSlaWorker, shutdown: m.shutdownBackupSlaWorker };
    },
  },
  {
    name: 'backupSeedMonitor',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/backupSeedMonitor');
      return { init: m.initializeBackupSeedMonitor, shutdown: m.closeBackupSeedMonitor };
    },
  },
  {
    name: 'drExecutionWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/drExecutionWorker');
      return { init: m.initializeDrExecutionWorker, shutdown: m.shutdownDrExecutionWorker };
    },
  },
  {
    name: 'recoveryMediaWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/recoveryMediaWorker');
      return { init: m.initializeRecoveryMediaWorker, shutdown: m.shutdownRecoveryMediaWorker };
    },
  },
  {
    name: 'warrantyWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../services/warrantyWorker');
      return { init: m.initializeWarrantyWorker, shutdown: m.shutdownWarrantyWorker };
    },
  },
  {
    name: 'ssoDomainRecheckWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../services/ssoDomainRecheckWorker');
      return { init: m.initializeSsoDomainRecheckWorker, shutdown: m.shutdownSsoDomainRecheckWorker };
    },
  },
  {
    name: 'portalDomainRecheckWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../services/portalDomainRecheckWorker');
      return { init: m.initializePortalDomainRecheckWorker, shutdown: m.shutdownPortalDomainRecheckWorker };
    },
  },
  {
    name: 'incidentCorrelationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/incidentJobs');
      return { init: m.initializeIncidentCorrelationWorker, shutdown: m.shutdownIncidentCorrelationWorker };
    },
  },
  {
    name: 'incidentTimelineEnricher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/incidentJobs');
      return { init: m.initializeIncidentTimelineEnricher, shutdown: m.shutdownIncidentTimelineEnricher };
    },
  },
  {
    name: 'incidentSlaMonitor',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/incidentJobs');
      return { init: m.initializeIncidentSlaMonitor, shutdown: m.shutdownIncidentSlaMonitor };
    },
  },
  {
    name: 'staleCommandReaper',
    placement: 'global',
    // #7105: the reaper needs only Postgres, and without it silent commands
    // and backup jobs never terminalise — keep it running when Redis is down.
    runsWithoutRedis: true,
    load: async () => {
      const m = await import('../jobs/staleCommandReaper');
      return {
        init: m.initializeStaleCommandReaper,
        shutdown: m.shutdownStaleCommandReaper,
        startWithoutRedis: m.startStaleCommandReaperWithoutRedis,
      };
    },
  },
  {
    name: 'softwareDeploymentScheduler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/softwareDeploymentScheduler');
      return { init: m.initializeSoftwareDeploymentScheduler, shutdown: m.shutdownSoftwareDeploymentScheduler };
    },
  },
  {
    name: 'pamJobs',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/pamJobs');
      return { init: m.initializePamJobs, shutdown: m.shutdownPamJobs };
    },
  },
  {
    name: 'networkIsolationSweeper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/networkIsolationSweeper');
      return { init: m.initializeNetworkIsolationSweeper, shutdown: m.shutdownNetworkIsolationSweeper };
    },
  },
  {
    name: 'approvalExpiryReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/approvalExpiryReaper');
      return { init: m.initializeApprovalExpiryReaper, shutdown: m.shutdownApprovalExpiryReaper };
    },
  },
  {
    name: 'workspaceReaper',
    // 'global', like approvalExpiryReaper: it touches Postgres and the sandbox
    // vendor only — no agent WS, no socket-local dispatch — so any role may
    // host it, and exactly one instance claims each row (FOR UPDATE SKIP
    // LOCKED). Not flag-gated on purpose; see the job's header.
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/workspaceReaper');
      return { init: m.initializeWorkspaceReaper, shutdown: m.shutdownWorkspaceReaper };
    },
  },
  {
    name: 'offboardingDrainReaper',
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/offboardingDrainReaper');
      return { init: m.initializeOffboardingDrainReaper, shutdown: m.shutdownOffboardingDrainReaper };
    },
  },
  {
    name: 'intentOutboxPublisher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/intentOutboxPublisher');
      return { init: m.initializeIntentOutboxPublisher, shutdown: m.shutdownIntentOutboxPublisher };
    },
  },
  {
    // #5205 W05 (#5210): drains ai_operator_task_outbox into the
    // ai-operator-coordinator queue W06's coordinator will consume. Same
    // placement/precedent as intentOutboxPublisher above.
    name: 'aiOperatorTaskOutboxPublisher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiOperatorTaskOutboxPublisher');
      return {
        init: m.initializeAiOperatorTaskOutboxPublisher,
        shutdown: m.shutdownAiOperatorTaskOutboxPublisher,
      };
    },
  },
  {
    // #5205 W06 (#5211): consumes the `ai-operator-coordinator` queue the W05
    // publisher feeds, plus its own 15s reconciler tick.
    name: 'aiOperatorTaskWorker',
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiOperatorTaskWorker');
      return {
        init: m.initializeAiOperatorTaskWorker,
        shutdown: m.shutdownAiOperatorTaskWorker,
      };
    },
  },
  {
    name: 'pamActuationWorker',
    // Immediate delivery uses the canonical command claim; the relay delivers to agents owned by another API.
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/pamActuationWorker');
      return { init: m.initializePamActuationWorker, shutdown: m.shutdownPamActuationWorker };
    },
  },
  {
    name: 'intentExpiryReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/intentExpiryReaper');
      return { init: m.initializeIntentExpiryReaper, shutdown: m.shutdownIntentExpiryReaper };
    },
  },
  {
    name: 'intentReleaseWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/intentReleaseWorker');
      return { init: m.initializeIntentReleaseWorker, shutdown: m.shutdownIntentReleaseWorker };
    },
  },
  {
    name: 'stripeReconcileSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/stripeReconcileSweep');
      return { init: m.initializeStripeReconcileSweep, shutdown: m.shutdownStripeReconcileSweep };
    },
  },
  {
    name: 'stripeSessionRevocationSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/stripeSessionRevocationSweep');
      return { init: m.initializeStripeSessionRevocationSweep, shutdown: m.shutdownStripeSessionRevocationSweep };
    },
  },
  {
    name: 'ticketAttachmentReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketAttachmentReaper');
      return { init: m.initializeTicketAttachmentReaper, shutdown: m.shutdownTicketAttachmentReaper };
    },
  },
  {
    name: 'quoteExpiryReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/quoteExpiryReaper');
      return { init: m.initializeQuoteExpiryReaper, shutdown: m.shutdownQuoteExpiryReaper };
    },
  },
  {
    name: 'agreementRequestExpiryReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/agreementRequestExpiryReaper');
      return { init: m.initializeAgreementRequestExpiryReaper, shutdown: m.shutdownAgreementRequestExpiryReaper };
    },
  },
  {
    // Boot-time cleanup of BullMQ queues whose job code was deleted (repeat
    // keys + delayed occurrences left in Redis). First entry: the W3 portal
    // identity drift report, retired by portal registration W10 (#11387).
    name: 'retiredQueueCleanup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/retiredQueues');
      return { init: m.initializeRetiredQueueCleanup, shutdown: m.shutdownRetiredQueueCleanup };
    },
  },
  {
    // Portal registration W8 (#11385, plan D10): directory deprovisioning —
    // apply-run, the daily Google pass and the hourly recovery sweep.
    name: 'portalDirectoryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('./portalDirectory/worker');
      return { init: m.initializePortalDirectoryWorker, shutdown: m.shutdownPortalDirectoryWorker };
    },
  },
  {
    // #9075 W4a (OD8 B): automatic agreement-request reminders (hourly sweep).
    name: 'agreementRequestAutoReminder',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/agreementRequestAutoReminder');
      return { init: m.initializeAgreementRequestAutoReminder, shutdown: m.shutdownAgreementRequestAutoReminder };
    },
  },
  {
    name: 'suppressionExpiryReaper',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/suppressionExpiryReaper');
      return { init: m.initializeSuppressionExpiryReaper, shutdown: m.shutdownSuppressionExpiryReaper };
    },
  },
  {
    name: 'ticketNotifyWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketNotifyWorker');
      return { init: m.initializeTicketNotifyWorker, shutdown: m.shutdownTicketNotifyWorker };
    },
  },
  {
    // #3828 wave-6-3 task 2. Same shape/precedent as intentOutboxPublisher —
    // drains ticket_outbox onto the generic eventBus. No agent-socket-local
    // dispatch dependency, so 'global'.
    name: 'ticketOutboxPublisher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketOutboxPublisher');
      return { init: m.initializeTicketOutboxPublisher, shutdown: m.shutdownTicketOutboxPublisher };
    },
  },
  {
    // Caller verification (#6354 W01) — post-commit publisher: rejection
    // notifications (in-app + email) and W02/W03 challenge delivery/timeouts,
    // driven off scalar markers on the verification row. Workstation
    // delivery (W02) claims the pre-created caller_verify command through the
    // heartbeat's claim-time eligibility and pushes it through the relay
    // facade. `global` since #4142 moved commandQueue onto the facade: the
    // closure no longer reaches socket-local dispatch.
    name: 'callerVerificationPublisher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/callerVerificationPublisher');
      return { init: m.initializeCallerVerificationPublisher, shutdown: m.shutdownCallerVerificationPublisher };
    },
  },
  {
    // Caller verification (#6354 W02) — repairs workstation decisions the
    // transports could not finish (terminal command results, late "not me"
    // receipts) through the same leaf result handler. `global` since #4142:
    // the caller-verification graph (workstation delivery, commandQueue) now
    // reaches agents only through the relay facade.
    name: 'callerVerificationReconciliation',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/callerVerificationReconciliation');
      return { init: m.initializeCallerVerificationReconciliation, shutdown: m.shutdownCallerVerificationReconciliation };
    },
  },
  {
    name: 'ticketSlaWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketSlaWorker');
      return { init: m.initializeTicketSlaWorker, shutdown: m.shutdownTicketSlaWorker };
    },
  },
  {
    // #8973 W4: one-shot holiday recompute of business-calendar SLA deadlines.
    name: 'businessCalendarRecomputeWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/businessCalendarRecomputeWorker');
      return { init: m.initializeBusinessCalendarRecomputeWorker, shutdown: m.shutdownBusinessCalendarRecomputeWorker };
    },
  },
  {
    name: 'inboundEmailWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/inboundEmailWorker');
      return { init: m.initializeInboundEmailWorker, shutdown: m.shutdownInboundEmailWorker };
    },
  },
  {
    // Gmail mark-handled (#7949): its own queue so ticket intake never waits on Gmail.
    name: 'gmailMarkHandledWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/gmailMarkHandledWorker');
      return { init: m.initializeGmailMarkHandledWorker, shutdown: m.shutdownGmailMarkHandledWorker };
    },
  },
  {
    name: 'ticketMailboxPollWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/ticketMailboxPollWorker');
      return { init: m.initializeTicketMailboxPollWorker, shutdown: m.shutdownTicketMailboxPollWorker };
    },
  },
  {
    name: 'invoiceWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/invoiceWorker');
      return { init: m.initializeInvoiceWorkers, shutdown: m.shutdownInvoiceWorkers };
    },
  },
  {
    name: 'autopayWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/autopayWorker');
      return { init: m.initializeAutopayWorkers, shutdown: m.shutdownAutopayWorkers };
    },
  },
  {
    // #3828 wave-6-4 task 2. Same shape/precedent as ticketOutboxPublisher —
    // drains metric_anomaly_incidents' dispatch marker onto the generic
    // eventBus. No agent-socket-local dispatch dependency, so 'global'.
    name: 'metricAnomalyIncidentPublisher',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/metricAnomalyIncidentPublisher');
      return {
        init: m.initializeMetricAnomalyIncidentPublisher,
        shutdown: m.shutdownMetricAnomalyIncidentPublisher,
      };
    },
  },
  {
    name: 'contractWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/contractWorker');
      return { init: m.initializeContractWorkers, shutdown: m.shutdownContractWorkers };
    },
  },
  {
    // Service deliverables W02 (#5573 spec §5.1). Two Workers, one initializer:
    // the daily `deliverable-jobs` sweep and the first `contract-events`
    // consumer. 'global' because workerEntrypointClosure.contract.test.ts says
    // so — if it reports the closure reaching routes/agentWs.ts, flip to
    // 'socket-owner', never loosen the test.
    name: 'deliverableWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deliverableWorker');
      return { init: m.initializeDeliverableWorkers, shutdown: m.shutdownDeliverableWorkers };
    },
  },
  {
    // Wave 5B (#3827 Task 4): 48h sweep of `ai_unattended_exposure`, the
    // org-wide blast-cap ledger the act + policy-decide lanes share. No
    // route graph / socket import anywhere in its closure — `global`, same
    // placement as every other retention worker above.
    name: 'aiUnattendedExposureRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiUnattendedExposureRetention');
      return { init: m.initializeAiUnattendedExposureRetention, shutdown: m.shutdownAiUnattendedExposureRetention };
    },
  },
  {
    // #7600 W02: daily prune of the append-only `ai_invocations` ledger as
    // breeze_audit_admin. No route graph / socket import in its closure.
    name: 'aiInvocationRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiInvocationRetention');
      return { init: m.initializeAiInvocationRetention, shutdown: m.shutdownAiInvocationRetention };
    },
  },
  {
    // #4120: daily fold of expired `llm_egress_events` rows into
    // `llm_egress_daily_rollups`. db + services only — `global`.
    name: 'llmEgressRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/llmEgressRetention');
      return { init: m.initializeLlmEgressRetention, shutdown: m.shutdownLlmEgressRetention };
    },
  },
  {
    // #4342 W5 — report-only history retention sweep (twelve targets).
    name: 'historyRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/historyRetention');
      return {
        init: m.initializeHistoryRetention,
        shutdown: m.shutdownHistoryRetention,
      };
    },
  },
  {
    // #7608 W10: daily AI chargeback close. Its closure is db + services only
    // (no route graph, no socket import) — `global`, like the retention workers.
    name: 'aiChargebackWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiChargebackWorker');
      return { init: m.initializeAiChargebackWorker, shutdown: m.shutdownAiChargebackWorker };
    },
  },
  {
    // Phase 2 wave P2-1 (alert verdicts), task 13: delayed BullMQ job that
    // admits a verdict run for an alert that stays open and uncorrelated for
    // UNGROUPED_VERDICT_DELAY_MINUTES. Its closure reaches
    // `enqueueVerdictRunForAlert` (alertVerdictSubscriber.ts) ->
    // `createAndEnqueueAgentRun` (runService.ts). Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'alertVerdictScheduler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/alertVerdictScheduler');
      return { init: m.initializeAlertVerdictScheduler, shutdown: m.shutdownAlertVerdictScheduler };
    },
  },
  {
    // Phase 2 wave P2-2 (scheduled sweeps), task 9: the fixed 5-minute tick
    // over `ai_agent_schedules` plus the per-org occurrence fan-out.
    //
    // `global`: `workerEntrypointClosure.contract.test.ts` (the mechanical
    // authority) shows this entry's runtime closure reaches neither
    // `routes/agentWs.ts` nor `services/agentCommandAwait.ts`. Its own
    // deepest AI dependency is `runService.createAndEnqueueAgentRun`, which
    // only INSERTS a run row and enqueues; the run executes later in
    // `aiAgentRunner`.
    name: 'aiAgentSweepScheduler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiAgentSweepScheduler');
      return { init: m.initializeAiAgentSweepScheduler, shutdown: m.shutdownAiAgentSweepScheduler };
    },
  },
  {
    // Wisp W05b Task 9 (#9917): the 5-minute wake tick (entitlement
    // reconcile, watch stop, floor-tick round-robin, due watches, pollers)
    // plus the debounced per-(grant, org) assess jobs. Registered
    // unconditionally; the tick and the job return at once when Wisp is off.
    // `global`, verified by workerEntrypointClosure.contract.test.ts: like
    // aiAgentSweepScheduler, its deepest AI dependency is
    // runService.createAndEnqueueAgentRun (insert + enqueue only).
    name: 'wispWakeScheduler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/wispWakeScheduler');
      return { init: m.initializeWispWakeScheduler, shutdown: m.shutdownWispWakeScheduler };
    },
  },
  {
    // QuickBooks Phase C, Task 4 (invoice push worker). `global`, verified by
    // `workerEntrypointClosure.contract.test.ts`'s per-entry check: this
    // module's runtime closure (accountingConnectionService, accountingTokens,
    // accountingInvoicePush, the QuickBooks provider) never reaches
    // `routes/agentWs.ts` or `services/agentCommandAwait.ts` — no socket
    // ownership, no agent involvement at all.
    name: 'accountingSyncWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/accountingSyncWorker');
      return { init: m.initializeAccountingSyncWorkers, shutdown: m.shutdownAccountingSyncWorkers };
    },
  },
  {
    // QuickBooks Phase D, Task 4 (payment pull-back): the CDC reconcile worker
    // plus its 15-minute sweep. `global`, and NOT copied from the sibling
    // above on faith — `workerEntrypointClosure.contract.test.ts` re-derives
    // this module's real runtime import closure per entry and is the authority.
    name: 'accountingReconcileWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/accountingReconcileWorker');
      return { init: m.initializeAccountingReconcileWorkers, shutdown: m.shutdownAccountingReconcileWorkers };
    },
  },
  {
    // Phase 2 wave P2-6 (value accounting), task A5: nightly scan + per-org
    // impact rollup fan-out.
    //
    // `global`: its runtime import closure is `services/aiAgents/impactRollup.ts`
    // (db + schema + the frozen IMPACT_FIX_TOOLS literal) — it never reaches
    // `runService.createAndEnqueueAgentRun`, `routes/agentWs.ts` or
    // `services/agentCommandAwait.ts`. Do NOT copy this value by analogy:
    // `workerEntrypointClosure.contract.test.ts` is the mechanical authority
    // and must be run for this entry (see CLAUDE.md — never relitigate
    // placement by guessing).
    name: 'aiAgentImpactRollup',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiAgentImpactRollup');
      return { init: m.initializeAiAgentImpactRollupWorker, shutdown: m.shutdownAiAgentImpactRollupWorker };
    },
  },
  {
    // Phase 2 wave P2-5 (#4192), Task 9: retention sweep for the
    // `ai_agent_op_evidence` ledger. `global`, same reasoning as
    // `aiUnattendedExposureRetention` above — this module's closure reaches
    // only `db` + `services/retentionMetrics.ts`; it must never import
    // `aiTools.ts` (the promotion executor lives there and would drag
    // socket-local dispatch into what is otherwise a plain batched DELETE).
    name: 'aiAgentGraduation',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiAgentGraduationWorker');
      return { init: m.initializeAiAgentGraduationWorker, shutdown: m.shutdownAiAgentGraduationWorker };
    },
  },
  {
    // W02 (#5612): the script-review worker turns a `proposed` script
    // proposal into `reviewed`/`review_failed` via an independent model
    // review. `global` — its closure is db/schema, Redis, the Anthropic SDK
    // (via llmConfigResolver), and the AI budget/cost services; it never
    // touches `routes/agentWs.ts` or `services/agentCommandAwait.ts`.
    // Verified by workerEntrypointClosure.contract.test.ts like every other
    // entry. Attached unconditionally (`requiredWhen: 'redis'` in the
    // readiness manifest): BREEZE_AI_SCRIPT_AUTHORING_ENABLED gates the
    // PRODUCER (propose_script), so with the flag off the queue is simply
    // empty — same precedent as aiAgentGraduation.
    name: 'scriptReviewWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/scriptReviewWorker');
      return { init: m.initializeScriptReviewWorker, shutdown: m.shutdownScriptReviewWorker };
    },
  },
  {
    // W03 (#5612): evaluates a proposal's verification claim after its
    // execution lands. Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'scriptVerifyWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/scriptVerifyWorker');
      return { init: m.initializeScriptVerifyWorker, shutdown: m.shutdownScriptVerifyWorker };
    },
  },
  {
    // #4342 W2 — report-only retention sweep (scriptExecutionRetention).
    name: 'scriptExecutionRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/scriptExecutionRetention');
      return {
        init: m.initializeScriptExecutionRetention,
        shutdown: m.shutdownScriptExecutionRetention,
      };
    },
  },
  {
    // Reclaims durable AI budget reservations whose
    // TTL passed without settling. `global` — the sweep is one UPDATE with no
    // socket-local state, and leaving it to the socket owner would mean a
    // worker-only deployment never reclaims a held cap. Its module closure
    // reaches only `db`, `services/redis` and `services/sentry`.
    name: 'aiBudgetReservationSweep',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiBudgetReservationSweep');
      return {
        init: m.initializeAiBudgetReservationSweep,
        shutdown: m.shutdownAiBudgetReservationSweep,
      };
    },
  },
  {
    // #5306 — daily email nudge for the MFA enrolment grace window. `global`:
    // its closure is db + email/i18n/recipientLocale + services/mfaPolicy.ts
    // (role/settings reads only), never routes/agentWs.ts.
    name: 'mfaEnrollmentNoticeWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/mfaEnrollmentNotice');
      return {
        init: m.initializeMfaEnrollmentNoticeWorker,
        shutdown: m.shutdownMfaEnrollmentNoticeWorker,
      };
    },
  },
  {
    // #5290 (Monitoring & automation unification, W03) — daily prune of
    // CLOSED monitor_episodes rows past the 400-day retention window.
    name: 'monitorEpisodeRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/monitorEpisodeRetention');
      return {
        init: m.initializeMonitorEpisodeRetention,
        shutdown: m.shutdownMonitorEpisodeRetention,
      };
    },
  },
  {
    // #8164 (EDR provider framework, W02) — daily prune of terminal
    // edr_detections rows past the 180-day retention window.
    name: 'edrDetectionRetentionWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/edrDetectionRetention');
      return {
        init: m.initializeEdrDetectionRetention,
        shutdown: m.shutdownEdrDetectionRetention,
      };
    },
  },
  {
    // #4342 W3 — daily closed-alert retention (report-only until
    // ALERT_RETENTION_ENFORCE=true), then orphaned correlation groups.
    name: 'alertRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/alertRetention');
      return { init: m.initializeAlertRetention, shutdown: m.shutdownAlertRetention };
    },
  },
  {
    // #4248 W03 (AI Scorecard #5757) — 15-minute sweep over unsettled
    // report_run_deliveries: re-attempts pending narrative emails the
    // finalizer never reached, marks stale claims `unknown` (never resends).
    name: 'reportRunDeliveryReconciler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/reportRunDeliveryReconciler');
      return {
        init: m.initializeReportRunDeliveryReconciler,
        shutdown: m.shutdownReportRunDeliveryReconciler,
      };
    },
  },
  {
    // Tool Catalog W1 (#5215 / #5216), Task A6 — reconciles a tool source's
    // remote MCP tool listing (tier proposal, revisions, removals). No-ops
    // when TOOL_SOURCES_ENABLED is off.
    name: 'toolSourceDiscoveryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/toolSourceDiscoveryWorker');
      return { init: m.initializeToolSourceDiscoveryWorkers, shutdown: m.shutdownToolSourceDiscoveryWorkers };
    },
  },
  {
    // Tool catalog W04 (#5219), Task A8 — executes flow run slices
    // (flow-runs queue). Runs with the flag off too, so a queued run ends
    // `flows_disabled` instead of waiting. Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'flowRunner',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/flowRunner');
      return { init: m.initializeFlowRunner, shutdown: m.shutdownFlowRunner };
    },
  },
  {
    // Task A8 — 60 s sweep re-enqueueing runs whose wake was lost and
    // pausing event flows when event delivery stops being durable.
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'flowRunReconciler',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/flowRunReconciler');
      return { init: m.initializeFlowRunReconciler, shutdown: m.shutdownFlowRunReconciler };
    },
  },
  {
    // Task A8 — daily flow run body pruning (rows are kept).
    name: 'flowRunRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/flowRunRetention');
      return { init: m.initializeFlowRunRetention, shutdown: m.shutdownFlowRunRetention };
    },
  },
  {
    // Task A9 — 60 s schedule-trigger tick (one global repeatable over the
    // enabled schedule flows; partner-wide flows fan out per live org).
    // Global since #4142 W2: its closure no longer reaches agentWs (workerEntrypointClosure.contract.test.ts).
    name: 'flowScheduleTick',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/flowScheduleTick');
      return { init: m.initializeFlowScheduleTick, shutdown: m.shutdownFlowScheduleTick };
    },
  },
  {
    // Partner sending domains W03. The ONE place that calls the email-domain
    // provider (spec §2). `initializeSendingDomainsWorker` returns before
    // constructing anything when EMAIL_DOMAINS_PROVIDER is unset, which is the
    // default — hence the matching 'sending_domains_configured' readiness rule.
    // placement 'global': the module's runtime import closure (domainSync ->
    // providerRegistry/adapters -> services/email.ts, opsAlerts, partnerTrust,
    // auditEvents, db, redis) reaches neither routes/agentWs.ts nor
    // services/agentCommandAwait.ts.
    name: 'sendingDomainsWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/sendingDomainsWorker');
      return { init: m.initializeSendingDomainsWorker, shutdown: m.shutdownSendingDomainsWorker };
    },
  },
  {
    // AI Suggested Fixes W1 — 5-minute fix-outcome sweeper. `global`: its
    // closure is db + fixMemory services + outcomeProbes, never routes or
    // socket-local dispatch (workerEntrypointClosure.contract.test.ts).
    name: 'fixOutcomeWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/fixOutcomeWorker');
      return { init: m.initializeFixOutcomeWorker, shutdown: m.shutdownFixOutcomeWorker };
    },
  },
  // AI model registry W01 (#7599): platform model discovery (ai-model-discovery queue).
  {
    name: 'aiModelDiscoveryWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/aiModelDiscoveryWorker');
      return { init: m.initializeAiModelDiscoveryWorker, shutdown: m.shutdownAiModelDiscoveryWorker };
    },
  },
  // Workload image currency W05 (#8194): 30-minute registry pass. `global`:
  // its closure is db + services/imageCurrency (urlSafety), never routes or
  // socket-local dispatch (workerEntrypointClosure.contract.test.ts).
  {
    name: 'imageCurrencyWorker',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/imageCurrencyWorker');
      return { init: m.initializeImageCurrencyWorker, shutdown: m.shutdownImageCurrencyWorker };
    },
  },
  // Portal registration W6 (#11383): customer-portal self-registration
  // submits (one event-driven job each; no schedule). `global`: its import
  // closure (routes/portal helpers, capabilityTokens, email, redis) no longer
  // reaches socket-local dispatch since the cross-process socket teardown
  // (#11526), and it touches no agent socket or process-local state.
  {
    name: 'portalSelfRegistrationWorker',
    placement: 'global',
    load: async () => {
      const m = await import('./portalSelfRegistration/worker');
      return { init: m.initializePortalSelfRegistrationWorker, shutdown: m.shutdownPortalSelfRegistrationWorker };
    },
  },
  // #11737 — hourly report-first retention for agent health and software
  // inventory observation history. `global`: its closure is db + the
  // retention runner, nothing socket-local.
  {
    name: 'observationRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/observationRetention');
      return { init: m.initializeObservationRetention, shutdown: m.shutdownObservationRetention };
    },
  },
  // #13018 W01b — daily report-first retention for the two network printer
  // daily-readings tables. `global`: its closure is db + the retention runner.
  {
    name: 'networkPrinterReadingsRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/networkPrinterReadingsRetention');
      return {
        init: m.initializeNetworkPrinterReadingsRetention,
        shutdown: m.shutdownNetworkPrinterReadingsRetention,
      };
    },
  },
  {
    // #4342 W1 — report-only retention sweep (deviceCommandRetention).
    name: 'deviceCommandRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceCommandRetention');
      return {
        init: m.initializeDeviceCommandRetention,
        shutdown: m.shutdownDeviceCommandRetention,
      };
    },
  },
  {
    // #4342 W1 — report-only retention sweep (filesystemSnapshotRetention).
    name: 'filesystemSnapshotRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/filesystemSnapshotRetention');
      return {
        init: m.initializeFilesystemSnapshotRetention,
        shutdown: m.shutdownFilesystemSnapshotRetention,
      };
    },
  },
  {
    // #4342 W1 — report-only retention sweep (networkMonitorResultRetention).
    name: 'networkMonitorResultRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/networkMonitorResultRetention');
      return {
        init: m.initializeNetworkMonitorResultRetention,
        shutdown: m.shutdownNetworkMonitorResultRetention,
      };
    },
  },
  {
    // #4342 W1 — report-only retention sweep (deviceSessionRetention).
    name: 'deviceSessionRetention',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/deviceSessionRetention');
      return {
        init: m.initializeDeviceSessionRetention,
        shutdown: m.shutdownDeviceSessionRetention,
      };
    },
  },
  {
    // Learned networks W01b (#12369) — hourly last-seen refresh and daily retention.
    name: 'learnedNetworkMaintenance',
    placement: 'global',
    load: async () => {
      const m = await import('../jobs/learnedNetworkMaintenance');
      return {
        init: m.initializeLearnedNetworkMaintenance,
        shutdown: m.shutdownLearnedNetworkMaintenance,
      };
    },
  },
];

function placementForRole(role: BreezeRole): WorkerPlacement | null {
  if (role === 'all') return null; // null = no filter, everything
  return role === 'worker' ? 'global' : 'socket-owner';
}

function filterByRole(
  entries: readonly WorkerRegistration[],
  role: BreezeRole,
): readonly WorkerRegistration[] {
  const placement = placementForRole(role);
  if (placement === null) return entries;
  return entries.filter((e) => e.placement === placement);
}

/**
 * `all` -> every entry (today's behavior, byte-for-byte). `api` -> only
 * `socket-owner` entries. `worker` -> only `global` entries.
 */
export function selectWorkers(role: BreezeRole): readonly WorkerRegistration[] {
  return filterByRole(WORKER_REGISTRY, role);
}

/**
 * Per-name loaded shutdown functions, populated by `runEntries` as soon as an
 * entry's module has *loaded* — deliberately BEFORE `init()` runs. This
 * mirrors the pre-refactor behavior: the old static `workerShutdownTasks`
 * list in index.ts called every shutdown fn unconditionally on SIGTERM,
 * regardless of whether that worker's init had succeeded, failed partway, or
 * even been reached. Most inits construct a BullMQ `Worker`/`Queue` into
 * module-level state and only then do throwable work (e.g. scheduling a
 * repeatable job against Redis) — a partial init still leaves that
 * Worker/Queue holding a live Redis connection that must be closed on
 * shutdown. Registering the shutdown at load-time (not at successful-init
 * time) restores that behavior exactly. An entry contributes no shutdown task
 * only when its module never loaded at all — not selected for this role, or
 * the dynamic `import()` itself threw.
 */
const loadedShutdowns = new Map<string, () => Promise<void>>();

/** Set by `startRegisteredWorkers` (#13592). */
let schedulerLossDetector: JobSchedulerLossDetector | undefined;

async function runEntries(
  entries: readonly WorkerRegistration[],
  hooks: StartWorkersHooks,
): Promise<void> {
  await Promise.allSettled(
    entries.map(async (entry) => {
      try {
        const mod = await entry.load();
        if (mod.shutdown) {
          loadedShutdowns.set(entry.name, mod.shutdown);
        }
        await mod.init();
        hooks.onResult(entry.name, true);
      } catch (error) {
        hooks.onResult(entry.name, false, error);
      }
    }),
  );
}

/**
 * Loads+inits every registry entry selected for `role`, with today's
 * `Promise.allSettled` semantics: one entry's failure never blocks another's,
 * and every outcome (success or failure, with the error) is reported via
 * `hooks.onResult` so the caller can drive `workerStatus`/Sentry capture
 * exactly as `index.ts` did with the old inline array.
 */
export async function startRegisteredWorkers(
  role: BreezeRole,
  hooks: StartWorkersHooks,
): Promise<void> {
  // #13592: before any init, so that every schedule the inits register is recorded
  // and losing the sentinel later means losing them. A failure here never gates boot.
  try {
    const { recordSchedules } = await import('./jobScheduleRecord');
    const { armJobSchedulerLossDetector } = await import('./jobSchedulerLoss');
    schedulerLossDetector = armJobSchedulerLossDetector(recordSchedules(), hooks.endProcess);
  } catch (error) {
    console.error('[workerRegistry] Job scheduler loss detection did not start:', error);
    (await import('./sentry')).captureException(error);
  }
  let failed = false;
  await runEntries(selectWorkers(role), {
    onResult: (name, ok, error) => {
      failed ||= !ok;
      hooks.onResult(name, ok, error);
    },
  });
  schedulerLossDetector?.start(failed);
}

async function runRedisIndependentEntries(
  entries: readonly WorkerRegistration[],
  hooks: StartWorkersHooks,
): Promise<void> {
  await Promise.allSettled(
    entries
      .filter((entry) => entry.runsWithoutRedis)
      .map(async (entry) => {
        try {
          const mod = await entry.load();
          // Registered before the start call, for the same reason as runEntries.
          if (mod.shutdown) {
            loadedShutdowns.set(entry.name, mod.shutdown);
          }
          if (!mod.startWithoutRedis) {
            throw new Error(`${entry.name} is flagged runsWithoutRedis but exports no startWithoutRedis`);
          }
          await mod.startWithoutRedis();
          hooks.onResult(entry.name, true);
        } catch (error) {
          hooks.onResult(entry.name, false, error);
        }
      }),
  );
}

/**
 * #7105 — the Redis-down-at-boot path. `index.ts` skips `startRegisteredWorkers`
 * entirely when Redis is unavailable; this starts the `runsWithoutRedis`
 * subset (selected for `role`) through their `startWithoutRedis` fallbacks
 * instead, and registers their shutdowns so SIGTERM still stops them.
 */
export async function startRedisIndependentWorkers(
  role: BreezeRole,
  hooks: StartWorkersHooks,
): Promise<void> {
  await runRedisIndependentEntries(selectWorkers(role), hooks);
}

/**
 * Returns the shutdown functions for every entry selected for `role` whose
 * module was actually loaded (by a prior `startRegisteredWorkers` call —
 * loaded, not necessarily init-succeeded, see `runEntries` above) and defines
 * a `shutdown`. An entry that was never selected, never loaded, or defines no
 * `shutdown` contributes nothing.
 */
export async function buildWorkerShutdownTasks(
  role: BreezeRole,
): Promise<Array<() => Promise<void>>> {
  const selected = selectWorkers(role);
  schedulerLossDetector?.stop();
  const tasks: Array<() => Promise<void>> = [];
  for (const entry of selected) {
    const shutdown = loadedShutdowns.get(entry.name);
    if (shutdown) tasks.push(shutdown);
  }
  return tasks;
}

// ---------------------------------------------------------------------------
// Test seams (workerRegistry.test.ts). Not for production use: real callers
// use `startRegisteredWorkers`/`buildWorkerShutdownTasks` against the real
// `WORKER_REGISTRY`. These take an injectable registry so unit tests can drive
// the load/init/shutdown-tracking logic against small fake entries instead of
// the real 104-entry registry (which would pull in the whole job-module
// graph).
// ---------------------------------------------------------------------------

/** @internal test seam */
export async function _startWorkersForTest(
  entries: readonly WorkerRegistration[],
  role: BreezeRole,
  hooks: StartWorkersHooks,
): Promise<void> {
  await runEntries(filterByRole(entries, role), hooks);
}

/** @internal test seam */
export async function _startRedisIndependentWorkersForTest(
  entries: readonly WorkerRegistration[],
  role: BreezeRole,
  hooks: StartWorkersHooks,
): Promise<void> {
  await runRedisIndependentEntries(filterByRole(entries, role), hooks);
}

/** @internal test seam */
export async function _buildShutdownTasksForTest(
  entries: readonly WorkerRegistration[],
  role: BreezeRole,
): Promise<Array<() => Promise<void>>> {
  const selected = filterByRole(entries, role);
  const tasks: Array<() => Promise<void>> = [];
  for (const entry of selected) {
    const shutdown = loadedShutdowns.get(entry.name);
    if (shutdown) tasks.push(shutdown);
  }
  return tasks;
}

/** @internal test seam — clears the module-level loaded-shutdown tracking. */
export function _resetLoadedShutdownsForTest(): void {
  loadedShutdowns.clear();
}
