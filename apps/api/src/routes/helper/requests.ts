import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { Readable } from 'node:stream';
import { assistReplySchema, assistRequestCreateSchema } from '@breeze/shared';
import { zValidator } from '../../lib/validation';
import { withDbAccessContext } from '../../db';
import { ASSIST_SCREENSHOT_BODY_LIMIT } from '../../middleware/bodyLimit';
import { countedBodyLimit } from '../../middleware/bodyLimitGate';
import { uploadAssistAttachment, getAssistAttachment } from '../../services/assistRequests/attachments';
import { UploadAllowanceUnavailableError } from '../../services/assistRequests/uploadBudget';
import { contentDispositionFor } from '../../services/attachmentFilename';
import { AttachmentExpiredError, AttachmentStorageError, openBytes } from '../../services/ticketAttachmentStorage';
import { captureException } from '../../services/sentry';
import { helperDbAccessContext } from '../../middleware/helperAuth';
import { spendFromBucket, TOO_MANY_REQUESTS } from '../../middleware/rateLimitBudget';
import { requestRefusal } from '../../services/assistRequests/availability';
import { createAssistRequest } from '../../services/assistRequests/create';
import { getAssistRequestThread } from '../../services/assistRequests/thread';
import { replyToAssistRequest, readAssistRequest } from '../../services/assistRequests/reply';
import { listAssistRequests } from '../../services/assistRequests/list';
import { getAssistRequestsUnread } from '../../services/assistRequests/unread';
import { principalRateLimitSuffix } from '../../services/helperPrincipalTokens';
import { ServiceManagementOffError } from '../../services/serviceManagement';
import { TicketServiceError } from '../../services/ticketService';

export const helperRequestRoutes = new Hono();
const missing = { error: 'Request not found' };

function helperRead(c: Context) {
  const scope = helperDbAccessContext({ orgId: c.get('helperDevice').orgId, partnerId: c.get('auth').helperDevicePartnerId });
  return <T>(fn: () => Promise<T>) => withDbAccessContext(scope, fn);
}

helperRequestRoutes.use('*', async (c, next) => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal');
  const partnerId = c.get('auth').helperDevicePartnerId;
  const settings = c.get('helperSettings');
  const refusal = requestRefusal(device, partnerId, settings, principal);
  if (refusal === 'service_management_off' && c.req.method === 'POST' && /\/requests\/?$/.test(c.req.path)) {
    return c.json({ code: refusal }, 409);
  }
  if (refusal) return c.json({ code: 'requests_unavailable' }, 403);
  return next();
});

helperRequestRoutes.post('/', zValidator('json', assistRequestCreateSchema), async c => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal')!;
  const owner = principalRateLimitSuffix(principal.principalKey);
  if (!await spendFromBucket(c, `assist_req_create:${device.id}:${owner}`, 5, 600, { refundOnReject: true })
    || !await spendFromBucket(c, `assist_req_create_device:${device.id}`, 20, 3600, { refundOnReject: true })) {
    return c.json({ error: TOO_MANY_REQUESTS }, 429);
  }
  try {
    const result = await createAssistRequest(device, principal, c.req.valid('json'), helperRead(c));
    if (!result) return c.json(missing, 404);
    return c.json(result.request, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof ServiceManagementOffError || (error instanceof TicketServiceError && error.code === 'service_management_off')) {
      return c.json({ code: 'service_management_off' }, 409);
    }
    throw error;
  }
});

function uploadStorageUnavailable(c: Context, error: Error) {
  captureException(error);
  c.header('Retry-After', '30');
  return c.json({ code: 'storage_unavailable', error: 'Attachment storage is unavailable' }, 503);
}

function perOwnerMinute(bucket: 'view' | 'read' | 'upload', limit: number): MiddlewareHandler {
  return async (c, next) => {
    const device = c.get('helperDevice');
    const owner = principalRateLimitSuffix(c.get('helperPrincipal')!.principalKey);
    const key = `assist_req_${bucket}:${device.id}:${owner}`;
    try {
      const admitted = await spendFromBucket(c, key, limit, 60, {
        refundOnReject: true,
        onStoreUnavailable: bucket === 'upload' ? cause => {
          throw new UploadAllowanceUnavailableError('Upload allowance storage is unavailable', { cause });
        } : undefined,
      });
      if (!admitted) {
        const body = bucket === 'upload' ? { code: 'rate_limited', error: TOO_MANY_REQUESTS } : { error: TOO_MANY_REQUESTS };
        return c.json(body, 429);
      }
    } catch (error) {
      if (error instanceof UploadAllowanceUnavailableError) return uploadStorageUnavailable(c, error);
      throw error;
    }
    return next();
  };
}

const viewBudget = perOwnerMinute('view', 120);

helperRequestRoutes.get('/', viewBudget, async c => {
  const requests = await listAssistRequests(c.get('helperDevice'), c.get('helperPrincipal')!);
  return c.json({ requests });
});

helperRequestRoutes.get('/unread', viewBudget, async c => {
  const summary = await getAssistRequestsUnread(c.get('helperDevice'), c.get('helperPrincipal')!);
  return c.json(summary);
});

const idParam = zValidator('param', z.object({ id: z.uuid() }));
const readBody = z.object({
  throughSeq: z.string().regex(/^\d{1,19}$/).refine(value => value.length < 19 || value <= '9223372036854775807'),
});
helperRequestRoutes.get('/:id', viewBudget, idParam, zValidator('query', z.object({ since: z.string().max(128).optional() })), async c => {
  const thread = await getAssistRequestThread(c.get('helperDevice'), c.get('helperPrincipal')!,
    c.req.valid('param').id, c.req.valid('query').since, helperRead(c));
  return thread ? c.json(thread) : c.json(missing, 404);
});

helperRequestRoutes.post('/:id/replies', idParam, zValidator('json', assistReplySchema), async c => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal')!;
  const owner = principalRateLimitSuffix(principal.principalKey);
  if (!await spendFromBucket(c, `assist_req_reply:${device.id}:${owner}`, 30, 600, { refundOnReject: true })) {
    return c.json({ error: TOO_MANY_REQUESTS }, 429);
  }
  const result = await replyToAssistRequest(device, principal, c.req.valid('param').id, c.req.valid('json'), helperRead(c));
  if (!result) return c.json(missing, 404);
  return c.json(result.body, result.status);
});

helperRequestRoutes.post('/:id/read', perOwnerMinute('read', 60), idParam, zValidator('json', readBody), async c => {
  const result = await readAssistRequest(c.get('helperDevice'), c.get('helperPrincipal')!,
    c.req.valid('param').id, c.req.valid('json').throughSeq, helperRead(c));
  if (!result) return c.json(missing, 404);
  return 'code' in result ? c.json(result, 409) : c.json(result);
});

helperRequestRoutes.post('/:id/attachments', perOwnerMinute('upload', 30), idParam, countedBodyLimit(ASSIST_SCREENSHOT_BODY_LIMIT), async c => {
  const bytes = Buffer.from(await c.req.arrayBuffer());
  try {
    const result = await uploadAssistAttachment(c.get('helperDevice'), c.get('helperPrincipal')!,
      c.req.valid('param').id.toLowerCase(), bytes, helperRead(c));
    if (!result) return c.json(missing, 404);
    if (result.status === 429) c.header('Retry-After', '3600');
    return c.json(result.body, result.status);
  } catch (error) {
    if (error instanceof AttachmentStorageError || error instanceof UploadAllowanceUnavailableError) {
      return uploadStorageUnavailable(c, error);
    }
    throw error;
  }
});

const attachmentParam = zValidator('param', z.object({ id: z.uuid(), attachmentId: z.uuid() }));
helperRequestRoutes.get('/:id/attachments/:attachmentId', viewBudget, attachmentParam, async c => {
  const device = c.get('helperDevice');
  const principal = c.get('helperPrincipal')!;
  const { id, attachmentId } = c.req.valid('param');
  const inHelper = helperRead(c);
  const row = await inHelper(() => getAssistAttachment(device, principal, id.toLowerCase(), attachmentId));
  if (!row) return c.json(missing, 404);
  if ('code' in row) return c.json(row, 409);
  try {
    const { body, contentLength } = await openBytes(row, { orgId: device.orgId, inContext: inHelper });
    if (!body) return c.json(missing, 404);
    return c.body(Buffer.isBuffer(body) ? new Uint8Array(body) : Readable.toWeb(body) as ReadableStream, 200, {
      'Content-Type': row.contentType,
      'Content-Length': String(contentLength ?? row.byteSize),
      'Content-Disposition': contentDispositionFor(row.contentType, row.filename),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
  } catch (error) {
    if (error instanceof AttachmentExpiredError) return c.json({ code: error.code, error: error.message }, 410);
    captureException(error);
    return c.json({ error: 'Attachment storage is unavailable' }, 503);
  }
});
