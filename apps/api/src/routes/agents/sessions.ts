import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import { devices, deviceSessions } from '../../db/schema';
import { recordAgentIngestSubmission } from '../metrics';
import { publishEvent } from '../../services/eventBus';
import { submitSessionsSchema } from './schemas';
import { sanitizeTimestamp } from './helpers';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';
import { isObservablePrincipal, observeSessionPrincipal } from '../../services/callerVerification/loginObservation';

export const sessionsRoutes = new Hono();
// Session ingest is the main agent's job; reject watchdog-role tokens.
sessionsRoutes.use('*', requireAgentRole);

function getSessionIdentityKey(input: {
  username: string;
  sessionType: string;
  osSessionId: string | null;
}): string {
  return `${input.username.toLowerCase()}::${input.sessionType}::${input.osSessionId ?? ''}`;
}

sessionsRoutes.put('/:id/sessions', zValidator('json', submitSessionsSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const agent = c.get('agent');
  const now = new Date();
  const activeSessions = data.sessions.filter((session) => session.isActive !== false);

  // Self-managed (#13612): one short org-scoped context around every database
  // statement below (device read, session upsert, caller-verification share
  // lock and observations), which commit together. The login/logout events
  // are published only after it has committed.
  const lookup = await withDbAccessContext(agentOrgDbContext(agent), async () => {
    const [device] = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        siteId: devices.siteId,
        hostname: devices.hostname,
      })
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return { refused: 404 as const };
    }
    // The authenticated token must be THIS device's, in THIS org, before any
    // identity evidence in the payload is trusted (caller verification, #6354).
    if (agent?.agentId !== agentId || agent.orgId !== device.orgId) {
      return { refused: 403 as const };
    }

    try {
      await db.transaction(async (tx) => {
        const existingActive = await tx
          .select({
            id: deviceSessions.id,
            username: deviceSessions.username,
            sessionType: deviceSessions.sessionType,
            osSessionId: deviceSessions.osSessionId,
            loginAt: deviceSessions.loginAt,
          })
          .from(deviceSessions)
          .where(
            and(
              eq(deviceSessions.deviceId, device.id),
              eq(deviceSessions.isActive, true)
            )
          );

        const existingByKey = new Map(
          existingActive.map((row) => [
            getSessionIdentityKey({
              username: row.username,
              sessionType: row.sessionType,
              osSessionId: row.osSessionId ?? null,
            }),
            row,
          ])
        );
        const seenKeys = new Set<string>();

        for (const session of activeSessions) {
          const osSessionId = session.sessionId ?? null;
          const key = getSessionIdentityKey({
            username: session.username,
            sessionType: session.sessionType,
            osSessionId,
          });
          seenKeys.add(key);

          const loginAt = sanitizeTimestamp(session.loginAt) ?? now;
          const lastActivityAt = sanitizeTimestamp(session.lastActivityAt) ?? now;
          const existing = existingByKey.get(key);

          if (!existing) {
            await tx
              .insert(deviceSessions)
              .values({
                orgId: device.orgId,
                deviceId: device.id,
                username: session.username,
                sessionType: session.sessionType,
                osSessionId,
                loginAt,
                idleMinutes: session.idleMinutes ?? null,
                activityState: session.activityState ?? 'active',
                loginPerformanceSeconds: session.loginPerformanceSeconds ?? null,
                isActive: true,
                lastActivityAt,
                updatedAt: now,
              });
            continue;
          }

          await tx
            .update(deviceSessions)
            .set({
              idleMinutes: session.idleMinutes ?? null,
              activityState: session.activityState ?? 'active',
              loginPerformanceSeconds: session.loginPerformanceSeconds ?? null,
              isActive: true,
              lastActivityAt,
              updatedAt: now,
            })
            .where(eq(deviceSessions.id, existing.id));
        }

        for (const stale of existingActive) {
          const key = getSessionIdentityKey({
            username: stale.username,
            sessionType: stale.sessionType,
            osSessionId: stale.osSessionId ?? null,
          });
          if (seenKeys.has(key)) {
            continue;
          }

          const durationSeconds = Math.max(0, Math.floor((now.getTime() - stale.loginAt.getTime()) / 1000));
          await tx
            .update(deviceSessions)
            .set({
              isActive: false,
              logoutAt: now,
              durationSeconds,
              activityState: 'disconnected',
              updatedAt: now,
            })
            .where(eq(deviceSessions.id, stale.id));
        }
      });

      // Caller verification (#6354 W02): only when the report carries OS identity
      // that can actually bind (isObservablePrincipal — the same predicate
      // observeSessionPrincipal gates its writes on), share-lock the device for
      // the rest of this context so a device org move (FOR UPDATE on this row
      // before it revokes workstation grants) cannot interleave with the
      // observation. Taken late, and only then, so ordinary session reports —
      // including principals without a UPN — pay no extra statement and never
      // queue concurrent heartbeat writes (agentHotPathQueryBudget pins this).
      const observes = activeSessions.some((session) => isObservablePrincipal(session.username, session.principal))
        || (data.events ?? []).some((event) => event.type === 'login' && isObservablePrincipal(event.username, event.principal));
      if (observes) {
        const [locked] = await db.select({ orgId: devices.orgId }).from(devices)
          .where(eq(devices.id, device.id)).limit(1).for('share');
        if (locked?.orgId !== device.orgId) throw new Error('Device organization changed during session report');
      }
      // Caller verification (#6354): independent login telemetry. Runs in this
      // route's own org context (the nested session transaction above has
      // released its savepoint, not committed the context). Errors are NOT
      // swallowed: a failed upload keeps the events queued on the agent for retry,
      // and the binding helper is idempotent.
      for (const session of activeSessions) {
        await observeSessionPrincipal(device.orgId, { id: device.id, hostname: device.hostname }, session.username, session.principal);
      }
      for (const event of data.events ?? []) {
        if (event.type === 'login') {
          await observeSessionPrincipal(device.orgId, { id: device.id, hostname: device.hostname }, event.username, event.principal);
        }
      }
    } catch (err) {
      // Surfaced as a 500 so the agent keeps the report queued and retries.
      recordAgentIngestSubmission('sessions', 'failed');
      throw err;
    }
    return { device };
  });

  if ('refused' in lookup) {
    return c.json({ error: 'Device not found' }, lookup.refused);
  }
  const { device } = lookup;

  const events = data.events ?? [];
  for (const event of events) {
    if (event.type !== 'login' && event.type !== 'logout') {
      continue;
    }

    const eventType = event.type === 'login' ? 'session.login' : 'session.logout';
    try {
      await publishEvent(
        eventType,
        device.orgId,
        {
          deviceId: device.id,
          hostname: device.hostname,
          username: event.username,
          sessionType: event.sessionType,
          sessionId: event.sessionId ?? null,
          activityState: event.activityState ?? null,
          timestamp: event.timestamp ?? now.toISOString(),
        },
        'agent',
        { siteId: device.siteId }
      );
    } catch (err) {
      console.error(`[agents] failed to publish ${eventType} for ${device.id}:`, err);
    }
  }

  // #4340 — no per-report audit. A sessions report arrives every few minutes
  // per device and was ~11% of audit_logs; the session history it carries is
  // itself durable in device_sessions (loginAt/logoutAt per session), so the
  // routine report is only counted.
  recordAgentIngestSubmission('sessions', 'success');

  return c.json({
    success: true,
    activeSessions: activeSessions.length,
    events: events.length,
  });
});
