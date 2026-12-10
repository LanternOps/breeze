import { Hono, type Context } from 'hono';
import { zValidator } from '../../lib/validation';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import { devices } from '../../db/schema';
import { updateRegistryStateSchema, updateConfigStateSchema } from './schemas';
import { normalizeStateValue, parseDate } from './helpers';
import { sanitizePolicyConfigStateEntries, sanitizePolicyRegistryStateEntries } from './policyProbeSafety';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import { agentOrgDbContext } from '../../middleware/agentOrgDbContext';
import { POLICY_STATE_COLLECTED_AT_MAX_LENGTH } from './policyStateLimits';
import {
  writeDeviceConfigState,
  writeDeviceRegistryState,
  type PolicyStateWriteResult,
} from '../../services/devicePolicyState';

/**
 * The write's outcome. `truncated`, `dropped` and `evicted` say what the
 * server did with entries it could not store as sent (see
 * services/devicePolicyState.ts); any of them is logged. 422 only when one
 * request carries more entries than a device may hold, which an honest agent
 * never sends (it reports at most the org's probes, capped at
 * MAX_POLICY_STATE_PROBES_PER_ORG); the schema answers 400 first.
 */
function writeResponse(c: Context, agentId: string, kind: string, result: PolicyStateWriteResult, sanitized: number) {
  if (!result.ok) {
    return c.json({ error: 'Device policy state row limit reached', limit: result.limit, incoming: result.incoming }, 422);
  }
  const dropped = result.dropped + sanitized;
  if (result.truncated > 0 || dropped > 0 || result.evicted > 0) {
    console.warn(`[agents] ${kind} state for ${agentId}: stored ${result.count}, `
      + `truncated ${result.truncated}, dropped ${dropped}, evicted ${result.evicted}`);
  }
  return c.json({
    success: true,
    count: result.count,
    truncated: result.truncated,
    dropped,
    evicted: result.evicted,
  });
}

/** The agent sends RFC 3339; anything longer than that could be is ignored. */
function parseCollectedAt(value: string | undefined): Date | null {
  return value !== undefined && value.length <= POLICY_STATE_COLLECTED_AT_MAX_LENGTH ? parseDate(value) : null;
}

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
  const result = await withDbAccessContext(agentOrgDbContext(c.get('agent')), async () => {
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return null;
    }

    const now = new Date();
    return writeDeviceRegistryState(device, entries.map((entry) => ({
      registryPath: entry.registryPath,
      valueName: entry.valueName,
      valueData: normalizeStateValue(entry.valueData),
      valueType: entry.valueType || null,
      collectedAt: parseCollectedAt(entry.collectedAt) ?? now,
    })), data.replace);
  });

  if (!result) {
    return c.json({ error: 'Device not found' }, 404);
  }
  return writeResponse(c, agentId, 'registry', result, data.entries.length - entries.length);
});

stateRoutes.put('/:id/config-state', zValidator('json', updateConfigStateSchema), async (c) => {
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const sanitizedEntries = sanitizePolicyConfigStateEntries(data.entries);

  // Self-managed (#13612): one short org-scoped context around the device
  // read and the write; agentAuthMiddleware opens no request-long one.
  const result = await withDbAccessContext(agentOrgDbContext(c.get('agent')), async () => {
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return null;
    }

    const now = new Date();
    return writeDeviceConfigState(device, sanitizedEntries.map((entry) => ({
      filePath: entry.filePath,
      configKey: entry.configKey,
      configValue: normalizeStateValue(entry.configValue),
      collectedAt: parseCollectedAt(entry.collectedAt) ?? now,
    })), data.replace);
  });

  if (!result) {
    return c.json({ error: 'Device not found' }, 404);
  }
  return writeResponse(c, agentId, 'config', result, data.entries.length - sanitizedEntries.length);
});
