// Registers the durable production event subscribers onto the registry
// (wave 3.5c, #4085; joined by the ticket-helpdesk subscriber, wave 6 PR 3,
// the anomaly-triggered admission subscriber, wave 6 PR 4, #3828, and the
// alert-verdict admission subscriber, Phase 2 wave P2-1 task 12). This
// is the ONLY call site that should ever call
// `registerEventSubscriber` for these ids — a subscriber that is both
// `subscribe()`d on the legacy bus AND registered here would fire twice (see
// eventSubscribers.contract.test.ts, which statically asserts none of the
// five original production modules still calls `.subscribe(` on the global
// bus — `ticketHelpdeskSubscriber.ts` never existed on the legacy bus, so it
// is outside that particular assertion's scope, but is covered by the
// registration-count checks below it in the same file).
//
// `registerAllEventSubscribers` is synchronous and idempotence-guarded, and
// must be called from index.ts BEFORE `initializeWorkers()` — the queue-mode
// dispatch worker (and any event published during worker boot) must never be
// able to run ahead of the full registry being installed.
import { registerEventSubscriber } from './eventSubscriberRegistry';
import { EVENT_SUBSCRIBER_IDS } from './eventSubscriberIds';
import {
  configureWebhookFanout,
  handleWebhookFanoutEvent,
  type WebhookFanoutDeps,
} from '../workers/webhookDelivery';
import { handlePolicyViolationEvent, handlePolicyCompliantEvent } from './policyAlertBridge';
import { handleAlertLifecycleEvent } from './notificationDispatcher';
import { handleDnsThreatBlockedEvent } from './dnsThreatAlerts';
import type { BreezeEvent } from './eventBus';

let registered = false;

/**
 * For subscribers that can start work on a device: automations, event flows, the
 * AI agents for tickets and anomalies, and the DNS alerts, whose new alert starts
 * automations. See `maxEventAgeMs`.
 */
const DEVICE_ACTION_MAX_EVENT_AGE_MS = 60 * 60 * 1000;

/**
 * Register all durable event subscribers. Synchronous and idempotent —
 * a second call is a no-op (registerEventSubscriber itself throws on a
 * duplicate id, so this guard is what lets a hot-reload or a second import
 * of index.ts's bootstrap path not crash the process).
 */
export function registerAllEventSubscribers(deps: WebhookFanoutDeps): void {
  if (registered) {
    return;
  }
  registered = true;

  configureWebhookFanout(deps);

  registerEventSubscriber({
    id: 'ai-agent-alert-verdict',
    // Phase 2 wave P2-1 (alert verdicts), task 12. Admits a profile:'verdict'
    // run for a newly created alert correlation group (bound to the ROOT
    // alert's device) or a system/auto-resolved alert within the
    // auto-resolve window — see alertVerdictSubscriber.ts's header for the
    // full account.
    //
    // Task 13 extends this SAME subscriber (not a second id — controller
    // decision) with `alert.triggered`: an alert that stays open and
    // uncorrelated for UNGROUPED_VERDICT_DELAY_MINUTES also gets a verdict
    // run, via jobs/alertVerdictScheduler.ts's delayed BullMQ job. See that
    // module's header for the full account.
    //
    // Lazy, same reason and same pattern as ai-agent-anomaly below:
    // alertVerdictSubscriber.ts -> runService.ts's transitive closure
    // reaches routes/auth/schemas.ts (workerEntrypointClosure.contract.test.ts
    // caught this the first time a static import was tried here for the
    // ticket-helpdesk subscriber) — a dynamic import defers that cost to the
    // first alert.correlation_group.created/alert.resolved/alert.triggered
    // delivery instead of paying it at eventSubscribers.ts's module-eval time.
    eventTypes: ['alert.correlation_group.created', 'alert.resolved', 'alert.triggered'],
    handler: async (event: BreezeEvent) => {
      if (event.type === 'alert.triggered') {
        const { handleAlertTriggeredEvent } = await import('../jobs/alertVerdictScheduler');
        return handleAlertTriggeredEvent(event);
      }
      const { handleAlertVerdictEvent } = await import('./aiAgents/alertVerdictSubscriber');
      return handleAlertVerdictEvent(event);
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });

  registerEventSubscriber({
    id: 'ai-agent-anomaly',
    // v1 scope: admission is triggered on anomaly.incident_opened only —
    // Task 2's metricAnomalyIncidentPublisher.ts is the only publisher of
    // this event type.
    //
    // Lazy, same reason and same pattern as ai-agent-ticket-helpdesk below:
    // metricAnomalySubscriber.ts -> runService.ts's transitive closure
    // reaches routes/auth/schemas.ts (workerEntrypointClosure.contract.test.ts
    // caught this the first time a static import was tried here for the
    // ticket-helpdesk subscriber) — a dynamic import defers that cost to the
    // first anomaly.incident_opened delivery instead of paying it at
    // eventSubscribers.ts's module-eval time.
    eventTypes: ['anomaly.incident_opened'],
    handler: async (event: BreezeEvent) => {
      const { handleAnomalyIncidentOpenedEvent } = await import('./aiAgents/metricAnomalySubscriber');
      return handleAnomalyIncidentOpenedEvent(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
    maxEventAgeMs: DEVICE_ACTION_MAX_EVENT_AGE_MS,
  });

  registerEventSubscriber({
    id: 'automation-agent-run-terminal',
    // #5290 — an ai_triage action reports `queued` with the child run's id, so
    // the child's own terminal event is what closes the action. Without this
    // the parent run aggregated to `completed` on successful enqueue and the
    // monitor episode recorded a remediation that had not run.
    //
    // Lazy import for the same reason as the subscribers above: keep
    // automationActionResults' transitive closure out of module-eval time.
    eventTypes: ['ai.agent.run.completed', 'ai.agent.run.failed', 'ai.agent.run.skipped'],
    handler: async (event: BreezeEvent) => {
      const { handleAgentRunTerminalForAutomation } = await import('./automationTerminalEvidence');
      return handleAgentRunTerminalForAutomation(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'psa-alert-ticketing',
    eventTypes: ['alert.triggered', 'alert.acknowledged', 'alert.resolved'],
    handler: async (event: BreezeEvent) => {
      const { handlePsaAlertEvent } = await import('./psaAlertTicketing/subscriber');
      return handlePsaAlertEvent(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'webhook-delivery',
    eventTypes: '*',
    handler: handleWebhookFanoutEvent,
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'ai-agent-ticket-helpdesk',
    // Phase 2 wave P2-4 (#4187/#4191) Task 9 extends this subscriber (not a
    // second id — same pattern as ai-agent-alert-verdict's task 13 note
    // above) to admit a triage run on `ticket.commented` (the ticket's
    // first genuinely-human comment) and `ticket.status_changed`
    // (resolution) in addition to `ticket.created` — see
    // ticketHelpdeskSubscriber.ts's header for the full per-event-type
    // admission rules.
    //
    // Lazy, same reason and same pattern as automation-worker below:
    // ticketHelpdeskSubscriber.ts -> runService.ts's transitive closure
    // reaches routes/auth/schemas.ts (workerEntrypointClosure.contract.test.ts
    // caught this on the first attempt at a static import here) — a dynamic
    // import defers that cost to the first ticket.created delivery instead
    // of paying it at eventSubscribers.ts's module-eval time.
    eventTypes: ['ticket.created', 'ticket.commented', 'ticket.status_changed'],
    handler: async (event: BreezeEvent) => {
      const {
        handleTicketCreatedEvent,
        handleTicketCommentedEvent,
        handleTicketStatusChangedEvent,
      } = await import('./aiAgents/ticketHelpdeskSubscriber');
      if (event.type === 'ticket.commented') return handleTicketCommentedEvent(event);
      if (event.type === 'ticket.status_changed') return handleTicketStatusChangedEvent(event);
      return handleTicketCreatedEvent(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
    maxEventAgeMs: DEVICE_ACTION_MAX_EVENT_AGE_MS,
  });

  registerEventSubscriber({
    id: 'deliverable-status',
    // Service deliverables W02 (#5573 spec §6). Lazy for the same reason as
    // every ticket subscriber above: workerEntrypointClosure.contract.test.ts
    // constrains what this module may pull into the worker boot closure
    // statically (serviceDeliverableService reaches ticketService).
    eventTypes: ['ticket.status_changed'],
    handler: async (event: BreezeEvent) => {
      const { handleDeliverableTicketStatusChanged } = await import('./deliverableStatusSubscriber');
      return handleDeliverableTicketStatusChanged(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'automation-worker',
    eventTypes: '*',
    // Lazy: jobs/automationWorker.ts is one of two static edges that pull the
    // whole route graph (incl. routes/agentWs.ts, via
    // automationRuntime -> scriptDispatch) into the worker boot closure — see
    // workerEntrypointClosure.contract.test.ts. A dynamic import here means
    // this module is only loaded (and its route-reaching chain only
    // traversed) the first time an automation event actually fires, not at
    // eventSubscribers.ts's module-eval time.
    handler: async (event: BreezeEvent) => {
      const { handleAutomationEvent } = await import('../jobs/automationWorker');
      return handleAutomationEvent(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
    maxEventAgeMs: DEVICE_ACTION_MAX_EVENT_AGE_MS,
  });

  registerEventSubscriber({
    id: 'fix-memory-attach',
    // AI Suggested Fixes W1 — a proven fix for this alert's signature is
    // attached for free (no LLM). Idempotent: ON CONFLICT on the per-source
    // script unique index. Lazy for the worker-closure reason above.
    eventTypes: ['alert.triggered'],
    handler: async (event: BreezeEvent) => {
      const { handleAlertTriggeredForFixMemory } = await import('./fixMemory/attach');
      return handleAlertTriggeredForFixMemory(event);
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });

  registerEventSubscriber({
    id: 'fix-outcome-watcher',
    // AI Suggested Fixes W1 — fast path for fix_outcomes. Gates on the
    // published payload; every write is a CAS, so redelivery is a no-op.
    // Deliberately NOT script.* (decision D-a: inline hook instead), and NOT
    // alert.triggered: this runs inline in publishEvent on a second pooled
    // connection, recurrence only decides anything at hold end, and the
    // 5-minute sweeper already scans for it there.
    // Lazy for the same worker-closure reason as the subscribers above.
    eventTypes: ['alert.resolved'],
    handler: async (event: BreezeEvent) => {
      const { handleFixOutcomeEvent } = await import('./fixMemory/outcomeWatcher');
      return handleFixOutcomeEvent(event);
    },
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'flow-event-trigger',
    // Tool catalog W04 (#5219), Task A9 — starts event-triggered flow runs
    // (services/flows/eventTrigger.ts, which owns the config below as
    // `flowEventTriggerSubscriber`; eventTrigger.test.ts pins the two equal).
    // Every event type: a flow can listen for any known event. Dark when
    // FLOWS_ENABLED is off (the handler returns first thing). Event flows
    // only enable when this id is queue-dispatched in enforce mode
    // (Decision 10), so in practice it always runs from the durable queue.
    //
    // Lazy for the same worker-closure reason as the subscribers above:
    // eventTrigger.ts -> runService.ts reaches the flow validator and the
    // tool catalog.
    eventTypes: '*',
    handler: async (event: BreezeEvent) => {
      const { flowEventTriggerSubscriber } = await import('./flows/eventTrigger');
      return flowEventTriggerSubscriber.handler(event);
    },
    retry: { attempts: 5, backoffMs: 30_000 },
    maxEventAgeMs: DEVICE_ACTION_MAX_EVENT_AGE_MS,
  });

  registerEventSubscriber({
    id: 'notification-dispatcher',
    eventTypes: ['alert.triggered', 'alert.acknowledged', 'alert.resolved'],
    handler: handleAlertLifecycleEvent,
    retry: { attempts: 5, backoffMs: 10_000 },
  });

  registerEventSubscriber({
    id: 'policy-alert-bridge',
    eventTypes: ['policy.violation', 'policy.compliant'],
    handler: (event: BreezeEvent) => {
      if (event.type === 'policy.violation') return handlePolicyViolationEvent(event);
      if (event.type === 'policy.compliant') return handlePolicyCompliantEvent(event);
      return Promise.resolve();
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });

  registerEventSubscriber({
    id: 'policy-not-assessed-notice',
    // Strix (PR #12184). A compliance rule the per-org probe cap left
    // uncollected is not assessed: no violation, so no alert. This tells the
    // rule's owner (partner staff for a partner-wide rule, the org for its
    // own), once per rule per org per week. Lazy for the worker-closure reason
    // above: the handler reaches the permission resolver and notifications.
    eventTypes: ['policy.not_assessed'],
    handler: async (event: BreezeEvent) => {
      const { handlePolicyNotAssessedEvent } = await import('./policyNotAssessedNotice');
      return handlePolicyNotAssessedEvent(event);
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });

  registerEventSubscriber({
    id: 'dns-threat-alerts',
    eventTypes: ['dns.threat.blocked'],
    handler: handleDnsThreatBlockedEvent,
    retry: { attempts: 3, backoffMs: 30_000 },
    maxEventAgeMs: DEVICE_ACTION_MAX_EVENT_AGE_MS,
  });

  registerEventSubscriber({
    id: 'wisp-check-in-trigger',
    // Wisp event check-ins W04 (#11493, #10410). The event fast path of a
    // check-in waiting on its subject: the scheduled rows on the event's
    // device / script execution / run each re-read the subject's state and
    // fire if it holds (wisp/checkIns.ts handleCheckInTriggerEvent). Kept
    // apart from the assessment wake below, which must never see
    // device.online. The types are CHECK_IN_TRIGGER_EVENT_SUBJECTS' keys
    // (eventSubscribers.wispCheckInTrigger.test.ts pins them). Dark while
    // wispEnabled() is off; lazy for the worker-closure reason above.
    eventTypes: [
      'device.online',
      'script.completed',
      'script.failed',
      'ai.agent.run.completed',
      'ai.agent.run.failed',
      'ai.agent.run.skipped',
    ],
    handler: async (event: BreezeEvent) => {
      const { handleCheckInTriggerEvent } = await import('./wisp/checkIns');
      return handleCheckInTriggerEvent(event);
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });

  registerEventSubscriber({
    id: 'wisp-wake',
    // Wisp W05b Task 9 (#9917). Each event asks for ONE debounced (60 s)
    // assessment per active grant covering the event's org; the grant events
    // onboard a new grant / tick a resumed one. Dark when wispEnabled() is
    // false (the handler returns first thing). An assessment run's own
    // ai.agent.run.* event never wakes Wisp again (no self-wake).
    //
    // Lazy for the same worker-closure reason as the subscribers above:
    // wisp/wake.ts reaches grantAuthority and the BullMQ queue.
    eventTypes: [
      'alert.triggered',
      'alert.resolved',
      'ticket.sla_breached',
      'ticket.stale',
      'ticket.status_changed',
      'monitoring.check_failed',
      'integration.health_opened',
      'anomaly.incident_opened',
      'vulnerability.critical_detected',
      'edr.detection_detected',
      'ai.agent.run.completed',
      'ai.agent.run.failed',
      'ai.operator.task.finished',
      'ai.intent.decided',
      'wisp.grant.created',
      'wisp.grant.resumed',
    ],
    handler: async (event: BreezeEvent) => {
      // #11427: an alert that resolves closes the concerns that name it
      // (evidence.alertId / rebootAlertId, in the alert's org) BEFORE the wake,
      // so the assessment it triggers reads them closed. Best-effort: a failed
      // close is reported and never costs the wake (the model can still close
      // it). Dispatch runs this outside any DB context, so each close commits
      // on its own and the resolved-nudge follow-up sees it.
      const resolvedAlertId = event.type === 'alert.resolved' ? event.payload?.alertId : undefined;
      if (typeof resolvedAlertId === 'string') {
        const { wispEnabled } = await import('../config/env');
        if (wispEnabled()) {
          try {
            const { resolveConcernsForAlert } = await import('./wisp/concerns');
            await resolveConcernsForAlert(resolvedAlertId, event.orgId);
          } catch (err) {
            console.error('[wisp-wake] closing the concerns of a resolved alert failed; waking anyway', { eventId: event.id, err });
            const { captureException } = await import('./sentry');
            captureException(err, undefined, { op: 'wisp.wake.resolveConcernsForAlert', eventId: event.id });
          }
        }
      }
      const { handleWispWakeEvent } = await import('./wisp/wake');
      return handleWispWakeEvent(event);
    },
    retry: { attempts: 3, backoffMs: 30_000 },
  });
}

/** Test-only: allow a fresh test run to call registerAllEventSubscribers again. */
export function _resetEventSubscribersForTests(): void {
  registered = false;
}

// Referenced so a change to EVENT_SUBSCRIBER_IDS is at least visible here at
// review time; the exhaustive "every id registered exactly once" check lives
// in eventSubscribers.contract.test.ts (source-scan style).
export const _ALL_SUBSCRIBER_IDS = EVENT_SUBSCRIBER_IDS;
