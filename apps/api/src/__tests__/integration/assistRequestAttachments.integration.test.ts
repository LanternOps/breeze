import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { ticketsRoutes } from '../../routes/tickets';
import { helperRoutes } from '../../routes/helper';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { assistRequests, devices, ticketComments, tickets } from '../../db/schema';
import { reapPendingAttachments } from '../../jobs/ticketAttachmentReaper';
import { createGlobalBodyLimitMiddleware } from '../../middleware/bodyLimitGate';
import * as storage from '../../services/ticketAttachmentStorage';
import * as redisService from '../../services/redis';
import * as reporting from '../../services/sentry';
import { TOO_MANY_REQUESTS } from '../../middleware/rateLimitBudget';
import { createAssistRequest } from '../../services/assistRequests/create';
import { mintPrincipalToken } from '../../services/helperPrincipalTokens';
import { mergeTickets } from '../../services/ticketMerge';
import { moveTicketOrg } from '../../services/ticketService';
import { createDevice, createOrganization, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const png = Uint8Array.from(Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex'));
const MiB = 1024 * 1024;

beforeEach(() => {
  vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
  vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
});
afterEach(() => { vi.unstubAllEnvs(); });

async function fixture() {
  const env = await setupTestEnvironment({
    scope: 'partner', organizationOptions: { settings: { helper: { enabled: true } } },
  });
  const orgId: string = env.organization.id;
  const ctx = { scope: 'organization' as const, orgId, accessibleOrgIds: [orgId],
    currentPartnerId: env.partner.id, accessiblePartnerIds: [], userId: null };
  const inHelper = <T>(fn: () => Promise<T>) => withDbAccessContext(ctx, fn);
  const enroll = async () => {
    const enrolled = await createDevice({ orgId, siteId: env.site.id });
    const [d] = await getTestDb().select({
      id: devices.id, orgId: devices.orgId, agentId: devices.agentId, ownershipEpoch: devices.ownershipEpoch,
    }).from(devices).where(eq(devices.id, enrolled.id));
    return d!;
  };
  const device = await enroll();
  const principal = { principalKey: 'win:S-1-5-21-101', principalKind: 'windows_sid' as const, displayUsername: 'Dana' };
  const mint = async (d = device, p = principal) => (await inHelper(() => mintPrincipalToken({
    ...d, ...p, deviceId: d.id, winSessionId: null,
  }))).token;
  const token = await mint();
  const app = new Hono().use('*', createGlobalBodyLimitMiddleware()).route('/api/v1/helper', helperRoutes);
  const call = (path: string, init?: RequestInit, auth = token) => app.request('/api/v1/helper/requests/' + path, {
    ...init, headers: { Authorization: 'Bearer ' + auth, ...init?.headers },
  });
  const makeRequest = async (p = principal) => {
    const made = await createAssistRequest(device, p, { entryPoint: 'form', text: 'Printer offline',
      blocking: false, wantsPerson: false, clientNonce: randomUUID() }, inHelper);
    const [row] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, made!.request.id));
    return row!;
  };
  const request = await makeRequest();
  const upload = (requestId = request.id, bytes = png, headers: Record<string, string> = {}, auth = token) =>
    call(requestId + '/attachments', { method: 'POST', body: bytes, headers: {
      'Content-Type': 'image/jpeg', 'Content-Disposition': 'attachment; filename="client.jpg"', ...headers,
    } }, auth);
  const save = async (requestId = request.id) => {
    const response = await upload(requestId);
    expect(response.status).toBe(201);
    const meta = await response.json() as { id: string; filename: string; contentType: string; byteSize: number };
    expect(meta).toEqual({ id: expect.any(String), filename: expect.stringMatching(/^screenshot-.+\.png$/),
      contentType: 'image/png', byteSize: png.length });
    return meta;
  };
  const reply = (attachmentIds: string[], clientNonce: string = randomUUID(), id = request.id, body = 'More details') =>
    call(id + '/replies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body, clientNonce, attachmentIds }) });
  const download = (att: string, id = request.id, auth = token) => call(id + '/attachments/' + att, undefined, auth);
  const actor = { kind: 'user' as const, userId: env.user.id, name: env.user.name };
  return { env, orgId, request, makeRequest, mint, token, device, enroll, principal, upload, save, call, reply, download, actor };
}

async function attachment(id: string) {
  const [row] = await getTestDb().execute(sql`SELECT ticket_id, org_id, assist_request_id, uploaded_by_user_id, comment_id, attached_at
    FROM ticket_attachments WHERE id=${id}`);
  return row;
}

describe('requester screenshots', () => {
  it('accepts sniffed images and refuses a PDF with an image content type', async () => {
    const f = await fixture();
    const response = await f.upload(f.request.id, new TextEncoder().encode('%PDF-1.5\n'));
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ code: 'unsupported_type', error: expect.any(String) });
    const image = await f.save();
    expect(await attachment(image.id)).toMatchObject({ assist_request_id: f.request.id, ticket_id: f.request.ticketId,
      org_id: f.orgId, comment_id: null, uploaded_by_user_id: null });
    const bytes = await f.download(image.id);
    expect(bytes.status).toBe(200);
    expect(bytes.headers.get('Content-Type')).toBe('image/png');
    expect(bytes.headers.get('Content-Disposition')).toMatch(/^inline;/);
    expect(bytes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(bytes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(png);
    const other = await f.makeRequest();
    expect((await f.download(image.id, other.id)).status).toBe(404);
  });

  it('requires readable dimensions within the side and pixel limits before storing an upload', async () => {
    const f = await fixture();
    const uploadWithSize = (width: number, height: number) => {
      const image = png.slice();
      const header = new DataView(image.buffer, image.byteOffset, image.byteLength);
      header.setUint32(16, width);
      header.setUint32(20, height);
      return f.upload(f.request.id, image);
    };

    const partial = await f.upload(f.request.id, png.slice(0, 16));
    expect(partial.status).toBe(415);
    expect(await partial.json()).toMatchObject({ code: 'unsupported_type', error: expect.any(String) });
    for (const [width, height] of [[16_385, 1], [10_000, 10_001]] as const) {
      const oversized = await uploadWithSize(width, height);
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ code: 'dimensions_too_large', error: expect.any(String) });
    }
    expect(await getTestDb().execute(sql`SELECT id FROM ticket_attachments WHERE ticket_id=${f.request.ticketId}`)).toHaveLength(0);
  });

  it.each(['absent', 'understated'])('enforces the 10 MiB cap for an 11 MiB upload with %s Content-Length', async length => {
    const f = await fixture();
    let chunksSent = 0;
    const chunk = new Uint8Array(MiB);
    chunk.set(png);
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', duplex: 'half',
      headers: length === 'absent' ? { 'Content-Type': 'image/png' } : { 'Content-Type': 'image/png', 'Content-Length': '12' },
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(chunk);
          if (++chunksSent === 11) controller.close();
        },
      }),
    };
    const response = await f.call(f.request.id + '/attachments', init);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'too_large', error: expect.any(String) });
    expect(await getTestDb().execute(sql`SELECT id FROM ticket_attachments WHERE ticket_id=${f.request.ticketId}`)).toHaveLength(0);
  });

  it.each(['another request', 'missing'])('requires every named attachment to be claimable (%s)', async problem => {
    const f = await fixture();
    const own = await f.save();
    const other = problem === 'missing' ? randomUUID() : (await f.save((await f.makeRequest()).id)).id;
    const nonce = randomUUID();
    expect((await f.reply([own.id, other], nonce)).status).toBe(400);
    expect(await attachment(own.id)).toMatchObject({ comment_id: null, attached_at: null });
    if (problem === 'another request') expect(await attachment(other)).toMatchObject({ comment_id: null });
    expect(await getTestDb().execute(sql`SELECT id FROM ticket_comments WHERE client_nonce=${nonce}`)).toHaveLength(0);
  });

  it.each(['technician upload', 'different ticket'] as const)('requires the request and its ticket to match a pending attachment (%s)', async kind => {
    const f = await fixture();
    const own = await f.save();
    let pendingId: string;
    if (kind === 'technician upload') {
      const staff = new Hono().route('/tickets', ticketsRoutes);
      const form = new FormData();
      form.set('file', new Blob([png], { type: 'image/png' }), 'technician.png');
      const upload = await staff.request('/tickets/' + f.request.ticketId + '/attachments', {
        method: 'POST', body: form, headers: { authorization: 'Bearer ' + f.env.token },
      });
      expect(upload.status).toBe(201);
      const body = await upload.json() as { data: { id: string } };
      pendingId = body.data.id;
      expect(await attachment(pendingId)).toMatchObject({
        ticket_id: f.request.ticketId, assist_request_id: null, uploaded_by_user_id: f.env.user.id, comment_id: null,
      });
    } else {
      // A ticket reassignment can preserve the provenance of the original request.
      const other = await f.makeRequest();
      pendingId = (await f.save()).id;
      await getTestDb().execute(sql`UPDATE ticket_attachments SET ticket_id=${other.ticketId} WHERE id=${pendingId}`);
      expect(await attachment(pendingId)).toMatchObject({
        ticket_id: other.ticketId, assist_request_id: f.request.id, org_id: f.orgId, comment_id: null,
      });
    }
    const denied = await f.download(pendingId);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(await (await f.download(randomUUID())).json());
    const snapshot = () => getTestDb().execute(sql`SELECT
      (SELECT count(*)::int FROM ticket_comments WHERE ticket_id=${f.request.ticketId}) AS comments,
      (SELECT count(*)::int FROM ticket_outbox WHERE org_id=${f.orgId}) AS events`);
    const before = await snapshot();
    const pending = await attachment(pendingId);
    const reply = await f.reply([own.id, pendingId]);
    expect(reply.status).toBe(400);
    expect(await reply.json()).toEqual({ code: 'attachments_unavailable' });
    expect(await snapshot()).toEqual(before);
    expect(await attachment(pendingId)).toEqual(pending);
    expect(await attachment(own.id)).toMatchObject({ comment_id: null, attached_at: null });
  });

  it('limits pending downloads to uploads belonging to the current head', async () => {
    const f = await fixture();
    const pending = await f.save();
    expect((await f.download(pending.id)).status).toBe(200);
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.request.ticketId));
    const sent = await f.reply([]);
    expect(sent.status).toBe(201);
    const { request } = await sent.json() as { request: { id: string } };
    expect((await f.download(pending.id, request.id)).status).toBe(404);
  });

  it('serves a folded member’s public attachment only while its ticket is visible', async () => {
    const f = await fixture();
    const image = await f.save();
    expect((await f.reply([image.id])).status).toBe(201);
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.request.ticketId));
    const sent = await f.reply([]);
    expect(sent.status).toBe(201);
    const { request } = await sent.json() as { request: { id: string } };
    expect((await f.download(image.id, request.id)).status).toBe(200);
    await getTestDb().update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.id, f.request.ticketId));
    expect((await f.download(image.id, request.id)).status).toBe(404);
  });

  it('returns the accepted reply on nonce replay and leaves a newly named upload pending', async () => {
    const f = await fixture();
    const first = await f.save();
    const second = await f.save();
    const nonce = randomUUID();
    const made = await f.reply([first.id], nonce);
    expect(made.status).toBe(201);
    const replay = await f.reply([second.id], nonce);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await made.json());
    expect(await attachment(second.id)).toMatchObject({ comment_id: null });
    const unrelated = await f.makeRequest();
    expect((await f.download(first.id, unrelated.id)).status).toBe(404);
    expect((await f.reply([first.id, second.id])).status).toBe(400);
    expect(await attachment(second.id)).toMatchObject({ comment_id: null });
    expect(await (await f.call(f.request.id)).json()).toMatchObject({ messages: [
      { id: f.request.id, attachments: [] }, { attachments: [first] },
    ] });
  });

  it('a closed-request reply with a screenshot attaches it to the new ticket', async () => {
    const f = await fixture();
    const prior = await f.save();
    expect((await f.reply([prior.id])).status).toBe(201);
    const screenshot = await f.save();
    await getTestDb().update(tickets).set({ status: 'closed' }).where(eq(tickets.id, f.request.ticketId));
    const nonce = randomUUID();
    const snapshot = () => getTestDb().execute(sql`SELECT
      (SELECT count(*)::int FROM tickets WHERE org_id=${f.orgId}) AS tickets,
      (SELECT count(*)::int FROM assist_requests WHERE org_id=${f.orgId}) AS requests,
      (SELECT count(*)::int FROM audit_logs WHERE org_id=${f.orgId} AND action='ticket.create') AS audits,
      (SELECT count(*)::int FROM ticket_outbox WHERE org_id=${f.orgId}) AS events`);
    const before = await snapshot();
    expect((await f.reply([screenshot.id, randomUUID()], nonce, f.request.id, '')).status).toBe(400);
    expect(await snapshot()).toEqual(before);
    expect(await attachment(screenshot.id)).toMatchObject({ comment_id: null, ticket_id: f.request.ticketId });
    const sent = await f.reply([screenshot.id], nonce, f.request.id, '');
    expect(sent.status).toBe(201);
    const body = await sent.json() as { request: { id: string } };
    expect(body.request).toMatchObject({ subject: 'Printer offline' });
    const head = body.request.id;
    const [next] = await getTestDb().select().from(assistRequests).where(eq(assistRequests.id, head));
    expect(next!.ticketId).not.toBe(f.request.ticketId);
    expect(await getTestDb().execute(sql`SELECT a.assist_request_id, a.ticket_id, c.ticket_id AS comment_ticket, c.is_public
      FROM ticket_attachments a JOIN ticket_comments c ON c.id=a.comment_id WHERE a.id=${screenshot.id}`))
      .toEqual([{ assist_request_id: f.request.id, ticket_id: next!.ticketId, comment_ticket: next!.ticketId, is_public: true }]);
    const replay = await f.reply([screenshot.id], nonce);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    for (const id of [prior.id, screenshot.id]) {
      expect((await f.download(id, head)).status).toBe(200);
      const moved = await f.download(id);
      expect(moved.status).toBe(409);
      expect(await moved.json()).toMatchObject({ code: 'request_moved', request: { id: head } });
    }
    const moved = await f.upload();
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({ code: 'request_moved', request: { id: head } });
  });

  it.each([{ kind: 'internal', update: { isPublic: false } },
    { kind: 'deleted', update: { deletedAt: new Date() } },
    { kind: 'status change', update: { commentType: 'status_change' as const } }])('serves attachments only on visible public comments ($kind)', async ({ update }) => {
    const f = await fixture();
    const image = await f.save();
    const [comment] = await getTestDb().insert(ticketComments).values({
      ticketId: f.request.ticketId, userId: f.env.user.id, content: 'Technician update', isPublic: true,
    }).returning({ id: ticketComments.id });
    await getTestDb().execute(sql`UPDATE ticket_attachments SET assist_request_id=NULL, uploaded_by_user_id=${f.env.user.id},
      comment_id=${comment!.id}, attached_at=now() WHERE id=${image.id}`);
    expect((await f.download(image.id)).status).toBe(200);
    await getTestDb().update(ticketComments)
      .set(update)
      .where(eq(ticketComments.id, comment!.id));
    const missing = await f.download(randomUUID());
    const denied = await f.download(image.id);
    expect(denied.status).toBe(404);
    expect(await denied.json()).toEqual(await missing.json());
  });

  it('scopes downloads and uploads to the person, device, install, epoch and org of the request', async () => {
    const f = await fixture();
    const image = await f.save();
    const otherOwner = await f.mint(f.device, { ...f.principal, principalKey: 'win:S-1-5-21-102' });
    const otherDevice = await f.enroll();
    const otherToken = await f.mint(otherDevice);
    const baseline = await f.download(image.id, randomUUID());
    expect(baseline.status).toBe(404);
    const missing = await baseline.json();
    for (const token of [otherOwner, otherToken]) {
      const denied = await f.download(image.id, f.request.id, token);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual(missing);
      expect((await f.upload(f.request.id, png, {}, token)).status).toBe(404);
    }
    const org = await createOrganization({ partnerId: f.env.partner.id });
    for (const changed of [{ originDeviceId: otherDevice.id }, { originAgentId: otherDevice.agentId },
      { originOwnershipEpoch: f.device.ownershipEpoch + 1 }, { orgId: org.id }, { ownerKey: 'win:S-1-5-21-103' }]) {
      // Change one column at a time, including the org FK, to exercise independent predicates.
      await getTestDb().transaction(async tx => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.update(assistRequests).set({ originDeviceId: f.device.id, originAgentId: f.device.agentId,
          originOwnershipEpoch: f.device.ownershipEpoch, orgId: f.orgId, ownerKey: f.principal.principalKey,
          ...changed }).where(eq(assistRequests.id, f.request.id));
      });
      const denied = await f.download(image.id);
      expect(denied.status).toBe(404);
      expect(await denied.json()).toEqual(missing);
    }
  });

  it('requires a per-person principal for both attachment routes', async () => {
    const f = await fixture();
    const token = 'brz_' + randomUUID();
    await getTestDb().update(devices).set({ helperTokenHash: createHash('sha256').update(token).digest('hex') })
      .where(eq(devices.id, f.device.id));
    for (const response of [await f.upload(f.request.id, png, {}, token), await f.download(randomUUID(), f.request.id, token)]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: 'requests_unavailable' });
    }
  });

  it('admits twenty uploads in an hour across requests and rate limits the twenty-first', async () => {
    const f = await fixture();
    const next = await f.makeRequest();
    for (let i = 0; i < 19; i++) expect((await f.upload()).status).toBe(201);
    const last = await Promise.all([f.upload(), f.upload(next.id)]);
    expect(last.map(r => r.status).sort()).toEqual([201, 429]);
    const limited = last.find(r => r.status === 429)!;
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ code: 'rate_limited', error: TOO_MANY_REQUESTS });
    // The hourly allowance measures uploads, including files removed from a ticket.
    await getTestDb().execute(sql`DELETE FROM ticket_attachments WHERE assist_request_id=${f.request.id}`);
    expect((await f.upload()).status).toBe(429);
    const p = { ...f.principal, principalKey: 'win:S-1-5-21-102' };
    const own = await f.makeRequest(p);
    expect((await f.upload(own.id, png, {}, await f.mint(f.device, p))).status).toBe(201);
  }, 30_000);

  it('shares sixty hourly uploads across four people on a device', async () => {
    const f = await fixture();
    const owners = [{ id: f.request.id, token: f.token }];
    for (const suffix of [102, 103, 104]) {
      const person = { ...f.principal, principalKey: 'win:S-1-5-21-' + suffix };
      const request = await f.makeRequest(person);
      owners.push({ id: request.id, token: await f.mint(f.device, person) });
    }
    const send = (i: number) => {
      const owner = owners[i % owners.length]!;
      return f.upload(owner.id, png, {}, owner.token);
    };
    for (let i = 0; i < 59; i++) expect((await send(i)).status).toBe(201);
    const last = await Promise.all([send(59), send(60)]);
    expect(last.map(r => r.status).sort()).toEqual([201, 429]);
    const limited = last.find(r => r.status === 429)!;
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ code: 'rate_limited', error: TOO_MANY_REQUESTS });
  }, 30_000);

  it('admits 50 MiB in an hour and rate limits the next image', async () => {
    const f = await fixture();
    const full = new Uint8Array(10 * MiB);
    full.set(png);
    for (let i = 0; i < 5; i++) expect((await f.upload(f.request.id, full)).status).toBe(201);
    const response = await f.upload();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await response.json()).toEqual({ code: 'rate_limited', error: TOO_MANY_REQUESTS });
  }, 30_000);

  it('a technician sees the requester image in the ticket feed and downloads its original bytes', async () => {
    const f = await fixture();
    const image = await f.save();
    expect((await f.reply([image.id])).status).toBe(201);
    const staff = new Hono().route('/tickets', ticketsRoutes);
    const view = (suffix = '') => staff.request('/tickets/' + f.request.ticketId + suffix,
      { headers: { authorization: 'Bearer ' + f.env.token } });
    const feed = await view();
    expect(feed.status).toBe(200);
    expect(await feed.json()).toMatchObject({ data: { comments: expect.arrayContaining([
      expect.objectContaining({ attachments: [expect.objectContaining({ id: image.id, originalFilename: image.filename })] }),
    ]) } });
    const response = await view('/attachments/' + image.id + '/content');
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
  });

  it('reaps a pending requester upload older than 24 hours and preserves recent and claimed uploads', async () => {
    const f = await fixture();
    const old = await f.save();
    const claimed = await f.save();
    const recent = await f.save();
    expect((await f.reply([claimed.id])).status).toBe(201);
    await getTestDb().execute(sql`UPDATE ticket_attachments SET created_at=now()-interval '25 hours'
      WHERE id IN (${old.id}, ${claimed.id})`);
    await reapPendingAttachments();
    expect(await attachment(old.id)).toBeUndefined();
    expect((await f.download(claimed.id)).status).toBe(200);
    expect((await f.download(recent.id)).status).toBe(200);
  });

  it('preserves the request reference when tickets merge and move organizations', async () => {
    const f = await fixture();
    const image = await f.save();
    expect((await f.reply([image.id])).status).toBe(201);
    const survivor = await f.makeRequest();
    const target = await createOrganization({ partnerId: f.env.partner.id });
    await withSystemDbAccessContext(() => mergeTickets({
      sourceTicketId: f.request.ticketId, intoTicketId: survivor.ticketId,
    }, f.actor));
    expect(await attachment(image.id)).toMatchObject({ assist_request_id: f.request.id, ticket_id: survivor.ticketId });
    expect((await f.download(image.id, survivor.id)).status).toBe(200);
    await withSystemDbAccessContext(() => moveTicketOrg(survivor.ticketId, target.id, f.actor));
    expect(await attachment(image.id)).toMatchObject({ assist_request_id: f.request.id, ticket_id: survivor.ticketId, org_id: target.id });
    expect((await f.download(image.id, survivor.id)).status).toBe(404);
  });
});

describe('requester screenshot object storage', () => {
  it('answers a storage outage with 503 and creates a pending row on retry', async () => {
    const f = await fixture();
    const put = vi.spyOn(storage, 'putBytes').mockRejectedValueOnce(new storage.AttachmentStorageError('Service unavailable'));
    try {
      const outage = await f.upload();
      expect(outage.status).toBe(503);
      expect(await outage.json()).toMatchObject({ code: 'storage_unavailable', error: expect.any(String) });
      expect(await getTestDb().execute(sql`SELECT id FROM ticket_attachments WHERE ticket_id=${f.request.ticketId}`)).toHaveLength(0);
      const meta = await f.save();
      expect(await attachment(meta.id)).toMatchObject({ comment_id: null });
      for (let i = 1; i < 20; i++) expect((await f.upload()).status).toBe(201);
      expect((await f.upload()).status).toBe(429);
    } finally {
      put.mockRestore();
    }
  });

  it('discards the stored object when the install changes between the upload and its locked write', async () => {
    const f = await fixture();
    const objects = new Map<string, Buffer>();
    let objectKey: string | undefined;
    const put = vi.spyOn(storage, 'putBytes').mockImplementation(async (id, bytes, _contentType, _sha256) => {
      objectKey = storage.objectKeyFor(id);
      objects.set(objectKey, bytes);
      await getTestDb().update(devices).set({ agentId: randomUUID() }).where(eq(devices.id, f.device.id));
      return { backend: 's3', storageKey: objectKey, data: null };
    });
    const discard = vi.spyOn(storage, 'deleteBytes').mockImplementation(async row => {
      if (row.storageKey) objects.delete(row.storageKey);
    });
    try {
      const response = await f.upload();
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Request not found' });
      expect(objectKey).toBeDefined();
      expect(objects.size).toBe(0);
      expect(await getTestDb().execute(sql`SELECT id FROM ticket_attachments WHERE ticket_id=${f.request.ticketId}`)).toHaveLength(0);
    } finally {
      put.mockRestore();
      discard.mockRestore();
    }
  });
});

it.each(['missing client', 'failed reservation script'])(
  'answers an allowance outage with a retry interval and a single report (%s)', async fault => {
    const f = await fixture();
    const redis = redisService.getRedis()!;
    const put = vi.spyOn(storage, 'putBytes');
    const report = vi.spyOn(reporting, 'captureException').mockImplementation(() => {});
    const outage = fault === 'missing client'
      // The request first spends from the Helper source budget (helperAuth); the store is gone after that.
      ? vi.spyOn(redisService, 'getRedis').mockReturnValueOnce(redis).mockReturnValue(null)
      : vi.spyOn(redis, 'eval').mockRejectedValueOnce(new Error('Allowance store unavailable'));
    try {
      const response = await f.upload();
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      expect(await response.json()).toEqual({ code: 'storage_unavailable', error: expect.any(String) });
      expect(report).toHaveBeenCalledTimes(1);
      expect(put).not.toHaveBeenCalled();
      expect(await getTestDb().execute(sql`SELECT id FROM ticket_attachments WHERE ticket_id=${f.request.ticketId}`)).toHaveLength(0);
    } finally {
      outage.mockRestore();
      report.mockRestore();
      put.mockRestore();
    }
  },
);
