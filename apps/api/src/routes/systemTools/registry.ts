import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { authMiddleware, requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { executeCommand, CommandTypes } from '../../services/commandQueue';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { auditWriteOutcome, executeWrite } from './deviceWrite';
import { getDeviceWithOrgAndSiteCheck, requireDevicesExecute, SITE_ACCESS_DENIED, asRecord, asString, asNumber } from './helpers';
import { isDeniedRegistryTarget } from './sensitiveTargets';
import {
  deviceIdParamSchema,
  registryQuerySchema,
  registryValueQuerySchema,
  registryValueBodySchema,
  registryValueDeleteBodySchema,
  registryKeyBodySchema,
  registryKeyQuerySchema
} from './schemas';
import {
  isCommandFailure,
  buildCommandFailureResponse,
  auditErrorMessage,
} from './fileBrowserHelpers';
import {
  isInexactRegistryValue,
  isOversizedRegistryValue,
  isRegistryValueListCut,
  isRegistryValueMissing,
  isUnreadableRegistryList,
  mapRegistryValueFromAgent,
  parseAgentRecord,
  registryDataForDevice,
  registryValueAsShown,
  registryValueUnchanged,
  wasShownAsOversized,
} from './registryValues';
import type { RegistryKey, RegistryValue } from './types';

function normalizeRegistryValueName(name: string): string {
  return name === '(Default)' ? '' : name;
}

/** An empty body is no body; one that is no JSON is refused by the schema. */
function parseOptionalJson(text: string): unknown {
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function mapRegistryKeyFromAgent(key: unknown): RegistryKey | null {
  const record = asRecord(key);
  if (!record) return null;

  const name = asString(record.name);
  const path = asString(record.path);
  if (!name || path === undefined) return null;

  return {
    name,
    path,
    subKeyCount: asNumber(record.subKeyCount) ?? 0,
    valueCount: asNumber(record.valueCount) ?? 0,
    lastModified: asString(record.lastModified) ?? ''
  };
}

export const registryRoutes = new Hono();

// Setting and deleting values, and creating and deleting keys, change the
// device with the agent's own privileges, so they need the grant script
// execution needs (scripts:execute) on top of the router-wide devices:execute
// (index.ts), like the file browser's writes (fileBrowser.ts). Reads stay at
// devices:execute. aiGuardrails.ts holds registry_operations
// set_value/create_key/delete_key to the same grant.
const requireScriptsExecute = requirePermission(
  PERMISSIONS.SCRIPTS_EXECUTE.resource,
  PERMISSIONS.SCRIPTS_EXECUTE.action,
);

// GET /devices/:deviceId/registry/keys - List registry keys
registryRoutes.get(
  '/devices/:deviceId/registry/keys',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', registryQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Registry reads are privileged — require devices:execute, matching the
    // AI tool path (see requireDevicesExecute for the parity rationale).
    if (!(await requireDevicesExecute(c, auth))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, path)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeCommand(deviceId, CommandTypes.REGISTRY_KEYS, {
      hive,
      path
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to load registry keys');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const keys = (Array.isArray(payload.keys) ? payload.keys : [])
        .map(mapRegistryKeyFromAgent)
        .filter((entry: RegistryKey | null): entry is RegistryKey => Boolean(entry));
      return c.json({ data: keys, truncated: payload.truncated === true });
    } catch (error) {
      console.error('Failed to parse agent response for registry keys:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for registry keys', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/registry/values - List registry values
registryRoutes.get(
  '/devices/:deviceId/registry/values',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', registryQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Registry reads are privileged — require devices:execute, matching the
    // AI tool path (see requireDevicesExecute for the parity rationale).
    if (!(await requireDevicesExecute(c, auth))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, path)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeCommand(deviceId, CommandTypes.REGISTRY_VALUES, {
      hive,
      path
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to load registry values');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const values = (Array.isArray(payload.values) ? payload.values : [])
        .map(mapRegistryValueFromAgent)
        .filter((entry: RegistryValue | null): entry is RegistryValue => Boolean(entry));
      return c.json({ data: values, truncated: isRegistryValueListCut(payload, values) });
    } catch (error) {
      console.error('Failed to parse agent response for registry values:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for registry values', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/registry/value - Get registry value
registryRoutes.get(
  '/devices/:deviceId/registry/value',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', registryValueQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path, name } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Registry reads are privileged — require devices:execute, matching the
    // AI tool path (see requireDevicesExecute for the parity rationale).
    if (!(await requireDevicesExecute(c, auth))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, path)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeCommand(deviceId, CommandTypes.REGISTRY_GET, {
      hive,
      path,
      name: normalizeRegistryValueName(name)
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to get registry value');
      return c.json(failure.body, failure.status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const value = mapRegistryValueFromAgent(payload);
      if (!value) {
        // 500, not 502: Cloudflare replaces an origin 502 body with its own
        // branded page, blanking this message on hosted deployments.
        return c.json({ error: 'Invalid registry value payload from agent', code: 'invalid_agent_response' }, 500);
      }

      const fullPath = value.name === '(Default)'
        ? `${hive}\\${path}`
        : `${hive}\\${path}\\${value.name}`;

      return c.json({
        data: {
          ...value,
          fullPath
        }
      });
    } catch (error) {
      console.error('Failed to parse agent response for registry value:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, blanking this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for registry value', code: 'invalid_agent_response' }, 500);
    }
  }
);

// PUT /devices/:deviceId/registry/value - Set registry value
registryRoutes.put(
  '/devices/:deviceId/registry/value',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', registryValueBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path, name, type, data, expected } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission. A write is strictly
    // worse than a read, so this mutation route carries the same check the
    // GET routes already apply.
    if (isDeniedRegistryTarget(hive, path)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const normalizedName = normalizeRegistryValueName(name);
    // The agent stores 0 for a number it cannot parse, so anything that is not
    // exactly the value the caller meant is refused here, before the device.
    const commandData = registryDataForDevice(type, data);
    if (commandData === null) {
      return c.json({ error: `The data is not a valid ${type} value`, code: 'invalid_registry_data' }, 400);
    }
    const auditWrite = (outcome: { result: 'success' | 'failure'; errorMessage?: string }) => auditWriteOutcome({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'set_registry_value',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        hive,
        path,
        name: normalizedName,
        type,
        data: commandData.substring(0, 200)
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      ...outcome
    });

    // An edit says which value it started from, a new value that there is none.
    // The agent has no compare-and-set, so the value is read right before the
    // write. A list is read in any case: one the agent cannot carry whole must
    // not be written over.
    if (expected !== undefined || type === 'REG_MULTI_SZ') {
      const current = await executeCommand(deviceId, CommandTypes.REGISTRY_GET, {
        hive,
        path,
        name: normalizedName
      }, { userId: auth.user?.id, timeoutMs: 30000 });
      const refuse = async (error: string, code: string) => {
        await auditWrite({ result: 'failure', errorMessage: error });
        return c.json({ error, code }, 409);
      };
      const missing = isCommandFailure(current) && isRegistryValueMissing(current);
      if (isCommandFailure(current) && !missing) {
        await auditWrite({ result: 'failure', errorMessage: auditErrorMessage(current, { mutating: false }) });
        // Not `mutating`: nothing was written.
        const failure = buildCommandFailureResponse(current, 'Failed to read the registry value before writing it');
        return c.json(failure.body, failure.status);
      }
      if (!missing && expected === null) {
        return refuse('A value of this name already exists. Nothing was written.', 'registry_value_exists');
      }
      if (!missing && isUnreadableRegistryList(current.stdout)) {
        return refuse('The agent did not confirm that it can carry every entry of this list. Nothing was written.', 'registry_list_not_exact');
      }
      if (!missing && isInexactRegistryValue(current.stdout)) {
        return refuse('The device stores more, or something else, than this value can show. Nothing was written.', 'registry_value_not_exact');
      }
      if (expected && (missing || !registryValueUnchanged(current.stdout, expected))) {
        return refuse('The value on the device is no longer the one that was opened. Nothing was written.', 'registry_value_changed');
      }
    }

    const result = await executeWrite(deviceId, CommandTypes.REGISTRY_SET, {
      hive,
      path,
      name: normalizedName,
      type,
      data: commandData
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    await auditWrite({
      result: isCommandFailure(result) ? 'failure' : 'success',
      errorMessage: auditErrorMessage(result)
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to set registry value', { mutating: true });
      return c.json(failure.body, failure.status);
    }

    return c.json({
      success: true,
      message: `Registry value ${name || '(Default)'} set successfully`,
      data: {
        hive,
        path,
        ...mapRegistryValueFromAgent({ name: normalizedName, type, data: commandData })
      }
    });
  }
);

// DELETE /devices/:deviceId/registry/value - Delete registry value
registryRoutes.delete(
  '/devices/:deviceId/registry/value',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('query', registryValueQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path, name } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, path)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    // Read by hand: a request without a body still carries a JSON content type.
    const body = registryValueDeleteBodySchema.safeParse(parseOptionalJson(await c.req.text()));
    if (!body.success) {
      return c.json({ error: 'Invalid request body', code: 'invalid_registry_data' }, 400);
    }
    const { expected } = body.data;

    const normalizedName = normalizeRegistryValueName(name);
    const auditDelete = (outcome: { result: 'success' | 'failure'; errorMessage?: string }) => auditWriteOutcome({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'delete_registry_value',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        hive,
        path,
        name: normalizedName
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      ...outcome
    });

    if (expected) {
      const current = await executeCommand(deviceId, CommandTypes.REGISTRY_GET, {
        hive,
        path,
        name: normalizedName
      }, { userId: auth.user?.id, timeoutMs: 30000 });
      const failed = isCommandFailure(current);
      const oversized = failed && isOversizedRegistryValue(current);
      if (failed && !oversized && !isRegistryValueMissing(current)) {
        await auditDelete({ result: 'failure', errorMessage: auditErrorMessage(current, { mutating: false }) });
        // Not `mutating`: nothing was deleted.
        const failure = buildCommandFailureResponse(current, 'Failed to read the registry value before deleting it');
        return c.json(failure.body, failure.status);
      }
      // A value that was too large to show, and still is, can be deleted all the same.
      const asShown = failed ? oversized && wasShownAsOversized(expected) : registryValueAsShown(current.stdout, expected);
      if (!asShown) {
        const message = 'The value on the device is no longer the one that was shown. Nothing was deleted.';
        await auditDelete({ result: 'failure', errorMessage: message });
        return c.json({ error: message, code: 'registry_value_changed' }, 409);
      }
    }

    const result = await executeWrite(deviceId, CommandTypes.REGISTRY_DELETE, {
      hive,
      path,
      name: normalizedName
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    await auditDelete({
      result: isCommandFailure(result) ? 'failure' : 'success',
      errorMessage: auditErrorMessage(result)
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to delete registry value', { mutating: true });
      return c.json(failure.body, failure.status);
    }

    return c.json({
      success: true,
      message: `Registry value ${name || '(Default)'} deleted successfully`
    });
  }
);

// POST /devices/:deviceId/registry/key - Create registry key
registryRoutes.post(
  '/devices/:deviceId/registry/key',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', registryKeyBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const normalizedPath = path.replace(/\\+$/, '');
    if (!normalizedPath) {
      return c.json({ error: 'Invalid registry key path' }, 400);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, normalizedPath)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeWrite(deviceId, CommandTypes.REGISTRY_KEY_CREATE, {
      hive,
      path: normalizedPath
    }, { userId: auth.user?.id, timeoutMs: 30000 });
    // Only a newer agent says it; without the word the key counts as created.
    const existed = !isCommandFailure(result) && parseAgentRecord(result.stdout)?.existed === true ? true : undefined;

    await auditWriteOutcome({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'create_registry_key',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        hive,
        path: normalizedPath,
        existed
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      result: isCommandFailure(result) ? 'failure' : 'success',
      errorMessage: auditErrorMessage(result)
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to create registry key', { mutating: true });
      return c.json(failure.body, failure.status);
    }

    return c.json({
      success: true,
      existed,
      message: existed
        ? `Registry key ${normalizedPath} already exists; nothing was changed`
        : `Registry key ${normalizedPath} created successfully`
    });
  }
);

// DELETE /devices/:deviceId/registry/key - Delete registry key
registryRoutes.delete(
  '/devices/:deviceId/registry/key',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('query', registryKeyQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { hive, path } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await getDeviceWithOrgAndSiteCheck(c, deviceId, auth);
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const normalizedPath = path.replace(/\\+$/, '');
    if (!normalizedPath) {
      return c.json({ error: 'Invalid registry key path' }, 400);
    }

    // Deny SAM/SECURITY (and any LSA-secrets subkey under SECURITY)
    // outright, regardless of the caller's permission.
    if (isDeniedRegistryTarget(hive, normalizedPath)) {
      return c.json({ error: 'Access to this registry path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeWrite(deviceId, CommandTypes.REGISTRY_KEY_DELETE, {
      hive,
      path: normalizedPath
    }, { userId: auth.user?.id, timeoutMs: 30000 });

    await auditWriteOutcome({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'delete_registry_key',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        hive,
        path: normalizedPath
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      result: isCommandFailure(result) ? 'failure' : 'success',
      errorMessage: auditErrorMessage(result)
    });

    if (isCommandFailure(result)) {
      const failure = buildCommandFailureResponse(result, 'Failed to delete registry key', { mutating: true });
      return c.json(failure.body, failure.status);
    }

    return c.json({
      success: true,
      message: `Registry key ${normalizedPath} deleted successfully`
    });
  }
);
