import Redis from 'ioredis';
import { getRedisConnection } from './redis';
import { randomUUID } from 'crypto';
import { runOutsideDbContext } from '../db';
import { captureException, captureMessage } from './sentry';
import { isRedisUnavailable, RedisUnavailableError, waitForRedis, withinRedisWait } from './redisWait';
import { HandlerUnfinishedError, runEventHandler, whenHandlerEnds } from './eventHandlerRun';
import { isEventTooOldFor, logEventTooOld, partitionSubscribersForEvent } from './eventSubscriberRegistry';
import { eventDispatchMode } from '../config/env';
import { enqueueRouteEvent, recordShadowLocalInvocation } from './eventDispatchQueue';
import { currentFlowExecutionFrame } from './flows/flowExecutionContext';
import type { SubscriberId } from './eventSubscriberIds';

// Event types for type safety
export type EventType =
  // Device events
  | 'device.enrolled'
  | 'device.online'
  | 'device.offline'
  | 'device.updated'
  | 'device.main_agent_silent' // #800: watchdog OK, main agent silent
  | 'device.reinstalled' // #8318: a reinstalled machine reattached to its existing record
  // Network isolation: payload carries isolationId, generation, deviceId and incidentId;
  // release events also carry releaseKind. No secrets or allowlist addresses.
  | 'device.isolated'
  | 'device.isolation_released'
  | 'device.isolation_failed'
  | 'device.isolation_self_released'
  | 'device.isolation_expiring'
  | 'device.reinstall_suspected' // #8318 §7.3: a new device looks like a reinstall of this (silent) record
  // Alert events
  | 'alert.triggered'
  // `acknowledgedByPrincipalId` (uuid) is present only when a Partner API
  // service principal acknowledged; `acknowledgedBy` is then null.
  | 'alert.acknowledged'
  // C2 fix (P2-1 wave B, task 16d): every publisher SHOULD include
  // `resolvedAt` (ISO string), `resolvedBy` (uuid | null), and `triggeredAt`
  // (ISO string) on the payload. `resolvedByPrincipalId` (uuid) is present
  // only when a Partner API service principal resolved; `resolvedBy` is then
  // null and the resolve is human-equivalent, NOT a system resolve. Only a
  // resolve without either actor is a system/auto resolve. Fields are
  // sourced from the row the publisher's own UPDATE just wrote/returned —
  // never from a second read. This lets a subscriber (see
  // `alertVerdictSubscriber.ts`'s contract comment) gate on the PUBLISHED
  // payload instead of re-reading the alert row, which can be stale when
  // the publisher runs inside a still-open transaction (the auto-resolve
  // sweep in `jobs/alertWorker.ts` / `jobs/monitorWorker.ts` publishes
  // before its wrapping `withSystemDbAccessContext` commits). A publisher
  // that omits these fields falls back to the pre-existing re-read
  // behavior — not every one currently sets them, but new ones should.
  | 'alert.resolved'
  | 'alert.suppressed'
  | 'alert.escalated'
  // Alert correlation group events (P2-1 wave B task 11). Published by
  // jobs/alertCorrelation.ts after persistAlertCorrelationGroupsForAlerts
  // returns — once per NEWLY created alert_correlation_groups row (never on
  // re-upsert of an existing group; xmax = 0 on the RETURNING row is what
  // distinguishes the two). Task 16e fix: the worker DOES run inside an
  // enclosing transaction (`withSystemDbAccessContext`, via `db/index.ts`'s
  // `withDbAccessContext` -> `baseDb.transaction`) — the premise this
  // comment used to state ("no enclosing transaction") was disproved by two
  // FK-violation reproductions (see `jobs/alertCorrelation.ts`'s F1-fix
  // comment). `processAlertCorrelationJob` publishes this event only AFTER
  // that `withSystemDbAccessContext` promise has resolved, i.e. once the
  // transaction has committed and the row is durably visible.
  //
  // General contract for every publisher in this file: publish OUTSIDE the
  // DB context that wrote the row (after commit, never from inside an
  // open transaction), and a subscriber must never re-read that row on its
  // own connection and trust it over the published payload — a re-read can
  // still race a DIFFERENT publisher's still-open transaction (the
  // auto-resolve sweep in `jobs/alertWorker.ts` / `jobs/monitorWorker.ts`
  // publishes `alert.resolved` before its own `withSystemDbAccessContext`
  // commits — see the `alert.resolved` comment above and
  // `alertVerdictSubscriber.ts`'s payload-gating contract). Payload is
  // { groupId, rootAlertId, memberCount, deviceId } — rootAlertId/deviceId
  // are both null when the root alert has since been hard-deleted
  // (alert_correlation_groups.root_alert_id is ON DELETE SET NULL).
  | 'alert.correlation_group.created'
  // Incident events
  | 'incident.created'
  | 'incident.contained'
  | 'incident.escalated'
  | 'incident.closed'
  // A step without an event of its own (analyzing, recovering).
  | 'incident.status_changed'
  // Script events
  | 'script.started'
  | 'script.completed'
  | 'script.failed'
  // Automation events
  | 'automation.started'
  | 'automation.completed'
  | 'automation.failed'
  // #3525 W05 — an operator stopped the run. Distinct from `failed`: nothing
  // went wrong, so alerting keyed on automation.failed must not fire.
  | 'automation.cancelled'
  // Tool catalog W04 (#5219), plan Task A8: a flow run finished (spec §6.5
  // step 7). Payload `{ flowId, runId, chainDepth, status }` — ids only;
  // `failed` also covers `expired` (status says which). Published by the
  // runner (and by a refused dispatch claim) after the terminal write commits,
  // with metadata.flowRunId / flowChainDepth so an event flow inherits depth.
  | 'flow.run.completed'
  | 'flow.run.failed'
  // Policy events
  | 'policy.evaluated'
  | 'policy.violation'
  | 'policy.compliant'
  | 'policy.remediation.triggered'
  // Strix (PR #12184): at least one rule was not assessed because the device
  // org's compliance probe list is full. Never a violation; the owner is told.
  | 'policy.not_assessed'
  // Audit baseline compliance events
  | 'compliance.audit_deviation'
  | 'compliance.audit_remediated'
  // Patch events
  | 'patch.available'
  | 'patch.approved'
  | 'patch.installed'
  | 'patch.failed'
  | 'patch.rollback'
  // #14129: a winget update left the app missing; a version held or released.
  | 'patch.install_broken'
  | 'patch.version_held'
  | 'patch.version_released'
  // Vulnerability events (BE-16)
  | 'vulnerability.critical_detected'
  | 'vulnerability.remediation_scheduled'
  | 'vulnerability.remediated'
  // Backup verification events
  | 'backup.verification_failed'
  | 'backup.verification_passed'
  | 'backup.recovery_readiness_low'
  // Backup SLA events
  | 'backup.sla_breach'
  | 'backup.sla_resolved'
  | 'backup.seed_stalled'
  | 'backup.seed_overdue'
  // External backup provider (Cove et al., feature #6008 W02). Published on
  // condition TRANSITIONS only, for linked AND unlinked provider device rows,
  // with orgId = the provider row's org. Webhooks and automations can
  // subscribe; the notification dispatcher deliberately does not (it is
  // alert-lifecycle-only, services/eventSubscribers.ts:185-190).
  | 'backup.provider_device_unhealthy'
  | 'backup.provider_device_recovered'
  // EDR provider framework (#8164 W02). Published by the post-commit notifier
  // (services/edrProviders/alerts.ts) after a sync commits. Payloads carry ids,
  // the provider key and severities only — never vendor-supplied strings.
  // Webhooks and automations can subscribe; alert rows carry the human title.
  | 'edr.detection_detected'
  | 'edr.detection_escalated'
  | 'edr.endpoint_unhealthy'
  | 'edr.endpoint_recovered'
  | 'edr.tenant_stale'
  // Ticket SLA events (Phase 2, ticketSlaWorker)
  | 'ticket.sla_breached'
  // Ticket lifecycle events (#3828 wave-6-3 task 2). Published by
  // ticketOutboxPublisher.ts from the ticket_outbox transactional outbox —
  // id-only payloads (never subject/description/resolutionNote/comment
  // content), same posture as ticket.sla_breached's `assigneeId`-only shape
  // but stricter (that event predates the id-only design authority). Consumed
  // by the Task 3 durable ticket-helpdesk subscriber (ticket.created only, v1)
  // — ticket.commented/ticket.status_changed are published for future
  // admission scope (deferred; see the wave-6-3 plan's Self-Review Notes).
  | 'ticket.created'
  | 'ticket.commented'
  | 'ticket.status_changed'
  // Partner API tickets wave 4: the remaining lifecycle transitions, so an
  // external PSA/ITSM can mirror field edits and assignment without polling.
  // Same id-only posture (`changed` is a list of field NAMES, never values).
  | 'ticket.updated'
  | 'ticket.assigned'
  // Ticket merge (#8972, spec §3.7): published on the SURVIVOR; ids and
  // numbers only ({ sourceTicketId, targetTicketId, sourceInternalNumber,
  // targetInternalNumber }).
  | 'ticket.merged'
  // Ticket migration windows (#8313). The ONLY event an import produces: one
  // per org in the window, published after the window closes, with an eventId
  // made from window, org and closing time so a retry never duplicates.
  // Ids and counts only (services/migrationWindows.ts).
  | 'migration.window_closed'
  // Metric-anomaly incident events (#3828 wave-6-4 task 2). Published by
  // metricAnomalyIncidentPublisher.ts from the metric_anomaly_incidents
  // transactional dispatch marker (never re-published on re-upsert — see
  // that table's file header). Id-only payload: { incidentId, deviceId }.
  // Consumed by the Task 3 durable metric-anomaly subscriber.
  | 'anomaly.incident_opened'
  // Connection health (spec 2026-10-15 §2.4, W5): published by
  // connectionHealth/events.ts from the incident event outbox, org incidents
  // only. Payload: codes and ids, never provider text (eventPayload.ts).
  | 'integration.health_opened'
  | 'integration.health_resolved'
  // Wisp W02 (w00 A29/A33): published from routes/wisp.ts after the grant
  // create / user-resume commit. Payload { grantId, partnerId, orgId, grantorUserId }
  // (ids only). The bus is org-keyed, so a partner-wide grant (orgId null)
  // routes on its partner id. W05's wake subscriber consumes both.
  | 'wisp.grant.created'
  | 'wisp.grant.resumed'
  // Security events
  | 'security.score_changed'
  // CIS compliance events
  | 'compliance.cis_deviation'
  | 'compliance.cis_score_changed'
  | 'compliance.cis_remediation_applied'
  | 's1.threat_detected'
  | 's1.device_isolated'
  | 's1.threat_action_completed'
  | 'huntress.incident_created'
  | 'huntress.incident_updated'
  | 'huntress.agent_offline'
  | 'compliance.sensitive_data_found'
  | 'compliance.credential_exposed'
  | 'compliance.sensitive_data_remediated'
  // DNS Security events (#829)
  | 'dns.threat.blocked'
  // Browser security events
  | 'compliance.browser_policy_applied'
  // Peripheral control events
  | 'peripheral.unauthorized_device'
  | 'peripheral.blocked'
  | 'peripheral.policy_changed'
  // Remote events
  | 'remote.session.started'
  | 'remote.session.ended'
  // User events
  | 'user.login'
  | 'user.logout'
  | 'user.mfa.enabled'
  | 'user.risk_score_high'
  | 'user.risk_score_spike'
  | 'user.training_assigned'
  // Device user-session events (BE-8)
  | 'session.login'
  | 'session.logout'
  // Service & process monitoring events
  | 'monitoring.check_failed'
  | 'monitoring.check_recovered'
  // PAM elevation lifecycle events (#1163). Consumed by the /pam admin UI
  // (#1159) via the events WS and by the Brain context feed (#1160).
  | 'elevation.requested'
  | 'elevation.auto_approved'
  | 'elevation.approved'
  | 'elevation.denied'
  | 'elevation.activated'
  | 'elevation.expired'
  | 'elevation.revoked'
  // #8971: the end user declined a pending request on the device.
  | 'elevation.withdrawn'
  // AI operator agents (spec 2026-08-22 §7). Wave 1 publishes policy_changed;
  // the run.* members are reserved for the wave-3 runner.
  | 'ai.agent.policy_changed'
  | 'ai.agent.run.queued'
  | 'ai.agent.run.started'
  | 'ai.agent.run.progress'
  | 'ai.agent.run.awaiting_approval'
  | 'ai.agent.run.completed'
  | 'ai.agent.run.failed'
  | 'ai.agent.run.skipped'
  // #4205 — follow-up to #3828/PR #4168: the per-org circuit breaker
  // (`agentCircuit.ts`'s `recordRunTerminal`) previously only fired a
  // notification + audit row when it opened. Published from the SAME
  // best-effort, outside-the-transaction fan-out as those two, right after
  // the CAS-guarded open-transition UPDATE commits — so it shares their
  // "opens exactly once per episode" guarantee. Payload:
  // { agentId, orgId, triggeringRunId, consecutiveFailures, threshold }.
  | 'ai.agent.circuit.opened'
  // #4388 — an org crossed an AI budget rung; org-level, no device/site.
  | 'ai.budget.threshold_crossed'
  // Wisp W05 (#9911). Published OUTSIDE any DB context, after the writing
  // transaction committed. `ai.intent.decided`: an action intent reached a
  // decision (approved | rejected | expired | cancelled), payload
  // { intentId, orgId, toolName, decision, requestingAgentRunId, grantId }.
  // `ai.operator.task.finished`: an operator task reached completed | partial
  // | handed_off | failed, payload { taskId, orgId, state, outcome, grantId }.
  // `ticket.stale`: a ticket crossed the staleness threshold with no update,
  // payload { ticketId, orgId, staleHours, updatedAt }; published with a
  // deterministic eventId so a re-scan collapses to one logical event.
  | 'ai.intent.decided'
  | 'ai.operator.task.finished'
  | 'ticket.stale'
  // Wave 2 (#3823). Addressed to ONE user, never broadcast — see
  // publishUserEvent, which deliberately does not use the ordinary publish
  // path. Two segments so it stays subscribable under EVENT_TYPE_RE.
  | 'notification.created';

export type EventPriority = 'low' | 'normal' | 'high' | 'critical';

export interface BreezeEvent<T = Record<string, unknown>> {
  id: string;
  type: EventType;
  orgId: string;
  /**
   * When set, this event is addressed to exactly one user and the WS layer must
   * deliver it to that user alone. Only ever set by publishUserEvent.
   */
  audienceUserId?: string;
  /**
   * Site this event is attributable to, when known. Used by the events WS
   * layer to deliver in-site events to site-restricted users (the app-layer
   * SITE-scope axis; RLS only enforces ORG). See `buildSiteFilter` in
   * `routes/eventWs.ts`, which fails closed when no `siteId` is present.
   *
   * Omitted for genuinely org-level events with no site context. The WS filter
   * treats a missing `siteId` as "not deliverable to a site-restricted user"
   * (fail-closed) — unrestricted users are unaffected either way. Device-scoped
   * publishers should set this whenever the device's site is cheaply available.
   */
  siteId?: string;
  source: string;
  priority: EventPriority;
  payload: T;
  metadata: {
    correlationId?: string;
    causationId?: string;
    userId?: string;
    timestamp: string;
    /**
     * Tool catalog W04 (#5219), Decision 14: the flow run whose step caused
     * this event, and that run's chain depth (0..3). Stamped by `publish()`
     * from the flowExecutionContext frame — a frame always wins over the
     * caller's options, so a step cannot forge or clear its ancestry.
     */
    flowRunId?: string;
    flowChainDepth?: number;
  };
}

export interface PublishOptions {
  /**
   * Stable logical identity for a durable publisher (`stableEventId`); retries
   * may physically redeliver. An event published with a fixed id is repeated for
   * a handler that failed (services/eventOutbox.ts); one without is not.
   */
  eventId?: string;
  /** Immutable source timestamp for durable publication retries. */
  occurredAt?: string;
  priority?: EventPriority;
  correlationId?: string;
  causationId?: string;
  userId?: string;
  /**
   * Site this event is attributable to. Surfaces as a top-level `siteId` on the
   * published `BreezeEvent` so the events-WS site filter can deliver it to
   * site-restricted users. Pass it whenever the originating device's site is
   * known. `null`/`undefined` ⇒ org-level (no site attribution).
   */
  siteId?: string | null;
  /**
   * Flow ancestry for an event published OUTSIDE a flow step (the runner's own
   * `flow.run.*` events). Ignored whenever a flowExecutionContext frame is
   * active — the frame is authoritative (Decision 14).
   */
  flowRunId?: string;
  flowChainDepth?: number;
}

export type EventHandler<T = Record<string, unknown>> = (event: BreezeEvent<T>) => Promise<void>;

// Channels: breeze:events:live:{orgId} and breeze:events:global
const CHANNEL_PREFIX = 'breeze:events';
/** #5221: how far ahead of now a publisher's `occurredAt` may be before it is reported. */
const FUTURE_OCCURRED_AT_REPORT_MS = 60_000;
/** How long a publish waits for one handler. The handler goes on; it counts as failed. */
const HANDLER_WAIT_MS = 30_000;

/** The event could neither be published nor stored: nobody was told. */
export class EventNotStoredError extends Error {
  override readonly name = 'EventNotStoredError';
  constructor(event: BreezeEvent, cause: unknown) {
    super(`${event.type} ${event.id} could neither be published nor stored`, { cause });
  }
}

/** The handlers have run, but a failed one could not be stored for a repeat. */
export class DeliveryNotStoredError extends Error {
  override readonly name = 'DeliveryNotStoredError';
  constructor(event: BreezeEvent, cause: unknown) {
    super(`a failed handler of ${event.type} ${event.id} could not be stored for a repeat: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

const isMissingRedis = (error: unknown): boolean =>
  isRedisUnavailable(error) || (error instanceof HandlerUnfinishedError && error.redisAway);

/**
 * EventBus - runs the handlers of an event and broadcasts it over Redis pub/sub.
 *
 * Features:
 * - In-process delivery to the registered subscribers (or, for the ones that are
 *   configured so, through a queue: services/eventDispatchQueue.ts)
 * - Real-time delivery via pub/sub (org-scoped live channel + global channel)
 * - No event log. What must not be lost is in Postgres: the publisher's outbox
 *   and the deliveries that are still owed (services/eventOutbox.ts)
 * - Correlation ID tracking for distributed tracing
 * - Priority-based routing
 */
class EventBus {
  private handlers: Map<string, Set<EventHandler>> = new Map();
  private redisClient: Redis | null = null;

  /**
   * Get or create a persistent Redis connection for the EventBus.
   * Reuses the same connection across all operations to prevent leaks.
   */
  private getOrCreateRedis(): Redis {
    if (this.redisClient && this.redisClient.status !== 'end') {
      return this.redisClient;
    }
    try {
      this.redisClient = getRedisConnection();
    } catch (cause) {
      throw new RedisUnavailableError('no connection', { cause });
    }
    return this.redisClient;
  }

  /**
   * Release this bus's reference to the shared Redis connection.
   *
   * Deliberately does NOT call `.quit()`: `getOrCreateRedis()` borrows the
   * module-singleton BullMQ connection (`getRedisConnection()`), which every
   * BullMQ Worker/Queue in the process shares. Quitting it here tore the
   * connection out from under consumers still draining in the same shutdown
   * pass — `closeRedis()` is the sole owner of that quit (wave 3.5d-a, #4086).
   */
  async close(): Promise<void> {
    this.redisClient = null;
  }

  /**
   * Publish an event to the event bus.
   *
   * WHILE REDIS IS AWAY the event is stored and published when Redis is back
   * (services/eventOutbox.ts), and this returns its id: the caller's work goes on.
   * The caller waits at most REDIS_WAIT_MS (5 s) first, and not at all once Redis
   * has been away for that long, because it may hold a database transaction. The
   * event is stored in that transaction when there is one, so the change and its
   * event stay together. The same holds for any other error before the first
   * handler has run. This rejects only for an invalid event, or with
   * `EventNotStoredError` when the event cannot be stored either.
   *
   * If Redis goes away after that, the publish succeeds. Every handler is still
   * started, but one that needs Redis is not waited for and counts as failed
   * until it finishes (services/eventHandlerRun.ts).
   */
  async publish<T = Record<string, unknown>>(
    type: EventType,
    orgId: string,
    payload: T,
    source: string,
    options: PublishOptions = {}
  ): Promise<string> {
    const event = this.build(type, orgId, payload, source, options);
    try {
      await this.announce(event as BreezeEvent);
    } catch (error) {
      // Loaded only when needed: it imports the schema and this module.
      const { storeUnpublishedEvent } = await import('./eventOutbox');
      try {
        await storeUnpublishedEvent(event as BreezeEvent, { generatedId: options.eventId === undefined }, error);
      } catch (cause) {
        throw new EventNotStoredError(event as BreezeEvent, cause);
      }
      return event.id;
    }
    await this.runHandlers(event as BreezeEvent, options.eventId !== undefined);
    return event.id;
  }

  /**
   * Publish an event that has its own row (services/eventOutbox.ts). Rejects
   * when Redis is away, before any handler has run: the row stays.
   */
  async publishStored(
    type: EventType, orgId: string, payload: Record<string, unknown>, source: string, options: PublishOptions & { eventId: string },
  ): Promise<void> {
    const event = this.build(type, orgId, payload, source, options);
    await this.announce(event);
    await this.runHandlers(event, true);
  }

  private build<T>(type: EventType, orgId: string, payload: T, source: string, options: PublishOptions): BreezeEvent<T> {
    const eventId = options.eventId ?? randomUUID();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventId)) {
      throw new Error('Invalid eventId');
    }
    const occurredAt = options.occurredAt === undefined ? new Date() : new Date(options.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) throw new Error('Invalid occurredAt');
    // #5221 Decision 6 residual (b): a publisher instant this far ahead can
    // land after a converted automation's switch_at. Reported only; the event
    // is published unchanged.
    if (occurredAt.getTime() > Date.now() + FUTURE_OCCURRED_AT_REPORT_MS) {
      console.warn(`[EventBus] ${type} ${eventId}: occurredAt ${occurredAt.toISOString()} is more than 60 s in the future`);
      captureMessage('event published with a future occurredAt', { eventCode: 'event_occurred_at_future', level: 'warning' });
    }
    // Normalise an empty-string siteId to "no attribution" so the WS filter
    // never matches against a blank id.
    const siteId =
      typeof options.siteId === 'string' && options.siteId.length > 0 ? options.siteId : undefined;

    return {
      id: eventId,
      type,
      orgId,
      ...(siteId ? { siteId } : {}),
      source,
      priority: options.priority || 'normal',
      payload,
      metadata: {
        correlationId: options.correlationId || eventId,
        causationId: options.causationId,
        userId: options.userId,
        timestamp: occurredAt.toISOString(),
        ...flowAncestryMetadata(options),
      }
    };
  }

  /**
   * Everything before the first handler: the live channels, and the queue of the
   * subscribers that are configured so. Rejects when a part of it did not work.
   *
   * Escapes any active AsyncLocalStorage DB transaction context before doing
   * Redis-bound work. Otherwise a publishEvent call made from inside a
   * transaction (e.g. alertWorker, createAlert, publishEvent) holds the
   * Postgres connection in `idle in transaction` for as long as Redis takes.
   * Any local handler (e.g. webhookDelivery / automationWorker `*`
   * subscribers that queue BullMQ deliveries) compounds that wait. Under a
   * Redis stall this manifested as Postgres pool exhaustion and login
   * lockout on 2026-05-21.
   */
  private announce(event: BreezeEvent): Promise<void> {
    return runOutsideDbContext(async () => {
      const { type, orgId, id: eventId } = event;
      const redis = this.getOrCreateRedis();
      await waitForRedis(redis, `publishing ${type}`);

      const message = JSON.stringify(event);

      await withinRedisWait(redis, `publishing ${type}`, (async () => {
        // Real-time subscribers of the organization (the events WebSocket)
        await redis.publish(`${CHANNEL_PREFIX}:live:${orgId}`, message);

        // Global channel for cross-org subscribers
        await redis.publish(`${CHANNEL_PREFIX}:global`, message);
      })());

      if (type !== 'monitoring.check_failed' && type !== 'monitoring.check_recovered') {
        console.log(`[EventBus] Published ${type} for org ${orgId}: ${eventId}`);
      }

      // Dispatch-queue ingress (wave 3.5c, #4085): snapshot the publisher's
      // routing plan into a durable BullMQ job BEFORE running local handlers,
      // so the snapshot survives even if this process crashes mid-handler.
      // `off` (the default) skips this entirely — today's in-process-only
      // delivery is unchanged. enqueueRouteEvent itself never throws.
      const dispatchMode = eventDispatchMode();
      if (dispatchMode !== 'off') {
        const queued = await withinRedisWait(redis, `queueing ${type}`, enqueueRouteEvent(event))
          .catch((error: unknown) => {
            console.error('[EventBus] route-event not queued', eventId, error);
            return false;
          });
        // In enforce mode the queued subscribers get the event only from this
        // job. No handler has run yet, and the job id is the event id, so the
        // whole event can be sent again.
        if (!queued && dispatchMode === 'enforce') {
          throw new Error(`event ${eventId} could not be queued for its subscribers`);
        }
      }
    });
  }

  /**
   * Run the local handlers. A handler that failed runs again later
   * (services/eventOutbox.ts) when the event has a fixed id, so that a repeat is
   * the same event to every consumer, and for any event when it was Redis that
   * was missing. If that cannot be stored, this rejects with
   * `DeliveryNotStoredError`: a caller with an outbox sends the event again.
   */
  private runHandlers(event: BreezeEvent, fixedId: boolean): Promise<void> {
    return runOutsideDbContext(async () => {
      const failures = await this.invokeLocalHandlers(event, this.getOrCreateRedis());
      const owed = fixedId ? failures : failures.filter(({ error }) => isMissingRedis(error));
      if (owed.length > 0) {
        const { recordFailedDeliveries } = await import('./eventOutbox');
        try {
          await recordFailedDeliveries(event, owed);
        } catch (cause) {
          if (fixedId) throw new DeliveryNotStoredError(event, cause);
          console.error('[EventBus] a failed handler could not be stored for a repeat', event.id, cause);
        }
      }
      for (const { subscriberId, error } of failures) {
        whenHandlerEnds(error, event, subscriberId, async () => {
          // It did finish, only later: it is not run again.
          if (owed.length > 0) await (await import('./eventOutbox')).settleLateSuccess(event.id, subscriberId, 1);
        });
      }
    });
  }

  /**
   * Publish an event addressed to ONE user.
   *
   * This deliberately does NOT go through `publish()`. That path also writes
   * the GLOBAL cross-org channel and runs every wildcard handler
   * (webhookDelivery, automationWorker). A private notification taking that
   * route could be forwarded to a customer's webhook endpoint and could trigger
   * automations — none of which the recipient consented to.
   *
   * So this writes exactly one thing: the live pub/sub channel the WS
   * dispatcher reads. The transport is still org-wide (that is how the
   * dispatcher is built), which is why the payload must stay CONTENT-FREE — a
   * notification id and nothing else. The client refetches through
   * GET /notifications, which is behind RLS. That way the filter is not the
   * only thing standing between one user's notification and another's screen:
   * even a mis-delivered event carries nothing worth having.
   */
  async publishUserEvent(
    type: EventType,
    orgId: string,
    audienceUserId: string,
    payload: Record<string, unknown>,
    source: string,
  ): Promise<string> {
    const eventId = randomUUID();
    const event: BreezeEvent = {
      id: eventId,
      type,
      orgId,
      audienceUserId,
      source,
      priority: 'normal',
      payload,
      metadata: {
        correlationId: eventId,
        timestamp: new Date().toISOString(),
      },
    };

    // Same reason as publish(): never hold a Postgres transaction open across
    // Redis-bound work.
    return runOutsideDbContext(async () => {
      // Nobody waits for this one, so it may wait for Redis: it only tells an
      // open page to fetch, and it is not worth a row.
      await this.getOrCreateRedis().publish(`${CHANNEL_PREFIX}:live:${orgId}`, JSON.stringify(event));
      return eventId;
    });
  }

  /**
   * Invoke local in-process handlers for an event
   * Called when publishing to handle local subscribers immediately.
   *
   * Failures here are not rethrown, so one buggy subscriber can't take down
   * the publishEvent path — the BullMQ subscribers in webhookDelivery.ts and
   * automationWorker.ts depend on this. Each failure is emitted as a
   * structured log line (JSON-shaped via console.error) that carries enough
   * context (event.id, event.orgId, event.source, event.type, handler index)
   * to be searchable by an operator and pulled into ops dashboards. See issue
   * #820. Returns the registered subscribers whose handler failed; publish()
   * stores them for another run when the event has a fixed id.
   */
  private async invokeLocalHandlers(event: BreezeEvent, redis: Redis): Promise<Array<{ subscriberId: SubscriberId; error: unknown }>> {
    // Every handler is started, also when Redis goes away meanwhile: one that does
    // not need it finishes, and one that queues a job does so when Redis returns.
    const run = (handler: EventHandler): Promise<void> => runEventHandler(redis, handler, event, HANDLER_WAIT_MS);
    const typeHandlers = this.handlers.get(event.type) || new Set();
    const wildcardHandlers = this.handlers.get('*') || new Set();
    const allHandlers = [...typeHandlers, ...wildcardHandlers];

    let handlerIndex = 0;
    for (const handler of allHandlers) {
      try {
        await run(handler);
      } catch (err) {
        whenHandlerEnds(err, event, `legacy-${handlerIndex}`, async () => undefined);
        // Structured shape so ops can grep / aggregate / forward to a
        // log aggregator. Keep using console.error rather than throw so
        // a single failing subscriber doesn't stop the publish loop.
        console.error(
          '[EventBus] local-handler-failed',
          JSON.stringify({
            errorId: 'EVENT_BUS_LOCAL_HANDLER_FAILED',
            eventId: event.id,
            eventType: event.type,
            orgId: event.orgId,
            source: event.source,
            handlerIndex,
            error: err instanceof Error
              ? { name: err.name, message: err.message, stack: err.stack }
              : String(err),
          }),
        );
      }
      handlerIndex += 1;
    }

    // Registry-aware local delivery (wave 3.5c, #4085). Subscribers registered
    // via `registerEventSubscriber` (the replacement for the legacy `subscribe`
    // map above) are routed through `partitionSubscribersForEvent`, which keeps
    // this in-process path and the queue path (eventDispatchWorker) mutually
    // exclusive in `enforce` mode.
    const { local } = partitionSubscribersForEvent(event.type);
    const failures: Array<{ subscriberId: SubscriberId; error: unknown }> = [];
    for (const sub of local) {
      try {
        if (isEventTooOldFor(sub, event)) logEventTooOld(sub, event);
        else await run(sub.handler);
        // Shadow-mode bookkeeping (wave 3.5c, #4085): fire-and-forget — a
        // Redis hiccup recording shadow stats must never affect delivery.
        // No-ops entirely outside shadow mode (see recordShadowLocalInvocation).
        recordShadowLocalInvocation(event, sub.id, 'ok').catch((err) => {
          console.warn('[EventBus] shadow-record-failed', err);
        });
      } catch (error) {
        failures.push({ subscriberId: sub.id, error });
        // Local delivery keeps wave-3d semantics: a buggy subscriber must not
        // break the publish path (#820). Queue delivery (eventDispatchWorker)
        // deliberately does NOT catch — the throw drives BullMQ retries.
        console.error(
          '[EventBus] local-handler-failed',
          JSON.stringify({
            errorId: 'EVENT_BUS_LOCAL_HANDLER_FAILED',
            eventId: event.id,
            eventType: event.type,
            orgId: event.orgId,
            source: event.source,
            subscriberId: sub.id,
            error: error instanceof Error
              ? { name: error.name, message: error.message, stack: error.stack }
              : String(error),
          }),
        );
        try {
          captureException(error); // NEW — five of six subscribers were stdout-only
        } catch {
          // Sentry must never break publish() — a throwing captureException
          // (e.g. a misconfigured SDK) would otherwise escape this catch and
          // reject publish() for the caller. See the carried fix, #4085 task 5.
        }
        recordShadowLocalInvocation(event, sub.id, 'error').catch((err) => {
          console.warn('[EventBus] shadow-record-failed', err);
        });
      }
    }
    return failures;
  }

  /**
   * Subscribe to events of a specific type
   */
  subscribe<T = Record<string, unknown>>(
    eventType: EventType | '*',
    handler: EventHandler<T>
  ): () => void {
    const key = eventType;
    if (!this.handlers.has(key)) {
      this.handlers.set(key, new Set());
    }
    this.handlers.get(key)!.add(handler as EventHandler);

    // Return unsubscribe function
    return () => {
      this.handlers.get(key)?.delete(handler as EventHandler);
    };
  }

}

// Singleton instance
let eventBusInstance: EventBus | null = null;

export function getEventBus(): EventBus {
  if (!eventBusInstance) {
    eventBusInstance = new EventBus();
  }
  return eventBusInstance;
}

// Convenience function for publishing events
/**
 * Decision 14: the frame of the executing flow step wins over caller-supplied
 * ancestry; outside a frame an explicit, well-formed pair is carried (the
 * runner publishing `flow.run.*`). Keys are omitted when absent so a plain
 * event's metadata shape is unchanged.
 */
function flowAncestryMetadata(options: PublishOptions): { flowRunId?: string; flowChainDepth?: number } {
  const frame = currentFlowExecutionFrame();
  if (frame) return { flowRunId: frame.runId, flowChainDepth: frame.chainDepth };
  const out: { flowRunId?: string; flowChainDepth?: number } = {};
  if (typeof options.flowRunId === 'string' && options.flowRunId.length > 0) out.flowRunId = options.flowRunId;
  if (Number.isInteger(options.flowChainDepth) && options.flowChainDepth! >= 0 && options.flowChainDepth! <= 3) {
    out.flowChainDepth = options.flowChainDepth;
  }
  return out;
}

export async function publishEvent<T = Record<string, unknown>>(
  type: EventType,
  orgId: string,
  payload: T,
  source: string,
  options?: PublishOptions
): Promise<string> {
  return getEventBus().publish(type, orgId, payload, source, options);
}

// Export event types for consumers
export const EVENT_TYPES = {
  // Device
  DEVICE_ENROLLED: 'device.enrolled' as const,
  DEVICE_ONLINE: 'device.online' as const,
  DEVICE_OFFLINE: 'device.offline' as const,
  DEVICE_UPDATED: 'device.updated' as const,
  // #800: server-detected asymmetry (watchdog OK, main agent silent past threshold)
  DEVICE_MAIN_AGENT_SILENT: 'device.main_agent_silent' as const,
  // #8318: a reattach confirm handed an existing record to a new install
  DEVICE_REINSTALLED: 'device.reinstalled' as const,
  DEVICE_ISOLATED: 'device.isolated' as const,
  DEVICE_ISOLATION_RELEASED: 'device.isolation_released' as const,
  DEVICE_ISOLATION_FAILED: 'device.isolation_failed' as const,
  DEVICE_ISOLATION_SELF_RELEASED: 'device.isolation_self_released' as const,
  DEVICE_ISOLATION_EXPIRING: 'device.isolation_expiring' as const,
  // #8318 §7.3: hardware or hostname hints flagged a newer device as a probable reinstall of this one
  DEVICE_REINSTALL_SUSPECTED: 'device.reinstall_suspected' as const,
  // Alert
  ALERT_TRIGGERED: 'alert.triggered' as const,
  ALERT_ACKNOWLEDGED: 'alert.acknowledged' as const,
  ALERT_RESOLVED: 'alert.resolved' as const,
  ALERT_SUPPRESSED: 'alert.suppressed' as const,
  ALERT_ESCALATED: 'alert.escalated' as const,
  // Alert correlation group (P2-1 wave B task 11)
  ALERT_CORRELATION_GROUP_CREATED: 'alert.correlation_group.created' as const,
  // Incident
  INCIDENT_CREATED: 'incident.created' as const,
  INCIDENT_CONTAINED: 'incident.contained' as const,
  INCIDENT_ESCALATED: 'incident.escalated' as const,
  INCIDENT_CLOSED: 'incident.closed' as const,
  INCIDENT_STATUS_CHANGED: 'incident.status_changed' as const,
  // Script
  SCRIPT_STARTED: 'script.started' as const,
  SCRIPT_COMPLETED: 'script.completed' as const,
  SCRIPT_FAILED: 'script.failed' as const,
  // Automation
  AUTOMATION_STARTED: 'automation.started' as const,
  AUTOMATION_COMPLETED: 'automation.completed' as const,
  AUTOMATION_FAILED: 'automation.failed' as const,
  AUTOMATION_CANCELLED: 'automation.cancelled' as const,
  // Flow runs (#5219 W04)
  FLOW_RUN_COMPLETED: 'flow.run.completed' as const,
  FLOW_RUN_FAILED: 'flow.run.failed' as const,
  // Policy
  POLICY_EVALUATED: 'policy.evaluated' as const,
  POLICY_VIOLATION: 'policy.violation' as const,
  POLICY_COMPLIANT: 'policy.compliant' as const,
  POLICY_REMEDIATION_TRIGGERED: 'policy.remediation.triggered' as const,
  POLICY_NOT_ASSESSED: 'policy.not_assessed' as const,
  // Patch
  PATCH_AVAILABLE: 'patch.available' as const,
  PATCH_APPROVED: 'patch.approved' as const,
  PATCH_INSTALLED: 'patch.installed' as const,
  PATCH_FAILED: 'patch.failed' as const,
  PATCH_ROLLBACK: 'patch.rollback' as const,
  PATCH_INSTALL_BROKEN: 'patch.install_broken' as const,
  PATCH_VERSION_HELD: 'patch.version_held' as const,
  PATCH_VERSION_RELEASED: 'patch.version_released' as const,
  // Vulnerability (BE-16)
  VULNERABILITY_CRITICAL_DETECTED: 'vulnerability.critical_detected' as const,
  VULNERABILITY_REMEDIATION_SCHEDULED: 'vulnerability.remediation_scheduled' as const,
  VULNERABILITY_REMEDIATED: 'vulnerability.remediated' as const,
  // Backup verification
  BACKUP_VERIFICATION_FAILED: 'backup.verification_failed' as const,
  BACKUP_VERIFICATION_PASSED: 'backup.verification_passed' as const,
  BACKUP_RECOVERY_READINESS_LOW: 'backup.recovery_readiness_low' as const,
  // Backup and ticket SLA
  BACKUP_SLA_BREACH: 'backup.sla_breach' as const,
  BACKUP_SLA_RESOLVED: 'backup.sla_resolved' as const,
  BACKUP_SEED_STALLED: 'backup.seed_stalled' as const,
  BACKUP_SEED_OVERDUE: 'backup.seed_overdue' as const,
  // External backup provider (feature #6008 W02)
  BACKUP_PROVIDER_DEVICE_UNHEALTHY: 'backup.provider_device_unhealthy' as const,
  BACKUP_PROVIDER_DEVICE_RECOVERED: 'backup.provider_device_recovered' as const,
  // EDR provider framework (#8164 W02)
  EDR_DETECTION_DETECTED: 'edr.detection_detected' as const,
  EDR_DETECTION_ESCALATED: 'edr.detection_escalated' as const,
  EDR_ENDPOINT_UNHEALTHY: 'edr.endpoint_unhealthy' as const,
  EDR_ENDPOINT_RECOVERED: 'edr.endpoint_recovered' as const,
  EDR_TENANT_STALE: 'edr.tenant_stale' as const,
  TICKET_SLA_BREACHED: 'ticket.sla_breached' as const,
  // Ticket lifecycle (#3828 wave-6-3 task 2) — id-only payloads.
  TICKET_CREATED: 'ticket.created' as const,
  TICKET_COMMENTED: 'ticket.commented' as const,
  TICKET_STATUS_CHANGED: 'ticket.status_changed' as const,
  TICKET_UPDATED: 'ticket.updated' as const,
  TICKET_ASSIGNED: 'ticket.assigned' as const,
  TICKET_MERGED: 'ticket.merged' as const,
  // Ticket migration windows (#8313) — ids and counts only.
  MIGRATION_WINDOW_CLOSED: 'migration.window_closed' as const,
  // Metric-anomaly incidents (#3828 wave-6-4 task 2)
  ANOMALY_INCIDENT_OPENED: 'anomaly.incident_opened' as const,
  INTEGRATION_HEALTH_OPENED: 'integration.health_opened' as const,
  INTEGRATION_HEALTH_RESOLVED: 'integration.health_resolved' as const,
  // Wisp W02
  WISP_GRANT_CREATED: 'wisp.grant.created' as const,
  WISP_GRANT_RESUMED: 'wisp.grant.resumed' as const,
  // Security
  SECURITY_SCORE_CHANGED: 'security.score_changed' as const,
  CIS_DEVIATION: 'compliance.cis_deviation' as const,
  CIS_SCORE_CHANGED: 'compliance.cis_score_changed' as const,
  CIS_REMEDIATION_APPLIED: 'compliance.cis_remediation_applied' as const,
  S1_THREAT_DETECTED: 's1.threat_detected' as const,
  S1_DEVICE_ISOLATED: 's1.device_isolated' as const,
  S1_THREAT_ACTION_COMPLETED: 's1.threat_action_completed' as const,
  HUNTRESS_INCIDENT_CREATED: 'huntress.incident_created' as const,
  HUNTRESS_INCIDENT_UPDATED: 'huntress.incident_updated' as const,
  HUNTRESS_AGENT_OFFLINE: 'huntress.agent_offline' as const,
  COMPLIANCE_SENSITIVE_DATA_FOUND: 'compliance.sensitive_data_found' as const,
  COMPLIANCE_CREDENTIAL_EXPOSED: 'compliance.credential_exposed' as const,
  COMPLIANCE_SENSITIVE_DATA_REMEDIATED: 'compliance.sensitive_data_remediated' as const,
  COMPLIANCE_BROWSER_POLICY_APPLIED: 'compliance.browser_policy_applied' as const,
  // DNS Security (#829)
  DNS_THREAT_BLOCKED: 'dns.threat.blocked' as const,
  // Remote
  REMOTE_SESSION_STARTED: 'remote.session.started' as const,
  REMOTE_SESSION_ENDED: 'remote.session.ended' as const,
  // User
  USER_LOGIN: 'user.login' as const,
  USER_LOGOUT: 'user.logout' as const,
  USER_MFA_ENABLED: 'user.mfa.enabled' as const,
  USER_RISK_SCORE_HIGH: 'user.risk_score_high' as const,
  USER_RISK_SCORE_SPIKE: 'user.risk_score_spike' as const,
  USER_TRAINING_ASSIGNED: 'user.training_assigned' as const,
  // Device sessions
  SESSION_LOGIN: 'session.login' as const,
  SESSION_LOGOUT: 'session.logout' as const,
  // Compliance
  COMPLIANCE_AUDIT_DEVIATION: 'compliance.audit_deviation' as const,
  COMPLIANCE_AUDIT_REMEDIATED: 'compliance.audit_remediated' as const,
  // Peripheral control
  PERIPHERAL_UNAUTHORIZED_DEVICE: 'peripheral.unauthorized_device' as const,
  PERIPHERAL_BLOCKED: 'peripheral.blocked' as const,
  PERIPHERAL_POLICY_CHANGED: 'peripheral.policy_changed' as const,
  // Service and process monitoring
  MONITORING_CHECK_FAILED: 'monitoring.check_failed' as const,
  MONITORING_CHECK_RECOVERED: 'monitoring.check_recovered' as const,
  // PAM elevation lifecycle
  ELEVATION_REQUESTED: 'elevation.requested' as const,
  ELEVATION_AUTO_APPROVED: 'elevation.auto_approved' as const,
  ELEVATION_APPROVED: 'elevation.approved' as const,
  ELEVATION_DENIED: 'elevation.denied' as const,
  ELEVATION_ACTIVATED: 'elevation.activated' as const,
  ELEVATION_EXPIRED: 'elevation.expired' as const,
  ELEVATION_REVOKED: 'elevation.revoked' as const,
  ELEVATION_WITHDRAWN: 'elevation.withdrawn' as const,
  // AI agents
  AI_AGENT_POLICY_CHANGED: 'ai.agent.policy_changed' as const,
  AI_AGENT_RUN_QUEUED: 'ai.agent.run.queued' as const,
  AI_AGENT_RUN_STARTED: 'ai.agent.run.started' as const,
  AI_AGENT_RUN_PROGRESS: 'ai.agent.run.progress' as const,
  AI_AGENT_RUN_AWAITING_APPROVAL: 'ai.agent.run.awaiting_approval' as const,
  AI_AGENT_RUN_COMPLETED: 'ai.agent.run.completed' as const,
  AI_AGENT_RUN_FAILED: 'ai.agent.run.failed' as const,
  AI_AGENT_RUN_SKIPPED: 'ai.agent.run.skipped' as const,
  // #4205
  AI_AGENT_CIRCUIT_OPENED: 'ai.agent.circuit.opened' as const,
  // #4388
  AI_BUDGET_THRESHOLD_CROSSED: 'ai.budget.threshold_crossed' as const,
  // Wisp W05 (#9911)
  AI_INTENT_DECIDED: 'ai.intent.decided' as const,
  AI_OPERATOR_TASK_FINISHED: 'ai.operator.task.finished' as const,
  TICKET_STALE: 'ticket.stale' as const,
  // Wave 2 (#3823). Addressed to one user via publishUserEvent — never
  // broadcast, never written to the global channel.
  NOTIFICATION_CREATED: 'notification.created' as const,
};
