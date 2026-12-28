import { Hono } from 'hono';
import { basename } from 'node:path';
import { zValidator } from '../../lib/validation';
import {
  authMiddleware,
  dbAccessContextFromAuth,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
} from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { executeCommandWithCallerPrecheck, CommandTypes } from '../../services/commandQueue';
import { createAuditLog } from '../../services/auditService';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import { auditSensitiveRead } from '../../services/sensitiveReadAudit';
import { getDeviceWithOrgAndSiteCheck, requireDevicesExecute, SITE_ACCESS_DENIED } from './helpers';
import { targetRefusal } from './devicePaths';
import { executeWrite } from './deviceWrite';
import { isAgentConfigPath } from './sensitiveTargets';
import {
  isCommandFailure,
  mapCommandFailure,
  buildBulkItemFailure,
  buildCommandFailureResponse,
  buildSingleItemUploadBody,
  auditErrorMessage,
} from './fileBrowserHelpers';
import { deviceIdParamSchema, fileListQuerySchema, fileDownloadQuerySchema, fileCopyBodySchema, fileMoveBodySchema, fileMkdirBodySchema, fileDeleteBodySchema, fileTrashRestoreBodySchema, fileTrashPurgeBodySchema, fileUploadBodySchema } from './schemas';

// Registered in middleware/selfManagedDbContextRoutes.ts: these handlers hold no
// request transaction. The checks run in a short context of the caller, every
// command is written and awaited with none held (copy, move, delete and restore
// send one after the other), and each audit entry has its own.
export const fileBrowserRoutes = new Hono();

/** How many links the agent left out of a folder copy; undefined when none, or when it does not say. */
function skippedLinksOf(stdout: string | undefined): number | undefined {
  try {
    const { skippedLinks } = JSON.parse(stdout || '{}');
    return Number.isInteger(skippedLinks) && skippedLinks > 0 ? skippedLinks : undefined;
  } catch {
    return undefined; // The copy was done all the same.
  }
}

// Upload, copy, move and mkdir write to the device with the agent's own
// privileges, so they need the grant script execution needs (scripts:execute)
// on top of the router-wide devices:execute (index.ts). Trash restore returns
// an item to the path it was deleted from and stays at devices:execute.
// aiGuardrails.ts holds file_operations write/rename/mkdir to the same grant.
const requireScriptsExecute = requirePermission(
  PERMISSIONS.SCRIPTS_EXECUTE.resource,
  PERMISSIONS.SCRIPTS_EXECUTE.action,
);

// GET /devices/:deviceId/files - List files for a path
fileBrowserRoutes.get(
  '/devices/:deviceId/files',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', fileListQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { path, limit } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.FILE_LIST, {
      path,
      ...(limit === undefined ? {} : { limit })
    }, dbAccessContextFromAuth(auth), { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId });

    if (isCommandFailure(result)) {
      const { message, status, code } = mapCommandFailure(result, 'Failed to list files.');
      return c.json({ error: message, code }, status);
    }

    try {
      const data = JSON.parse(result.stdout || '{}');
      // Echo the path the agent actually listed. It normally equals the
      // requested path, but the agent resolves a macOS Finder alias to its
      // target before listing (issue #3344), and the client needs the resolved
      // path so breadcrumbs, "go up" and the upload destination refer to a real
      // directory rather than to the alias file.
      const listedPath = typeof data.path === 'string' && data.path ? data.path : path;
      // `truncated`: the folder holds more than the agent listed.
      return c.json({ data: data.entries || [], path: listedPath, truncated: data.truncated === true });
    } catch {
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, which would blank this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for file listing', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/files/drives - List available drives/mount points
fileBrowserRoutes.get(
  '/devices/:deviceId/files/drives',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.FILE_LIST_DRIVES, {}, dbAccessContextFromAuth(auth), {
      userId: auth.user?.id,
      timeoutMs: 15000,
      expectedOrgId: device.orgId,
    });

    if (isCommandFailure(result)) {
      const { message, status, code } = mapCommandFailure(result, 'Failed to list drives.');
      return c.json({ error: message, code }, status);
    }

    try {
      const data = JSON.parse(result.stdout || '{}');
      return c.json({ data: data.drives || [] });
    } catch {
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, which would blank this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for drive listing', code: 'invalid_agent_response' }, 500);
    }
  }
);

// GET /devices/:deviceId/files/download - Download a file
fileBrowserRoutes.get(
  '/devices/:deviceId/files/download',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('query', fileDownloadQuerySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { path } = c.req.valid('query');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Reading file content back off the device is a privileged operation —
    // require devices:execute, matching the AI tool path (see
    // requireDevicesExecute for the parity rationale).
    if (!(await withAuthDbAccessContext(auth, () => requireDevicesExecute(c, auth)))) {
      return c.json({ error: 'Permission denied' }, 403);
    }

    // Deny the agent's own config/secrets directory outright, regardless of
    // the caller's permission — this is the file that holds the agent's
    // bearer and mTLS credentials.
    if (isAgentConfigPath(path)) {
      return c.json({ error: 'Access to this path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.FILE_READ, {
      path,
      encoding: 'base64'
    }, dbAccessContextFromAuth(auth), { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId });

    if (isCommandFailure(result)) {
      // The local `not found` test that used to live here is now part of
      // classifyCommandFailure, which also recognises the agent's other two
      // spellings (`path does not exist:`, `source path does not exist:`) —
      // neither contains the words "not found", so a plain mistyped path used
      // to fall through to the catch-all instead of answering 404.
      const { message, status, code } = mapCommandFailure(result, 'Failed to read file.');
      return c.json({ error: message, code }, status);
    }

    try {
      const payload = JSON.parse(result.stdout || '{}');
      const encodedContent = typeof payload.content === 'string' ? payload.content : '';
      if (!encodedContent) {
        return c.json({ error: 'Invalid file payload from agent', code: 'invalid_agent_response' }, 500);
      }
      if (
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encodedContent)
      ) {
        return c.json({ error: 'Invalid file payload from agent', code: 'invalid_agent_response' }, 500);
      }

      const fileData = Buffer.from(encodedContent, 'base64');
      const filename = basename(typeof payload.path === 'string' ? payload.path : path) || 'download.bin';

      const safeFilename = filename
        // Disallow header injection via CRLF.
        .replace(/[\r\n]/g, '')
        // Escape quoted-string backslashes and quotes.
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');

      c.header('Content-Type', 'application/octet-stream');
      c.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
      c.header('Content-Length', String(fileData.length));
      auditSensitiveRead(c, {
        action: 'file.download',
        orgId: device.orgId,
        resourceType: 'device_file',
        resourceId: deviceId,
        format: 'binary',
        rowCount: 1,
        byteCount: fileData.length,
      });
      return c.body(fileData);
    } catch (error) {
      console.error('Failed to parse agent response for file download:', error);
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, which would blank this message on hosted deployments.
      return c.json({ error: 'Failed to parse agent response for file download', code: 'invalid_agent_response' }, 500);
    }
  }
);

// POST /devices/:deviceId/files/upload - Upload a file
fileBrowserRoutes.post(
  '/devices/:deviceId/files/upload',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileUploadBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const body = c.req.valid('json');

    // Deny overwriting the agent's own config/secrets directory outright,
    // regardless of the caller's permission.
    if (isAgentConfigPath(body.path)) {
      return c.json({ error: 'Access to this path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    // Large files (base64-encoded) need more time to transit DB → WS → agent → disk.
    const sizeBytes = Buffer.byteLength(body.content, 'utf8');
    const timeoutMs = sizeBytes > 1024 * 1024 ? 120000 : 30000;

    const result = await executeWrite(deviceId, CommandTypes.FILE_WRITE, {
      path: body.path,
      content: body.content,
      encoding: body.encoding
    }, { userId: auth.user?.id, timeoutMs, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

    await createAuditLog({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'file_upload',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        path: body.path,
        encoding: body.encoding || 'text',
        sizeBytes: body.content.length
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      result: isCommandFailure(result) ? 'failure' : 'success',
      errorMessage: isCommandFailure(result) ? auditErrorMessage(result) : undefined,
    }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));

    if (isCommandFailure(result)) {
      const body = buildSingleItemUploadBody(result, 'Failed to write file.');
      const { status, ...payload } = body;
      return c.json(payload, status);
    }

    try {
      const data = JSON.parse(result.stdout || '{}');
      return c.json({
        success: true,
        data: {
          path: data.path || body.path,
          size: data.size || 0,
          written: true
        }
      });
    } catch {
      return c.json({
        success: true,
        data: { path: body.path, written: true }
      });
    }
  }
);

// POST /devices/:deviceId/files/copy - Copy files
fileBrowserRoutes.post(
  '/devices/:deviceId/files/copy',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileCopyBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { items } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const results = [];
    for (const item of items) {
      // Deny the agent's own config/secrets directory outright as either
      // endpoint, regardless of the caller's permission — otherwise a copy
      // to an ordinary-looking path is an easy way to route around the
      // download route's deny on the literal requested path.
      if (isAgentConfigPath(item.sourcePath) || isAgentConfigPath(item.destPath)) {
        results.push({
          sourcePath: item.sourcePath,
          destPath: item.destPath,
          status: 'failure',
          error: 'Access to this path is not permitted',
          code: 'sensitive_path_denied',
        });
        continue;
      }
      const refusal = targetRefusal(device.osType, item.sourcePath, item.destPath, 'copied');
      if (refusal) {
        results.push({ sourcePath: item.sourcePath, destPath: item.destPath, status: 'failure', ...refusal });
        continue;
      }
      const result = await executeWrite(deviceId, CommandTypes.FILE_COPY, {
        sourcePath: item.sourcePath,
        destPath: item.destPath,
      }, { userId: auth.user?.id, timeoutMs: 60000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

      const success = !isCommandFailure(result);
      const failure = success ? null : buildBulkItemFailure(result);
      const skippedLinks = success ? skippedLinksOf(result.stdout) : undefined;
      results.push({
        sourcePath: item.sourcePath,
        destPath: item.destPath,
        status: success ? 'success' : 'failure',
        error: failure?.message,
        // Stable discriminant so a caller can tell an agent refusal from a
        // device fault without matching on English prose.
        code: failure?.code,
        unverified: failure?.unverified || undefined,
        // Links are never copied. How many that was, when the agent says it.
        skippedLinks,
      });

      await createAuditLog({
        orgId: device.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'file_copy',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname ?? device.id,
        details: { sourcePath: item.sourcePath, destPath: item.destPath, unverified: failure?.unverified || undefined, skippedLinks },
        ipAddress: getTrustedClientIpOrUndefined(c),
        result: success ? 'success' : 'failure',
        errorMessage: success ? undefined : auditErrorMessage(result),
      }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));
    }

    // Always 200: the batch itself was processed, and `results` carries each
    // item's status/code/error. Answering 502 when every item failed made
    // Cloudflare replace this body with its branded error page, so the caller
    // lost the per-item reasons entirely and could only say "Copy failed".
    return c.json({ results }, 200);
  }
);

// POST /devices/:deviceId/files/move - Move/rename files
fileBrowserRoutes.post(
  '/devices/:deviceId/files/move',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileMoveBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { items } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const results = [];
    for (const item of items) {
      // Deny the agent's own config/secrets directory outright as either
      // endpoint, regardless of the caller's permission.
      if (isAgentConfigPath(item.sourcePath) || isAgentConfigPath(item.destPath)) {
        results.push({
          sourcePath: item.sourcePath,
          destPath: item.destPath,
          status: 'failure',
          error: 'Access to this path is not permitted',
          code: 'sensitive_path_denied',
        });
        continue;
      }
      const refusal = targetRefusal(device.osType, item.sourcePath, item.destPath, 'moved');
      if (refusal) {
        results.push({ sourcePath: item.sourcePath, destPath: item.destPath, status: 'failure', ...refusal });
        continue;
      }
      const result = await executeWrite(deviceId, CommandTypes.FILE_RENAME, {
        oldPath: item.sourcePath,
        newPath: item.destPath,
      }, { userId: auth.user?.id, timeoutMs: 60000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

      const success = !isCommandFailure(result);
      const failure = success ? null : buildBulkItemFailure(result);
      results.push({
        sourcePath: item.sourcePath,
        destPath: item.destPath,
        status: success ? 'success' : 'failure',
        error: failure?.message,
        // Stable discriminant so a caller can tell an agent refusal from a
        // device fault without matching on English prose.
        code: failure?.code,
        unverified: failure?.unverified || undefined,
      });

      await createAuditLog({
        orgId: device.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'file_move',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname ?? device.id,
        details: { sourcePath: item.sourcePath, destPath: item.destPath, unverified: failure?.unverified || undefined },
        ipAddress: getTrustedClientIpOrUndefined(c),
        result: success ? 'success' : 'failure',
        errorMessage: success ? undefined : auditErrorMessage(result),
      }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));
    }

    // Always 200: the batch itself was processed, and `results` carries each
    // item's status/code/error. Answering 502 when every item failed made
    // Cloudflare replace this body with its branded error page, so the caller
    // lost the per-item reasons entirely and could only say "Copy failed".
    return c.json({ results }, 200);
  }
);

// POST /devices/:deviceId/files/mkdir - Create a folder and any missing parents.
// The agent runs MkdirAll, so a folder that already exists also answers success.
fileBrowserRoutes.post(
  '/devices/:deviceId/files/mkdir',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  requireScriptsExecute,
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileMkdirBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { path } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    // Deny the agent's own config/secrets directory outright, regardless of the
    // caller's permission.
    if (isAgentConfigPath(path)) {
      return c.json({ error: 'Access to this path is not permitted', code: 'sensitive_path_denied' }, 403);
    }

    const result = await executeWrite(deviceId, CommandTypes.FILE_MKDIR, { path }, {
      userId: auth.user?.id,
      timeoutMs: 30000,
      expectedOrgId: device.orgId,
    }, dbAccessContextFromAuth(auth));
    const failed = isCommandFailure(result);

    // Caught, not awaited bare: the command has already run on the device, so an
    // audit outage must not replace its real outcome with a generic 500.
    try {
      await createAuditLog({
        orgId: device.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'file_mkdir',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname ?? device.id,
        details: { path },
        ipAddress: getTrustedClientIpOrUndefined(c),
        result: failed ? 'failure' : 'success',
        errorMessage: failed ? auditErrorMessage(result) : undefined,
      });
    } catch (auditErr) {
      console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr);
    }

    if (failed) {
      const { body, status } = buildCommandFailureResponse(result, 'Failed to create folder.', { mutating: true });
      return c.json(body, status);
    }

    // The agent answers with the path it normalized (filepath.Clean).
    let createdPath = path;
    try {
      const data = JSON.parse(result.stdout || '{}');
      if (typeof data.path === 'string' && data.path) createdPath = data.path;
    } catch {
      // A completed command with unreadable output still created the folder.
    }
    return c.json({ success: true, data: { path: createdPath } });
  }
);

// POST /devices/:deviceId/files/delete - Delete files (move to trash)
fileBrowserRoutes.post(
  '/devices/:deviceId/files/delete',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileDeleteBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { paths, permanent } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const results = [];
    for (const path of paths) {
      // Deny deleting the agent's own config/secrets directory outright,
      // regardless of the caller's permission.
      if (isAgentConfigPath(path)) {
        results.push({
          path,
          status: 'failure',
          error: 'Access to this path is not permitted',
          code: 'sensitive_path_denied',
        });
        continue;
      }
      const result = await executeWrite(deviceId, CommandTypes.FILE_DELETE, {
        path,
        permanent,
        recursive: true,
        deletedBy: auth.user?.email || auth.user?.id,
      }, { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

      const success = !isCommandFailure(result);
      const failure = success ? null : buildBulkItemFailure(result);
      results.push({
        path,
        status: success ? 'success' : 'failure',
        error: failure?.message,
        // Stable discriminant so a caller can tell an agent refusal from a
        // device fault without matching on English prose.
        code: failure?.code,
        unverified: failure?.unverified || undefined,
      });

      await createAuditLog({
        orgId: device.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'file_delete',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname ?? device.id,
        details: { path, permanent, unverified: failure?.unverified || undefined },
        ipAddress: getTrustedClientIpOrUndefined(c),
        result: success ? 'success' : 'failure',
        errorMessage: success ? undefined : auditErrorMessage(result),
      }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));
    }

    // Always 200: the batch itself was processed, and `results` carries each
    // item's status/code/error. Answering 502 when every item failed made
    // Cloudflare replace this body with its branded error page, so the caller
    // lost the per-item reasons entirely and could only say "Copy failed".
    return c.json({ results }, 200);
  }
);

// GET /devices/:deviceId/files/trash - List trash contents
fileBrowserRoutes.get(
  '/devices/:deviceId/files/trash',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeCommandWithCallerPrecheck(deviceId, CommandTypes.FILE_TRASH_LIST, {}, dbAccessContextFromAuth(auth), { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId });

    if (isCommandFailure(result)) {
      const { message, status, code } = mapCommandFailure(result, 'Failed to list trash.');
      return c.json({ error: message, code }, status);
    }

    try {
      const data = JSON.parse(result.stdout || '{}');
      return c.json({ data: data.items || [], truncated: data.truncated === true });
    } catch {
      // 500, not 502: Cloudflare replaces an origin 502 body with its own
      // branded page, which would blank this message on hosted deployments.
      return c.json({ error: 'Failed to parse trash list response', code: 'invalid_agent_response' }, 500);
    }
  }
);

// POST /devices/:deviceId/files/trash/restore - Restore from trash
fileBrowserRoutes.post(
  '/devices/:deviceId/files/trash/restore',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileTrashRestoreBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const { trashIds } = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const results = [];
    for (const trashId of trashIds) {
      const result = await executeWrite(deviceId, CommandTypes.FILE_TRASH_RESTORE, {
        trashId,
      }, { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

      const success = !isCommandFailure(result);
      const failure = success ? null : buildBulkItemFailure(result);
      let restoredPath: string | undefined;
      if (success) {
        try {
          const data = JSON.parse(result.stdout || '{}');
          restoredPath = data.restoredPath;
        } catch (parseErr) {
          console.error(`[fileBrowser] failed to parse restore response for device ${deviceId}:`, parseErr instanceof Error ? parseErr.message : parseErr);
        }
      }

      results.push({
        trashId,
        status: success ? 'success' : 'failure',
        restoredPath,
        error: failure?.message,
        // Stable discriminant so a caller can tell an agent refusal from a
        // device fault without matching on English prose.
        code: failure?.code,
        unverified: failure?.unverified || undefined,
      });

      await createAuditLog({
        orgId: device.orgId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        action: 'file_restore',
        resourceType: 'device',
        resourceId: deviceId,
        resourceName: device.hostname ?? device.id,
        details: { trashId, restoredPath, unverified: failure?.unverified || undefined },
        ipAddress: getTrustedClientIpOrUndefined(c),
        result: success ? 'success' : 'failure',
        errorMessage: success ? undefined : auditErrorMessage(result),
      }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));
    }

    return c.json({ results });
  }
);

// POST /devices/:deviceId/files/trash/purge - Permanently delete from trash
fileBrowserRoutes.post(
  '/devices/:deviceId/files/trash/purge',
  authMiddleware,
  requireScope('system', 'partner', 'organization'),
  zValidator('param', deviceIdParamSchema),
  zValidator('json', fileTrashPurgeBodySchema),
  async (c) => {
    const { deviceId } = c.req.valid('param');
    const body = c.req.valid('json');
    const auth = c.get('auth');

    const device = await withAuthDbAccessContext(auth, () => getDeviceWithOrgAndSiteCheck(c, deviceId, auth));
    if (device === SITE_ACCESS_DENIED) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }
    if (!device) {
      return c.json({ error: 'Device not found or access denied' }, 404);
    }

    const result = await executeWrite(deviceId, CommandTypes.FILE_TRASH_PURGE, {
      // The agent takes an empty list as "everything"; the schema lets it pass only with `purgeAll`.
      trashIds: body.trashIds ?? [],
    }, { userId: auth.user?.id, timeoutMs: 30000, expectedOrgId: device.orgId }, dbAccessContextFromAuth(auth));

    const success = !isCommandFailure(result);
    const failure = success ? null : buildCommandFailureResponse(result, 'Failed to purge trash.', { mutating: true });

    await createAuditLog({
      orgId: device.orgId,
      actorId: auth.user.id,
      actorEmail: auth.user.email,
      action: 'file_trash_purge',
      resourceType: 'device',
      resourceId: deviceId,
      resourceName: device.hostname ?? device.id,
      details: {
        trashIds: body.trashIds,
        purgeAll: body.purgeAll === true,
        unverified: failure?.body.unverified,
      },
      ipAddress: getTrustedClientIpOrUndefined(c),
      result: success ? 'success' : 'failure',
      errorMessage: success ? undefined : auditErrorMessage(result),
    }).catch(auditErr => console.error(`[fileBrowser] audit log failed for device ${deviceId}:`, auditErr instanceof Error ? auditErr.message : auditErr));

    if (failure) return c.json(failure.body, failure.status);

    try {
      const data = JSON.parse(result.stdout || '{}');
      if (typeof data.purged !== 'number') throw new Error('no purge count in the answer');
      // The device goes on past an item it cannot remove: "<trash id>: <reason>" for each.
      const errors = (Array.isArray(data.errors) ? data.errors : []).filter((entry: unknown) => typeof entry === 'string');
      return c.json({ success: true, purged: data.purged, ...(errors.length > 0 ? { errors } : {}) });
    } catch (parseErr) {
      console.error(`[fileBrowser] failed to parse purge response for device ${deviceId}:`, parseErr instanceof Error ? parseErr.message : parseErr);
      return c.json({ success: true, warning: 'Could not confirm purge count from agent' });
    }
  }
);
