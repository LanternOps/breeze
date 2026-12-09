import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import {
  devices,
  deviceRegistryState,
  deviceConfigState,
} from '../../db/schema';
import { updateRegistryStateSchema, updateConfigStateSchema } from './schemas';
import { normalizeStateValue, parseDate } from './helpers';
import { sanitizePolicyConfigStateEntries, sanitizePolicyRegistryStateEntries } from './policyProbeSafety';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';

export const stateRoutes = new Hono();
// Registry/config state ingest is the main agent's job; reject watchdog tokens.
stateRoutes.use('*', requireAgentRole);

stateRoutes.put('/:id/registry-state', zValidator('json', updateRegistryStateSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  // #11976: never persist a credential-store value (HKLM\\SAM, HKLM\\SECURITY),
  // even if an agent was handed such a probe by an older server.
  const entries = sanitizePolicyRegistryStateEntries(data.entries);

  // Self-managed (#13612): one short org-scoped context around the device
  // read and the write; agentAuthMiddleware opens no request-long one.
  const found = await withDbAccessContext(agentOrgDbContext(c.get('agent')), async () => {
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return false;
    }

    await db.transaction(async (tx) => {
      if (data.replace) {
        await tx
          .delete(deviceRegistryState)
          .where(eq(deviceRegistryState.deviceId, device.id));
      }

      if (entries.length === 0) {
        return;
      }

      const now = new Date();
      await tx
        .insert(deviceRegistryState)
        .values(
          entries.map((entry) => ({
            deviceId: device.id,
            orgId: device.orgId,
            registryPath: entry.registryPath,
            valueName: entry.valueName,
            valueData: normalizeStateValue(entry.valueData),
            valueType: entry.valueType || null,
            collectedAt: parseDate(entry.collectedAt) ?? now,
            updatedAt: now
          }))
        )
        .onConflictDoUpdate({
          target: [
            deviceRegistryState.deviceId,
            deviceRegistryState.registryPath,
            deviceRegistryState.valueName
          ],
          set: {
            valueData: sql`excluded.value_data`,
            valueType: sql`excluded.value_type`,
            collectedAt: sql`excluded.collected_at`,
            updatedAt: now
          }
        });
    });
    return true;
  });

  if (!found) {
    return c.json({ error: 'Device not found' }, 404);
  }

  return c.json({ success: true, count: entries.length });
});

stateRoutes.put('/:id/config-state', zValidator('json', updateConfigStateSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const sanitizedEntries = sanitizePolicyConfigStateEntries(data.entries);

  // Self-managed (#13612): one short org-scoped context around the device
  // read and the write; agentAuthMiddleware opens no request-long one.
  const found = await withDbAccessContext(agentOrgDbContext(c.get('agent')), async () => {
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return false;
    }

    await db.transaction(async (tx) => {
      if (data.replace) {
        await tx
          .delete(deviceConfigState)
          .where(eq(deviceConfigState.deviceId, device.id));
      }

      if (sanitizedEntries.length === 0) {
        return;
      }

      const now = new Date();
      await tx
        .insert(deviceConfigState)
        .values(
          sanitizedEntries.map((entry) => ({
            deviceId: device.id,
            orgId: device.orgId,
            filePath: entry.filePath,
            configKey: entry.configKey,
            configValue: normalizeStateValue(entry.configValue),
            collectedAt: parseDate(entry.collectedAt) ?? now,
            updatedAt: now
          }))
        )
        .onConflictDoUpdate({
          target: [
            deviceConfigState.deviceId,
            deviceConfigState.filePath,
            deviceConfigState.configKey
          ],
          set: {
            configValue: sql`excluded.config_value`,
            collectedAt: sql`excluded.collected_at`,
            updatedAt: now
          }
        });
    });
    return true;
  });

  if (!found) {
    return c.json({ error: 'Device not found' }, 404);
  }

  return c.json({ success: true, count: sanitizedEntries.length });
});
