import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { db, runAfterDbContextCommit } from '../db';
import { incidents } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { scopeIncidentsForCaller } from '../services/incidentAccess';
import { publishEvent } from '../services/eventBus';
import { writeRouteAudit } from '../services/auditEvents';
import { PERMISSIONS } from '../services/permissions';
import { addIncidentNoteSchema, changeIncidentStatusSchema, MAX_INCIDENT_NOTES, uuidParamSchema } from './incidents.validation';
import { appendTimeline, asTimeline, canTransitionStatus, lockIncidentForCaller, timelineAuthor, withoutTimeline } from './incidents.helpers';

/** The steps of an incident between its creation and its close, and the notes on it. */
export const incidentWorkflowRoutes = new Hono();
const requireIncidentWorkflowWrite = requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action);

incidentWorkflowRoutes.use('*', authMiddleware);

incidentWorkflowRoutes.post(
  '/:id/status',
  requireScope('organization', 'partner', 'system'),
  requireIncidentWorkflowWrite,
  requireMfa(),
  zValidator('param', uuidParamSchema),
  zValidator('json', changeIncidentStatusSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { status } = c.req.valid('json');

    if (status === 'closed') {
      return c.json({ error: `An incident is closed with a summary: use POST /incidents/${id}/close` }, 400);
    }

    const result = await db.transaction(async (tx) => {
      const incident = await lockIncidentForCaller(tx, id, auth);
      if (!incident) {
        return { error: 'Incident not found', status: 404 as const };
      }
      if (incident.status === status) {
        return { incident, updated: incident, changed: false };
      }
      if (!canTransitionStatus(incident.status, status)) {
        return { error: `Cannot transition incident from ${incident.status} to ${status}`, status: 400 as const };
      }

      const now = new Date();
      const [updated] = await tx
        .update(incidents)
        .set({
          status,
          ...(status === 'contained' && !incident.containedAt ? { containedAt: now } : {}),
          timeline: appendTimeline(incident.timeline, {
            at: now.toISOString(),
            type: 'status_changed',
            actor: 'user',
            summary: `Status changed from ${incident.status} to ${status}`,
            metadata: { previousStatus: incident.status, status, ...timelineAuthor(auth) },
          }),
          updatedAt: now,
        })
        .where(eq(incidents.id, incident.id))
        .returning();

      if (!updated) {
        throw new Error('Failed to change the incident status');
      }
      return { incident, updated, changed: true };
    });

    if ('error' in result) {
      return c.json({ error: result.error }, result.status);
    }

    const { incident, updated, changed } = result;
    if (changed) {
      // A subscriber reads the incident at once: it has to find the new status.
      runAfterDbContextCommit('incidents.status', async () => {
        try {
          await publishEvent(
            status === 'contained' ? 'incident.contained' : 'incident.status_changed',
            incident.orgId,
            { incidentId: incident.id, previousStatus: incident.status, status },
            'incidents-route',
            { userId: auth.user.id }
          );
        } catch (error) {
          console.error('[IncidentsRoute] Failed to publish the status event of an incident:', error);
        }
      });

      writeRouteAudit(c, {
        orgId: incident.orgId,
        action: 'incident.status',
        resourceType: 'incident',
        resourceId: incident.id,
        resourceName: incident.title,
        details: { previousStatus: incident.status, nextStatus: status },
      });
    }

    return c.json((await scopeIncidentsForCaller(auth, [withoutTimeline(updated)]))[0]);
  }
);

incidentWorkflowRoutes.post(
  '/:id/notes',
  requireScope('organization', 'partner', 'system'),
  requireIncidentWorkflowWrite,
  requireMfa(),
  zValidator('param', uuidParamSchema),
  zValidator('json', addIncidentNoteSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const { text } = c.req.valid('json');

    // Any status: what is learned after the close belongs to the record too.
    const result = await db.transaction(async (tx) => {
      const incident = await lockIncidentForCaller(tx, id, auth);
      if (!incident) {
        return { error: 'Incident not found', status: 404 as const };
      }
      // Counted under the lock: of two people who write the last one, one is told.
      if (asTimeline(incident.timeline).filter((entry) => entry.type === 'note').length >= MAX_INCIDENT_NOTES) {
        return {
          error: `This incident has ${MAX_INCIDENT_NOTES} notes, and cannot take more`,
          code: ERROR_CODES.INCIDENT_NOTE_LIMIT,
          status: 400 as const,
        };
      }

      const now = new Date();
      const [row] = await tx
        .update(incidents)
        .set({
          timeline: appendTimeline(incident.timeline, {
            at: now.toISOString(),
            type: 'note',
            actor: 'user',
            summary: text,
            metadata: timelineAuthor(auth),
          }),
          updatedAt: now,
        })
        .where(eq(incidents.id, incident.id))
        .returning();

      if (!row) {
        throw new Error('Failed to add the note to the incident');
      }
      return { updated: row };
    });

    if ('error' in result) {
      const { status, ...refusal } = result;
      return c.json(refusal, status);
    }
    const { updated } = result;

    writeRouteAudit(c, {
      orgId: updated.orgId,
      action: 'incident.note.add',
      resourceType: 'incident',
      resourceId: updated.id,
      resourceName: updated.title,
      details: { length: text.length },
    });

    return c.json((await scopeIncidentsForCaller(auth, [withoutTimeline(updated)]))[0]);
  }
);
