import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requireScope } from '../../middleware/auth';
import { executeCommand, CommandTypes } from '../../services/commandQueue';
import {
  getDeviceWithOrgAndSiteCheck,
  requireDevicesExecute,
  SITE_ACCESS_DENIED,
  getPagination,
  asRecord,
  asString,
  asNumber,
  asOptionalNumber
} from './helpers';
import {
  deviceIdParamSchema,
  eventLogNameParamSchema,
  eventLogQuerySchema,
  eventRecordParamSchema
} from './schemas';
import { isCommandFailure, buildCommandFailureResponse } from './fileBrowserHelpers';
import { isSensitiveEventLogChannel } from './sensitiveEventLogChannels';
import { eventLogXPath, matchesEventLogFilter, type EventLogFilter } from './eventLogFilter';
import type { EventLogInfo, EventLogEntry } from './types';

function normalizeEventLevel(value?: string): EventLogEntry['level'] {
  switch ((value ?? '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'error':
      return 'error';
    case 'warning':
      return 'warning';
    case 'verbose':
      return 'verbose';
    case 'information':
    case 'info':
      return 'information';
    default:
      return 'unknown';
  }
}

function mapEventLogFromAgent(log: unknown): EventLogInfo | null {
  const record = asRecord(log);
  if (!record) return null;

  const name = asString(record.name);
  if (!name) return null;

  // A count the agent did not send is unknown, not zero: omit it (#11975).
  const recordCount = asNumber(record.recordCount);
  return {
    name,
    displayName: asString(record.displayName) ?? name,
    ...(recordCount !== undefined ? { recordCount } : {}),
    maxSize: asNumber(record.maxSizeBytes) ?? asNumber(record.maxSize) ?? 0,
    retentionDays: asNumber(record.retentionDays) ?? 0,
    lastWriteTime: asString(record.lastWriteTime) ?? ''
  };
}

function mapEventEntryFromAgent(entry: unknown): EventLogEntry | null {
  const record = asRecord(entry);
  if (!record) return null;

  const recordId = asOptionalNumber(record.recordId);
  if (recordId === null) return null;

  const eventId = asOptionalNumber(record.eventId);
  const rawLevel = asString(record.level);
  const level = normalizeEventLevel(rawLevel);

  return {
    recordId,
    timeCreated: asString(record.timeCreated) ?? '',
    level,
    ...(level === 'unknown' && rawLevel ? { levelText: rawLevel } : {}),
    source: asString(record.source) ?? '',
    eventId: eventId ?? 0,
    message: asString(record.message) ?? '',
    category: asString(record.category) ?? '',
    user: asString(record.userId) ?? asString(record.user) ?? null,
    computer: asString(record.computer) ?? asString(record.machineName) ?? '',
    rawXml: asString(record.rawXml) ?? '',
  };
}

export const eventLogsRoutes = new Hono();

// GET /devices/:deviceId/eventlogs - List available logs
eventLogsRoutes.get(
  '/devices/:deviceId/eventlogs',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommand(deviceId, CommandTypes.EVENT_LOGS_LIST, {}, {
      userId: auth.user?.id,
      timeoutMs: 30000
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to list event logs');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const logs = (Array.isArray(payload.logs) ? payload.logs : [])
        .map(mapEventLogFromAgent)
        .filter((entry: EventLogInfo | null): entry is EventLogInfo => Boolean(entry));
      return c.json({ data: logs });
    } catch (error) {
      console.error('Failed to parse agent response for event logs:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for event logs', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/eventlogs/:name - Get log info
eventLogsRoutes.get(
  '/devices/:deviceId/eventlogs/:name',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', eventLogNameParamSchema),
  async (c) => {
    const { deviceId, name } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommand(deviceId, CommandTypes.EVENT_LOGS_LIST, {}, {
      userId: auth.user?.id,
      timeoutMs: 30000
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to get event log info');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const logs = (Array.isArray(payload.logs) ? payload.logs : [])
        .map(mapEventLogFromAgent)
        .filter((entry: EventLogInfo | null): entry is EventLogInfo => Boolean(entry));

      const log = logs.find((entry: EventLogInfo) => entry.name.toLowerCase() === name.toLowerCase());
      if (!log) {
        return c.json({ error: 'Event log not found' }, 404);
      }

      return c.json({ data: log });
    } catch (error) {
      console.error('Failed to parse agent response for event log info:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for event log info', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/eventlogs/:name/events - Query events
eventLogsRoutes.get(
  '/devices/:deviceId/eventlogs/:name/events',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', eventLogNameParamSchema),
  zValidator('query', eventLogQuerySchema),
  async (c) => {
    const { deviceId, name } = c.req.valid('param');
    const query = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    if (isSensitiveEventLogChannel(name) && !(await requireDevicesExecute(c, auth))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    const { page, limit } = getPagination(query);

    // The agent's own filter takes one level, no dates, and reads event id 0 as
    // no event id. Anything more goes
    // to the device as one XPath query, which the agent does not combine with
    // its own filter.
    const filter: EventLogFilter | null =
      query.levels || query.startTime || query.endTime || query.beforeRecordId !== undefined || query.eventId === 0
        ? {
            levels: query.levels ?? (query.level ? [query.level] : []),
            source: query.source,
            eventId: query.eventId,
            startTime: query.startTime,
            endTime: query.endTime,
            beforeRecordId: query.beforeRecordId,
          }
        : null;
    const xpath = filter && eventLogXPath(filter);
    if (filter && xpath === null) {
      return c.json({ error: 'This source name cannot be used as a filter', code: 'invalid_event_filter' }, 400);
    }

    const result = await executeCommand(deviceId, CommandTypes.EVENT_LOGS_QUERY, {
      logName: name,
      level: filter ? '' : query.level ?? '',
      source: filter ? '' : query.source ?? '',
      eventId: filter ? 0 : query.eventId ?? 0,
      ...(xpath ? { query: xpath } : {}),
      page,
      limit
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to query event logs');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const sent: unknown[] = Array.isArray(payload.events) ? payload.events : [];
      const readable = sent
        .map((entry) => mapEventEntryFromAgent(entry))
        .filter((entry): entry is EventLogEntry => Boolean(entry));
      const events = filter ? readable.filter((entry) => matchesEventLogFilter(entry, filter)) : readable;
      // False when the device sent events nobody asked for: its agent did not
      // use the query, so there may be more matches it never looked for.
      const filterApplied = events.length === readable.length;

      return c.json({
        data: events,
        meta: {
          total: typeof payload.total === 'number' ? payload.total : events.length,
          page: typeof payload.page === 'number' ? payload.page : page,
          limit: typeof payload.limit === 'number' ? payload.limit : limit,
          totalPages: typeof payload.totalPages === 'number' ? payload.totalPages : 1,
          // `total` counts what the device fetched, not what the log holds.
          // Without the filter there is no cursor to go on from.
          hasMore: filterApplied && sent.length >= limit,
          filterApplied
        }
      });
    } catch (error) {
      console.error('Failed to parse agent response for event query:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for event query', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/eventlogs/:name/events/:recordId - Get event
eventLogsRoutes.get(
  '/devices/:deviceId/eventlogs/:name/events/:recordId',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', eventRecordParamSchema),
  async (c) => {
    const { deviceId, name, recordId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    if (isSensitiveEventLogChannel(name) && !(await requireDevicesExecute(c, auth))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    const result = await executeCommand(deviceId, CommandTypes.EVENT_LOG_GET, {
      logName: name,
      recordId
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to get event');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const event = mapEventEntryFromAgent(payload);
      if (!event) {
        // 500, not 502: Cloudflare replaces an origin 502 body with its own
        // branded page, blanking this message on hosted deployments.
        return c.json({ error: 'Invalid event payload from agent', code: 'invalid_agent_response' }, 500);
      }
      return c.json({ data: event });
    } catch (error) {
      console.error('Failed to parse agent response for event detail:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for event detail', code: 'invalid_agent_response' }, 500);
    }
  }
);
