/**
 * AI Incident Response Tools
 *
 * Tools for managing security incidents, containment, evidence collection,
 * timeline viewing, and report generation.
 * - create_incident (Tier 2): Create a new security incident
 * - execute_containment (Tier 3): Execute containment actions on a device
 * - release_containment (Tier 3, four-eyes): Release a network isolation through the isolation service
 * - collect_evidence (Tier 2; Tier 3 supervised when evidenceTypes includes screenshot): Collect forensic evidence from a device
 * - get_incident_timeline (Tier 1): View the newest entries of an incident's timeline
 * - generate_incident_report (Tier 1): Generate structured incident report
 */

import { db } from '../db';
import { releaseNetworkIsolationSchema, startNetworkIsolationSchema } from '@breeze/shared';
import { incidents, incidentEvidence, incidentActions } from '../db/schema';
import { randomUUID } from 'node:crypto';
import { eq, and, desc, gte, ilike, inArray, lte, count, sql, SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { resolveWritableToolOrgId, verifyDeviceAccess } from './aiTools';
import {
  incidentAccessConditions,
  incidentActionReachCondition,
  incidentDeviceReachCondition,
  incidentReferenceError,
  isReachRestricted,
  scopeIncidentsForCaller,
} from './incidentAccess';
import { aiQueueCommandForExecution } from './aiDispatch';
import { actionPlacement } from './incidentActionPlacement';
import { publishEvent } from './eventBus';
import type { IncidentTimelineEntry } from '../db/schema/incidentResponse';
import { HIGH_RISK_CONTAINMENT_ACTIONS, listIncidentsSchema } from '../routes/incidents.validation';
import { sanitizeThrownToolError } from './aiToolErrors';
import { captureException } from './sentry';
import { checkScreenAccessConsentGate } from '../routes/remote/screenAccessConsentGate';

type AiToolTier = 1 | 2 | 3 | 4;

// Scalar-only list surface: never expose timeline or other incident jsonb.
const SAFE_INCIDENT_PROJECTION = {
  id: incidents.id, orgId: incidents.orgId, title: incidents.title,
  status: incidents.status, severity: incidents.severity, classification: incidents.classification,
  assignedTo: incidents.assignedTo, detectedAt: incidents.detectedAt, resolvedAt: incidents.resolvedAt,
  createdAt: incidents.createdAt, updatedAt: incidents.updatedAt,
};
const listIncidentInputSchema = listIncidentsSchema.omit({ page: true }).extend({
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).default(0),
});

/**
 * Org axis + exact-device axis + SITE axis, through the shared incident rules
 * (services/incidentAccess.ts) that GET /incidents/:id applies.
 *
 * An incident is reached only when it names at least one device the caller
 * may see. An incident naming no device of its organization (none named, or
 * every named device removed) is not attributable to any site, so a
 * site-restricted session and a device-bound agent run do not reach it here
 * (the REST doors show it to a site-restricted member). Reported as
 * not-found by callers, the same as a missing incident.
 *
 * The incident's device ids and timeline come back as the caller may see
 * them (`scopeIncidentsForCaller`, the narrowing every door applies).
 */
const MAX_TIMELINE_ENTRIES = 100;

/**
 * The newest entries in the order of time: they say where the incident stands.
 * Stored entries can be in another order, because a result can arrive late.
 */
function newestTimeline(stored: (typeof incidents.$inferSelect)['timeline'] | null) {
  const timeline = [...(stored ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  const older = Math.max(0, timeline.length - MAX_TIMELINE_ENTRIES);
  return {
    timeline: timeline.slice(-MAX_TIMELINE_ENTRIES),
    ...(older > 0 ? { olderTimelineEntries: older } : {}),
    timelineCount: timeline.length,
  };
}

async function findIncidentWithAccess(incidentId: string, auth: AuthContext) {
  const [stored] = await db.select().from(incidents)
    .where(and(...incidentAccessConditions(incidentId, auth, { deviceLess: 'hidden' }))).limit(1);
  if (!stored) return null;
  const [incident] = await scopeIncidentsForCaller(auth, [stored]);
  if (!incident) return null;
  // Defence in depth beside the SQL admission: a restricted caller with none
  // of the incident's devices in reach.
  if (isReachRestricted(auth) && incident.affectedDevices.length === 0) return null;
  return incident;
}

export function registerIncidentTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // create_incident — Tier 2 (medium risk, creates record)
  // ============================================

  registerTool({
    tier: 2 as AiToolTier,
    deviceArgs: ['affectedDeviceIds'],
    domain: 'monitoring',
    searchHint: 'security incident creation with initial investigation timeline',
    definition: {
      name: 'create_incident',
      description:
        'Create a new security incident. Inserts a record with an initial timeline entry and publishes an incident.created event.',
      input_schema: {
        type: 'object' as const,
        properties: {
          title: {
            type: 'string',
            description: 'Short title describing the incident',
          },
          classification: {
            type: 'string',
            enum: [
              'malware',
              'ransomware',
              'phishing',
              'data_breach',
              'unauthorized_access',
              'denial_of_service',
              'insider_threat',
              'other',
            ],
            description: 'Incident classification category',
          },
          severity: {
            type: 'string',
            enum: ['p1', 'p2', 'p3', 'p4'],
            description: 'Severity level (p1 = critical, p4 = low)',
          },
          summary: {
            type: 'string',
            description: 'Detailed summary of the incident (optional)',
          },
          relatedAlertIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'UUIDs of related alerts (optional)',
          },
          affectedDeviceIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'UUIDs of affected devices (optional)',
          },
        },
        required: ['title', 'classification', 'severity'],
      },
    },
    handler: async (input, auth) => {
      if (!input.title) return JSON.stringify({ error: 'title is required' });
      if (!input.classification) return JSON.stringify({ error: 'classification is required' });
      if (!input.severity) return JSON.stringify({ error: 'severity is required' });

      const resolved = resolveWritableToolOrgId(auth);
      if (resolved.error || !resolved.orgId) {
        return JSON.stringify({ error: resolved.error ?? 'Organization context required' });
      }
      const orgId = resolved.orgId;
      // Canonical lowercase ids, as POST /incidents stores them.
      const lowerIds = (ids: unknown): string[] =>
        (Array.isArray(ids) ? ids : []).filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase());
      const relatedAlerts = lowerIds(input.relatedAlertIds);
      const affectedDevices = lowerIds(input.affectedDeviceIds);

      const referenceError = await incidentReferenceError(orgId, auth, { relatedAlerts, affectedDevices });
      if (referenceError) return JSON.stringify({ error: referenceError });

      const now = new Date();
      const initialTimeline: IncidentTimelineEntry[] = [
        {
          at: now.toISOString(),
          type: 'incident_created',
          actor: 'brain',
          summary: `Incident created: ${input.title as string}`,
        },
      ];

      try {
        const [incident] = await db
          .insert(incidents)
          .values({
            orgId,
            title: input.title as string,
            classification: input.classification as string,
            severity: input.severity as 'p1' | 'p2' | 'p3' | 'p4',
            status: 'detected',
            summary: (input.summary as string) ?? null,
            relatedAlerts,
            affectedDevices,
            timeline: initialTimeline,
            detectedAt: now,
          })
          .returning();

        if (!incident) {
          return JSON.stringify({ error: 'Failed to create incident' });
        }

        let eventWarning: string | undefined;
        try {
          await publishEvent(
            'incident.created',
            orgId,
            {
              incidentId: incident.id,
              title: incident.title,
              classification: incident.classification,
              severity: incident.severity,
            },
            'ai-tools',
            { userId: auth.user.id }
          );
        } catch (error) {
          console.error('[AiTools] Failed to publish incident.created event:', error);
          eventWarning = 'Incident was created but event notification may be delayed';
        }

        return JSON.stringify({
          success: true,
          incidentId: incident.id,
          title: incident.title,
          severity: incident.severity,
          status: incident.status,
          warning: eventWarning,
        });
      } catch (err: unknown) {
        const message = sanitizeThrownToolError('incident', err);
        return JSON.stringify({ error: `Failed to create incident: ${message}` });
      }
    },
  });

  // ============================================
  // execute_containment — Tier 3 (high risk, requires approval)
  // ============================================

  registerTool({
    tier: 3 as AiToolTier,
    deviceArgs: ['deviceId'],
    domain: 'monitoring',
    searchHint: 'incident containment actions on an affected device',
    definition: {
      name: 'execute_containment',
      description:
        'Execute a containment action on a device during an incident. High-risk action that requires explicit approval. Queues a command to the agent for execution.',
      input_schema: {
        type: 'object' as const,
        properties: {
          incidentId: {
            type: 'string',
            description: 'UUID of the incident',
          },
          deviceId: {
            type: 'string',
            description: 'UUID of the target device',
          },
          actionType: {
            type: 'string',
            enum: ['process_kill', 'network_isolation', 'account_disable', 'usb_block'],
            description: 'Type of containment action',
          },
          parameters: {
            type: 'object',
            description: 'Action-specific parameters (e.g., { pid: 1234 } for process_kill)',
          },
          ttlHours: { type: 'integer', minimum: 1, maximum: 720, description: 'Isolation TTL in hours' },
          reason: { type: 'string', maxLength: 2000, description: 'Required for network isolation' },
          approvalRef: {
            type: 'string',
            description: 'Approval reference (required for high-risk containment actions)',
          },
        },
        required: ['incidentId', 'deviceId', 'actionType'],
      },
    },
    handler: async (input, auth) => {
      if (!input.incidentId) return JSON.stringify({ error: 'incidentId is required' });
      if (!input.deviceId) return JSON.stringify({ error: 'deviceId is required' });
      if (!input.actionType) return JSON.stringify({ error: 'actionType is required' });

      if (HIGH_RISK_CONTAINMENT_ACTIONS.has(input.actionType as string) && !input.approvalRef) {
        return JSON.stringify({ error: 'High-risk containment actions require an approvalRef' });
      }

      const incident = await findIncidentWithAccess(input.incidentId as string, auth);
      if (!incident) return JSON.stringify({ error: 'Incident not found or access denied' });

      // The target device is supplied directly by the caller and reaches the
      // agent via queueCommandForExecution (which looks the device up by id
      // with NO tenant filter). Gate it through the org-scoped device check —
      // otherwise a user with an incident in their own org could dispatch
      // containment to a device in another tenant by id.
      const deviceAccess = await verifyDeviceAccess(input.deviceId as string, auth);
      if ('error' in deviceAccess) return JSON.stringify({ error: deviceAccess.error });

      // The command-result handler reaches the incident through the device's
      // org context (incident_actions is org-scoped under RLS), and a
      // containment on a device the incident is not about is meaningless — so
      // the device must belong to the incident's organization (#9662).
      if (deviceAccess.device.orgId !== incident.orgId) {
        return JSON.stringify({ error: 'The device must belong to the same organization as the incident' });
      }

      if (input.actionType === 'network_isolation') {
        if (typeof input.reason !== 'string' || !input.reason.trim()) {
          return JSON.stringify({ error: 'reason is required for network isolation' });
        }
        const parsed = startNetworkIsolationSchema.safeParse({
          incidentId: input.incidentId, ttlHours: input.ttlHours, reason: input.reason,
        });
        if (!parsed.success) {
          const invalidPaths = [...new Set(parsed.error.issues.map(issue => issue.path.join('.') || 'input'))];
          return JSON.stringify({ error: `Invalid isolation input: ${invalidPaths.join(', ')}` });
        }
        try {
          // The service alone builds the allowlist and owns the action/command lifecycle.
          const { startNetworkIsolation } = await import('./networkIsolation/service');
          const result = await startNetworkIsolation(auth, input.deviceId as string, parsed.data,
            { requestedByKind: 'brain', approvalRef: input.approvalRef as string });
          if ('error' in result) return JSON.stringify(result);
          return JSON.stringify({ success: true, ...result });
        } catch (error) {
          return JSON.stringify({ error: `Failed to start network isolation: ${sanitizeThrownToolError('incident', error)}` });
        }
      }

      const payload = {
        incidentId: input.incidentId as string,
        actionType: input.actionType as string,
        parameters: (input.parameters as Record<string, unknown>) ?? {},
        approvalRef: (input.approvalRef as string) ?? undefined,
      };

      // #9662: the action row is the containment's lifecycle record, and the
      // command-result handler / reaper / cancel propagation find it by command
      // id (services/incidentContainmentResults.ts). So the id is reserved up
      // front and the row is written BEFORE dispatch — in the same per-call
      // transaction as the command row — and an agent can never answer a
      // command whose action does not exist yet. Not recorded → not dispatched:
      // an untracked containment would be invisible on the incident.
      const commandId = randomUUID();
      // Where it runs, stored with the action: who may see the action must
      // not depend on the command row, which may never exist or be removed.
      const placement = actionPlacement(deviceAccess.device);
      let actionId: string | undefined;
      try {
        const [action] = await db.insert(incidentActions).values({
          incidentId: input.incidentId as string,
          orgId: incident.orgId,
          actionType: input.actionType as string,
          description: `Containment: ${input.actionType as string} on device ${input.deviceId as string}`,
          executedBy: 'brain',
          status: 'in_progress',
          result: { commandId, ...placement },
          approvalRef: (input.approvalRef as string) ?? null,
          executedAt: new Date(),
        }).returning({ id: incidentActions.id });
        actionId = action?.id;
      } catch (err) {
        console.error('[AiTools] Failed to record containment action:', err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
      if (!actionId) {
        return JSON.stringify({ error: 'The containment action could not be recorded, so nothing was sent to the device' });
      }

      const result = await aiQueueCommandForExecution(
        auth,
        'execute_containment',
        input.deviceId as string,
        'execute_containment',
        payload,
        { userId: auth.user.id, commandId }
      );

      if (result.error) {
        // Never reached the device. Cancel propagation may already have
        // terminalised the row (claim-time cancel), so only an open row moves.
        await db
          .update(incidentActions)
          .set({
            status: result.refusal === 'cancelled' ? 'cancelled' : 'failed',
            result: { commandId, ...placement, commandStatus: 'not_dispatched', error: result.error },
          })
          .where(and(
            eq(incidentActions.id, actionId),
            inArray(incidentActions.status, ['pending', 'in_progress']),
          ));
        return JSON.stringify({ error: result.error });
      }

      return JSON.stringify({
        success: true,
        commandId: result.command?.id ?? commandId,
        commandStatus: result.command?.status ?? 'queued',
        actionId,
        actionStatus: 'in_progress',
        incidentId: input.incidentId,
        actionType: input.actionType,
        note: 'The action completes, fails or times out from the device result; the incident is marked contained only when the device reports success.',
      });
    },
  });

  // ============================================
  // release_containment — Tier 3 FOUR-EYES (network-isolation W13, #10101)
  // ============================================
  //
  // Lifts a network isolation. It runs ONLY as an approved four-eyes release:
  // the release path recomputes the pinned effect digest over the episode's
  // {orgId, deviceId, isolationId, generation} and hands the handler that
  // binding (`context.verifiedIsolationRelease`). The handler never builds or
  // queues a command — `releaseNetworkIsolation` alone writes the tombstone,
  // queues `release_containment`, and re-checks the binding under the episode
  // lock (an extend or org move after approval is `approval_mismatch`).

  registerTool({
    tier: 3 as AiToolTier,
    deviceArgs: ['deviceId'],
    domain: 'monitoring',
    searchHint: 'release or lift a network isolation on a contained device (un-isolate)',
    definition: {
      name: 'release_containment',
      description:
        'Release (lift) the network isolation of a device. Needs four-eyes approval: a second person approves, or the only eligible approver verifies with Touch ID / Windows Hello. Name the isolation episode to release.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'UUID of the isolated device' },
          isolationId: {
            type: 'string',
            description: 'UUID of the isolation episode (the episode id network isolation returned)',
          },
          reason: { type: 'string', maxLength: 2000, description: 'Why the isolation can be lifted' },
        },
        required: ['deviceId', 'isolationId', 'reason'],
      },
    },
    handler: async (input, auth, context) => {
      if (typeof input.deviceId !== 'string' || !input.deviceId) return JSON.stringify({ error: 'deviceId is required' });
      if (typeof input.isolationId !== 'string' || !input.isolationId) return JSON.stringify({ error: 'isolationId is required' });
      if (typeof input.reason !== 'string' || !input.reason.trim()) {
        return JSON.stringify({ error: 'reason is required to release a network isolation' });
      }
      const parsed = releaseNetworkIsolationSchema.safeParse({ reason: input.reason });
      if (!parsed.success) return JSON.stringify({ error: 'Invalid release input: reason' });

      // Fail closed outside an approved release: a direct chat, MCP, flow or
      // script-builder call carries no verified binding, and the binding is
      // never taken from the input.
      const binding = context?.verifiedIsolationRelease;
      if (!context?.actionIntentId || !binding) {
        return JSON.stringify({
          error: 'Releasing a network isolation runs only from an approved four-eyes release; nothing was sent to the device',
          code: 'approval_required',
        });
      }
      if (binding.deviceId !== input.deviceId.toLowerCase() || binding.isolationId !== input.isolationId.toLowerCase()) {
        return JSON.stringify({ error: 'approval_mismatch' });
      }

      try {
        const { releaseNetworkIsolation } = await import('./networkIsolation/service');
        const result = await releaseNetworkIsolation(auth, input.deviceId, input.isolationId, parsed.data,
          { kind: 'ai', approvalBinding: binding });
        if ('error' in result) return JSON.stringify(result);
        // Scalars only: the model has no use for the episode's allowlist
        // snapshot or the agent's last report.
        const { id, state, desiredState, generation, releaseKind, releaseConfirmedAt } = result.episode;
        // The service answers an already-confirmed release without queuing anything.
        const alreadyReleased = Boolean(releaseConfirmedAt);
        return JSON.stringify({
          success: true,
          commandId: result.commandId,
          episode: { id, state, desiredState, generation, releaseKind },
          ...(alreadyReleased
            ? { alreadyReleased: true, note: 'The device had already confirmed this release; nothing new was sent.' }
            : { note: 'The device lifts its rules when it receives the command or its next heartbeat; the episode reads released once the device confirms.' }),
        });
      } catch (error) {
        // A failed un-contain is operationally important: report it, then answer generically.
        captureException(error, undefined, { phase: 'release_containment', deviceId: input.deviceId, isolationId: input.isolationId });
        return JSON.stringify({ error: `Failed to release network isolation: ${sanitizeThrownToolError('incident', error)}` });
      }
    },
  });

  // ============================================
  // collect_evidence — Tier 2; screenshot → Tier 3 supervised (W04-D3, isInputAwareTier3)
  // ============================================

  registerTool({
    tier: 2 as AiToolTier,
    deviceArgs: ['deviceId'],
    domain: 'monitoring',
    searchHint: 'forensic evidence collection from a device for an incident investigation',
    definition: {
      name: 'collect_evidence',
      description:
        'Collect forensic evidence from a device during an incident investigation. Queues a command to the agent to gather the requested evidence types.',
      input_schema: {
        type: 'object' as const,
        properties: {
          incidentId: {
            type: 'string',
            description: 'UUID of the incident',
          },
          deviceId: {
            type: 'string',
            description: 'UUID of the target device',
          },
          evidenceTypes: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['logs', 'processes', 'connections', 'screenshot'],
            },
            description: 'Types of evidence to collect',
          },
        },
        required: ['incidentId', 'deviceId', 'evidenceTypes'],
      },
    },
    handler: async (input, auth) => {
      if (!input.incidentId) return JSON.stringify({ error: 'incidentId is required' });
      if (!input.deviceId) return JSON.stringify({ error: 'deviceId is required' });
      if (!input.evidenceTypes || !Array.isArray(input.evidenceTypes) || input.evidenceTypes.length === 0) {
        return JSON.stringify({ error: 'evidenceTypes is required and must be a non-empty array' });
      }

      const incident = await findIncidentWithAccess(input.incidentId as string, auth);
      if (!incident) return JSON.stringify({ error: 'Incident not found or access denied' });

      // Gate the caller-supplied device through the org-scoped device check
      // before dispatch — queueCommandForExecution resolves the device by id
      // with no tenant filter, so without this a user could collect forensic
      // evidence (incl. screenshots) from a device in another tenant by id.
      const deviceAccess = await verifyDeviceAccess(input.deviceId as string, auth);
      if ('error' in deviceAccess) return JSON.stringify({ error: deviceAccess.error });

      // W04-D12 (#6758): bound to the incident's org, as execute_containment is
      // (#9662) — a multi-org caller must not aim forensic collection at a
      // device in another org under this incident.
      if (deviceAccess.device.orgId !== incident.orgId) {
        return JSON.stringify({ error: 'The device must belong to the same organization as the incident' });
      }

      // W04 quorum QW8 (#6758): a screenshot is screen capture, so it honours
      // the device's remote-access consent policy exactly like take_screenshot.
      // Other evidence types are not screen access.
      if ((input.evidenceTypes as unknown[]).includes('screenshot')) {
        const gate = await checkScreenAccessConsentGate({
          deviceId: deviceAccess.device.id,
          orgId: deviceAccess.device.orgId,
          hostname: deviceAccess.device.hostname,
          surface: 'collect_evidence',
          actor: auth,
          isEphemeral: deviceAccess.device.isEphemeral === true,
        });
        if (!gate.ok) return JSON.stringify(gate.body);
      }

      const payload = {
        incidentId: input.incidentId as string,
        evidenceTypes: input.evidenceTypes as string[],
      };

      const result = await aiQueueCommandForExecution(
        auth,
        'collect_evidence',
        input.deviceId as string,
        'collect_evidence',
        payload,
        { userId: auth.user.id }
      );

      if (result.error) {
        return JSON.stringify({ error: result.error });
      }

      return JSON.stringify({
        success: true,
        commandId: result.command?.id,
        commandStatus: result.command?.status ?? 'queued',
        incidentId: input.incidentId,
        evidenceTypes: input.evidenceTypes,
      });
    },
  });

  // ============================================
  // get_incident_timeline — Tier 1 (read-only, low risk)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'monitoring',
    searchHint: 'incident timeline, response actions and collected evidence',
    definition: {
      name: 'get_incident_timeline',
      description:
        'Get the timeline of an incident with its actions and evidence. Returns the incident details, the newest 100 timeline entries in the order of time (olderTimelineEntries says how many came before them), actions sorted by execution time, and collected evidence.',
      input_schema: {
        type: 'object' as const,
        properties: {
          incidentId: {
            type: 'string',
            description: 'UUID of the incident',
          },
          includeEvidenceMetadata: {
            type: 'boolean',
            description: 'Include the metadata object per evidence row (default false)',
          },
        },
        required: ['incidentId'],
      },
    },
    handler: async (input, auth) => {
      if (!input.incidentId) return JSON.stringify({ error: 'incidentId is required' });
      const includeEvidenceMetadata = input.includeEvidenceMetadata === true;

      const incident = await findIncidentWithAccess(input.incidentId as string, auth);
      if (!incident) return JSON.stringify({ error: 'Incident not found or access denied' });

      // Fetch actions
      const actionsConditions: SQL[] = [eq(incidentActions.incidentId, incident.id)];
      const actionsOrgCond = auth.orgCondition(incidentActions.orgId);
      if (actionsOrgCond) actionsConditions.push(actionsOrgCond);
      // Only actions that ran on a device in reach, or on none.
      const actionsReach = incidentActionReachCondition(auth);
      if (actionsReach) actionsConditions.push(actionsReach);

      const actions = await db
        .select()
        .from(incidentActions)
        .where(and(...actionsConditions))
        .orderBy(desc(incidentActions.executedAt));

      // Fetch evidence
      const evidenceConditions: SQL[] = [eq(incidentEvidence.incidentId, incident.id)];
      const evidenceOrgCond = auth.orgCondition(incidentEvidence.orgId);
      if (evidenceOrgCond) evidenceConditions.push(evidenceOrgCond);

      const evidence = await db
        .select()
        .from(incidentEvidence)
        .where(and(...evidenceConditions))
        .orderBy(desc(incidentEvidence.collectedAt));

      // A-W05 (5c): cap actions/evidence/timeline so a long-running incident
      // can't blow the page budget; each carries the real count.
      return JSON.stringify({
        incident: {
          id: incident.id,
          title: incident.title,
          classification: incident.classification,
          severity: incident.severity,
          status: incident.status,
          summary: incident.summary,
          relatedAlerts: incident.relatedAlerts,
          affectedDevices: incident.affectedDevices,
          detectedAt: incident.detectedAt,
          containedAt: incident.containedAt,
          resolvedAt: incident.resolvedAt,
          closedAt: incident.closedAt,
        },
        ...newestTimeline(incident.timeline),
        actions: actions.slice(0, 50).map((a) => ({
          id: a.id,
          actionType: a.actionType,
          description: a.description,
          executedBy: a.executedBy,
          status: a.status,
          result: a.result,
          reversible: a.reversible,
          reversed: a.reversed,
          executedAt: a.executedAt,
        })),
        actionCount: actions.length,
        evidence: evidence.slice(0, 50).map((e) => ({
          id: e.id,
          evidenceType: e.evidenceType,
          description: e.description,
          collectedAt: e.collectedAt,
          collectedBy: e.collectedBy,
          hash: e.hash,
          ...(includeEvidenceMetadata ? { metadata: e.metadata } : {}),
        })),
        evidenceCount: evidence.length,
      });
    },
  });

  // ============================================
  // generate_incident_report — Tier 1 (read-only, low risk)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'monitoring',
    searchHint: 'incident report, response summary, action counts, evidence breakdown and timeline',
    definition: {
      name: 'generate_incident_report',
      description:
        'Generate a structured incident report with summaries, action counts, evidence breakdown, and the newest 100 timeline entries in the order of time (olderTimelineEntries says how many came before them). Useful for post-incident review and documentation.',
      input_schema: {
        type: 'object' as const,
        properties: {
          incidentId: {
            type: 'string',
            description: 'UUID of the incident',
          },
        },
        required: ['incidentId'],
      },
    },
    handler: async (input, auth) => {
      if (!input.incidentId) return JSON.stringify({ error: 'incidentId is required' });

      const incident = await findIncidentWithAccess(input.incidentId as string, auth);
      if (!incident) return JSON.stringify({ error: 'Incident not found or access denied' });

      // Fetch actions
      const actionsConditions: SQL[] = [eq(incidentActions.incidentId, incident.id)];
      const actionsOrgCond = auth.orgCondition(incidentActions.orgId);
      if (actionsOrgCond) actionsConditions.push(actionsOrgCond);
      // Only actions that ran on a device in reach, or on none.
      const actionsReach = incidentActionReachCondition(auth);
      if (actionsReach) actionsConditions.push(actionsReach);

      const actions = await db
        .select()
        .from(incidentActions)
        .where(and(...actionsConditions))
        .orderBy(desc(incidentActions.executedAt));

      // Fetch evidence
      const evidenceConditions: SQL[] = [eq(incidentEvidence.incidentId, incident.id)];
      const evidenceOrgCond = auth.orgCondition(incidentEvidence.orgId);
      if (evidenceOrgCond) evidenceConditions.push(evidenceOrgCond);

      const evidence = await db
        .select()
        .from(incidentEvidence)
        .where(and(...evidenceConditions))
        .orderBy(desc(incidentEvidence.collectedAt));

      // Compute action statistics
      const totalActions = actions.length;
      const completedActions = actions.filter((a) => a.status === 'completed').length;
      const failedActions = actions.filter((a) => a.status === 'failed').length;
      const pendingActions = actions.filter((a) => a.status === 'pending' || a.status === 'in_progress').length;

      // Compute evidence breakdown by type
      const evidenceByType: Record<string, number> = {};
      for (const e of evidence) {
        evidenceByType[e.evidenceType] = (evidenceByType[e.evidenceType] || 0) + 1;
      }

      // Compute duration
      const detectedAt = incident.detectedAt ? new Date(incident.detectedAt) : null;
      const closedAt = incident.closedAt ? new Date(incident.closedAt) : null;
      let durationMinutes: number | null = null;
      if (detectedAt && closedAt) {
        durationMinutes = Math.round((closedAt.getTime() - detectedAt.getTime()) / 60000);
      }

      // Unique action types used
      const actionTypesUsed = [...new Set(actions.map((a) => a.actionType))];

      return JSON.stringify({
        report: {
          incidentId: incident.id,
          title: incident.title,
          classification: incident.classification,
          severity: incident.severity,
          status: incident.status,
          summary: incident.summary,
          detectedAt: incident.detectedAt,
          containedAt: incident.containedAt,
          resolvedAt: incident.resolvedAt,
          closedAt: incident.closedAt,
          durationMinutes,
          affectedDevices: incident.affectedDevices,
          relatedAlerts: incident.relatedAlerts,
        },
        actionsSummary: {
          total: totalActions,
          completed: completedActions,
          failed: failedActions,
          pending: pendingActions,
          actionTypesUsed,
        },
        evidenceSummary: {
          total: evidence.length,
          byType: evidenceByType,
        },
        ...newestTimeline(incident.timeline),
        actions: actions.map((a) => ({
          id: a.id,
          actionType: a.actionType,
          description: a.description,
          executedBy: a.executedBy,
          status: a.status,
          executedAt: a.executedAt,
        })),
        evidence: evidence.map((e) => ({
          id: e.id,
          evidenceType: e.evidenceType,
          description: e.description,
          collectedAt: e.collectedAt,
          collectedBy: e.collectedBy,
        })),
      });
    },
  });

  registerTool({
    tier: 1,
    domain: 'monitoring',
    searchHint: 'open incidents, incident list by customer, severity, status, assignee; security incident feed',
    deviceArgs: [],
    definition: {
      name: 'list_incidents',
      description: 'List security incidents by organization, status, severity, classification, assignee and detection date. Returns incident summaries and a total count.',
      input_schema: {
        type: 'object',
        properties: {
          orgId: { type: 'string', description: 'Organization UUID' },
          status: { type: 'string', enum: ['detected', 'analyzing', 'contained', 'recovering', 'closed'], description: 'Status: detected, analyzing, contained, recovering or closed' },
          severity: { type: 'string', enum: ['p1', 'p2', 'p3', 'p4'], description: 'Severity: p1, p2, p3 or p4' },
          classification: { type: 'string', description: 'Case-insensitive classification pattern; % matches any sequence' },
          assignedTo: { type: 'string', description: 'Assigned user UUID' },
          startDate: { type: 'string', description: 'ISO-8601 detection date lower bound, inclusive' },
          endDate: { type: 'string', description: 'ISO-8601 detection date upper bound, inclusive' },
          limit: { type: 'number', description: 'Maximum rows (default 25, max 100)' },
          offset: { type: 'number', description: 'Rows to skip (default 0)' },
        },
        required: [],
      },
    },
    handler: async (input, auth) => {
      const parsed = listIncidentInputSchema.safeParse({
        ...input,
        limit: typeof input.limit === 'number' ? Math.min(100, Math.max(1, input.limit)) : input.limit,
      });
      if (!parsed.success) return JSON.stringify({ error: parsed.error.issues[0]?.message ?? 'Invalid incident filters' });
      const { orgId, status, severity, classification, assignedTo, startDate, endDate, limit, offset } = parsed.data;
      if (!['organization', 'partner', 'system'].includes(auth.scope)) {
        return JSON.stringify({ error: 'Organization, partner or system scope required' });
      }
      if (auth.scope === 'organization' && !auth.orgId) {
        return JSON.stringify({ error: 'Organization context required' });
      }
      if (orgId && (!auth.canAccessOrg(orgId) || (auth.scope === 'organization' && orgId !== auth.orgId))) {
        return JSON.stringify({ error: 'Access to this organization denied' });
      }
      if (auth.scope === 'partner' && (auth.accessibleOrgIds ?? []).length === 0) {
        return JSON.stringify({ incidents: [], total: 0, limit, offset });
      }
      if (auth.allowedSiteIds?.length === 0 || auth.allowedDeviceIds?.length === 0) {
        return JSON.stringify({ incidents: [], total: 0, limit, offset });
      }
      const conditions: SQL[] = [];
      const orgCond = orgId ? eq(incidents.orgId, orgId) : auth.orgCondition(incidents.orgId);
      if (orgCond) conditions.push(orgCond);
      // Same admission rule as GET /incidents and the by-id incident tools for
      // site/device-bound callers. Apply before pagination AND counting.
      const reach = incidentDeviceReachCondition(auth, { deviceLess: 'hidden' });
      if (reach) conditions.push(reach);
      if (status) conditions.push(eq(incidents.status, status));
      if (severity) conditions.push(eq(incidents.severity, severity));
      if (classification) conditions.push(ilike(incidents.classification, classification));
      if (assignedTo) conditions.push(eq(incidents.assignedTo, assignedTo));
      if (startDate) conditions.push(gte(incidents.detectedAt, new Date(startDate)));
      if (endDate) conditions.push(lte(incidents.detectedAt, new Date(endDate)));
      const where = and(...conditions);
      try {
        const [rows, totals] = await Promise.all([
          db.select(SAFE_INCIDENT_PROJECTION).from(incidents).where(where)
            .orderBy(desc(incidents.detectedAt), desc(incidents.createdAt), desc(incidents.id))
            .limit(limit).offset(offset),
          db.select({ count: count() }).from(incidents).where(where),
        ]);
        return JSON.stringify({ incidents: rows, total: Number(totals[0]?.count ?? 0), limit, offset });
      } catch (error) {
        return JSON.stringify({ error: sanitizeThrownToolError('list_incidents', error) });
      }
    },
  });
}
