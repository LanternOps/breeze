import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { zValidator } from '../../lib/validation';
import { and, desc, eq, gte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { deviceSessions } from '../../db/schema';
import {
  authMiddleware,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
} from '../../middleware/auth';
import { sendCommandToAgentAwaitResult } from '../../services/agentCommandAwait';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { agentOnAnotherProcess } from '../../middleware/apiSlotRouting';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';

export const sessionsRoutes = new Hono();

sessionsRoutes.use('*', authMiddleware);

const deviceIdParamSchema = z.object({
  id: z.string().guid(),
});

const historyQuerySchema = z.object({
  limit: z.string().optional(),
  daysBack: z.string().optional(),
});

const experienceQuerySchema = z.object({
  daysBack: z.string().optional(),
});

function parsePositiveInt(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

sessionsRoutes.get(
  '/:id/sessions/active',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: deviceId } = c.req.valid('param');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const active = await db
      .select({
        id: deviceSessions.id,
        username: deviceSessions.username,
        sessionType: deviceSessions.sessionType,
        osSessionId: deviceSessions.osSessionId,
        loginAt: deviceSessions.loginAt,
        idleMinutes: deviceSessions.idleMinutes,
        activityState: deviceSessions.activityState,
        loginPerformanceSeconds: deviceSessions.loginPerformanceSeconds,
        lastActivityAt: deviceSessions.lastActivityAt,
        updatedAt: deviceSessions.updatedAt,
      })
      .from(deviceSessions)
      .where(
        and(
          eq(deviceSessions.deviceId, deviceId),
          eq(deviceSessions.isActive, true)
        )
      )
      .orderBy(desc(deviceSessions.loginAt));

    return c.json({
      data: {
        deviceId,
        activeUsers: active,
        count: active.length,
      },
    });
  }
);

const liveSessionItemSchema = z.object({
  sessionId: z.number().int().min(0).max(65535),
  username: z.string(),
  state: z.string(),
  type: z.string(),
  helperConnected: z.boolean().optional().default(false),
  idleMinutes: z.number().int().min(0).nullable().optional().default(null),
  // The Windows console at the sign-in screen (nobody signed in; username is
  // ''). Agents from #13072 on send it; older agents never list that session,
  // so a missing flag reads as false. A desktop target; the web script pickers
  // leave it out (no user to run as).
  signInScreen: z.boolean().optional().default(false),
});

export type LiveSessionItem = z.infer<typeof liveSessionItemSchema>;

const LIST_SESSIONS_TIMEOUT_MS = 10_000;

// Exported for tests. Agents return structured command output as a JSON string
// in CommandResult.Stdout; malformed individual entries are dropped, a fully
// malformed payload yields [] (the dialog shows "no sessions" rather than 500).
export function parseLiveSessionsStdout(stdout: string | undefined): LiveSessionItem[] {
  if (!stdout) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return [];
  }
  const list = (raw as { sessions?: unknown[] })?.sessions;
  if (!Array.isArray(list)) return [];
  const out: LiveSessionItem[] = [];
  for (const entry of list) {
    const parsed = liveSessionItemSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/**
 * Grants that may ask a device for its live session list. Sending a live
 * command to read device state needs an execute-level grant; devices:read
 * alone keeps the stored list (/sessions/active). remote:access is accepted
 * because the remote desktop session picker on RDS hosts is this route's main
 * caller, and a remote session already reaches the device live.
 */
export const LIVE_SESSION_LIST_GRANTS = [PERMISSIONS.DEVICES_EXECUTE, PERMISSIONS.REMOTE_ACCESS] as const;

export function canListLiveSessions(permissions: UserPermissions | undefined): boolean {
  return !!permissions
    && LIVE_SESSION_LIST_GRANTS.some((grant) => hasPermission(permissions, grant.resource, grant.action));
}

// Live WTS session enumeration straight from the agent (no DB persistence).
// Used by the RDS session pickers; distinct from /sessions/active, which reads
// the inventoried device_sessions rows and may be minutes stale.
sessionsRoutes.get(
  '/:id/sessions/live',
  requireScope('organization', 'partner', 'system'),
  // Resolves and stores the caller's permissions; the execute-level check
  // below runs before the device is looked up.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: deviceId } = c.req.valid('param');

    if (!canListLiveSessions(c.get('permissions'))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    // This route is registered in SELF_MANAGED_DB_CONTEXT_ROUTES, so the auth
    // middleware does NOT open an ambient request transaction for it. Read the
    // device row inside a short context of our own and let it close before the
    // agent round-trip below, which can block for LIST_SESSIONS_TIMEOUT_MS (10s)
    // waiting on a customer device (#1105).
    const device = await withAuthDbAccessContext(auth, () =>
      getDeviceWithOrgAndSiteCheck(c, deviceId, auth),
    );
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }
    if (!device.agentId) return c.json({ error: 'Device has no enrolled agent' }, 409);

    // The answer comes back on the agent's socket, so the request runs on the
    // process that holds it (#13656 W3a2).
    if (agentOnAnotherProcess(c, device.agentId)) {
      return c.json({ error: 'agent offline' }, 502);
    }

    const awaitResult = await sendCommandToAgentAwaitResult(
      device.agentId,
      { id: `list-sessions-${randomUUID()}`, type: 'list_sessions', payload: {} },
      LIST_SESSIONS_TIMEOUT_MS,
    );

    if (awaitResult.status !== 'completed') {
      const err = awaitResult.error ?? 'agent did not respond';
      return c.json({ error: err }, /timeout/i.test(err) ? 504 : 502);
    }

    return c.json({ data: { deviceId, sessions: parseLiveSessionsStdout(awaitResult.stdout) } });
  }
);

sessionsRoutes.get(
  '/:id/sessions/history',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', historyQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: deviceId } = c.req.valid('param');
    const query = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const limit = parsePositiveInt(query.limit, 100, 1, 500);
    const daysBack = parsePositiveInt(query.daysBack, 30, 1, 365);
    const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

    const history = await db
      .select({
        id: deviceSessions.id,
        username: deviceSessions.username,
        sessionType: deviceSessions.sessionType,
        osSessionId: deviceSessions.osSessionId,
        loginAt: deviceSessions.loginAt,
        logoutAt: deviceSessions.logoutAt,
        durationSeconds: deviceSessions.durationSeconds,
        idleMinutes: deviceSessions.idleMinutes,
        activityState: deviceSessions.activityState,
        loginPerformanceSeconds: deviceSessions.loginPerformanceSeconds,
        isActive: deviceSessions.isActive,
      })
      .from(deviceSessions)
      .where(
        and(
          eq(deviceSessions.deviceId, deviceId),
          or(
            gte(deviceSessions.loginAt, since),
            gte(deviceSessions.updatedAt, since)
          )
        )
      )
      .orderBy(desc(deviceSessions.loginAt))
      .limit(limit);

    return c.json({
      data: {
        deviceId,
        daysBack,
        count: history.length,
        sessions: history,
      },
    });
  }
);

sessionsRoutes.get(
  '/:id/sessions/experience',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', experienceQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { id: deviceId } = c.req.valid('param');
    const query = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    const daysBack = parsePositiveInt(query.daysBack, 30, 1, 365);
    const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

    const sessions = await db
      .select({
        username: deviceSessions.username,
        loginAt: deviceSessions.loginAt,
        logoutAt: deviceSessions.logoutAt,
        durationSeconds: deviceSessions.durationSeconds,
        idleMinutes: deviceSessions.idleMinutes,
        loginPerformanceSeconds: deviceSessions.loginPerformanceSeconds,
        activityState: deviceSessions.activityState,
        isActive: deviceSessions.isActive,
      })
      .from(deviceSessions)
      .where(
        and(
          eq(deviceSessions.deviceId, deviceId),
          gte(deviceSessions.loginAt, since)
        )
      )
      .orderBy(desc(deviceSessions.loginAt));

    const durationSamples = sessions
      .map((session) => session.durationSeconds)
      .filter((value): value is number => typeof value === 'number' && value >= 0);
    const loginPerfSamples = sessions
      .map((session) => session.loginPerformanceSeconds)
      .filter((value): value is number => typeof value === 'number' && value >= 0);
    const idleSamples = sessions
      .map((session) => session.idleMinutes)
      .filter((value): value is number => typeof value === 'number' && value >= 0);

    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

    const byUser = new Map<string, { sessions: number; active: number; totalDuration: number; durationSamples: number }>();
    for (const session of sessions) {
      const current = byUser.get(session.username) ?? { sessions: 0, active: 0, totalDuration: 0, durationSamples: 0 };
      current.sessions += 1;
      if (session.isActive) current.active += 1;
      if (typeof session.durationSeconds === 'number' && session.durationSeconds >= 0) {
        current.totalDuration += session.durationSeconds;
        current.durationSamples += 1;
      }
      byUser.set(session.username, current);
    }

    const perUser = Array.from(byUser.entries())
      .map(([username, stats]) => ({
        username,
        sessionCount: stats.sessions,
        activeCount: stats.active,
        avgSessionDurationSeconds: stats.durationSamples > 0
          ? Math.round(stats.totalDuration / stats.durationSamples)
          : null,
      }))
      .sort((left, right) => right.sessionCount - left.sessionCount);

    const trend = sessions
      .filter((session) => typeof session.loginPerformanceSeconds === 'number')
      .slice(0, 50)
      .map((session) => ({
        loginAt: session.loginAt,
        username: session.username,
        loginPerformanceSeconds: session.loginPerformanceSeconds,
      }));

    const [activeCounts] = await db
      .select({
        active: sql<number>`count(*) filter (where ${deviceSessions.isActive} = true)`,
        total: sql<number>`count(*)`,
      })
      .from(deviceSessions)
      .where(eq(deviceSessions.deviceId, deviceId));

    return c.json({
      data: {
        deviceId,
        daysBack,
        totals: {
          sessions: sessions.length,
          currentlyActive: Number(activeCounts?.active ?? 0),
          totalRows: Number(activeCounts?.total ?? 0),
        },
        averages: {
          sessionDurationSeconds: durationSamples.length > 0 ? Math.round(sum(durationSamples) / durationSamples.length) : null,
          loginPerformanceSeconds: loginPerfSamples.length > 0 ? Math.round(sum(loginPerfSamples) / loginPerfSamples.length) : null,
          idleMinutes: idleSamples.length > 0 ? Math.round(sum(idleSamples) / idleSamples.length) : null,
        },
        perUser,
        loginPerformanceTrend: trend,
      },
    });
  }
);
