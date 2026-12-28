import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { closedRange, hasProcessSample, processSampleTimes, processSnapshot } from '../../services/metricsStore';
import { PERMISSIONS } from '../../services/permissions';
import { getDeviceWithOrgAndSiteCheck, SITE_ACCESS_DENIED } from './helpers';
import { processSamplesQuerySchema } from './schemas';

export const processSamplesRoutes = new Hono();

processSamplesRoutes.use('*', authMiddleware);

processSamplesRoutes.get(
  '/:id/process-samples',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', processSamplesQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const deviceId = c.req.param('id');
    const query = c.req.valid('query');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) return c.json({ error: 'Access to this site denied' }, 403);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    const sampled = { deviceId, orgId: device.orgId };

    // Range markers: lightweight timestamp-only list so the scrubber knows
    // which samples exist in the visible chart range.
    if (query.from && query.to) {
      const markers = await processSampleTimes(sampled, closedRange(new Date(query.from), new Date(query.to)));
      return c.json({ markers: markers.map((at) => at.toISOString()) });
    }

    // Nearest snapshot at or before the clicked time.
    const sample = await processSnapshot(sampled, new Date(query.at!));

    if (!sample) {
      // Distinguish "this device has never recorded a process sample" from
      // "samples exist, but none at-or-before the clicked time" so the UI can
      // show a meaningful empty state instead of a single ambiguous blank
      // message (issue #1722).
      return c.json({ sample: null, hasAnySample: await hasProcessSample(sampled) });
    }
    return c.json({
      sample: {
        timestamp: sample.timestamp.toISOString(),
        agentTimestamp: sample.agentTimestamp ? sample.agentTimestamp.toISOString() : null,
        topProcesses: sample.topProcesses
      },
      hasAnySample: true
    });
  }
);
